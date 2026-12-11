# ScriptMD: voice to structured prescriptions

A doctor speaks, and ScriptMD turns the dictation into a structured prescription draft: one entry per drug with
dose, frequency and duration, drug names standardized against the NIH RxNorm database, and a warning when a drug
conflicts with an allergy the doctor mentioned. The doctor reviews and confirms the draft before it is saved, and
the patient can view it and download a PDF.

**Live demo:** https://scriptmd.onrender.com (free hosting: the first request after a quiet period takes about a minute while the services wake up; see [DEPLOY.md](DEPLOY.md))

Your doctor access code is MD-165D3B3A

## How it works

```
Browser (React)
  │  microphone audio (MediaRecorder) with a live voice-level meter
  ▼
API gateway (Node.js, Express) ── JWT auth, role checks, rate limits, audit log ── PostgreSQL
  │ internal token                                  │ internal token
  ▼                                                 ▼
NLP service (Python, FastAPI)                   Prescription service (Java, Spring Boot)
  • Groq Whisper: speech to text                  • JPA persistence
  • Groq LLM in JSON mode: text to draft           • iText PDF generation
  • Pydantic validation, one retry on bad output
  • RxNorm lookups in parallel, cached
  • allergy and drug-class conflict check
```

Only the gateway is meant to be called from the internet. The two internal services reject any request without
the shared `X-Internal-Token`.

## What makes the AI part safe to use

* **The doctor stays in control.** The draft is editable, and the save button stays locked until the doctor ticks
  "I reviewed this AI draft". The gateway also refuses unconfirmed drafts.
* **No invented dictation.** Whisper makes up text for silent audio (in testing it echoed its prompt and produced
  `www.feyyaz.tv` from pure silence). The browser measures the voice level and never uploads a silent recording,
  and the server drops known hallucination patterns and flags low-confidence transcripts.
* **Validated output.** The LLM must return JSON matching a Pydantic schema; an invalid answer is retried once with
  the error, and a second failure returns a clear error instead of a half-filled prescription.
* **Allergy checks.** A stated penicillin, sulfa, NSAID, cephalosporin, macrolide, fluoroquinolone or opioid allergy
  is checked against every drug in the draft, including drug-class cross-reactions.

## Measured results

Held-out set: 24 dictations, 29 drugs, 5 allergy conflicts, model `openai/gpt-oss-120b`.

| Metric | Result |
|---|---|
| Prescriptions fully correct (every drug, dose, frequency, duration and warning) | 21/24 (87.5%) |
| Dose accuracy | 100% |
| Frequency accuracy | 96.4% |
| Duration accuracy | 91.7% |
| Medicine F1 | 100 |
| Allergy conflicts caught | 4/5, 0 false alarms |
| Latency per dictation, p50 / p95 (LLM + RxNorm) | 4.6 s / 9.5 s |

Of the 3 held-out misses, 2 are the scorer being strict ("for a week" vs "7 days", "every 24 hours" vs "once
daily"). The real miss was the brand name Amoxil with a penicillin allergy; brand names were added to the allergy
table after this run, so that fix is not reflected in the numbers above.

`qwen/qwen3.8-27b` scored the same 21/24 on the held-out set with p50 3.5 s but p95 13.0 s, so the default stays
`gpt-oss-120b`. On the 36 development cases used for tuning, both models got 36/36;
those numbers are optimistic because the prompt was tuned on them. Results before tuning are kept in
`eval/results/pre-tuning/`.

### Speech to text

The 24 held-out dictations spoken by 6 text-to-speech voices (US, UK, two Indian, Australian and South African
English), each clean and with background noise at 10 dB SNR: 288 recordings, 348 drug mentions (`eval/asr`).

| Metric | Whisper alone | With drug-name correction |
|---|---|---|
| Word error rate | 9.7% | 8.9% |
| Drug names transcribed correctly | 67.2% | 77.3% |
| Drug names correct, clean audio | 70.1% | 83.3% |
| Drug names correct, 10 dB noise | 64.4% | 71.3% |
| Whisper time per recording, p50 | 0.26 s | 0.26 s |

The corrector changed 40 recordings: 40 improved, 0 made worse, and it never produced a drug name that was not in
the dictation. Testing on this set found two unsafe matches ("and said" to the brand Ansaid, "Caction" to the brand
Capaction), so common words can no longer join into a drug name and brand names need a closer match. Synthetic
voices are clearer than real doctors; `eval/asr/README.md` explains how to add real recordings.

All cases are synthetic and small, so these numbers show the pipeline works and what each change did; they are not
a clinical accuracy claim.

## Evaluation

`eval/` scores extraction against hand-labeled synthetic dictations (no real patient data):

* `cases.py`: 36 development cases, used while improving the prompt.
* `cases_test.py`: 24 held-out cases, written before any tuning and never used to tune.
* Cases cover brand names (Augmentin, Tylenol), abbreviations (BID, TDS, PRN), a doctor correcting themselves,
  stopped drugs, multi-drug prescriptions, units (mcg, units, mEq), noisy speech-recognition text, non-medical
  text, and allergy conflicts.

```bash
cd eval
python run_eval.py new openai/gpt-oss-120b --split test     # current pipeline
python run_eval.py baseline openai/gpt-oss-120b --split test  # the original prompt and parsing code
python run_eval.py new qwen/qwen3.8-27b --split test
```

Metrics: medicine precision, recall and F1; dose, frequency and duration accuracy on matched drugs; allergy-warning
recall and false alarms; the share of cases where everything is right; and latency (p50, p95) including RxNorm.

## Running locally

```bash
echo "GROQ_API_KEY=your_free_key" > .env      # https://console.groq.com
docker compose up --build                       # app on http://localhost:5173
python database/generate_data.py                # optional: 10,000 synthetic prescriptions
```

Optional Airflow and Superset containers: `docker compose --profile analytics up`.

## Tests

| Part | Command | Tests |
|---|---|---|
| NLP service | `cd backend/nlp-service && pytest` | 46 unit tests, Groq and RxNorm mocked; `tests/test_live.py` runs 4 more against the real APIs when `GROQ_API_KEY` is set |
| API gateway | `cd backend/api-gateway && npm test` | 20 tests: auth, patient data isolation, AI routing, confirmed saves, CORS |
| Prescription service | `cd backend/prescription-service && mvn test` | 4 JUnit tests: PDF output and validation |
| Whole system | `scripts/smoke-test.sh <api-url> <doctor-code> [audio.wav]` | 17 end-to-end checks through the public API |
| Browser | `scripts/browser-test.js` | headless Chrome with a WAV file as the microphone: record, transcribe, draft, confirm, save |

GitHub Actions runs the unit tests, the frontend lint and build, and loads the schema, seeds 10,000 rows and runs
the analytics SQL on a real PostgreSQL on every push.

## Security

* JWT (12 h) with role-based access: doctors can work with any patient in the clinic; a patient can only read
  their own prescriptions, vitals and messages, and can't call the AI or doctor routes.
* bcrypt password hashing, rate limits on login and AI routes, one error message for wrong email or password.
* Changing a password requires the current password.
* Names on a prescription come from the login token and the database, never from the request body.
* Every create, message and PDF download is written to an `audit_log` table.

## Data and analytics

`database/generate_data.py` seeds 10 doctors, 500 patients and 10,000 prescriptions across 50 conditions with
seasonal patterns. `database/queries.sql` has the analytics queries (CTEs and window functions such as a rolling
3-month total and top medicine per condition), and the doctor dashboard charts them with Recharts.

## Tech

React, Vite, Recharts · Node.js, Express · Python, FastAPI, Pydantic · Java 17, Spring Boot, JPA, iText ·
PostgreSQL · Groq (Whisper, gpt-oss-120b) · NIH RxNorm API · Docker · GitHub Actions · Render, Neon

## Author

**Sajitha Mathi**, MS Computer Engineering, NYU
