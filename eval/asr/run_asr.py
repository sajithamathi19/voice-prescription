"""Speech-to-text benchmark for the dictation step.

Each held-out dictation (eval/cases_test.py) is spoken by several macOS text-to-speech voices with different
accents, once clean and once with background noise mixed in, then sent through the same Whisper call and
transcript cleaning the NLP service uses. Transcripts are saved so the drug-name correction can be scored on
exactly the same audio.

    python eval/asr/run_asr.py                 # builds audio (macOS `say`), transcribes, scores
    python eval/asr/run_asr.py --score-only    # rescore saved transcripts (e.g. after changing the corrector)

These are synthetic voices, not real doctors. eval/asr/README.md explains how to add real recordings.
"""
import json
import os
import re
import subprocess
import sys
import time
import wave

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
NLP = os.path.join(ROOT, "backend", "nlp-service")
sys.path.insert(0, NLP)
sys.path.insert(0, os.path.dirname(HERE))
from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.join(NLP, ".env"))
import main  # noqa: E402
from cases_test import TEST_CASES  # noqa: E402

VOICES = {"Samantha": "US", "Daniel": "UK", "Rishi": "India", "Tara": "India", "Karen": "Australia", "Tessa": "South Africa"}
NOISE = {"clean": None, "noise_10db": 10.0}
AUDIO_DIR = os.path.join(HERE, "audio")
OUT = os.path.join(HERE, "results", "transcripts.json")
RATE = 16000

NUM = {"zero": "0", "one": "1", "two": "2", "three": "3", "four": "4", "five": "5", "six": "6", "seven": "7",
       "eight": "8", "nine": "9", "ten": "10", "eleven": "11", "twelve": "12", "fourteen": "14", "fifteen": "15",
       "twenty": "20", "fifty": "50", "hundred": "100"}
UNITS = [(r"\bmilligrams?\b", "mg"), (r"\bmicrograms?\b", "mcg"), (r"\bmilliliters?\b|\bml\b", "ml"),
         (r"\bmilligram\b", "mg"), (r"\bgrams?\b", "g")]


def normalize(text):
    t = text.lower().replace("-", " ")
    t = re.sub(r"(\d)(mg|mcg|ml|g)\b", r"\1 \2", t)
    for pat, rep in UNITS:
        t = re.sub(pat, rep, t)
    t = re.sub(r"[^a-z0-9.%/ ]", " ", t)
    t = re.sub(r"(?<!\d)\.|\.(?!\d)", " ", t)
    words = [NUM.get(w, w) for w in t.split()]
    return [w for w in words if w not in {"uh", "um", "okay", "so"}]


def wer(ref, hyp):
    r, h = normalize(ref), normalize(hyp)
    d = list(range(len(h) + 1))
    for i in range(1, len(r) + 1):
        prev, d[0] = d[0], i
        for j in range(1, len(h) + 1):
            cur = min(d[j] + 1, d[j - 1] + 1, prev + (r[i - 1] != h[j - 1]))
            prev, d[j] = d[j], cur
    return d[len(h)], len(r)


def drug_hits(case, transcript):
    """How many of the case's drugs are named correctly (any accepted name) in the transcript."""
    t = " ".join(normalize(transcript))
    hits = 0
    for med in case["meds"]:
        if any(" ".join(normalize(n)) in t for n in med["names"]):
            hits += 1
    return hits, len(case["meds"])


def tts(text, voice, path):
    aiff = path.replace(".wav", ".aiff")
    subprocess.run(["say", "-v", voice, "-o", aiff, text], check=True)
    subprocess.run(["afconvert", "-f", "WAVE", "-d", f"LEI16@{RATE}", "-c", "1", aiff, path], check=True)
    os.remove(aiff)


def add_noise(src, dst, snr_db, seed):
    with wave.open(src) as w:
        speech = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float64)
    rng = np.random.default_rng(seed)
    # Pink-ish noise (1/f) is closer to room and ventilation noise than white noise
    white = rng.standard_normal(len(speech))
    spectrum = np.fft.rfft(white)
    freqs = np.fft.rfftfreq(len(white), 1 / RATE)
    spectrum[1:] /= np.sqrt(freqs[1:])
    noise = np.fft.irfft(spectrum, n=len(white))
    p_speech = np.mean(speech[np.abs(speech) > 300] ** 2)  # power while speaking, not in pauses
    noise *= np.sqrt(p_speech / (np.mean(noise ** 2) * 10 ** (snr_db / 10)))
    mixed = np.clip(speech + noise, -32768, 32767).astype(np.int16)
    with wave.open(dst, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(mixed.tobytes())


def transcribe(path):
    for wait in (0, 20, 40, 60, 90):
        if wait:
            time.sleep(wait)
        try:
            with open(path, "rb") as f:
                r = main.get_client().audio.transcriptions.create(
                    file=(os.path.basename(path), f.read()), model=main.WHISPER_MODEL, language="en",
                    prompt=main.MEDICAL_VOCAB, response_format="verbose_json", temperature=0)
            return main.clean_transcript(r)[0]
        except Exception as e:  # rate limits and network errors
            if any(k in str(e).lower() for k in ("429", "rate", "timeout", "connection", "502", "503")):
                continue
            raise
    raise RuntimeError("gave up after retries")


def build_and_transcribe():
    os.makedirs(AUDIO_DIR, exist_ok=True)
    rows = json.load(open(OUT)) if os.path.exists(OUT) else []
    done = {(r["id"], r["voice"], r["noise"]) for r in rows}
    for ci, case in enumerate(TEST_CASES):
        for voice in VOICES:
            clean_path = os.path.join(AUDIO_DIR, f"{case['id']}__{voice}__clean.wav")
            if not os.path.exists(clean_path):
                tts(case["text"], voice, clean_path)
            for noise, snr in NOISE.items():
                if (case["id"], voice, noise) in done:
                    continue
                path = clean_path
                if snr is not None:
                    path = clean_path.replace("__clean.wav", f"__{noise}.wav")
                    if not os.path.exists(path):
                        add_noise(clean_path, path, snr, seed=ci)
                with wave.open(path) as w:
                    seconds = w.getnframes() / RATE
                t0 = time.perf_counter()
                text = transcribe(path)
                rows.append({"id": case["id"], "voice": voice, "accent": VOICES[voice], "noise": noise,
                             "seconds": round(seconds, 1), "latency_ms": round((time.perf_counter() - t0) * 1000),
                             "reference": case["text"], "transcript": text})
                json.dump(rows, open(OUT, "w"), indent=1)
                time.sleep(3.2)  # Groq free tier: 20 Whisper requests per minute
        print(f"{ci + 1}/{len(TEST_CASES)} dictations done", flush=True)

    # Real recordings: audio/<case id>__<speaker>__real.wav (see README.md)
    by_id = {c["id"]: c for c in TEST_CASES}
    for name in sorted(os.listdir(AUDIO_DIR)):
        m = re.fullmatch(r"(.+)__(.+)__real\.wav", name)
        if not m or m.group(1) not in by_id or (m.group(1), m.group(2), "real") in done:
            continue
        path = os.path.join(AUDIO_DIR, name)
        with wave.open(path) as w:
            seconds = w.getnframes() / w.getframerate()
        t0 = time.perf_counter()
        text = transcribe(path)
        rows.append({"id": m.group(1), "voice": m.group(2), "accent": "real speaker", "noise": "real",
                     "seconds": round(seconds, 1), "latency_ms": round((time.perf_counter() - t0) * 1000),
                     "reference": by_id[m.group(1)]["text"], "transcript": text})
        json.dump(rows, open(OUT, "w"), indent=1)
        time.sleep(3.2)
    return rows


def score(rows, corrector=None):
    by_id = {c["id"]: c for c in TEST_CASES}
    groups = {}
    for r in rows:
        text = corrector(r["transcript"]) if corrector else r["transcript"]
        e, n = wer(r["reference"], text)
        h, m = drug_hits(by_id[r["id"]], text)
        for key in ("all", f"noise={r['noise']}", f"accent={r['accent']}"):
            g = groups.setdefault(key, {"err": 0, "words": 0, "hits": 0, "drugs": 0, "n": 0, "lat": []})
            g["err"] += e
            g["words"] += n
            g["hits"] += h
            g["drugs"] += m
            g["n"] += 1
            g["lat"].append(r["latency_ms"])
    out = {}
    for key, g in groups.items():
        out[key] = {"recordings": g["n"], "wer_pct": round(100 * g["err"] / g["words"], 1),
                    "drug_names_correct_pct": round(100 * g["hits"] / g["drugs"], 1) if g["drugs"] else None,
                    "drug_names": f"{g['hits']}/{g['drugs']}",
                    "latency_p50_ms": int(np.median(g["lat"]))}
    return out


if __name__ == "__main__":
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    rows = json.load(open(OUT)) if "--score-only" in sys.argv else build_and_transcribe()
    raw = score(rows)
    fixed = score(rows, corrector=lambda t: main.correct_drug_names(t)[0])

    # Every change the corrector made, and whether it helped or hurt that recording
    changes, helped, hurt = [], 0, 0
    by_id = {c["id"]: c for c in TEST_CASES}
    for r in rows:
        new_text, corr = main.correct_drug_names(r["transcript"])
        if not corr:
            continue
        before, after = wer(r["reference"], r["transcript"])[0], wer(r["reference"], new_text)[0]
        hb, ha = drug_hits(by_id[r["id"]], r["transcript"])[0], drug_hits(by_id[r["id"]], new_text)[0]
        # A correction to a word that is not in the dictation put a drug name there the doctor never said
        ref_words = set(normalize(r["reference"]))
        accepted = {w for med in by_id[r["id"]]["meds"] for n in med["names"] for w in normalize(n)}
        wrong_drug = any(x["corrected"].lower() not in ref_words | accepted for x in corr)
        verdict = ("hurt" if wrong_drug or after > before or ha < hb
                   else "helped" if (after < before or ha > hb) else "neutral")
        helped += verdict == "helped"
        hurt += verdict == "hurt"
        changes.append({"id": r["id"], "voice": r["voice"], "noise": r["noise"], "corrections": corr, "verdict": verdict})
    report = {"without_correction": raw, "with_correction": fixed,
              "corrected_recordings": len(changes), "helped": helped, "hurt": hurt, "changes": changes}
    json.dump(report, open(os.path.join(HERE, "results", "summary.json"), "w"), indent=1)
    print(json.dumps({k: v for k, v in report.items() if k != "changes"}, indent=1))
    for c in changes:
        print(c["verdict"], c["id"], c["voice"], c["noise"], [(x["heard"], x["corrected"]) for x in c["corrections"]])
