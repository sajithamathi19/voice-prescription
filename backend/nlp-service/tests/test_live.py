"""Live checks against the real Groq and RxNorm APIs. Skipped unless GROQ_API_KEY is set.

Run: GROQ_API_KEY=... pytest tests/test_live.py -v
"""
import os
import sys

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env"))
import main  # noqa: E402

pytestmark = pytest.mark.skipif(not os.getenv("GROQ_API_KEY"), reason="GROQ_API_KEY not set")
client = TestClient(main.app)


def post(text):
    r = client.post("/extract", json={"text": text})
    assert r.status_code == 200, r.text
    return r.json()


def test_fever_paracetamol():
    d = post("patient has fever prescribe paracetamol 500mg twice daily for 5 days")
    assert "fever" in [s.lower() for s in d["symptoms"]]
    assert d["medicines"] and "5" in d["duration"]


def test_two_medicines():
    d = post("prescribe augmentin 625mg twice daily and cetirizine 10mg at night for 7 days")
    assert len(d["medicines"]) == 2


def test_vitals_and_follow_up():
    d = post("hypertension, blood pressure 140/90, amlodipine 5mg once daily, follow up in 2 weeks")
    assert d["vitals"]["blood_pressure"] == "140/90" and d["follow_up"]


def test_penicillin_allergy_is_flagged():
    d = post("patient is allergic to penicillin, prescribe amoxicillin 500 mg three times daily for 7 days")
    assert d["warnings"]
