"""Score extraction on the labeled cases in cases.py, against the real Groq and RxNorm APIs.

    python run_eval.py new openai/gpt-oss-120b
    python run_eval.py new qwen/qwen3.8-27b
    python run_eval.py baseline openai/gpt-oss-120b    # the original prompt and parsing code, same model
    add --split test to score the held-out cases in cases_test.py (default: dev, cases.py)

Writes results/<variant>__<model>.json with per-case output and the summary metrics.
"""
import json
import os
import re
import statistics
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
NLP = os.path.join(HERE, "..", "backend", "nlp-service")
sys.path.insert(0, NLP)
sys.path.insert(0, HERE)
from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.join(NLP, ".env"))
from cases import CASES as DEV  # noqa: E402
from cases_test import TEST_CASES  # noqa: E402

UNIT = [(r"milligrams?", "mg"), (r"micrograms?|mcg|µg", "mcg"), (r"grams?\b", "g"), (r"percent", "%"), (r"\s+", "")]
FREQ = {
    "twice daily": ["bid", "b.i.d", "twice a day", "twice daily", "two times a day", "2 times daily", "every 12 hours", "twice per day"],
    "three times daily": ["tds", "tid", "t.i.d", "three times a day", "three times daily", "3 times daily", "thrice daily", "every 8 hours"],
    "four times daily": ["qid", "four times a day", "four times daily", "4 times daily"],
    "at night": ["at night", "at bedtime", "nightly", "qhs", "once daily at night", "every night", "once daily at bedtime", "before bed"],
    "once daily": ["od", "once a day", "once daily", "daily", "every day", "every morning", "once daily in the morning", "each morning", "qd", "once per day"],
    "as needed": ["as needed", "prn", "when needed", "as required", "at onset"],
}
NUMWORDS = {"one": "1", "two": "2", "three": "3", "four": "4", "five": "5", "six": "6", "seven": "7", "ten": "10", "fourteen": "14"}


def norm_dose(s):
    s = (s or "").lower()
    for pat, rep in UNIT:
        s = re.sub(pat, rep, s)
    s = s.replace("1000mg", "1g") if s == "1000mg" else s
    return {"1g": "1000mg"}.get(s, s)


def _words_to_digits(s):
    for k, v in NUMWORDS.items():
        s = re.sub(rf"\b{k}\b", v, s)
    return s


def norm_freq(s):
    s = _words_to_digits(re.sub(r"[^a-z0-9 ]", "", (s or "").lower()).strip())
    if not s:
        return ""
    for canon, alts in FREQ.items():
        alts = [_words_to_digits(re.sub(r"[^a-z0-9 ]", "", a)) for a in alts]
        if any(s == a or s.startswith(a) for a in alts):
            return canon
    m = re.search(r"every (\d+) hours?", s)
    if m:
        return f"every {m.group(1)} hours"
    for canon, alts in FREQ.items():
        alts = [_words_to_digits(re.sub(r"[^a-z0-9 ]", "", a)) for a in alts if len(a) > 3]
        if any(a in s for a in alts):
            return canon
    return s


def norm_dur(s):
    s = (s or "").lower()
    for k, v in NUMWORDS.items():
        s = re.sub(rf"\b{k}\b", v, s)
    m = re.search(r"(\d+)\s*(day|week|month)", s)
    if not m:
        return s.strip()
    n, unit = int(m.group(1)), m.group(2)
    return f"{n * 7} day" if unit == "week" else f"{n} {unit}"


def freq_ok(pred, gold):
    p, g = norm_freq(pred), norm_freq(gold)
    if p == g:
        return True
    # "every 8 hours" and "three times daily" are the same schedule
    eq = {("every 8 hours", "three times daily"), ("every 12 hours", "twice daily"), ("every 6 hours", "four times daily")}
    return (p, g) in eq or (g, p) in eq


def run_new(text):
    import main
    r = main.extract(main.TextInput(text=text))
    meds = [{"cands": [x["standard_name"].lower(), x["name"].lower()], "dose": x["dose"], "frequency": x["frequency"], "duration": x["duration"]} for x in r["medicines"]]
    return meds, r["warnings"], r.get("model_attempts", 1)


def run_baseline(text):
    import baseline_main as b
    r = b.extract(b.TextInput(text=text))
    if r.get("error"):
        raise RuntimeError(r["error"])
    names = [n.strip().lower() for n in r["medicine"].split(",") if n.strip()]
    # The original code returns one frequency and duration for the whole prescription and has no dose field.
    # When the model left the dose inside the drug name ("amoxicillin 500 mg"), give it credit for that dose.
    dose_re = re.compile(r"(\d+(?:\.\d+)?\s*(?:mg|mcg|g|ml|units?|meq|%))", re.I)
    meds = []
    for n in names:
        found = dose_re.search(n)
        meds.append({"cands": [n], "dose": found.group(1) if found else "", "frequency": r["frequency"], "duration": r["duration"]})
    return meds, [], 1


def match(pred, gold):
    used, pairs = set(), []
    for gi, g in enumerate(gold):
        for pi, p in enumerate(pred):
            if pi in used:
                continue
            if any(n in c or c in n for n in g["names"] for c in p["cands"] if c):
                used.add(pi)
                pairs.append((g, p))
                break
    return pairs


def with_retry(fn, text):
    for wait in (0, 20, 40, 60):
        if wait:
            time.sleep(wait)
        try:
            return fn(text)
        except Exception as e:  # rate limits and transient errors
            msg = str(e)
            if any(k in msg.lower() for k in ("429", "rate", "timeout", "timed out", "connection", "502", "503")):
                continue
            raise
    raise RuntimeError("gave up after rate-limit retries")


def main_eval(variant, model, split="dev"):
    CASES = TEST_CASES if split == "test" else DEV
    if variant == "new":
        import main
        main.EXTRACT_MODEL = model
        fn = run_new
    else:
        os.environ["BASELINE_MODEL"] = model
        fn = run_baseline
    rows, lat = [], []
    tp = fp = fn_ = 0
    dose_hit = dose_n = freq_hit = freq_n = dur_hit = dur_n = 0
    warn_tp = warn_fp = warn_fn = 0
    exact = errors = retries = 0
    for c in CASES:
        t = time.perf_counter()
        try:
            pred, warnings, attempts = with_retry(fn, c["text"])
        except Exception as e:
            errors += 1
            rows.append({"id": c["id"], "error": str(e)[:200]})
            fn_ += len(c["meds"])
            warn_fn += c["conflict"]
            continue
        lat.append((time.perf_counter() - t) * 1000)
        retries += attempts > 1
        pairs = match(pred, c["meds"])
        tp += len(pairs)
        fp += len(pred) - len(pairs)
        fn_ += len(c["meds"]) - len(pairs)
        case_ok = len(pairs) == len(c["meds"]) == len(pred)
        for g, p in pairs:
            if g["dose"]:
                dose_n += 1
                ok = norm_dose(p["dose"]) == norm_dose(g["dose"])
                dose_hit += ok
                case_ok &= ok
            if g["frequency"]:
                freq_n += 1
                ok = freq_ok(p["frequency"], g["frequency"])
                freq_hit += ok
                case_ok &= ok
            if g["duration"]:
                dur_n += 1
                ok = norm_dur(p["duration"]) == norm_dur(g["duration"])
                dur_hit += ok
                case_ok &= ok
        flagged = bool(warnings)
        warn_tp += flagged and c["conflict"]
        warn_fp += flagged and not c["conflict"]
        warn_fn += (not flagged) and c["conflict"]
        case_ok &= flagged == c["conflict"]
        exact += case_ok
        rows.append({"id": c["id"], "ok": bool(case_ok), "pred": pred, "warnings": warnings, "ms": round(lat[-1])})
        time.sleep(2)  # stay inside the free-tier request rate

    def pct(a, b):
        return round(100 * a / b, 1) if b else None

    p = tp / (tp + fp) if tp + fp else 0
    r = tp / (tp + fn_) if tp + fn_ else 0
    lat_sorted = sorted(lat)
    summary = {
        "variant": variant, "model": model, "split": split, "cases": len(CASES), "errors": errors,
        "medicine_precision": pct(tp, tp + fp), "medicine_recall": pct(tp, tp + fn_),
        "medicine_f1": round(100 * 2 * p * r / (p + r), 1) if p + r else 0,
        "dose_accuracy": pct(dose_hit, dose_n), "frequency_accuracy": pct(freq_hit, freq_n),
        "duration_accuracy": pct(dur_hit, dur_n),
        "allergy_warning_recall": pct(warn_tp, warn_tp + warn_fn),
        "allergy_false_alarms": warn_fp,
        "fully_correct_cases": f"{exact}/{len(CASES)}", "fully_correct_pct": pct(exact, len(CASES)),
        "schema_retries": retries,
        "latency_p50_ms": round(statistics.median(lat)) if lat else None,
        "latency_p95_ms": round(lat_sorted[max(0, int(0.95 * len(lat_sorted)) - 1)]) if lat else None,
    }
    os.makedirs(os.path.join(HERE, "results"), exist_ok=True)
    out = os.path.join(HERE, "results", f"{split}__{variant}__{model.replace('/', '_')}.json")
    json.dump({"summary": summary, "cases": rows}, open(out, "w"), indent=1)
    print(json.dumps(summary, indent=1))


if __name__ == "__main__":
    split = sys.argv[sys.argv.index("--split") + 1] if "--split" in sys.argv else "dev"
    main_eval(sys.argv[1], sys.argv[2], split)
