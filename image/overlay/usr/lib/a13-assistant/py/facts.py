#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""The facts prompt (format 7): kb/facts-ru.md -> the fixed prompt prefix.

Format 7 = format 5 (prompt.py: raw minimal template, flat compact JSON reply,
stop at the first "}") with the facts block as the first turn:

    <|im_start|>{facts}<|im_end|><|im_start|>{query}<|im_end|>
    '------------- prefix (cached) -----------''-- request --'

The prefix ends with the second <|im_start|>, a special token, so the
tokenization of prefix + query is always the prefix's tokens followed by the
query's: the prefilled state of the prefix (statecache.py) can be reused for
any query. The model (round 7) was trained on facts files with edited lines,
so it answers from the lines it is given, not from what it learned.

  facts.py [--facts kb/facts-ru.md] --check [--tokenizer HF_DIR]
  facts.py --print        the facts block as the model sees it
  facts.py --prefix       the whole prefix (with the template tokens)
  facts.py --hash         the prefix's sha256 (part of the state-cache key)

Rules of the file (also in its header): "#" lines and empty lines are not
sent; one fact per line, "Тема: текст."; no " { } \\ characters (the reply
grammar forbids them, and the model copies lines into its answers).
"""
import argparse
import hashlib
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import prompt  # noqa: E402

KB_DIR = os.environ.get("A13_ASSISTANT_KB") or os.path.join(HERE, "..", "kb")
# the eval's and the fine-tune's file (the owner's phone, format 7)
DEFAULT = os.path.join(KB_DIR, "facts-ru.md")


def user_path(lang):
    """the person's edited copy (Settings -> Assistant -> Facts); deleting it
    restores the shipped file"""
    base = os.environ.get("XDG_CONFIG_HOME") or os.path.join(os.path.expanduser("~"), ".config")
    return os.path.join(base, "a13-assistant", "facts-%s.md" % lang)


def shipped_path(lang):
    p = os.path.join(KB_DIR, "facts-%s.md" % lang)
    return p if os.path.exists(p) else DEFAULT


def current_path(lang):
    """the file the assistant reads for this language: the person's copy if
    there is one, else the shipped one"""
    u = user_path(lang)
    return u if os.path.exists(u) else shipped_path(lang)
FORBIDDEN = '"{}\\'
# the prefix should stay small: it is prefilled once per change (~15 t/s on
# the phone) and every generated token attends to it
TOKEN_WARN = 650


def parse(text):
    """file text -> list of fact lines"""
    out = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        out.append(" ".join(line.split()))
    return out


def load(path=None):
    with open(path or DEFAULT, encoding="utf-8") as f:
        return parse(f.read())


def block(lines):
    """the facts as the model reads them"""
    return "\n".join(lines)


def prefix(lines):
    """the cached part: everything before the query"""
    return prompt.chunk_prefix(block(lines))


def request(query, lines):
    """the whole prompt of one request"""
    return prompt.raw_prompt(query, block(lines))


def prefix_hash(lines):
    return hashlib.sha256(prefix(lines).encode("utf-8")).hexdigest()


def problems(lines):
    """-> list of human-readable problems (empty if the file is fine)"""
    out = []
    seen = {}
    for i, line in enumerate(lines, 1):
        bad = sorted(set(c for c in line if c in FORBIDDEN))
        if bad:
            out.append("line %d: forbidden characters %s: %s" % (i, " ".join(bad), line))
        if ":" not in line:
            out.append("line %d: no «Тема:» label: %s" % (i, line))
        label = line.split(":", 1)[0].strip().lower()
        if label in seen:
            out.append("line %d: the label «%s» repeats line %d" % (i, label, seen[label]))
        seen.setdefault(label, i)
        if len(line) > 160:
            out.append("line %d: long (%d chars); the answer copies the line, keep it under ~120" % (i, len(line)))
    if prompt.EOT in block(lines) or prompt.BOS in block(lines):
        out.append("template tokens inside the facts")
    return out


def count_tokens(text, tokenizer=None):
    """exact with an HF tokenizer directory, else an estimate (3.2 chars/token
    for this Russian text with a 2B model's vocabulary)"""
    if tokenizer:
        from transformers import AutoTokenizer  # only on the PC
        tok = AutoTokenizer.from_pretrained(tokenizer)
        return len(tok(text, add_special_tokens=False)["input_ids"]), "exact"
    return int(round(len(text) / 3.2)), "estimate"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--facts", default=DEFAULT)
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--print", action="store_true")
    ap.add_argument("--prefix", action="store_true")
    ap.add_argument("--hash", action="store_true")
    ap.add_argument("--tokenizer", help="HF tokenizer dir for an exact token count")
    a = ap.parse_args()
    lines = load(a.facts)
    if a.print:
        print(block(lines))
    if a.prefix:
        print(prefix(lines))
    if a.hash:
        print(prefix_hash(lines))
    if a.check:
        n, how = count_tokens(prefix(lines), a.tokenizer)
        probs = problems(lines)
        for p in probs:
            print("PROBLEM", p)
        if n > TOKEN_WARN:
            print("WARNING prefix %d tokens > %d: every change costs ~%d s of prefill on the phone"
                  % (n, TOKEN_WARN, n // 15))
        print("%d lines, %d chars, prefix %d tokens (%s), ~%d s prefill on the phone once per change"
              % (len(lines), len(block(lines)), n, how, round(n / 15)))
        sys.exit(1 if probs else 0)


if __name__ == "__main__":
    main()
