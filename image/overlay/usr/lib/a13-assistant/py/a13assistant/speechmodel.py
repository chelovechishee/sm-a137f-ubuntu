# SPDX-License-Identifier: GPL-2.0-or-later
"""Where the speech model is, without GStreamer (Settings' helper reads it).

No speech model comes with the phone: the person adds one in Settings →
Extras → Speech recognition (a13-assistant-settings speech-add copies it
to user_speech_dir()/model.bin after a13-asr loaded it, and writes the
engine that loaded it next to it). A model put in the system's place by
hand (config parakeet_model, whisper_model) is used when the person has
none, asr_engine's first.
"""
import os

ENGINES = ("parakeet", "whisper")


def user_speech_dir():
    """the person's speech model: model.bin, its engine in engine, the name
    of the file it was added from in name"""
    base = os.environ.get("XDG_DATA_HOME") or os.path.join(os.path.expanduser("~"), ".local", "share")
    return os.path.join(base, "a13-assistant", "speech")


def user_speech():
    """(engine, path) of the person's own speech model, or (None, None)"""
    d = user_speech_dir()
    path = os.path.join(d, "model.bin")
    try:
        with open(os.path.join(d, "engine")) as f:
            eng = f.read().strip()
    except OSError:
        return None, None
    return (eng, path) if eng in ENGINES and os.path.isfile(path) else (None, None)


def origin(cfg):
    """what the journal and the request log say of the model: "own" (the
    person's), "system" (one in the system's place) or "none"; never an
    engine's or a model's name"""
    if user_speech()[1]:
        return "own"
    return "system" if speech_model(cfg)[1] else "none"


def speech_model(cfg):
    """(engine, path) of the speech model to use, or (None, None): the
    person's own, else one in the system's place (asr_engine's first)"""
    eng, path = user_speech()
    if path:
        return eng, path
    first = cfg.asr_engine if cfg.asr_engine in ENGINES else "parakeet"
    for eng in (first,) + tuple(e for e in ENGINES if e != first):
        path = cfg.parakeet_model if eng == "parakeet" else cfg.whisper_model
        if path and os.path.isfile(path):
            return eng, path
    return None, None
