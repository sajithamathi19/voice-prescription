"""Build the two word lists the drug-name corrector uses (run once; outputs are committed).

  backend/nlp-service/drug_vocab.txt     single-word drug names from RxNorm (ingredients and brands)
  backend/nlp-service/english_guard.txt  ordinary English words that look like a drug name; never corrected

Inputs (free, no key):
  curl "https://rxnav.nlm.nih.gov/REST/allconcepts.json?tty=IN" -o in.json
  curl "https://rxnav.nlm.nih.gov/REST/allconcepts.json?tty=BN" -o bn.json
  /usr/share/dict/words (public-domain word list on macOS and most Linux systems)

  python scripts/build_drug_vocab.py in.json bn.json /usr/share/dict/words
"""
import json
import os
import re
import sys

from rapidfuzz import fuzz, process

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "backend", "nlp-service")
WORD = re.compile(r"^[a-z]{5,20}$")
MATCH_CUTOFF = 80  # must match the corrector's lowest threshold so every risky English word is guarded


def names(path):
    return [c["name"].lower() for c in json.load(open(path))["minConceptGroup"]["minConcept"]]


def main(in_path, bn_path, dict_path):
    english = {w.strip().lower() for w in open(dict_path) if w.strip()}
    vocab = set()
    for name in names(in_path):  # ingredients: single words, and the words of two-word names ("folic acid")
        parts = name.split()
        if len(parts) <= 2:
            vocab.update(p for p in parts if WORD.match(p))
    for name in names(bn_path):  # brands: single words that are not ordinary English ("Advil" yes, "Alert" no)
        if WORD.match(name) and name not in english:
            vocab.add(name)
    # Ingredient words that are ordinary English ("acid", "sodium", "water") need no correcting either
    vocab = {v for v in vocab if v not in english or len(v) >= 9}
    vocab = sorted(vocab)

    # English words of 5+ letters that look like some drug name: the corrector must leave these alone
    candidates = [w for w in english if WORD.match(w) and w not in vocab]
    guard = []
    for w in candidates:
        if process.extractOne(w, vocab, scorer=fuzz.ratio, score_cutoff=MATCH_CUTOFF):
            guard.append(w)
    for fname, words in (("drug_vocab.txt", vocab), ("english_guard.txt", sorted(guard))):
        with open(os.path.join(OUT_DIR, fname), "w") as f:
            f.write("\n".join(words) + "\n")
        print(fname, len(words))


if __name__ == "__main__":
    main(*sys.argv[1:4])
