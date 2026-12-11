# Speech-to-text benchmark

`run_asr.py` speaks each held-out dictation (`eval/cases_test.py`) with six macOS text-to-speech voices
(US, UK, two Indian, Australian, South African English), once clean and once with pink noise at 10 dB SNR,
and sends every recording through the same Whisper call and transcript cleaning as the NLP service.

It reports word error rate (WER), the share of drug names transcribed correctly, and latency, overall and per
accent and noise level, both without and with the drug-name corrector. Every correction is listed with whether
it helped or hurt that recording, so a bad correction cannot hide in an average.

```bash
python eval/asr/run_asr.py               # macOS only (uses `say`); about 20 minutes on Groq's free tier
python eval/asr/run_asr.py --score-only  # rescore the saved transcripts
```

Results: `results/summary.json`; transcripts: `results/transcripts.json`. Audio is regenerated, not committed.

## Limits

Text-to-speech voices are clearer and more regular than real doctors, so real-world error rates will be higher.

## Adding real voices

Record yourself or volunteers reading the dictations in `eval/cases_test.py` (a phone voice memo is fine),
convert each to WAV, and save it as `audio/<case id>__<speaker>__real.wav`, for example
`audio/t-iron__sajitha__real.wav`. Running `run_asr.py` again transcribes only the new files and reports them
under `noise=real`. Only record people who agree to it, and use the synthetic dictations, never real patient
information.
