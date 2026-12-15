# SPDX-License-Identifier: GPL-2.0-or-later
"""Voice input.

Recorder: 16 kHz mono from GStreamer (in process), the level for the ring,
and the end of the utterance: a tap (or the end of a hold), silence after
speech (mic_silence_s), the cap (mic_cap_s), Escape, the window closing, the
lock screen. If the microphone delivers nothing for mic_dead_s the recording
ends with reason "no-audio". Every start and stop goes to the journal with
its reason (no audio, no text).

Leading and trailing silence are cut off before decoding (asr_trim): the
decode cost grows with the audio's length.

Transcriber: the a13-asr helper (app/asr/a13-asr.cpp) holds the model while
the window is open (asr_mode = resident) and answers one WAV per line; it is
started at the first mic press (asr_preload = mic: it loads while the person
speaks) or when the window opens (open), and stops with the window or after
asr_idle_unload_s. While the person pauses (asr_early_s of silence after
speech) the audio so far is already sent to the helper; if no more speech
comes before the recording ends, that result is the answer and the person
does not wait for the decode at all. asr_mode = once runs one process per
utterance (the old way, the fallback switch).

Engines: parakeet (a TDT model in whisper.cpp's format, non-autoregressive)
or whisper (whisper.cpp; greedy, no timestamps, the language told:
Transcriber.lang, Russian for the assistant, the keyboard layout's for
dictation; encoder context cut to the utterance). The first finds the
language itself and takes no hint. The journal and the request log name
neither engine nor model: only whose model it is (speechmodel.origin).
No speech model comes with the phone: the
person adds one in Settings → Extras → Speech recognition
(a13-assistant-settings speech-add: checked by loading it in a13-asr, which
also tells its engine); speechmodel.speech_model() finds it, else a model put in the
system's place by hand (parakeet_model, whisper_model: asr_engine's first).

The WAVs live in $XDG_RUNTIME_DIR/a13-assistant (tmpfs, 0700) and are deleted
right after decoding; nothing is kept."""
import array
import math
import os
import subprocess
import threading
import time
import wave

import gi

gi.require_version("Gst", "1.0")
from gi.repository import GLib, Gst  # noqa: E402

from . import config, log  # noqa: E402
from .speechmodel import origin, speech_model  # noqa: E402,F401  (dictation, Settings)

RATE = 16000
LEAD_S = 0.25    # kept before the first voiced buffer
TAIL_S = 0.35    # kept after the last one
_seq = [0]


def _wav_path(tag):
    _seq[0] += 1
    return os.path.join(config.runtime_dir(), "ptt-%s-%d.wav" % (tag, _seq[0]))


def _write_wav(path, frames):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as f, wave.open(f, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(frames.tobytes())


def _unlink(path):
    try:
        os.unlink(path)
    except OSError:
        pass


class Utterance:
    """what the recorder hands over: a WAV path plus what it knows"""

    def __init__(self, path, audio_s, voice_end, reason):
        self.path, self.audio_s, self.voice_end, self.reason = path, audio_s, voice_end, reason


class Recorder:
    """start(on_level, on_end, on_pause=None); on_level(0..1) about 20 times a
    second; on_end(Utterance or None, reason) once; on_pause(Utterance) when
    the person pauses after speech (for an early decode). All callbacks on
    the GLib main loop."""

    def __init__(self, cfg):
        self.cfg = cfg
        self.pipe = None
        self.frames = array.array("h")
        self.heard = False
        self.voice_first = self.voice_last = -1   # sample offsets of voiced buffers
        self.last_voice = 0.0
        self.t0 = 0.0
        self.t_audio = 0.0
        self.on_level = self.on_end = self.on_pause = None
        self._timer = 0
        self._paused_at = -1
        self.auto_stop = True
        self.floor = None
        self.speaking = False
        self._lock = threading.Lock()

    def start(self, on_level, on_end, on_pause=None, auto_stop=True):
        Gst.init(None)
        self.on_level, self.on_end, self.on_pause, self.auto_stop = on_level, on_end, on_pause, auto_stop
        self.frames = array.array("h")
        self.heard = False
        self.voice_first = self.voice_last = -1
        self._paused_at = -1
        self.floor = None
        self.speaking = False
        self.t0 = self.last_voice = time.monotonic()
        self.t_audio = 0.0
        # A13_ASSISTANT_GST_SRC: a test source (app/check/asr_check.py)
        src = os.environ.get("A13_ASSISTANT_GST_SRC") or (
            "pipewiresrc" if Gst.ElementFactory.find("pipewiresrc") else "autoaudiosrc")
        log.info("listen start", src=src.split()[0])
        self.pipe = Gst.parse_launch(
            "%s ! audioconvert ! audioresample ! audio/x-raw,format=S16LE,rate=%d,channels=1 ! "
            "appsink name=sink emit-signals=true sync=false max-buffers=50 drop=false" % (src, RATE))
        sink = self.pipe.get_by_name("sink")
        sink.connect("new-sample", self._sample)
        bus = self.pipe.get_bus()
        bus.add_signal_watch()
        bus.connect("message::error", self._bus_error)
        self._timer = GLib.timeout_add(100, self._tick)
        if self.pipe.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            GLib.idle_add(self._finish, False, "pipeline-failed")

    def _bus_error(self, _bus, msg):
        err, _dbg = msg.parse_error()
        log.info("listen gst-error", domain=err.domain, code=err.code)
        GLib.idle_add(self._finish, False, "gst-error")

    def _sample(self, sink):
        s = sink.emit("pull-sample")
        if s is None:
            return Gst.FlowReturn.OK
        buf = s.get_buffer()
        ok, info = buf.map(Gst.MapFlags.READ)
        if not ok:
            return Gst.FlowReturn.OK
        a = array.array("h")
        a.frombytes(bytes(info.data))
        buf.unmap(info)
        if not a:
            return Gst.FlowReturn.OK
        rms = math.sqrt(sum(x * x for x in a[::4]) / max(1, len(a[::4])))
        with self._lock:
            if self.pipe is None:
                return Gst.FlowReturn.OK
            start = len(self.frames)
            self.frames.extend(a)
            self.t_audio = time.monotonic()
            if self._voiced(rms):
                self.heard = True
                self.last_voice = self.t_audio
                if self.voice_first < 0:
                    self.voice_first = start
                self.voice_last = len(self.frames)
        GLib.idle_add(self._level, min(1.0, rms / 6000.0))
        return Gst.FlowReturn.OK

    def _voiced(self, rms):
        """an adaptive energy gate: speech is mic_noise_factor times the
        noise floor (followed down fast, up slowly) and at least
        mic_level_threshold; once speaking, 0.6 of that keeps it voiced"""
        f = self.floor
        if f is None:
            f = rms
        elif rms < f:
            f = 0.7 * f + 0.3 * rms
        else:
            f = 0.997 * f + 0.003 * rms
        self.floor = f
        gate = max(float(self.cfg.mic_level_threshold), float(self.cfg.mic_noise_factor) * f)
        if self.speaking:
            gate *= 0.6
        self.speaking = rms >= gate
        return self.speaking

    def _level(self, v):
        if self.pipe is not None and self.on_level:
            self.on_level(v)
        return False

    def _tick(self):
        if self.pipe is None:
            self._timer = 0
            return False
        now = time.monotonic()
        if now - self.t0 >= self.cfg.mic_cap_s:
            self._timer = 0
            self._finish(True, "cap")
            return False
        if self.t_audio == 0.0 and now - self.t0 >= self.cfg.mic_dead_s:
            self._timer = 0
            self._finish(False, "no-audio")
            return False
        if self.heard:
            quiet = now - self.last_voice
            if self.auto_stop and quiet >= self.cfg.mic_silence_s:
                self._timer = 0
                self._finish(True, "silence")
                return False
            early = float(self.cfg.asr_early_s)
            if (early > 0 and quiet >= early and self.on_pause is not None
                    and self._paused_at != self.voice_last):
                self._paused_at = self.voice_last
                u = self._utterance("spec")
                if u is not None:
                    self.on_pause(u)
        return True

    def stop(self, reason="tap"):
        """a second tap or the end of a hold: keep what was said"""
        self._finish(True, reason)

    def cancel(self, reason="cancel"):
        self._finish(False, reason)

    def _trimmed(self):
        f = self.frames
        if not self.cfg.asr_trim or self.voice_first < 0:
            return f
        a = max(0, self.voice_first - int(LEAD_S * RATE))
        b = min(len(f), self.voice_last + int(TAIL_S * RATE))
        return f[a:b]

    def _utterance(self, tag):
        with self._lock:
            if not self.heard or len(self.frames) <= RATE // 4:
                return None
            frames = self._trimmed()
            voice_end = self.voice_last
        path = _wav_path(tag)
        _write_wav(path, frames)
        return Utterance(path, len(frames) / RATE, voice_end, tag)

    def _finish(self, keep, reason):
        if self.pipe is None:
            return False
        if self._timer:
            GLib.source_remove(self._timer)
            self._timer = 0
        with self._lock:
            pipe, self.pipe = self.pipe, None
        n = len(self.frames)
        # the pipeline goes in a thread: a stuck source must never keep the
        # button from stopping (the UI is already back to the mic)
        def teardown():
            try:
                pipe.set_state(Gst.State.NULL)
                pipe.get_bus().remove_signal_watch()
            except Exception:  # noqa: BLE001
                log.exc("recorder teardown")
        threading.Thread(target=teardown, daemon=True).start()
        u = None
        if keep and self.heard and n > RATE // 4:
            with self._lock:
                frames = self._trimmed()
                voice_end = self.voice_last
            path = _wav_path("final")
            _write_wav(path, frames)
            u = Utterance(path, len(frames) / RATE, voice_end, reason)
        log.info("listen stop", reason=reason, kept=bool(u), heard=self.heard,
                 audio_s="%.1f" % (n / RATE), speech_s="%.1f" % (u.audio_s if u else 0.0),
                 wall_s="%.1f" % (time.monotonic() - self.t0))
        self.frames = array.array("h")
        cb, self.on_end = self.on_end, None
        self.on_pause = None
        if cb:
            cb(u, reason)
        return False


# ------------------------------------------------------------- the decoder --
def model_ready(cfg):
    """the speech helper and a speech model are here (the person adds the
    model in Settings → Extras → Speech recognition)"""
    return os.access(cfg.asr_helper, os.X_OK) and speech_model(cfg)[1] is not None


def takes_language(cfg):
    """the engine of the speech model in use is told the language (the
    transducer engine finds it itself and takes no hint)"""
    return speech_model(cfg)[0] == "whisper"


def _engine_argv(cfg, once=None, lang="ru"):
    eng, model = speech_model(cfg)
    if model is None:
        raise OSError("no speech model")
    argv = [cfg.asr_helper, "--engine", eng, "-m", model, "-t", str(cfg.asr_threads)]
    if cfg.asr_cpus:
        argv += ["--cpus", str(cfg.asr_cpus)]
    if eng == "whisper":
        argv += ["-l", lang or "auto", "--ac", "auto" if cfg.asr_audio_ctx == "auto" else "0"]
    if once:
        argv += ["--once", once]
    return argv


def _oom_adj():
    try:
        with open("/proc/self/oom_score_adj", "w") as f:
            f.write("700")
    except OSError:
        pass


def _clean(text):
    text = " ".join((text or "").split()).strip()
    if text.startswith("[") and text.endswith("]"):  # [музыка], [BLANK_AUDIO]
        return ""
    if text.startswith("(") and text.endswith(")"):
        return ""
    return text


class Transcriber:
    """transcribe(Utterance, on_text(text or None, info)) and speculate(Utterance).
    One per window; close() when the window goes."""

    def __init__(self, cfg, lang="ru"):
        self.cfg = cfg
        self.lang = lang           # told to an engine that takes it (set_language)
        self.proc = None
        self.ready = threading.Event()
        self.load_ms = None
        self._q = []               # [(path, callback)] in the helper's order
        self._lock = threading.Lock()
        self._idle_src = 0
        self._spec = None          # {"u", "text", "done", "waiter", "t0", "ms"}

    # -- the helper's lifecycle ---------------------------------------------
    def resident(self):
        return self.cfg.asr_mode == "resident" and os.access(self.cfg.asr_helper, os.X_OK)

    def preload(self):
        if self.resident():
            self._start()

    def set_language(self, lang):
        """the language for the next utterances ("auto": the engine's own
        guess); a helper that was told another one is stopped, the next
        request starts it again"""
        lang = lang or "auto"
        if lang == self.lang:
            return
        self.lang = lang
        if self.proc is not None and takes_language(self.cfg):
            self.close()

    def _start(self):
        with self._lock:
            if self.proc is not None and self.proc.poll() is None:
                return
            self.ready.clear()
            t0 = time.monotonic()
            try:
                argv = _engine_argv(self.cfg, lang=self.lang)
                self.proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                             stderr=subprocess.DEVNULL, text=True, bufsize=1,
                                             preexec_fn=_oom_adj)
            except OSError:
                log.exc("asr helper start")
                self.proc = None
                return
            # (no engine or model name in the journal: only whose model it is)
            log.info("asr helper start", model=origin(self.cfg),
                     lang=self.lang, lang_told=takes_language(self.cfg),
                     threads=self.cfg.asr_threads, cpus=self.cfg.asr_cpus or "all")
            proc = self.proc
        threading.Thread(target=self._reader, args=(proc, t0), daemon=True).start()

    def _reader(self, proc, t0):
        for line in proc.stdout:
            line = line.rstrip("\n")
            if line.startswith("READY"):
                self.load_ms = round((time.monotonic() - t0) * 1000)
                log.info("asr helper ready", load_ms=self.load_ms)
                self.ready.set()
                continue
            with self._lock:
                item = self._q.pop(0) if self._q else None
            if item is None:
                continue
            path, cb = item
            _unlink(path)
            if line.startswith("OK "):
                parts = line.split(" ", 2)
                cb(_clean(parts[2] if len(parts) > 2 else ""), {"decode_ms": int(parts[1])})
            else:
                log.info("asr helper error", detail=line[:80])
                cb(None, {"error": line[:80]})
        # the helper is gone: fail what was waiting
        rc = proc.wait()
        if rc not in (0, -15):
            log.info("asr helper exit", rc=rc)
        with self._lock:
            pending, self._q = self._q, []
            if self.proc is proc:
                self.proc = None
        self.ready.clear()
        for path, cb in pending:
            _unlink(path)
            cb(None, {"error": "helper exited"})

    def _submit(self, path, cb):
        """-> False if the helper is not there"""
        with self._lock:
            p = self.proc
            if p is None or p.poll() is not None:
                return False
            self._q.append((path, cb))
            try:
                p.stdin.write(path + "\n")
                p.stdin.flush()
            except (OSError, ValueError):
                self._q.remove((path, cb))
                return False
        return True

    def close(self):
        if self._idle_src:
            GLib.source_remove(self._idle_src)
            self._idle_src = 0
        with self._lock:
            p, self.proc = self.proc, None
        if p is not None and p.poll() is None:
            log.info("asr helper stop")
            try:
                p.stdin.close()
            except OSError:
                pass
            try:
                p.wait(1.5)
            except subprocess.TimeoutExpired:
                p.kill()
        self._spec = None

    def _arm_idle(self):
        if self._idle_src:
            GLib.source_remove(self._idle_src)
        self._idle_src = GLib.timeout_add_seconds(int(self.cfg.asr_idle_unload_s), self._idle)

    def _idle(self):
        self._idle_src = 0
        self.close()
        return False

    # -- requests -----------------------------------------------------------
    def speculate(self, u):
        """the person paused: decode what is there now"""
        if not self.resident():
            _unlink(u.path)
            return
        self._start()
        spec = {"u": u, "text": None, "done": False, "waiter": None, "t0": time.monotonic(), "ms": 0}
        self._spec = spec

        def got(text, info):
            with self._lock:
                spec["text"], spec["ms"], spec["done"] = text, info.get("decode_ms", 0), True
                w = spec["waiter"]
            if w is not None:
                GLib.idle_add(w, text, spec)
        self._wait_ready_then(u.path, got)

    def _wait_ready_then(self, path, cb):
        """submit once the helper is loaded (a thread waits; the UI does not)"""
        def go():
            if not self.ready.wait(30) or not self._submit(path, cb):
                _unlink(path)
                cb(None, {"error": "helper not ready"})
        threading.Thread(target=go, daemon=True).start()

    def transcribe(self, u, on_text):
        """on_text(text or None, info) on the main loop; info has engine
        (whose model: own or system, never an engine's name), ms, wait_ms
        (from the end of the recording to the text), spec (the early decode
        was used)"""
        t_end = time.monotonic()
        whose = origin(self.cfg)
        spec, self._spec = self._spec, None

        def deliver(text, extra):
            info = {"engine": whose, "audio_s": round(u.audio_s, 2),
                    "wait_ms": round((time.monotonic() - t_end) * 1000)}
            info.update(extra)
            log.info("asr done", model=whose, ok=text is not None and text != "",
                     audio_s="%.1f" % u.audio_s, wait_ms=info["wait_ms"], decode_ms=info.get("ms", "?"),
                     spec=info.get("spec", False))
            if self.resident():
                self._arm_idle()
            on_text(text or None, info)
            return False

        def decode(u):
            if self.resident():
                self._start()

                def got(text, info):
                    GLib.idle_add(deliver, text, {"ms": info.get("decode_ms")} if text is not None else info)
                self._wait_ready_then(u.path, got)
            else:
                self._once(u, deliver)

        if spec is not None and spec["u"].voice_end == u.voice_end:
            # nothing was said after the pause: the early decode is the answer
            def use(text, s):
                if text is not None:
                    _unlink(u.path)
                    deliver(text, {"ms": s["ms"], "spec": True})
                else:
                    decode(u)   # the early decode failed: the normal way
                return False
            with self._lock:
                if not spec["done"]:
                    spec["waiter"] = use
                    return
            GLib.idle_add(use, spec["text"], spec)
            return
        if spec is not None:
            with self._lock:
                spec["waiter"] = None   # stale: speech went on after that pause
        decode(u)

    def _once(self, u, deliver):
        """one process per utterance (asr_mode = once, or no helper installed)"""
        cfg = self.cfg

        def work():
            text, t0 = None, time.monotonic()
            try:
                if os.access(cfg.asr_helper, os.X_OK):
                    argv = _engine_argv(cfg, once=u.path, lang=self.lang)
                else:  # whisper-cli: the same choices as the helper's
                    eng, model = speech_model(cfg)
                    if eng != "whisper":
                        raise OSError("no speech helper for this model")
                    argv = [cfg.whisper, "-m", model, "-l", self.lang, "-nt", "-np",
                            "-bs", "1", "-bo", "1", "-nf", "-t", str(cfg.asr_threads), "-f", u.path]
                p = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                   timeout=60, text=True, preexec_fn=_oom_adj)
                text = _clean(p.stdout) if p.returncode == 0 else None
                if p.returncode != 0:
                    log.info("asr once failed", rc=p.returncode)
            except (OSError, subprocess.TimeoutExpired):
                log.exc("asr once")
            finally:
                _unlink(u.path)
            GLib.idle_add(deliver, text, {"ms": round((time.monotonic() - t0) * 1000)})
        threading.Thread(target=work, daemon=True).start()
