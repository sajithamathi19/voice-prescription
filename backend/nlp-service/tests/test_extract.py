"""Unit tests. Groq and RxNorm are mocked, so these run offline with no API key.

Live tests against the real APIs are in test_live.py and only run when GROQ_API_KEY is set.
"""
import json
import os
import sys
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import main  # noqa: E402

client = TestClient(main.app)
REAL_RXNORM = main.rxnorm_lookup.__wrapped__  # uncached original, saved before the fixture mocks it

GOOD = {
    "symptoms": ["fever", "sore throat"],
    "medicines": [
        {"name": "amoxicillin", "dose": "500 mg", "frequency": "three times daily", "duration": "7 days", "route": "oral"},
        {"name": "paracetamol", "dose": "650 mg", "frequency": "as needed", "duration": "", "route": "oral"},
    ],
    "diagnosis": "acute pharyngitis",
    "allergies": [],
    "doctor_notes": "plenty of fluids",
    "follow_up": "in 1 week",
    "vitals": {"blood_pressure": "120/80", "temperature": "101F", "heart_rate": None, "weight": None},
}


@pytest.fixture(autouse=True)
def offline(monkeypatch):
    monkeypatch.delenv("INTERNAL_SERVICE_TOKEN", raising=False)
    monkeypatch.setattr(main, "rxnorm_lookup", lambda name: (name.title(), "123"))


def fake_model(*answers):
    calls = []

    def _call(text, feedback=None):
        calls.append(feedback)
        return answers[min(len(calls), len(answers)) - 1]

    return _call, calls


def test_health():
    assert client.get("/").json()["message"] == "NLP Service running!"
    assert client.get("/health").json() == {"status": "ok"}


def test_extracts_one_record_per_medicine(monkeypatch):
    call, _ = fake_model(json.dumps(GOOD))
    monkeypatch.setattr(main, "_call_model", call)
    data = client.post("/extract", json={"text": "fever, amoxicillin 500 mg tds for 7 days"}).json()
    assert [m["standard_name"] for m in data["medicines"]] == ["Amoxicillin", "Paracetamol"]
    assert data["medicines"][0]["dose"] == "500 mg"
    assert data["medicine"] == "Amoxicillin 500 mg, Paracetamol 650 mg"
    assert data["frequency"] == "three times daily"
    assert data["duration"] == "7 days"
    assert data["vitals"]["blood_pressure"] == "120/80"
    assert data["model_attempts"] == 1


def test_empty_text_skips_the_model(monkeypatch):
    def boom(*a, **k):
        raise AssertionError("model must not be called for empty text")

    monkeypatch.setattr(main, "_call_model", boom)
    data = client.post("/extract", json={"text": "   "}).json()
    assert data["medicines"] == [] and data["medicine"] == ""


def test_invalid_json_is_retried_once_with_feedback(monkeypatch):
    call, calls = fake_model("not json at all", json.dumps(GOOD))
    monkeypatch.setattr(main, "_call_model", call)
    data = client.post("/extract", json={"text": "amoxicillin"}).json()
    assert data["model_attempts"] == 2
    assert calls[0] is None and "invalid" in calls[1]


def test_schema_violation_is_retried(monkeypatch):
    bad = dict(GOOD, medicines=[{"name": "", "dose": "5 mg"}])
    call, _ = fake_model(json.dumps(bad), json.dumps(GOOD))
    monkeypatch.setattr(main, "_call_model", call)
    assert client.post("/extract", json={"text": "x"}).json()["model_attempts"] == 2


def test_two_invalid_answers_return_502(monkeypatch):
    call, _ = fake_model("nope", "still nope")
    monkeypatch.setattr(main, "_call_model", call)
    r = client.post("/extract", json={"text": "amoxicillin"})
    assert r.status_code == 502


def test_duplicate_medicines_are_merged(monkeypatch):
    dup = dict(GOOD, medicines=[{"name": "ibuprofen", "dose": "400 mg"}, {"name": "Ibuprofen", "dose": "400 mg"}])
    call, _ = fake_model(json.dumps(dup))
    monkeypatch.setattr(main, "_call_model", call)
    assert len(client.post("/extract", json={"text": "x"}).json()["medicines"]) == 1


def test_null_strings_become_empty(monkeypatch):
    call, _ = fake_model(json.dumps(dict(GOOD, diagnosis=None, follow_up=None)))
    monkeypatch.setattr(main, "_call_model", call)
    data = client.post("/extract", json={"text": "x"}).json()
    assert data["diagnosis"] == "" and data["follow_up"] == ""


def test_too_long_text_is_rejected(monkeypatch):
    monkeypatch.setattr(main, "_call_model", lambda *a, **k: json.dumps(GOOD))
    r = client.post("/extract", json={"text": "a" * (main.MAX_TEXT_CHARS + 1)})
    assert r.status_code == 413


@pytest.mark.parametrize(
    "allergy, med, expect",
    [
        ("penicillin", "Amoxicillin 500 MG", True),
        ("sulfa drugs", "Sulfamethoxazole", True),
        ("NSAIDs", "Ibuprofen", True),
        ("penicillin", "Azithromycin", False),
        ("latex", "Ibuprofen", False),
        ("penicillin", "Amoxil", True),  # brand name, missed by the held-out eval before this fix
        ("NSAIDs", "Advil", True),
        ("cephalosporins", "Keflex", True),
    ],
)
def test_allergy_warnings(allergy, med, expect):
    assert bool(main.allergy_warnings([allergy], [(med,)])) is expect


def test_allergy_conflict_reaches_the_response(monkeypatch):
    call, _ = fake_model(json.dumps(dict(GOOD, allergies=["penicillin"])))
    monkeypatch.setattr(main, "_call_model", call)
    warnings = client.post("/extract", json={"text": "x"}).json()["warnings"]
    assert any("Amoxicillin" in w and "penicillin" in w for w in warnings)


def test_internal_token_is_enforced(monkeypatch):
    monkeypatch.setenv("INTERNAL_SERVICE_TOKEN", "s3cret")
    monkeypatch.setattr(main, "_call_model", lambda *a, **k: json.dumps(GOOD))
    assert client.post("/extract", json={"text": "x"}).status_code == 401
    ok = client.post("/extract", json={"text": "x"}, headers={"X-Internal-Token": "s3cret"})
    assert ok.status_code == 200
    assert client.get("/health").status_code == 200


def test_transcribe_returns_text(monkeypatch):
    seen = {}

    class FakeTranscriptions:
        def create(self, **kw):
            seen.update(kw)
            return SimpleNamespace(text=" Patient has fever. Prescribe paracetamol 500 mg. ", segments=[
                {"text": " Patient has fever.", "no_speech_prob": 0.01},
                {"text": " Prescribe paracetamol 500 mg. ", "no_speech_prob": 0.02},
            ])

    fake = SimpleNamespace(audio=SimpleNamespace(transcriptions=FakeTranscriptions()))
    monkeypatch.setattr(main, "get_client", lambda: fake)
    r = client.post("/transcribe", files={"audio": ("d.webm", b"\x1a\x45\xdf\xa3 fake", "audio/webm")})
    assert r.status_code == 200
    assert r.json()["text"] == "Patient has fever. Prescribe paracetamol 500 mg."
    assert seen["model"] == main.WHISPER_MODEL and seen["language"] == "en"


def test_transcribe_rejects_empty_audio():
    r = client.post("/transcribe", files={"audio": ("d.webm", b"", "audio/webm")})
    assert r.status_code == 400


def test_rxnorm_falls_back_when_offline(monkeypatch):
    import requests

    def down(*a, **k):
        raise requests.ConnectionError("offline")

    monkeypatch.setattr(main.requests, "get", down)
    assert REAL_RXNORM("metformin") == ("Metformin", None)


@pytest.mark.parametrize("spoken, expected", [("130 over 85", "130/85"), ("140/90 mmHg", "140/90"), ("120 by 80", "120/80"), ("high", "high")])
def test_blood_pressure_is_normalized(spoken, expected):
    assert main.Vitals(blood_pressure=spoken).blood_pressure == expected


def test_one_warning_per_drug_and_allergy():
    w = main.allergy_warnings(["codeine"], [("Codeine", "codeine"), ("Tramadol", "tramadol")])
    assert w == ["Codeine may conflict with the stated allergy: codeine",
                 "Tramadol may conflict with the stated allergy: codeine"]


def test_silent_segments_are_dropped():
    result = SimpleNamespace(text="x", segments=[
        {"text": " Prescribe amoxicillin 500 mg.", "no_speech_prob": 0.05},
        {"text": " Thanks for watching!", "no_speech_prob": 0.92},
    ])
    assert main.clean_transcript(result)[:2] == ("Prescribe amoxicillin 500 mg.", 1)


def test_echo_of_the_vocabulary_hint_is_rejected():
    result = SimpleNamespace(text="Amoxicillin, azithromycin, metformin.", segments=[])
    assert main.clean_transcript(result)[0] == ""


def test_silent_audio_returns_no_speech(monkeypatch):
    class FakeTranscriptions:
        def create(self, **kw):
            return SimpleNamespace(text="you", segments=[{"text": " you", "no_speech_prob": 0.97}])

    monkeypatch.setattr(main, "get_client", lambda: SimpleNamespace(audio=SimpleNamespace(transcriptions=FakeTranscriptions())))
    r = client.post("/transcribe", files={"audio": ("d.webm", b"\x00" * 100, "audio/webm")}).json()
    assert r["text"] == "" and r["no_speech"] is True


@pytest.mark.parametrize("hallucination", [" www.feyyaz.tv", " Thanks for watching!", " Subtitles by the Amara.org community"])
def test_known_silence_hallucinations_are_dropped(hallucination):
    result = SimpleNamespace(text=hallucination, segments=[{"text": hallucination, "no_speech_prob": 0.0, "avg_logprob": -0.6}])
    assert main.clean_transcript(result)[0] == ""


def test_low_confidence_is_flagged():
    clear = SimpleNamespace(text="", segments=[{"text": " Prescribe metformin 500 mg.", "no_speech_prob": 0.0, "avg_logprob": -0.17}])
    mumbled = SimpleNamespace(text="", segments=[{"text": " PEN", "no_speech_prob": 0.0, "avg_logprob": -1.33}])
    assert main.clean_transcript(clear)[2] is False
    assert main.clean_transcript(mumbled)[2] is True


@pytest.mark.parametrize("heard, expected", [
    ("prescribe azithro my sin 500 mg", "prescribe azithromycin 500 mg"),
    ("and said intolerance noted", "and said intolerance noted"),  # common words never join into "Ansaid"
    ("Caction to cephalosporins", "Caction to cephalosporins"),  # loose match to an obscure brand
    ("prescribe lo sar tan 50 mg", "prescribe losartan 50 mg"),
    ("start amoxicilin 500 mg", "start amoxicillin 500 mg"),
    ("Metforman 500 mg", "Metformin 500 mg"),
    ("give seti rizine 10 mg at night", "give cetirizine 10 mg at night"),
])
def test_misheard_drug_names_are_corrected(heard, expected):
    assert main.correct_drug_names(heard)[0] == expected


@pytest.mark.parametrize("text", [
    "Patient has fever and sore throat, prescribe paracetamol twice daily for five days",
    "the patient is pregnant and has a rash on the chest",
    "Continue sertraline 50 mg, follow up in four weeks",
    "Stop ibuprofen because of stomach pain",
])
def test_correct_text_is_left_alone(text):
    assert main.correct_drug_names(text) == (text, [])


def test_corrections_are_reported_with_transcripts(monkeypatch):
    class FakeTranscriptions:
        def create(self, **kw):
            return SimpleNamespace(text="", segments=[{"text": " prescribe lo sar tan 50 mg", "no_speech_prob": 0.0, "avg_logprob": -0.2}])

    monkeypatch.setattr(main, "get_client", lambda: SimpleNamespace(audio=SimpleNamespace(transcriptions=FakeTranscriptions())))
    r = client.post("/transcribe", files={"audio": ("d.webm", b"audio", "audio/webm")}).json()
    assert r["text"] == "prescribe losartan 50 mg"
    assert r["corrections"] == [{"heard": "lo sar tan", "corrected": "losartan", "score": 100}]
