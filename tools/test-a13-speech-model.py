#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""The speech model the person adds (a13-assistant-settings speech,
speech-add, speech-remove; a13assistant.speechmodel), on the PC.

A stand-in a13-asr loads files that begin with SPK as parakeet and WSP as
whisper, and refuses anything else, like the real one ("READY", or "ERR
cannot load model" and exit 1). Checks: nothing present; a language model
(GGUF) and an unloadable file refused and not kept; a whisper and a
parakeet file added with the engine that loaded them; the person's model
before a system one; remove; the system's place still found (a phone that
has a model in /usr/share/a13-assistant keeps voice input after the
upgrade).

    python3 -IB tools/test-a13-speech-model.py
"""
import json
import os
import subprocess
import sys
import tempfile

TOP = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
LIB = os.path.join(TOP, "image/overlay/usr/lib/a13-assistant")
HELPER = os.path.join(LIB, "a13-assistant-settings")

STUB = """#!/bin/sh
eng=$2 m=$4
case "$(head -c 3 "$m"):$eng" in SPK:parakeet|WSP:whisper) echo "READY 5"; exit 0 ;; esac
echo "ERR cannot load model"; exit 1
"""


def main():
    t = tempfile.mkdtemp(prefix="speech-", dir=os.environ.get("TMPDIR"))
    home, conf = os.path.join(t, "home"), os.path.join(t, "a.conf")
    os.makedirs(home)
    stub = os.path.join(t, "a13-asr")
    with open(stub, "w") as f:
        f.write(STUB)
    os.chmod(stub, 0o755)

    def model(name, head):
        p = os.path.join(t, name)
        with open(p, "wb") as f:
            f.write(head + b"\0" * 2_000_000)
        return p

    spk, wsp = model("speech-a.bin", b"SPK"), model("speech-b.bin", b"WSP")
    gguf, junk = model("llm.gguf", b"GGUF"), model("junk.bin", b"XYZ")

    def setconf(**kw):
        kw.setdefault("asr_helper", stub)
        kw.setdefault("parakeet_model", os.path.join(t, "none"))
        kw.setdefault("whisper_model", os.path.join(t, "none2"))
        with open(conf, "w") as f:
            f.writelines("%s = %s\n" % kv for kv in kw.items())

    env = dict(os.environ, HOME=home, A13_ASSISTANT_CONF=conf)
    env.pop("XDG_DATA_HOME", None)

    def run(*a):
        p = subprocess.run([sys.executable, "-IB", HELPER] + list(a), env=env,
                           stdout=subprocess.PIPE, text=True, timeout=60)
        return json.loads(p.stdout.strip().splitlines()[-1])

    own = os.path.join(home, ".local/share/a13-assistant/speech")
    setconf()
    r = run("speech")
    assert r["ok"] and not r["present"] and not r["own"], r
    r = run("speech-add", gguf)
    assert r == {"ok": False, "error": "not_speech", "detail": "gguf"}, r
    r = run("speech-add", junk)
    assert r["error"] == "not_speech" and r["detail"] == "load", r
    assert not os.path.exists(os.path.join(own, "model.bin")), "a refused file was kept"
    assert not os.path.exists(os.path.join(own, "model.bin.part")), "a .part was left"
    r = run("speech-add", os.path.join(t, "missing.bin"))
    assert r["error"] == "no_file", r
    r = run("speech-add", wsp)
    assert r["ok"] and r["engine"] == "whisper", r
    r = run("speech")
    assert r["present"] and r["own"] and r["engine"] == "whisper" and r["name"] == "speech-b.bin", r
    r = run("speech-add", spk)
    assert r["ok"] and r["engine"] == "parakeet", r
    # a system model as well: the person's own comes first
    setconf(whisper_model=wsp, asr_engine="whisper")
    r = run("speech")
    assert r["own"] and r["engine"] == "parakeet", r
    r = run("speech-remove")
    assert r["ok"], r
    assert sorted(os.listdir(own)) == [], os.listdir(own)
    r = run("speech")
    assert r["present"] and not r["own"] and r["engine"] == "whisper" and r["name"] == "", r
    # the system's place of an earlier install (parakeet_model): still found
    setconf(parakeet_model=spk)
    r = run("speech")
    assert r["present"] and not r["own"] and r["engine"] == "parakeet", r
    # no engine installed: said so, nothing copied
    setconf(asr_helper=os.path.join(t, "no-asr"))
    r = run("speech-add", spk)
    assert r["error"] == "no_engine", r

    # the lookup itself, as voice input does it (no GStreamer needed)
    sys.path.insert(0, os.path.join(LIB, "py"))
    os.environ["HOME"] = home
    os.environ.pop("XDG_DATA_HOME", None)
    from a13assistant import speechmodel

    class C:
        asr_engine = "parakeet"
        parakeet_model = os.path.join(t, "none")
        whisper_model = os.path.join(t, "none2")
    assert speechmodel.speech_model(C) == (None, None)
    C.whisper_model = wsp
    assert speechmodel.speech_model(C) == ("whisper", wsp)
    assert speechmodel.origin(C) == "system"

    # voice typing's language: the keyboard layout's, told only to an
    # engine that takes it; the journal names whose model, never the engine
    from a13assistant import asr, config, dictation
    cfg = config.Config(config.DEFAULTS)
    cfg.update(asr_helper=stub, whisper_model=wsp, parakeet_model=os.path.join(t, "none"),
               asr_engine="whisper")
    for src, want in ((("xkb", "us"), "en"), (("xkb", "ru"), "ru"), (("xkb", "ru+phonetic"), "ru"),
                      (("xkb", "gb(extd)"), "en"), (("xkb", "xx"), "auto"), (("ibus", "x"), "auto"),
                      (None, "auto")):
        got = dictation.language(cfg, src or ())
        assert got == want, (src, got)
    cfg["dictation_language"] = "auto"
    assert dictation.language(cfg, ("xkb", "ru")) == "auto"
    cfg["dictation_language"] = "en"
    assert dictation.language(cfg, ("xkb", "ru")) == "en"
    assert asr.takes_language(cfg)
    argv = asr._engine_argv(cfg, lang="en")
    assert argv[argv.index("-l") + 1] == "en", argv
    tr = asr.Transcriber(cfg)
    assert tr.lang == "ru"   # the assistant's, as before
    tr.set_language("en")
    assert tr.lang == "en"
    cfg["whisper_model"], cfg["parakeet_model"] = os.path.join(t, "none2"), spk
    assert not asr.takes_language(cfg)
    assert "-l" not in asr._engine_argv(cfg, lang="en")
    import contextlib
    import io
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        tr.cfg = cfg
        tr.proc = None
        tr.cfg["asr_mode"] = "resident"
        tr._start()
        tr.close()
    journal = err.getvalue()
    assert "asr helper start" in journal and "model=system" in journal, journal
    for name in speechmodel.ENGINES:
        assert name not in journal, journal
    subprocess.run(["rm", "-rf", t], check=True)
    print("ok")


if __name__ == "__main__":
    main()
