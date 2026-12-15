# SPDX-License-Identifier: GPL-2.0-or-later
"""org.a13.Assistant: the application, the model's lifecycle, the lock
screen rule and the D-Bus interface for the shell.

D-Bus (session bus, name org.a13.Assistant, while the app runs):
  org.freedesktop.Application   Activate etc. (GApplication's own; the
                                 desktop file is DBusActivatable)
  /org/a13/Assistant  org.a13.Assistant1
    Close()                      close the window (the model unloads with it)
    SetKeyboardInset(i points)   the on-screen keyboard's overlap of the
                                 window in points; -1 = the app's own estimate
    signal StateChanged(s)       idle | loading | listening | transcribing |
                                 thinking | card | closing
"""
import os
import sys
import threading
import time

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gdk, Gio, GLib, Gtk  # noqa: E402

from . import chat, config, early, facts_state, llm, log, pipeline, system  # noqa: E402
from .i18n import _  # noqa: E402

APP_ID = "org.a13.Assistant"
OBJ = "/org/a13/Assistant"
IFACE_XML = """
<node>
  <interface name="org.a13.Assistant1">
    <method name="Close"/>
    <method name="SetKeyboardInset"><arg type="i" name="points" direction="in"/></method>
    <signal name="StateChanged"><arg type="s" name="state"/></signal>
    %s
  </interface>
</node>"""


class App(Adw.Application):
    def __init__(self):
        super().__init__(application_id=APP_ID, flags=Gio.ApplicationFlags.DEFAULT_FLAGS)
        self.cfg = config.load()
        # started by the launcher before GTK was imported (early.py), or here
        self.server, self._early_t0 = early.take()
        if self.server is None:
            self.server = llm.Server(self.cfg)
        # the facts prompt's saved state: restored at load and before every
        # request; built once after a facts or model change (~40 s on the phone)
        self.facts = facts_state.FactsState(self.server, self.cfg)
        self.facts.on_build = lambda started, n: GLib.idle_add(self._facts_build, started, n)
        self.pipe = None
        self.win = None
        self._reg = 0
        self._idle_src = 0
        self._load_src = 0
        self._inhibit = 0
        self._loading = False
        self._ss_sub = 0
        self._state = "idle"
        self._load_t0 = None
        self._load_ms = None
        self._load_done = 0.0
        self._prog = (0.0, 1.0, 0.0)   # the loading line: (t0, expected s, start fraction)

    # -- D-Bus --------------------------------------------------------------
    def do_dbus_register(self, conn, path):
        Adw.Application.do_dbus_register(self, conn, path)
        # headless layout checks only (A13_ASSISTANT_DEBUG): focus the entry
        # as a touch would
        # and (PC checks of the model's life cycle) ask a query, read the state
        extra = ('<method name="DebugTouchFocus"/>'
                 '<method name="DebugAsk"><arg type="s" name="text" direction="in"/></method>'
                 '<method name="DebugStatus"><arg type="s" name="json" direction="out"/></method>'
                 ) if os.environ.get("A13_ASSISTANT_DEBUG") else ""
        info = Gio.DBusNodeInfo.new_for_xml(IFACE_XML % extra).interfaces[0]
        self._reg = conn.register_object(OBJ, info, self._dbus_call, None, None)
        return True

    def do_dbus_unregister(self, conn, path):
        if self._reg:
            conn.unregister_object(self._reg)
            self._reg = 0
        Adw.Application.do_dbus_unregister(self, conn, path)

    def _dbus_call(self, conn, sender, path, iface, method, params, inv):
        if method == "Close":
            if self.win is not None:
                self.win.close()
            inv.return_value(None)
        elif method == "DebugTouchFocus":
            if self.win is not None:
                self.win.touch_focus = True
                self.win.entry.set_focusable(True)
                self.win.entry.grab_focus()
            inv.return_value(None)
        elif method == "DebugAsk":
            text = params.unpack()[0]
            if self.win is not None and not self.win.busy:
                self.win.ask(text, self.win.add_bubble(text, True))
            inv.return_value(None)
        elif method == "DebugStatus":
            w = self.win
            st = {"state": self._state, "loading": self._loading, "building": self.facts.building,
                  "server": self.server.running(), "busy": bool(w and w.busy),
                  "status": w.statusline.get_text() if w and w.statusline.get_visible() else "",
                  "loadline": round(w.loadline.get_fraction(), 2) if w and w.loadline.get_visible() else None}
            import json
            inv.return_value(GLib.Variant("(s)", (json.dumps(st, ensure_ascii=False),)))
        elif method == "SetKeyboardInset":
            pts = params.unpack()[0]
            if self.win is not None:
                self.win.inset_override = pts
                self.win.set_inset(pts if pts >= 0 else 0)
            inv.return_value(None)

    def set_state(self, state):
        if state == self._state:
            return
        self._state = state
        log.info("state", state=state)
        conn = self.get_dbus_connection()
        if conn is not None:
            conn.emit_signal(None, OBJ, "org.a13.Assistant1", "StateChanged", GLib.Variant("(s)", (state,)))

    # -- activation and the lock screen ---------------------------------------
    def do_startup(self):
        # startup alone (a D-Bus activation for an introspection, a Close or
        # SetKeyboardInset call before any Activate) never loads a model: the
        # model starts only from do_activate, once a window is presented;
        # GApplication's service mode then exits after 10 s without a window
        Adw.Application.do_startup(self)
        log.info("startup", service=bool(self.get_flags() & Gio.ApplicationFlags.IS_SERVICE))
        css = Gtk.CssProvider()
        css.load_from_path(os.path.join(os.path.dirname(__file__), "style.css"))
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css,
                                                  Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        # a normal app window (the user's design, 2026-11-27 evening): the lock
        # screen covers it like any app; it closes only when the person closes it

    def do_activate(self):
        if self.win is None and system.screensaver_active():
            # a first open while locked (should not happen: the shell checks too)
            self.quit()
            return
        first = self.win is None
        if self.win is None:
            self.win = Window(self)
            self.win.connect("close-request", self._closing)
            if self.facts.building:
                self.win.set_status(facts_state.BUILD_STATUS)
        self.win.present()
        if first:
            # the journal gets the time from exec to the window's first frame
            def tick(_w, _clock):
                log.info("first frame", ms=round((time.monotonic() - early.T_EXEC) * 1000),
                         model=("early" if self.server.started_at else "-"))
                return GLib.SOURCE_REMOVE
            self.win.add_tick_callback(tick)
        self.win.release_entry()   # never the keyboard focus on open
        log.info("activate")
        if os.environ.get("A13_ASSISTANT_DEMO"):
            self.win.demo(os.environ["A13_ASSISTANT_DEMO"])
            return
        if self.cfg.load_on == "open" and not self.online():
            self.ensure_loaded()
        if self.cfg.asr_preload == "open":
            self.win.asr.preload()

    def first_input(self):
        """the first key or mic press"""
        self.ensure_loaded()

    # -- the model ----------------------------------------------------------
    def server_ready(self):
        return not self._loading and self.server.running()

    def ensure_loaded(self):
        self._arm_idle()
        if self._loading or (self.server.running() and self.server.ready()):
            return
        self._loading = True
        self.set_state("loading")
        log.info("model start")
        self.server.start()
        t0 = time.monotonic()
        # the load time counts from the launcher's early start, if there was one
        self._load_t0 = self._early_t0 if self._early_t0 is not None else t0
        self._early_t0 = None
        self._prog = (t0, float(self.cfg.load_expected_s), 0.0)

        def tick():
            if not self._loading:
                if self.win is not None:
                    self.win.set_loading(None)
                return False
            p0, exp, f0 = self._prog
            x = min(1.0, (time.monotonic() - p0) / max(0.5, exp))
            if self.win is not None:
                self.win.set_loading(f0 + (0.95 - f0) * (1 - (1 - x) ** 2))
            return True
        self._load_src = GLib.timeout_add(66, tick)

        def wait():
            ok = self.server.wait_ready(timeout=90)
            st = None
            if ok and config.prompt_format(self.cfg) == "ft":
                # restore the facts state (or build it: the window shows a status)
                st = self.facts.ensure()
            GLib.idle_add(self._loaded, ok, st)
        threading.Thread(target=wait, daemon=True).start()

    def _facts_build(self, started, n_tokens):
        """the facts state is being built (started) or the build ended"""
        if started:
            # the loading line runs on from where it is over the build's expected time
            t0, exp, f0 = self._prog
            x = min(1.0, (time.monotonic() - t0) / max(0.5, exp))
            f = f0 + (0.95 - f0) * (1 - (1 - x) ** 2)
            self._prog = (time.monotonic(), (n_tokens or 600) / float(self.cfg.prefill_tps), min(f, 0.3))
        if self.win is not None:
            self.win.set_status(facts_state.BUILD_STATUS if started else None)
        return False

    def _loaded(self, ok, st=None):
        self._loading = False
        if self._load_t0 is not None:
            self._load_ms = (time.monotonic() - self._load_t0) * 1000
            self._load_done = time.monotonic()
        log.info("model ready" if ok else "model failed",
                 ms=round(self._load_ms) if self._load_ms is not None else "?",
                 state=(st or {}).get("action", "-"))
        if self.win is not None:
            self.win.set_loading(None)
            self.win.set_status(None)
        if self._state == "loading":
            self.set_state("idle")
        return False

    def load_ms_since(self, t0):
        """the model's load time if the load ended after t0 (the request waited)"""
        if self._load_ms is not None and self._load_done >= t0:
            return self._load_ms
        return None

    def _arm_idle(self):
        if self._idle_src:
            GLib.source_remove(self._idle_src)
        self._idle_src = GLib.timeout_add_seconds(int(self.cfg.idle_unload_s), self._idle_unload)

    def _idle_unload(self):
        self._idle_src = 0
        if (self.win is not None and self.win.busy) or self._loading or self.facts.building:
            self._arm_idle()
            return False
        log.info("model idle unload")
        self.server.stop()
        return False

    def online(self):
        """the online service is set up and its privacy notice confirmed"""
        c = self.cfg
        if c.mode != "online" or not c.api_url or not c.api_model:
            return False
        from . import api
        return c.privacy_ack == api.host_of(c.api_url)

    def _local(self):
        if config.prompt_format(self.cfg) == "ft":
            if self.pipe is None:
                self.pipe = pipeline.Pipeline(self.server, self.cfg, self.facts)
            return self.pipe
        if getattr(self, "_chat", None) is None:
            self._chat = chat.LocalChat(self.server, self.cfg)
        return self._chat

    def _run_local(self, text, on_answer_text, cancel):
        if not config.local_model_present(self.cfg):
            return pipeline.Result("error", "local: no model", None)
        GLib.idle_add(self.ensure_loaded)
        if not self.server.wait_ready(timeout=90, cancel=cancel):
            return pipeline.Result("cancelled" if cancel.is_set() else "error", "server: not ready", None)
        try:
            return self._local().run(text, on_answer_text, cancel)
        except Exception as e:  # noqa: BLE001
            log.exc("pipeline")
            return pipeline.Result("error", "server: %r" % e, None)

    def _run_online(self, text, on_answer_text, cancel):
        """the service; on no network, a timeout, 5xx or 429 the phone's own
        model answers when there is one ("offline answer")"""
        from . import api
        c = self.cfg
        try:
            key = api.key_lookup(c.api_url)
            if not key:
                raise api.ApiError("no_key")
            return chat.OnlineChat(c).run(text, key, on_answer_text, cancel)
        except api.ApiError as e:
            log.info("online failed", category=e.category, status=e.status or "-")
            if e.category in api.FALLBACK + ("no_key",) and c.online_fallback \
                    and config.local_model_present(c):
                res = self._run_local(text, on_answer_text, cancel)
                res.via = "offline"
                return res
            return pipeline.Result("error", "online: " + e.category, None)

    def request(self, text, on_answer_text, on_done):
        """runs the request in a thread (the server is started when the
        local model answers); -> cancel Event"""
        cancel = threading.Event()
        online = self.online()
        if not online:
            self.ensure_loaded()
        self.set_state("thinking")
        if self.win is not None:
            self._inhibit = self.inhibit(self.win, Gtk.ApplicationInhibitFlags.IDLE, _("The assistant is answering"))

        def done(res):
            GLib.idle_add(self._request_done)
            on_done(res)

        def work():
            if online:
                res = self._run_online(text, on_answer_text, cancel)
            else:
                res = self._run_local(text, on_answer_text, cancel)
            done(res)
        threading.Thread(target=work, daemon=True).start()
        return cancel

    def _request_done(self):
        if self._inhibit:
            self.uninhibit(self._inhibit)
            self._inhibit = 0
        self._arm_idle()
        return False

    def _closing(self, *_):
        self.set_state("closing")
        self.server.release_on_close()
        self.win = None
        return False

    def do_shutdown(self):
        # also without a window: the launcher may have started the server for
        # a D-Bus activation that never opened one
        if self.win is not None or self.server.running():
            self.server.release_on_close()
        Adw.Application.do_shutdown(self)


from .ui import Window  # noqa: E402


def main(argv=None):
    log.install_hooks()
    return App().run(argv if argv is not None else sys.argv)
