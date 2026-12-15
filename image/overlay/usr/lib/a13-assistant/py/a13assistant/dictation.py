# SPDX-License-Identifier: GPL-2.0-or-later
"""Voice typing for the on-screen keyboard (org.a13.Dictation).

The keyboard's microphone key (the a13-phone extension, keyboardVoice.js) asks this service to listen; the text comes back to the
Shell, which puts it into the focused field the way the keyboard's keys do.
The service is the assistant's own voice path (asr.py): the same Recorder
(16 kHz mono from PipeWire, the adaptive voice gate, the end on silence)
and the same Transcriber (the a13-asr helper with the person's speech
model, the early decode while the person pauses). Nothing new is loaded.
The recogniser is told the language of the keyboard's current layout
(language(): ru -> Russian, us -> English; dictation_language), when its
engine takes a language at all; one that finds the language itself
(asr.takes_language false) may still write a short English word in
Cyrillic.

Lifecycle: started by D-Bus activation on the first Start (never at boot);
the microphone is open only between Start and the end of that utterance;
the helper keeps the model for dictation_idle_exit_s after the last
utterance, then the whole process exits. The journal gets states, reasons
and timings, never the text.

Only the Shell may call it (the caller's executable is checked), and its
signals go to the caller alone (unicast).

    Start() -> u serial
    Stop(u serial)      the second tap: stop listening, recognise what was said
                        (ignored before the microphone is open)
    Cancel(u serial)    the keyboard went away, another field...: nothing typed
    signal State(u serial, s state)    listening | recognising | idle
    signal Level(u serial, d level)    0..1, about 20 a second while listening
    signal Done(u serial, s text)
    signal Failed(u serial, s reason)  no-speech | not-recognised | no-mic |
                                       no-model | error
"""
import os
import sys
import time

import gi

gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib  # noqa: E402

from . import asr, config, log  # noqa: E402

BUS_NAME = "org.a13.Dictation"
PATH = "/org/a13/Dictation"
IFACE = "org.a13.Dictation1"
XML = """<node><interface name="org.a13.Dictation1">
 <method name="Start"><arg type="u" name="serial" direction="out"/></method>
 <method name="Stop"><arg type="u" name="serial" direction="in"/></method>
 <method name="Cancel"><arg type="u" name="serial" direction="in"/></method>
 <signal name="State"><arg type="u" name="serial"/><arg type="s" name="state"/></signal>
 <signal name="Level"><arg type="u" name="serial"/><arg type="d" name="level"/></signal>
 <signal name="Done"><arg type="u" name="serial"/><arg type="s" name="text"/></signal>
 <signal name="Failed"><arg type="u" name="serial"/><arg type="s" name="reason"/></signal>
</interface></node>"""

SHELL = "/usr/bin/gnome-shell"
LEVEL_EVERY_S = 0.05

# the language spoken with a keyboard layout (XKB layout -> ISO 639-1), for
# an engine that is told it (asr.takes_language); a layout not here: auto
LAYOUT_LANG = {
    "us": "en", "gb": "en", "au": "en", "ie": "en", "nz": "en", "za": "en",
    "ru": "ru", "ua": "uk", "by": "be", "kz": "kk", "de": "de", "at": "de",
    "ch": "de", "fr": "fr", "es": "es", "latam": "es", "it": "it", "pt": "pt",
    "br": "pt", "pl": "pl", "cz": "cs", "sk": "sk", "nl": "nl", "se": "sv",
    "no": "no", "dk": "da", "fi": "fi", "tr": "tr", "gr": "el", "il": "he",
    "ara": "ar", "ir": "fa", "cn": "zh", "tw": "zh", "jp": "ja", "kr": "ko",
    "hu": "hu", "ro": "ro", "bg": "bg", "rs": "sr", "hr": "hr", "si": "sl",
    "lt": "lt", "lv": "lv", "ee": "et", "am": "hy", "ge": "ka", "az": "az",
    "uz": "uz", "vn": "vi", "th": "th", "in": "hi", "id": "id", "my": "ms",
}
INPUT_SOURCES = "org.gnome.desktop.input-sources"


def layout_source():
    """the keyboard's current layout as GNOME has it: the first of
    mru-sources (the Shell writes it at each switch), else of sources;
    (type, id) such as ("xkb", "ru"), or None"""
    src = Gio.SettingsSchemaSource.get_default()
    if src is None or src.lookup(INPUT_SOURCES, True) is None:
        return None
    s = Gio.Settings.new(INPUT_SOURCES)
    for key in ("mru-sources", "sources"):
        v = s.get_value(key).unpack()
        if v:
            return tuple(v[0])
    return None


def language(cfg, source=None):
    """the language told to the recogniser: dictation_language ("layout",
    "auto" or a code); source: the layout (layout_source() when None)"""
    want = str(cfg.dictation_language or "layout").strip().lower()
    if want != "layout":
        return want if want == "auto" or want.isalpha() else "auto"
    if source is None:
        try:
            source = layout_source()
        except GLib.Error:
            source = None
    if not source or source[0] != "xkb":
        return "auto"
    return LAYOUT_LANG.get(source[1].split("+")[0].split("(")[0], "auto")


def caller_allowed(conn, sender):
    """the Shell only (A13_DICTATION_ANY_CALLER=1: the PC tests)"""
    if os.environ.get("A13_DICTATION_ANY_CALLER") == "1":
        return True
    try:
        res = conn.call_sync("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
                             "GetConnectionUnixProcessID", GLib.Variant("(s)", (sender,)),
                             GLib.VariantType("(u)"), Gio.DBusCallFlags.NONE, 1000, None)
        pid = res.unpack()[0]
        return os.path.realpath("/proc/%d/exe" % pid) == SHELL
    except (GLib.Error, OSError):
        return False


def recorder_config(cfg):
    """the assistant's settings with the dictation's own limits"""
    c = config.Config(cfg)
    c["mic_cap_s"] = float(cfg.dictation_cap_s)
    c["mic_silence_s"] = float(cfg.dictation_silence_s)
    return c


def engine_ready(cfg):
    return asr.model_ready(cfg)


class Session:
    def __init__(self, serial, caller):
        self.serial, self.caller = serial, caller
        self.state = "starting"     # starting | listening | recognising
        self.t0 = time.monotonic()
        self.watch = 0
        self.wait_src = 0
        self.level_t = 0.0
        self.level_max = 0.0


class Dictation:
    def __init__(self, cfg, loop, conn=None):
        self.cfg = cfg
        self.loop = loop
        self.conn = conn
        self.serial = 0
        self.session = None
        self.recorder = asr.Recorder(recorder_config(cfg))
        self.transcriber = asr.Transcriber(cfg)
        self._exit_src = 0
        self.arm_exit(float(cfg.dictation_idle_exit_s))

    def emit(self, s, name, fmt, *args):
        if self.conn is None:
            return
        try:
            self.conn.emit_signal(s.caller, PATH, IFACE, name, GLib.Variant(fmt, args))
        except GLib.Error:
            pass

    def _state(self, s, state):
        s.state = state
        self.emit(s, "State", "(us)", s.serial, state)

    def arm_exit(self, seconds):
        if self._exit_src:
            GLib.source_remove(self._exit_src)
        self._exit_src = GLib.timeout_add(int(seconds * 1000), self._exit)

    def _exit(self):
        self._exit_src = 0
        if self.session is not None:
            return False
        log.info("dictation exit", reason="idle")
        self.transcriber.close()
        self.loop.quit()
        return False

    def start(self, caller):
        if self.session is not None:
            self._cancel(self.session, "restart")
        self.serial = (self.serial + 1) & 0xFFFFFFFF or 1
        s = Session(self.serial, caller)
        self.session = s
        if self._exit_src:
            GLib.source_remove(self._exit_src)
            self._exit_src = 0
        if self.conn is not None:
            s.watch = Gio.bus_watch_name_on_connection(
                self.conn, caller, Gio.BusNameWatcherFlags.NONE, None,
                lambda *_a: self._vanished(s))
        GLib.idle_add(self._begin, s)   # (the reply goes first, the signals after it)
        return s.serial

    def _begin(self, s):
        if self.session is not s:
            return False
        if not engine_ready(self.cfg):
            log.info("dictation failed", reason="no-model")
            self._end(s, failed="no-model")
            return False
        lang = language(self.cfg)
        self.transcriber.set_language(lang)   # the layout's, when the engine takes it
        self.transcriber.preload()      # loads while the person speaks
        self._state(s, "listening")
        log.info("dictation start", serial=s.serial, lang=lang)
        self.recorder.start(lambda v: self._level(s, v), lambda u, r: self._ended(s, u, r),
                            on_pause=self.transcriber.speculate)
        s.wait_src = GLib.timeout_add(int(float(self.cfg.dictation_wait_s) * 1000), self._no_speech, s)
        return False

    def stop(self, serial, caller):
        s = self.session
        if s is not None and s.serial == serial and s.caller == caller and s.state == "listening":
            self.recorder.stop("tap")

    def cancel(self, serial, caller):
        s = self.session
        if s is not None and s.serial == serial and s.caller == caller:
            self._cancel(s, "cancel")

    def _cancel(self, s, reason):
        if s.state == "listening":
            self.recorder.cancel(reason)
        if self.session is s:
            self._end(s)

    def _vanished(self, s):
        if self.session is s:
            log.info("dictation caller gone", serial=s.serial)
            self._cancel(s, "caller-gone")

    def _level(self, s, v):
        if self.session is not s or s.state != "listening":
            return
        s.level_max = max(s.level_max, v)
        now = time.monotonic()
        if now - s.level_t >= LEVEL_EVERY_S:
            s.level_t = now
            self.emit(s, "Level", "(ud)", s.serial, float(s.level_max))
            s.level_max = 0.0

    def _no_speech(self, s):
        s.wait_src = 0
        if self.session is s and s.state == "listening" and not self.recorder.heard:
            self.recorder.cancel("no-speech")
        return False

    def _ended(self, s, u, reason):
        if s.wait_src:
            GLib.source_remove(s.wait_src)
            s.wait_src = 0
        if self.session is not s:
            if u is not None:
                asr._unlink(u.path)
            return
        if u is None:
            failed = {"no-audio": "no-mic", "gst-error": "no-mic", "pipeline-failed": "no-mic",
                      "cancel": None, "restart": None, "caller-gone": None}.get(reason, "no-speech")
            self._end(s, failed=failed)
            return
        self._state(s, "recognising")
        self.transcriber.transcribe(u, lambda text, info: self._text(s, text, info))

    def _text(self, s, text, info):
        if self.session is not s:
            return
        log.info("dictation done", serial=s.serial, ok=bool(text), audio_s=info.get("audio_s"),
                 wait_ms=info.get("wait_ms"), decode_ms=info.get("ms", "?"), spec=info.get("spec", False),
                 chars=len(text or ""))
        if text:
            self.emit(s, "Done", "(us)", s.serial, text)
            self._end(s)
        else:
            self._end(s, failed="error" if info.get("error") else "not-recognised")

    def _end(self, s, failed=None):
        if s.wait_src:
            GLib.source_remove(s.wait_src)
            s.wait_src = 0
        if s.watch:
            Gio.bus_unwatch_name(s.watch)
            s.watch = 0
        if failed:
            self.emit(s, "Failed", "(us)", s.serial, failed)
        self._state(s, "idle")
        if self.session is s:
            self.session = None
        self.arm_exit(float(self.cfg.dictation_idle_exit_s))


def main(argv=None):
    log.install_hooks()
    cfg = config.load()
    loop = GLib.MainLoop()
    node = Gio.DBusNodeInfo.new_for_xml(XML)
    state = {"d": None}

    def on_call(conn, sender, _path, _iface, method, params, inv):
        d = state["d"]
        if not caller_allowed(conn, sender):
            log.info("dictation refused", method=method)
            inv.return_dbus_error("org.freedesktop.DBus.Error.AccessDenied", "not the shell")
            return
        try:
            if method == "Start":
                inv.return_value(GLib.Variant("(u)", (d.start(sender),)))
            elif method == "Stop":
                d.stop(params.unpack()[0], sender)
                inv.return_value(None)
            elif method == "Cancel":
                d.cancel(params.unpack()[0], sender)
                inv.return_value(None)
            else:
                inv.return_dbus_error("org.freedesktop.DBus.Error.UnknownMethod", method)
        except Exception:  # noqa: BLE001
            log.exc("dictation " + method)
            inv.return_dbus_error("org.freedesktop.DBus.Error.Failed", "error")

    def on_bus(conn, _name):
        state["d"] = Dictation(cfg, loop, conn)
        conn.register_object(PATH, node.interfaces[0], on_call, None, None)

    def on_lost(_conn, _name):
        log.info("dictation exit", reason="name-lost")
        loop.quit()

    owner = Gio.bus_own_name(Gio.BusType.SESSION, BUS_NAME, Gio.BusNameOwnerFlags.NONE,
                             on_bus, None, on_lost)
    log.info("dictation service", model=asr.origin(cfg), ready=engine_ready(cfg))
    try:
        loop.run()
    except KeyboardInterrupt:
        pass
    d = state["d"]
    if d is not None:
        if d.session is not None:
            d._cancel(d.session, "exit")
        d.transcriber.close()
    Gio.bus_unown_name(owner)
    return 0


if __name__ == "__main__":
    sys.exit(main())
