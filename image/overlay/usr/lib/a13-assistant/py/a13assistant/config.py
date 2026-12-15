# SPDX-License-Identifier: GPL-2.0-or-later
"""Paths and settings. Every setting is one line here, and can be changed
without touching the code ("key = value", one per line, # comments), e.g.

    load_on = first_input
    keep_server_after_close_s = 60

Read in this order, a later file winning:
  /etc/a13-assistant.conf            the image's file (the owner's settings)
  /etc/a13-assistant.conf.d/*.conf   drop-ins (a build profile, a package)
  ~/.config/a13-assistant/assistant.conf  the person's, written by Settings
                                     (a13-assistant-settings set/unset)
  $A13_ASSISTANT_CONF                a development override
Without the person's file the assistant behaves exactly as before.
"""
import glob
import os
import tempfile

LIB = os.environ.get("A13_ASSISTANT_LIB", "/usr/lib/a13-assistant")
SHARE = os.environ.get("A13_ASSISTANT_SHARE", "/usr/share/a13-assistant")

DEFAULTS = {
    # --- where it thinks (Settings -> Assistant) ----------------------------
    # "local": llama-server on the phone; "online": an OpenAI-compatible
    # service (api_url, api_model; the key is in the GNOME keyring, never in a
    # file: api.py). Online needs the privacy notice confirmed for the host
    # (privacy_ack = the host name, written by Settings).
    "mode": "local",
    "api_url": "",
    "api_model": "",
    "privacy_ack": "",
    # an online request: connect within this long, the whole answer within
    # that long; past either (or no network, 5xx, 429) the phone's own model
    # answers when one is installed ("offline answer")
    "api_connect_s": 8.0,
    "api_total_s": 30.0,
    "online_fallback": True,
    # "llamacpp" when the service is a llama.cpp server (found by Settings'
    # Test or Fetch list: /models says owned_by llamacpp): requests then carry
    # cache_prompt; other services get only standard fields
    "api_kind": "",
    # the prompt format: "auto" = format 7 (facts prefix, flat JSON, the
    # saved slot state) for the model at the shipped path, which only the
    # fine-tuned model of the owner's phone uses; any other GGUF gets the
    # generic chat format (kb/instructions-<lang>.txt + the facts, JSON
    # reply). "ft" / "generic" force one.
    "prompt_format": "auto",
    # --- when the model is in memory ---------------------------------------
    # "open": start loading when the window opens (the user's decision of
    # 2026-11-27: opening the assistant is deliberate); "first_input": on the
    # first typed character or the mic press
    "load_on": "open",
    # unload after this long without a request (the window stays open)
    "idle_unload_s": 300,
    # 0: the server stops with the window; N: it stays N s after close, and a
    # reopen within that time finds it loaded
    # (300: without the weight repack the idle server holds ~140 MB of its
    # own; the weights are the mapped model file, page cache)
    "keep_server_after_close_s": 300,
    # --- llama-server ------------------------------------------------------
    "server": os.path.join(LIB, "llama-server"),
    "model": os.path.join(SHARE, "model.gguf"),
    "memory_max": "1700M",
    # the CPU weight repack (llama.cpp's default; off: --no-repack, see llm.py)
    "repack": False,
    "threads": 6,          # generation (cpus 2-7 on the phone bench: 5.0 t/s)
    "threads_batch": 8,    # prompt processing (all eight: 17.7 t/s)
    "ctx": 1024,
    "load_expected_s": 4.0,  # for the loading line's progress only (warm 2.7-2.9 s)
    # facts prefill speed, for the loading line while the facts state is
    # built after an update (phone, -tb 8, --no-repack: 12.3 t/s)
    "prefill_tps": 12.0,
    # --- the request -------------------------------------------------------
    # format 7: the facts of kb/facts-ru.md go in front of every query; their
    # prefilled state is saved in ~/.cache/a13-assistant/state/ and restored
    # (facts_state.py). -c must hold facts (~620 tokens) + query + reply.
    "max_tokens": 160,
    # --- voice -------------------------------------------------------------
    # the engine of a speech model in the system's place (parakeet_model,
    # whisper_model): which one first. The person's own model, added in
    # Settings, has its engine with it (asr.speech_model).
    "asr_engine": "parakeet",
    # "resident": the a13-asr helper keeps the model loaded while the window
    # is open; "once": one process per utterance (slower, the old way)
    "asr_mode": "resident",
    # start the helper at the first mic press ("mic": it loads while the
    # person speaks) or when the window opens ("open")
    "asr_preload": "mic",
    "asr_idle_unload_s": 120,
    "asr_threads": 8,         # phone bench 11-27: 8 thr 0.91 s, 6 thr 1.10, 4 thr 1.46 per 3.5 s phrase
    "asr_cpus": "",           # e.g. 4-7; empty: no pinning
    # whisper only: "auto" cuts the encoder's 30 s window to the utterance
    # (a looping decode is redone with the full window); "full" never cuts
    "asr_audio_ctx": "auto",
    # decode early when the person pauses this long after speech (0: off)
    "asr_early_s": 0.6,
    "asr_trim": True,         # cut leading and trailing silence before decoding
    "asr_helper": os.path.join(LIB, "a13-asr"),
    "whisper": os.path.join(LIB, "whisper-cli"),
    "whisper_model": os.path.join(SHARE, "ggml-whisper.bin"),
    "parakeet_model": os.path.join(SHARE, "ggml-parakeet.bin"),
    "mic_silence_s": 1.5,
    "mic_cap_s": 15.0,
    "mic_dead_s": 3.0,        # no audio at all from the mic this long: stop
    "mic_hold_ms": 400,       # a press longer than this is push-to-talk
    # speech: an RMS (S16) above mic_noise_factor x the noise floor and at
    # least mic_level_threshold (an adaptive gate; it was a fixed 600, which
    # missed quiet voices)
    "mic_level_threshold": 150,
    "mic_noise_factor": 3.0,
    # --- voice typing (dictation.py: the keyboard's microphone key) --------
    # one utterance at most this long; it ends after this much silence after
    # speech; nothing heard this long after the tap: "no speech"
    "dictation_cap_s": 30.0,
    "dictation_silence_s": 1.5,
    "dictation_wait_s": 6.0,
    # the service (and the model with it) leaves memory this long after the
    # last utterance; the next tap starts it again (D-Bus activation)
    "dictation_idle_exit_s": 60,
    # the language the recogniser is told, when its engine takes one (the
    # encoder-decoder engine does; the transducer engine finds it itself):
    # "layout": the keyboard's current layout's (ru -> ru, us -> en; a
    # layout not in dictation.LAYOUT_LANG: auto), "auto": the engine
    # detects it, or a code such as "ru"
    "dictation_language": "layout",
    # --- the request log (reqlog.py): one JSON line per request in
    # ~/.local/state/a13-assistant/requests.jsonl, 0600, last 1000; never sent
    "request_log": "on",
    # --- layout ------------------------------------------------------------
    # the on-screen keyboard. "slide": GNOME moves the focused window up by
    # the keyboard's height when the text cursor would be under it; the app
    # then puts that much empty space above its top row, so the top row, the
    # newest bubble, a card and the input row are all on screen ("resized").
    # "inset": the window is not moved (a shell that resizes it); the app
    # leaves the keyboard's overlap free under the input row. The shell can
    # give the exact overlap over D-Bus (SetKeyboardInset), which wins.
    # Heights: GNOME 50.1 headless at 540x1204 with the a13-phone keyboard:
    # 361 portrait, 233-270 landscape. A larger value leaves a gap at the
    # top, a smaller one hides part of the top row; the bottom is right
    # either way.
    "osk_mode": "slide",
    "osk_portrait_pt": 361,
    "osk_landscape_pt": 270,
    "bottom_strut_pt": 24,
    "card_guard_ms": 600,
}


def _parse(path):
    out = {}
    try:
        f = open(path, encoding="utf-8")
    except OSError:
        return out
    with f:
        for line in f:
            line = line.split("#", 1)[0].strip()
            if "=" not in line:
                continue
            k, v = (x.strip() for x in line.split("=", 1))
            if k not in DEFAULTS:
                continue
            d = DEFAULTS[k]
            try:
                if isinstance(d, bool):
                    out[k] = v.lower() in ("1", "on", "yes", "true")
                else:
                    out[k] = type(d)(v) if not isinstance(d, str) else v
            except ValueError:
                pass
    return out


class Config(dict):
    def __getattr__(self, k):
        try:
            return self[k]
        except KeyError:
            raise AttributeError(k)


ETC = os.environ.get("A13_ASSISTANT_ETC", "/etc/a13-assistant.conf")


def user_dir():
    base = os.environ.get("XDG_CONFIG_HOME") or os.path.join(os.path.expanduser("~"), ".config")
    return os.path.join(base, "a13-assistant")


def user_conf():
    return os.path.join(user_dir(), "assistant.conf")


def files():
    out = [ETC] + sorted(glob.glob(ETC + ".d/*.conf")) + [user_conf()]
    extra = os.environ.get("A13_ASSISTANT_CONF")
    if extra:
        out.append(extra)
    return out


def load():
    c = Config(DEFAULTS)
    for f in files():
        c.update(_parse(f))
    return c


def write_user(key, value=None):
    """set (value given) or remove (None) one key in the person's file,
    keeping its other lines; written whole and renamed"""
    if key not in DEFAULTS:
        raise KeyError(key)
    if value is not None:
        value = str(value)
        if "\n" in value or "#" in value:
            raise ValueError(value)
    p = user_conf()
    try:
        lines = open(p, encoding="utf-8").read().splitlines()
    except OSError:
        lines = ["# a13-assistant: the settings made in Settings -> Assistant",
                 "# (they win over /etc/a13-assistant.conf; delete a line to go back)"]
    out, done = [], False
    for line in lines:
        k = line.split("#", 1)[0].split("=", 1)[0].strip()
        if k == key and "=" in line:
            if value is not None and not done:
                out.append("%s = %s" % (key, value))
                done = True
            continue
        out.append(line)
    if value is not None and not done:
        out.append("%s = %s" % (key, value))
    os.makedirs(os.path.dirname(p), mode=0o700, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(p), prefix=".assistant.conf.")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write("\n".join(out) + "\n")
    os.replace(tmp, p)


def lang():
    """the session's language for the facts and instructions: "ru" or "en"
    (any other language gets English)"""
    for k in ("LANGUAGE", "LC_ALL", "LC_MESSAGES", "LANG"):
        v = os.environ.get(k)
        if v:
            v = v.split(":", 1)[0]
            if v in ("C", "POSIX") or v.startswith("C."):
                return "en"
            return "ru" if v.startswith("ru") else "en"
    return "en"


def shipped_model():
    return DEFAULTS["model"]


def prompt_format(c):
    """"ft" (format 7) or "generic" for the configured model"""
    f = str(c.get("prompt_format", "auto"))
    if f in ("ft", "generic"):
        return f
    try:
        same = os.path.realpath(c.model) == os.path.realpath(shipped_model())
    except OSError:
        same = False
    return "ft" if same else "generic"


def local_model_present(c):
    return os.path.isfile(c.model)


def runtime_dir():
    d = os.path.join(os.environ.get("XDG_RUNTIME_DIR") or "/tmp", "a13-assistant")
    os.makedirs(d, mode=0o700, exist_ok=True)
    os.chmod(d, 0o700)
    return d
