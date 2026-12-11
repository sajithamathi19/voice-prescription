"""ScriptMD NLP service.

POST /transcribe  audio file -> text (Groq Whisper)
POST /extract     doctor's dictation -> structured prescription draft (Groq, gpt-oss-120b by default)

Only the API gateway calls this service. When INTERNAL_SERVICE_TOKEN is set,
every route except the health check requires it in X-Internal-Token.
"""

from __future__ import annotations

import hmac
import json
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from typing import Optional

import requests
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, File, Header, HTTPException, UploadFile
from pydantic import BaseModel, Field, ValidationError, field_validator

load_dotenv()

EXTRACT_MODEL = os.getenv("EXTRACT_MODEL", "openai/gpt-oss-120b")
WHISPER_MODEL = os.getenv("WHISPER_MODEL", "whisper-large-v3-turbo")
MAX_TEXT_CHARS = 5000
MAX_AUDIO_BYTES = 20 * 1024 * 1024  # Groq's free-tier upload limit is 25 MB
RXNORM_TIMEOUT_S = 3

app = FastAPI(title="ScriptMD NLP service")

_client = None


def get_client():
    """Groq client, created on first use so tests can run without a key."""
    global _client
    if _client is None:
        from groq import Groq

        key = os.getenv("GROQ_API_KEY")
        if not key:
            raise HTTPException(503, "GROQ_API_KEY is not configured")
        _client = Groq(api_key=key, timeout=30, max_retries=2)
    return _client


def require_internal_token(x_internal_token: Optional[str] = Header(default=None)):
    expected = os.getenv("INTERNAL_SERVICE_TOKEN", "")
    if expected and not hmac.compare_digest(x_internal_token or "", expected):
        raise HTTPException(401, "internal token required")


# ── Schema the model must return ──

class Medicine(BaseModel):
    name: str
    dose: str = ""
    frequency: str = ""
    duration: str = ""
    route: str = ""

    @field_validator("name")
    @classmethod
    def not_blank(cls, v: str) -> str:
        v = (v or "").strip()
        if not v:
            raise ValueError("medicine name is empty")
        return v


class Vitals(BaseModel):
    blood_pressure: Optional[str] = None
    temperature: Optional[str] = None
    heart_rate: Optional[str] = None
    weight: Optional[str] = None

    @field_validator("blood_pressure")
    @classmethod
    def normalize_bp(cls, v):
        # "130 over 85" -> "130/85"
        if not v:
            return None
        m = re.fullmatch(r"\s*(\d{2,3})\s*(?:/|over|by)\s*(\d{2,3})\s*(?:mm\s*hg)?\s*", v, re.I)
        return f"{m.group(1)}/{m.group(2)}" if m else v.strip()


class Extraction(BaseModel):
    symptoms: list[str] = Field(default_factory=list)
    medicines: list[Medicine] = Field(default_factory=list)
    diagnosis: str = ""
    allergies: list[str] = Field(default_factory=list)
    doctor_notes: str = ""
    follow_up: str = ""
    vitals: Vitals = Field(default_factory=Vitals)

    @field_validator("diagnosis", "doctor_notes", "follow_up", mode="before")
    @classmethod
    def none_to_empty(cls, v):
        return v or ""


SYSTEM_PROMPT = """You are a clinical documentation assistant. A doctor dictated the text below.
Extract only what the doctor actually said. Never invent a medicine, dose or diagnosis.

Return ONE JSON object with exactly these keys:
{
  "symptoms": ["each symptom as a short phrase"],
  "medicines": [
    {"name": "drug name only, e.g. amoxicillin",
     "dose": "strength, e.g. 500 mg, or empty",
     "frequency": "e.g. twice daily, or empty",
     "duration": "e.g. 7 days, or empty",
     "route": "e.g. oral, topical, inhaled, or empty"}
  ],
  "diagnosis": "primary diagnosis or empty string",
  "allergies": ["allergies the doctor mentioned, or empty list"],
  "doctor_notes": "other instructions, or empty string",
  "follow_up": "follow-up timing or instructions, or empty string",
  "vitals": {"blood_pressure": null, "temperature": null, "heart_rate": null, "weight": null}
}

Rules:
- One entry in "medicines" per drug. If a frequency or duration is said once for all drugs, copy it to each.
- Only include drugs the patient should take now. A drug the doctor stops, discontinues or replaces is NOT a medicine; mention it in doctor_notes.
- Apply the doctor's corrections ("sorry", "no wait", "actually"): keep only the final instruction.
- Keep timing words in frequency, e.g. "at night", "at bedtime", "every morning", "every 6 hours as needed".
- Keep vitals exactly as said (e.g. "140/90"); use null when not mentioned.
- If the text is not a medical dictation, return empty lists and empty strings."""


def _call_model(text: str, feedback: Optional[str] = None) -> str:
    messages = [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": text},
    ]
    if feedback:
        messages.append({"role": "user", "content": feedback})
    resp = get_client().chat.completions.create(
        model=EXTRACT_MODEL,
        messages=messages,
        temperature=0,
        response_format={"type": "json_object"},
    )
    return resp.choices[0].message.content or "{}"


def extract_structured(text: str) -> tuple[Extraction, int]:
    """Ask the model, validate against the schema, retry once with the error. Returns (result, attempts)."""
    raw = _call_model(text)
    try:
        return Extraction.model_validate(json.loads(raw)), 1
    except (json.JSONDecodeError, ValidationError) as err:
        feedback = f"Your last answer was invalid ({str(err)[:300]}). Return only the JSON object in the required shape."
        raw = _call_model(text, feedback)
        try:
            return Extraction.model_validate(json.loads(raw)), 2
        except (json.JSONDecodeError, ValidationError) as err2:
            raise HTTPException(502, f"model returned invalid output twice: {str(err2)[:200]}")


# ── RxNorm standardization (free NIH API, no key) ──

@lru_cache(maxsize=2048)
def rxnorm_lookup(name: str) -> tuple[str, Optional[str]]:
    """Returns (standard name, RxCUI). Falls back to the spoken name if RxNorm is unreachable."""
    try:
        r = requests.get(
            "https://rxnav.nlm.nih.gov/REST/approximateTerm.json",
            params={"term": name, "maxEntries": 1},
            timeout=RXNORM_TIMEOUT_S,
        )
        r.raise_for_status()
        candidates = r.json().get("approximateGroup", {}).get("candidate", []) or []
        if not candidates:
            return name.strip().title(), None
        rxcui = candidates[0].get("rxcui")
        p = requests.get(
            f"https://rxnav.nlm.nih.gov/REST/rxcui/{rxcui}/property.json",
            params={"propName": "RxNorm Name"},
            timeout=RXNORM_TIMEOUT_S,
        )
        p.raise_for_status()
        props = p.json().get("propConceptGroup", {}).get("propConcept", []) or []
        std = props[0].get("propValue") if props else None
        return (std or name).strip().title(), rxcui
    except (requests.RequestException, ValueError, KeyError, IndexError):
        return name.strip().title(), None


# ── Allergy conflict check ──
# A small, explicit drug-class table with common US brand names. It catches common cross-reactions;
# it is not a full interaction database.
ALLERGY_CLASSES = {
    "penicillin": ["penicillin", "amoxicillin", "ampicillin", "augmentin", "amoxiclav", "piperacillin", "dicloxacillin", "amoxil", "moxatag", "zosyn"],
    "sulfa": ["sulfamethoxazole", "bactrim", "septra", "sulfasalazine"],
    "nsaid": ["ibuprofen", "naproxen", "aspirin", "diclofenac", "ketorolac", "indomethacin", "celecoxib", "meloxicam",
              "advil", "motrin", "aleve", "voltaren", "toradol", "celebrex", "mobic"],
    "aspirin": ["aspirin"],
    "cephalosporin": ["cephalexin", "cefazolin", "ceftriaxone", "cefuroxime", "cefdinir", "keflex", "rocephin", "ceftin"],
    "macrolide": ["azithromycin", "clarithromycin", "erythromycin", "zithromax", "z-pak", "biaxin"],
    "fluoroquinolone": ["ciprofloxacin", "levofloxacin", "moxifloxacin", "cipro", "levaquin", "avelox"],
    "codeine": ["codeine", "tylenol 3"],
    "opioid": ["morphine", "codeine", "oxycodone", "hydrocodone", "tramadol", "percocet", "vicodin", "norco", "ultram"],
    "statin": ["atorvastatin", "rosuvastatin", "simvastatin", "pravastatin"],
}


def allergy_warnings(allergies: list[str], medicines: list[tuple[str, ...]]) -> list[str]:
    """medicines: one tuple of names per drug (e.g. standard name and spoken name). One warning per drug and allergy."""
    warnings = []
    for allergy in allergies:
        a = allergy.lower().strip()
        if not a:
            continue
        related = {a}
        for cls, members in ALLERGY_CLASSES.items():
            if cls in a or any(member in a for member in members):
                related.update(members)
        for names in medicines:
            lowered = [n.lower() for n in names if n]
            if any(term in n for term in related for n in lowered):
                warnings.append(f"{names[0]} may conflict with the stated allergy: {allergy}")
    return warnings


# ── Routes ──

class TextInput(BaseModel):
    text: str


@app.get("/")
def home():
    return {"message": "NLP Service running!"}


@app.get("/health")
def health():
    return {"status": "ok"}


@app.post("/extract", dependencies=[Depends(require_internal_token)])
def extract(input: TextInput):
    started = time.perf_counter()
    text = (input.text or "").strip()
    empty = {
        "symptoms": [], "medicines": [], "medicine": "", "duration": "", "frequency": "",
        "diagnosis": "", "allergies": [], "doctor_notes": "", "follow_up": "", "vitals": {},
        "warnings": [], "original_text": text,
    }
    if not text:
        return empty
    if len(text) > MAX_TEXT_CHARS:
        raise HTTPException(413, f"dictation is longer than {MAX_TEXT_CHARS} characters")

    result, attempts = extract_structured(text)

    with ThreadPoolExecutor(max_workers=6) as pool:
        lookups = list(pool.map(rxnorm_lookup, [m.name for m in result.medicines]))

    medicines, seen = [], set()
    for med, (std_name, rxcui) in zip(result.medicines, lookups):
        if std_name.lower() in seen:
            continue
        seen.add(std_name.lower())
        medicines.append({**med.model_dump(), "standard_name": std_name, "rxcui": rxcui})

    warnings = allergy_warnings(result.allergies, [(m["standard_name"], m["name"]) for m in medicines])

    def first(field):
        return next((m[field] for m in medicines if m[field]), "")

    return {
        "symptoms": result.symptoms,
        "medicines": medicines,
        # Flat fields kept for the existing UI and the prescriptions table
        "medicine": ", ".join(
            f"{m['standard_name']} {m['dose']}".strip() for m in medicines
        ),
        "dosage": ", ".join(m["dose"] for m in medicines if m["dose"]),
        "duration": first("duration"),
        "frequency": first("frequency"),
        "diagnosis": result.diagnosis,
        "allergies": result.allergies,
        "doctor_notes": result.doctor_notes,
        "follow_up": result.follow_up,
        "vitals": result.vitals.model_dump(),
        "warnings": warnings,
        "original_text": text,
        "model_attempts": attempts,
        "latency_ms": round((time.perf_counter() - started) * 1000),
    }


# A vocabulary hint, not a sentence: Whisper copies prompt sentences into its output when the
# audio is silent, which here would put words the doctor never said into a prescription.
MEDICAL_VOCAB = (
    "amoxicillin, azithromycin, metformin, amlodipine, cetirizine, ibuprofen, paracetamol, "
    "acetaminophen, mg, mcg, BID, TDS, PRN"
)
NO_SPEECH_PROB = 0.6  # Whisper's estimate that a segment is not speech (Groq currently reports 0.0)
LOW_CONFIDENCE_LOGPROB = -0.45  # measured: clear dictation about -0.17, silence hallucinations about -0.6
# Phrases Whisper is known to invent on silence or noise (subtitle credits, video outros, URLs)
HALLUCINATION_RE = re.compile(
    r"(www\.|https?://|\.(com|tv|org|net)\b|thanks? (you )?for watching|subscribe|subtitles? by|amara\.org)", re.I)


def _field(seg, name, default=None):
    return seg.get(name, default) if isinstance(seg, dict) else getattr(seg, name, default)


def clean_transcript(result) -> tuple[str, int, bool]:
    """Drop segments that are not speech or are known hallucinations, and any echo of the vocabulary hint.
    Returns (text, number of dropped segments, low_confidence)."""
    segments = _field(result, "segments") or []
    if not segments:
        segments = [{"text": _field(result, "text", "") or "", "no_speech_prob": 0, "avg_logprob": 0}]
    kept = [
        s for s in segments
        if (_field(s, "no_speech_prob", 0) or 0) < NO_SPEECH_PROB
        and not HALLUCINATION_RE.search(_field(s, "text", "") or "")
    ]
    dropped = len(segments) - len(kept)
    text = " ".join((_field(s, "text", "") or "").strip() for s in kept).strip()
    low_confidence = any((_field(s, "avg_logprob", 0) or 0) < LOW_CONFIDENCE_LOGPROB for s in kept)
    vocab_words = {w.strip(" ,.").lower() for w in MEDICAL_VOCAB.split(",")}
    words = [w.strip(" ,.").lower() for w in text.split() if w.strip(" ,.")]
    if words and all(w in vocab_words for w in words):
        return "", dropped + 1, False  # the whole output is the hint read back
    return text, dropped, low_confidence


# ── Drug-name correction for speech-recognition slips ("azithro my sin" -> "azithromycin") ──
# Word lists are built from RxNorm by scripts/build_drug_vocab.py.

HERE = os.path.dirname(os.path.abspath(__file__))
DRUG_CORRECTION = os.getenv("DRUG_NAME_CORRECTION", "on") != "off"
SINGLE_WORD_CUTOFF = 86  # one misheard word, e.g. "amoxicilin"
SPLIT_WORD_CUTOFF = 90   # a drug heard as 2-3 words, e.g. "lo sar tan"
# Brand names need a closer match: there are thousands of obscure ones, and a loose match turns a misheard
# ordinary word into a drug the doctor never said ("Caction" -> "Capaction" for "reaction").
BRAND_CUTOFF = 93
# Common words never join into a drug name ("and said" -> "Ansaid")
_COMMON = frozenset("""a an and are as at be but by can do for from get give go had has have he her him his i if in
into is it its me no not now of off on one or our out over said say she so take than that the their them then
there they this to too two up us use was we were what when will with you your""".split())
_WORD_RE = re.compile(r"[A-Za-z]+")
_SAME_SOUND = {"c": "k", "k": "k", "s": "k", "z": "k"}  # "seti rizine" -> cetirizine


def _first_sound(word: str) -> str:
    return _SAME_SOUND.get(word[:1], word[:1])


@lru_cache(maxsize=1)
def _word_lists() -> tuple[list[str], frozenset, frozenset, frozenset]:
    def load(name):
        path = os.path.join(HERE, name)
        if not os.path.exists(path):
            return []
        with open(path) as f:
            return [w.strip() for w in f if w.strip()]

    rows = [line.split("\t") for line in load("drug_vocab.txt")]
    vocab = [r[0] for r in rows]
    brands = frozenset(r[0] for r in rows if len(r) > 1 and r[1] == "brand")
    return vocab, frozenset(vocab), brands, frozenset(load("english_guard.txt"))


def correct_drug_names(text: str) -> tuple[str, list[dict]]:
    """Replace words that are near-misses of an RxNorm drug name. Returns (text, corrections)."""
    if not DRUG_CORRECTION or not text:
        return text, []
    from rapidfuzz import fuzz, process

    vocab, vocab_set, brands, guard = _word_lists()
    if not vocab:
        return text, []
    words = list(_WORD_RE.finditer(text))
    out, corrections, last, i = [], [], 0, 0
    while i < len(words):
        replaced = False
        for span in (3, 2, 1):
            group = words[i:i + span]
            if len(group) < span:
                continue
            # the words of a split drug name must sit next to each other (only spaces or hyphens between)
            if span > 1 and any(text[a.end():b.start()].strip(" -") for a, b in zip(group, group[1:])):
                continue
            pieces = [g.group().lower() for g in group]
            joined = "".join(pieces)
            if len(joined) < 6 or joined in vocab_set and span == 1:
                continue
            if span == 1 and (joined in guard):
                continue
            if span > 1 and any(p in vocab_set or p in _COMMON for p in pieces):
                continue  # already contains a real drug word, or a common word; leave it
            cutoff = SINGLE_WORD_CUTOFF if span == 1 else SPLIT_WORD_CUTOFF
            hit = process.extractOne(joined, vocab, scorer=fuzz.ratio, score_cutoff=cutoff)
            if not hit or _first_sound(hit[0]) != _first_sound(joined):
                continue  # speech errors rarely change the first sound; this blocks many false matches
            if hit[0] in brands and hit[1] < BRAND_CUTOFF:
                continue
            original = text[group[0].start():group[-1].end()]
            fixed = hit[0].capitalize() if original[:1].isupper() else hit[0]
            if fixed.lower() == original.lower():
                continue
            out.append(text[last:group[0].start()])
            out.append(fixed)
            corrections.append({"heard": original, "corrected": fixed, "score": round(hit[1])})
            last, i, replaced = group[-1].end(), i + span, True
            break
        if not replaced:
            i += 1
    out.append(text[last:])
    return "".join(out), corrections


@app.post("/transcribe", dependencies=[Depends(require_internal_token)])
async def transcribe(audio: UploadFile = File(...)):
    started = time.perf_counter()
    data = await audio.read()
    if not data:
        raise HTTPException(400, "empty audio")
    if len(data) > MAX_AUDIO_BYTES:
        raise HTTPException(413, "audio is larger than 20 MB")
    filename = audio.filename or "dictation.webm"
    try:
        result = get_client().audio.transcriptions.create(
            file=(filename, data),
            model=WHISPER_MODEL,
            language="en",
            prompt=MEDICAL_VOCAB,
            response_format="verbose_json",
            temperature=0,
        )
    except HTTPException:
        raise
    except Exception as err:  # Groq SDK raises several types; surface one clear error
        raise HTTPException(502, f"transcription failed: {str(err)[:200]}")
    text, dropped, low_confidence = clean_transcript(result)
    text, corrections = correct_drug_names(text)
    return {
        "text": text,
        "corrections": corrections,
        "no_speech": not text,
        "low_confidence": low_confidence,
        "dropped_segments": dropped,
        "latency_ms": round((time.perf_counter() - started) * 1000),
    }
