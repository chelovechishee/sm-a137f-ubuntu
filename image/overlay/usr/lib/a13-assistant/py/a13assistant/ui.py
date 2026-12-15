# SPDX-License-Identifier: GPL-2.0-or-later
"""The window: the plain M1 layout of the ergonomist's memo (§3-5).

  header       a plain AdwHeaderBar, "Assistant" centred, no buttons (apps
               close from the overview; the shell sets button-layout
               'appmenu:'); its window handle never sees a drag (a touch
               drag on one is the mutter crash path)
  empty chat   three suggestion chips at the bottom (48 pt): a tap asks the
               question as typed; "Set an alarm" fills the entry with
               "Set an alarm for " and opens the keyboard (the words: i18n.py)
  chat         bottom-anchored; the person on the right, the assistant on
               the left, at most ~85 % wide; cards come in as the newest item
  input row    an entry that grows to 4 lines and one round 56 pt button:
               mic (empty entry) -> send (text) -> stop (a reply running)
  inset        an empty strip under the input row as tall as the on-screen
               keyboard covers the window, so the input, the newest bubble and
               a card stay above it (the shell may set it over D-Bus instead)
"""
import os
import sys
import threading
import time

from gi.repository import Adw, Gdk, GLib, Gtk, Pango

from . import actions, asr, log, pipeline, reqlog, system
from .i18n import C_, _

GUARD_MS_DEFAULT = 600
DEBUG = bool(os.environ.get("A13_ASSISTANT_DEBUG"))


def _debug(*a):
    if DEBUG:
        print("a13-assistant:", *a, file=sys.stderr, flush=True)


def _label(text, *classes, wrap=True, xalign=0.0):
    lb = Gtk.Label(label=text, xalign=xalign)
    if wrap:
        lb.set_wrap(True)
        lb.set_wrap_mode(Pango.WrapMode.WORD_CHAR)
    for c in classes:
        lb.add_css_class(c)
    return lb


class Bubble(Gtk.Box):
    def __init__(self, text, mine, *extra):
        super().__init__(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        self.set_halign(Gtk.Align.END if mine else Gtk.Align.START)
        self.label = _label(text, "bubble", "me" if mine else "bot", *extra)
        self.label.set_max_width_chars(30)
        self.label.set_selectable(False)
        self.append(self.label)

    def set_text(self, text, *classes):
        self.label.set_label(text)
        for c in ("pending", "error", "dots", "shimmer"):
            self.label.remove_css_class(c)
        for c in classes:
            self.label.add_css_class(c)


class CardView(Gtk.Box):
    """A confirmation card. Its buttons are not focusable (Enter and Space
    never reach them) and ignore taps for card_guard_ms after it appears."""

    def __init__(self, card, guard_ms, on_confirm, on_cancel, on_choice):
        super().__init__(orientation=Gtk.Orientation.VERTICAL, spacing=8)
        self.add_css_class("card")
        self.card, self.shown = card, time.monotonic()
        self.guard = guard_ms / 1000.0
        self.append(_label(card.title, "card-title"))
        if card.detail:
            self.append(_label(card.detail, "card-detail"))
        self.edit = None
        if card.choices:
            for text, sub in card.choices:
                b = Gtk.Button(label=text)
                b.set_focusable(False)
                b.connect("clicked", lambda _b, s=sub: self._guarded(on_choice, s))
                self.append(b)
        if card.editable is not None:
            self.edit = Gtk.TextView(wrap_mode=Gtk.WrapMode.WORD_CHAR)
            self.edit.add_css_class("sms-text")
            self.edit.get_buffer().set_text(card.editable)
            self.append(self.edit)
        row = Gtk.Box(spacing=12, homogeneous=True)
        cancel = Gtk.Button(label=_("Cancel"))
        cancel.set_focusable(False)
        cancel.connect("clicked", lambda _b: self._guarded(on_cancel))
        row.append(cancel)
        if card.button:
            ok = Gtk.Button(label=card.button)
            ok.add_css_class("suggested-action")
            ok.set_focusable(False)
            ok.connect("clicked", lambda _b: self._guarded(on_confirm, self))
            row.append(ok)
        self.append(row)

    def edited(self):
        if self.edit is None:
            return None
        b = self.edit.get_buffer()
        return b.get_text(b.get_start_iter(), b.get_end_iter(), False)

    def _guarded(self, fn, *a):
        if time.monotonic() - self.shown < self.guard:
            return
        fn(*a)


class RoundButton(Gtk.Box):
    """mic / send / stop. A press longer than hold_ms while recording means
    push-to-talk: release stops. A ring (CSS outline, 5 steps) follows the
    real mic level; no cairo, no redraw of anything but the button. While
    listening it shows a stop square and the word "Stop".

    on_press fires on the touch itself; on_release fires once per press, also
    when the gesture is cancelled or stopped (a finger that moves a little,
    a scrolled window that claims the touch), so a press is never lost."""

    def __init__(self, on_press, on_release):
        super().__init__(orientation=Gtk.Orientation.VERTICAL, halign=Gtk.Align.CENTER,
                         valign=Gtk.Align.END)
        self.add_css_class("round")
        self.set_size_request(56, 56)
        self.set_hexpand(False)
        inner = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, halign=Gtk.Align.CENTER,
                        valign=Gtk.Align.CENTER, vexpand=True)
        self.icon = Gtk.Image(icon_name="audio-input-microphone-symbolic", pixel_size=24,
                              halign=Gtk.Align.CENTER)
        self.word = Gtk.Label(label=C_("stop button", "Stop"))
        self.word.add_css_class("round-word")
        self.word.set_visible(False)
        inner.append(self.icon)
        inner.append(self.word)
        self.append(inner)
        self.step = 0
        self.mode = "mic"
        self._down = False
        self.set_accessible_role(Gtk.AccessibleRole.BUTTON)
        g = Gtk.GestureClick()
        g.set_button(0)
        self._on_press, self._on_release = on_press, on_release
        g.connect("pressed", self._pressed)
        g.connect("released", self._released)
        g.connect("stopped", self._released)
        g.connect("cancel", self._released)
        self.add_controller(g)

    def _pressed(self, *_):
        self._down = True
        self._on_press()

    def is_down(self):
        return self._down

    def _released(self, *_):
        if self._down:
            self._down = False
            self._on_release()

    def set_mode(self, mode):
        icons = {"mic": "audio-input-microphone-symbolic", "send": "go-up-symbolic",
                 "stop": "media-playback-stop-symbolic", "listening": "media-playback-stop-symbolic"}
        self.mode = mode
        self.icon.set_from_icon_name(icons[mode])
        self.icon.set_pixel_size(18 if mode == "listening" else 24)
        self.word.set_visible(mode == "listening")
        for c in ("listening", "busy"):
            self.remove_css_class(c)
        if mode == "listening":
            self.add_css_class("listening")
        elif mode == "stop":
            self.add_css_class("busy")
        if mode != "listening":
            self.set_level(0.0)
        self.update_property([Gtk.AccessibleProperty.LABEL],
                             [{"mic": _("Microphone"), "send": _("Send"), "stop": _("Stop the reply"),
                               "listening": _("Stop: end the recording")}[mode]])

    def set_level(self, v):
        step = min(4, int(v * 5))
        if step != self.step:
            self.remove_css_class("lvl%d" % self.step)
            self.step = step
            if step:
                self.add_css_class("lvl%d" % step)


class Window(Adw.ApplicationWindow):
    def __init__(self, app):
        super().__init__(application=app, title=_("Assistant"))
        self.app, self.cfg = app, app.cfg
        self.add_css_class("a13-assistant")
        # under 80 % of the work area's surface: mutter auto-maximizes a new
        # window larger than that (540x1141 was); the shell places it anyway
        self.set_default_size(480, 960)
        self.pending_card = None
        self.busy = False          # a request (or transcription) is running
        self.recorder = None
        self.rec_mode = None       # "tap" | "hold"
        self.t_press = 0.0
        self.cancel_ev = None
        self.inset_override = -1   # the shell's value, -1: our own estimate
        self.touched = False
        self.asr = asr.Transcriber(self.cfg)
        self._asr_token = None     # the transcription the UI waits for
        self.req = None            # the request record while its card is up

        root = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        self.touch_focus = False
        self.top_space = Gtk.Box()
        root.append(self.top_space)
        top = Adw.HeaderBar()
        top.add_css_class("a13-top")
        top.set_title_widget(Adw.WindowTitle(title=_("Assistant")))
        top.set_show_start_title_buttons(False)
        top.set_show_end_title_buttons(False)
        # the header's window handle must not move or un-maximize the window:
        # a drag on it is claimed here before the handle sees it
        nodrag = Gtk.GestureDrag()
        nodrag.set_button(0)
        nodrag.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
        nodrag.connect("drag-begin", lambda g, *_: g.set_state(Gtk.EventSequenceState.CLAIMED))
        top.add_controller(nodrag)
        root.append(top)

        self.scroller = Gtk.ScrolledWindow(vexpand=True, hscrollbar_policy=Gtk.PolicyType.NEVER)
        self.chat = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8, valign=Gtk.Align.END)
        self.chat.add_css_class("a13-chat")
        self.scroller.set_child(self.chat)
        self.chips = self._make_chips()
        self.chat.append(self.chips)
        tap_out = Gtk.GestureClick()
        tap_out.connect("released", lambda *_: self.hide_keyboard() if self.entry.has_focus() else None)
        self.scroller.add_controller(tap_out)
        self.stick = True
        self._user_scroll_t = 0.0
        for ctl in (Gtk.EventControllerScroll(flags=Gtk.EventControllerScrollFlags.VERTICAL),
                    Gtk.GestureDrag()):
            ctl.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
            ctl.connect("scroll" if isinstance(ctl, Gtk.EventControllerScroll) else "drag-update",
                        self._user_scroll)
            self.scroller.add_controller(ctl)
        adj = self.scroller.get_vadjustment()
        adj.connect("changed", self._keep_bottom)
        adj.connect("value-changed", self._user_scrolled)
        root.append(self.scroller)

        self.loadline = Gtk.ProgressBar()
        self.loadline.add_css_class("loadline")
        self.loadline.set_visible(False)
        root.append(self.loadline)
        # a status line under it (the facts state's build after an update)
        self.statusline = _label("", "dim-label", "statusline")
        self.statusline.set_visible(False)
        root.append(self.statusline)

        # vexpand off: the entry frame would pass its expand up and the row
        # would take half the spare height (the chat stopped mid-screen)
        inp = Gtk.Box(spacing=8, valign=Gtk.Align.END, vexpand=False)
        inp.add_css_class("a13-input")
        frame = Gtk.ScrolledWindow(hexpand=True, hscrollbar_policy=Gtk.PolicyType.NEVER,
                                   propagate_natural_height=True, max_content_height=4 * 26 + 12)
        frame.add_css_class("a13-entry-frame")
        # the text view fills the whole rounded frame, so a tap anywhere on it
        # lands on the text view itself (its own click shows the keyboard)
        self.entry = Gtk.TextView(wrap_mode=Gtk.WrapMode.WORD_CHAR, accepts_tab=False,
                                  top_margin=12, bottom_margin=12, left_margin=14, right_margin=14)
        self.entry.set_input_hints(Gtk.InputHints.SPELLCHECK | Gtk.InputHints.UPPERCASE_SENTENCES)
        self.entry.update_property([Gtk.AccessibleProperty.PLACEHOLDER], [_("Ask or say…")])
        self.placeholder = _label(_("Ask or say…"), "dim-label", wrap=False)
        self.placeholder.set_can_target(False)
        ov = Gtk.Overlay()
        ov.set_child(self.entry)
        ov.add_overlay(self.placeholder)
        self.placeholder.set_halign(Gtk.Align.START)
        self.placeholder.set_margin_start(16)
        frame.set_child(ov)
        self.entry.get_buffer().connect("changed", self._text_changed)
        keys = Gtk.EventControllerKey()
        keys.connect("key-pressed", self._key)
        self.entry.add_controller(keys)
        focus = Gtk.EventControllerFocus()
        focus.connect("enter", lambda *_: self._entry_focus(True))
        focus.connect("leave", lambda *_: self._entry_focus(False))
        self.entry.add_controller(focus)
        # the entry takes the keyboard focus only from a tap on it (the
        # ergonomist's rule): not when the window opens or comes back, so the
        # keyboard never shows by itself and the shell's swipe-up navigates
        self.entry.set_focusable(False)
        self.connect("notify::is-active", self._active_changed)
        # the inset goes in before the entry takes the focus (on the press), so
        # the text cursor is already above the keyboard and GNOME does not
        # slide the whole window up
        press = Gtk.GestureClick()
        press.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
        press.connect("pressed", self._entry_pressed)
        frame.add_controller(press)
        inp.append(frame)
        self.round = RoundButton(self._round_pressed, self._round_released)
        inp.append(self.round)
        self.inp = inp
        root.append(inp)

        self.inset = Gtk.Box()
        self.inset.set_size_request(-1, 0)
        root.append(self.inset)
        clamp = Adw.Clamp(maximum_size=560, tightening_threshold=560)
        clamp.set_child(root)
        # the content never sets the window's minimum height: a turn of the
        # screen (or a keyboard space not yet dropped) must not stop the
        # window from taking the new shape
        outer = Gtk.ScrolledWindow(hscrollbar_policy=Gtk.PolicyType.NEVER,
                                   vscrollbar_policy=Gtk.PolicyType.EXTERNAL)
        vp = Gtk.Viewport(vscroll_policy=Gtk.ScrollablePolicy.MINIMUM,
                          hscroll_policy=Gtk.ScrollablePolicy.MINIMUM)
        vp.set_child(clamp)
        outer.set_child(vp)
        self.set_content(outer)
        self.round.set_mode("mic")
        self.connect("close-request", self._on_close)
        # Escape (or a Back key) stops a recording, then drops a card
        esc = Gtk.EventControllerKey()
        esc.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
        esc.connect("key-pressed", self._escape)
        self.add_controller(esc)
        # a turn of the screen while typing: the keyboard goes, and the space
        # kept for it with it (else the window could not take the new shape)
        self._was_landscape = None
        GLib.timeout_add(500, self._orientation_check)
        if DEBUG:
            GLib.timeout_add(4000, self._dump_bounds)

    def _dump_bounds(self):
        for n in ("top_space", "scroller", "chat", "chips", "inp", "inset", "loadline", "statusline"):
            w = getattr(self, n, None)
            if w is not None:
                ok, r = w.compute_bounds(self)
                _debug("bounds", n, ok and (round(r.get_y()), round(r.get_height())), w.get_visible())
        return False

    # -- layout -------------------------------------------------------------
    def _keep_bottom(self, adj):
        if self.stick:
            GLib.idle_add(self._to_bottom)

    def _to_bottom(self):
        adj = self.scroller.get_vadjustment()
        adj.set_value(adj.get_upper() - adj.get_page_size())
        return False

    def _user_scrolled(self, adj):
        # only the person's own scrolling (a drag, a wheel, its kinetic tail)
        # decides whether the view stays at the newest item
        if time.monotonic() - self._user_scroll_t > 1.5:
            return
        self.stick = adj.get_value() >= adj.get_upper() - adj.get_page_size() - 24

    def _user_scroll(self, *_):
        self._user_scroll_t = time.monotonic()

    def pin_bottom(self):
        """the newest item comes into view and stays there"""
        self.stick = True
        self._user_scroll_t = 0.0
        GLib.idle_add(self._to_bottom)

    def landscape(self):
        """the screen's orientation (the monitor), not the window's shape: a
        window the shell sizes for the keyboard can be wider than tall"""
        mon = self._monitor()
        if mon:
            g = mon.get_geometry()
            return g.width > g.height
        w, h = self.get_width(), self.get_height()
        return bool(w and h) and w > h

    def _monitor(self):
        surf = self.get_surface()
        disp = Gdk.Display.get_default()
        return disp.get_monitor_at_surface(surf) if surf else None

    def _orientation_check(self):
        if self.get_width() and self.get_height():
            land = self.landscape()
            if self._was_landscape is not None and land != self._was_landscape:
                self.hide_keyboard()
            self._was_landscape = land
        return True

    def set_inset(self, pt):
        self.inset.set_size_request(-1, max(0, int(pt)))
        self.pin_bottom()

    def _osk_height(self):
        return int(self.cfg.osk_landscape_pt if self.landscape() else self.cfg.osk_portrait_pt)

    def _active_changed(self, *_):
        if not self.is_active():
            self.release_entry()

    def release_entry(self):
        """drop the entry's focus and make it unfocusable until the next tap"""
        if self.entry.has_focus() or self.get_focus() is self.entry:
            self.set_focus(None)
        self.entry.set_focusable(False)

    def _entry_pressed(self, gesture, n, x, y):
        self.entry.set_focusable(True)   # the text view's own click focuses it
        dev = gesture.get_device()
        self.touch_focus = dev is not None and dev.get_source() == Gdk.InputSource.TOUCHSCREEN
        _debug("entry pressed", x, y, "touch", self.touch_focus, "focus", self.entry.has_focus())
        if self.touch_focus and self.entry.has_focus():
            # focused already (a chip's start): no focus change comes, the
            # keyboard does: keep its space as on a first tap
            GLib.idle_add(lambda: self._entry_focus(True) and False)
        self._touch()

    def _entry_focus(self, on):
        """The keyboard comes with a touch on the entry (GNOME shows it then)."""
        _debug("entry focus", on)
        if self.inset_override >= 0:
            return
        if not on:
            self.set_inset(0)
            self.top_space.set_size_request(-1, 0)
            return
        if not self.touch_focus:
            return
        if self.cfg.osk_mode == "inset":
            self.set_inset(self._osk_height() - int(self.cfg.bottom_strut_pt))
        else:
            # GNOME slides the window up by the keyboard's height (the cursor
            # is under the keyboard's top): the same space above the top row
            # brings the top row back under the top bar
            # never so much that the window could not shrink to the screen
            room = max(0, (self.get_height() or 1140) - 200)
            self.top_space.set_size_request(-1, min(self._osk_height(), room))
            self.pin_bottom()

    def hide_keyboard(self):
        """the keyboard goes before a card comes (no jump under a typing finger)"""
        self.release_entry()
        if self.inset_override < 0:
            self.set_inset(0)
            self.top_space.set_size_request(-1, 0)

    # -- input --------------------------------------------------------------
    def _touch(self):
        if not self.touched:
            self.touched = True
            self.app.first_input()

    def _text(self):
        b = self.entry.get_buffer()
        return b.get_text(b.get_start_iter(), b.get_end_iter(), False)

    def _text_changed(self, buf):
        has = bool(self._text().strip())
        self.placeholder.set_visible(not self._text())
        if has:
            self._touch()
        if not self.busy and self.recorder is None:
            self.round.set_mode("send" if has else "mic")

    def _key(self, ctl, keyval, code, state):
        if keyval in (Gdk.KEY_Return, Gdk.KEY_KP_Enter) and not state & Gdk.ModifierType.SHIFT_MASK:
            self.send()
            return True
        return False

    def _escape(self, ctl, keyval, code, state):
        if keyval not in (Gdk.KEY_Escape, Gdk.KEY_Back):
            return False
        if self.recorder is not None:
            self.recorder.cancel("escape")
            return True
        if self._asr_token is not None:
            self._abandon_asr()
            return True
        if self.pending_card is not None:
            self._cancel_card()
            return True
        return False

    def _round_pressed(self):
        self._touch()
        self.t_press = time.monotonic()
        if self.recorder is not None:
            if self.rec_mode == "tap":
                # the second tap stops on the touch itself, before any
                # gesture could be cancelled
                self.rec_mode = "stopped"
                self.recorder.stop("tap")
            return
        if self.busy:
            return
        if not self._text().strip():
            self.start_listening()

    def _round_released(self):
        held = (time.monotonic() - self.t_press) * 1000 >= self.cfg.mic_hold_ms
        if self.rec_mode == "stopped":
            self.rec_mode = None
            return
        if self.recorder is not None:
            if self.rec_mode == "new":
                if held:
                    self.recorder.stop("hold")    # push-to-talk
                else:
                    self.rec_mode = "tap"         # tap-to-toggle: keeps listening
            return
        if self._asr_token is not None:
            self._abandon_asr()                   # a tap while recognising: stop
            return
        if self.busy:
            if self.cancel_ev is not None:
                self.cancel_ev.set()
            return
        if self._text().strip():
            self.send()

    # -- voice --------------------------------------------------------------
    def start_listening(self):
        if not asr.model_ready(self.cfg):
            # no recording that could not be recognised: say what is missing
            self.add_bubble(_("Voice recognition needs an AI speech model: add one in "
                              "Settings → Extras → Speech recognition. Meanwhile, type."), False, "error")
            return
        self.drop_card("superseded")
        self.hide_keyboard()
        self.asr.preload()   # the model loads while the person speaks
        self.recorder = asr.Recorder(self.cfg)
        self.rec_mode = "new"
        self.round.set_mode("listening")
        self.placeholder.set_label(_("Listening… “Stop” to finish"))
        self.app.set_state("listening")
        try:
            self.recorder.start(self.round.set_level, self._recorded, on_pause=self.asr.speculate)
        except Exception:  # noqa: BLE001
            log.exc("recorder start")
            rec, self.recorder = self.recorder, None
            if rec is not None and rec.pipe is not None:
                rec.cancel("start-failed")
            else:
                self._recorded(None, "start-failed")

    def _recorded(self, u, reason):
        self.recorder = None
        # a finger still on the button: its release belongs to this recording
        self.rec_mode = "stopped" if self.round.is_down() else None
        self.placeholder.set_label(_("Ask or say…"))
        self.round.set_mode("send" if self._text().strip() else "mic")
        if u is None:
            self.app.set_state("idle")
            if reason in ("no-audio", "gst-error", "pipeline-failed", "start-failed"):
                self.add_bubble(_("The microphone does not answer. Try again or type."), False, "error")
            elif reason in ("silence", "cap", "tap", "hold"):
                self.add_bubble(_("I heard nothing. Speak after the tap."), False, "pending")
            elif reason == "escape":
                self.add_bubble(_("Recording stopped."), False, "pending")
            return
        self.busy = True
        self.round.set_mode("stop")
        b = self.add_bubble(_("Recognising…"), True, "pending", "shimmer")
        self.app.set_state("transcribing")
        token = object()
        self._asr_token = (token, b)
        self.asr.transcribe(u, lambda t, info: self._transcribed(b, t, info, token))

    def _abandon_asr(self):
        _token, b = self._asr_token
        self._asr_token = None
        self.busy = False
        if b.get_parent() is self.chat:
            self.chat.remove(b)
        self.add_bubble(_("Stopped."), False, "pending")
        self.round.set_mode("send" if self._text().strip() else "mic")
        self.app.set_state("idle")

    def _transcribed(self, bubble, text, info, token):
        if self._asr_token is None or self._asr_token[0] is not token:
            return  # stopped by the person, or the window went
        self._asr_token = None
        self.busy = False
        if not text:
            if bubble.get_parent() is self.chat:
                self.chat.remove(bubble)
            if info.get("error"):
                self.add_bubble(_("Could not recognise the speech. Try again."), False, "error")
            else:
                self.add_bubble(_("I did not catch that, try again."), False, "pending")
            self.round.set_mode("mic")
            self.app.set_state("idle")
            return
        asr_info = {"engine": info.get("engine"), "ms": info.get("ms"), "wait_ms": info.get("wait_ms"),
                    "audio_s": info.get("audio_s"), "spec": bool(info.get("spec"))}
        bubble.set_text(text)
        # DESIGN's grace: tap the bubble to edit, or "Cancel", within 1.5 s
        grace = {"cancelled": False}
        chip = Gtk.Button(label=_("Cancel"))
        chip.add_css_class("undo-chip")
        chip.set_focusable(False)
        chip.set_halign(Gtk.Align.END)

        def cancel(*_):
            grace["cancelled"] = True
            bubble.remove(chip)
            reqlog.Request(self.cfg, "voice", text, asr_info).finish("cancelled", reason="grace")
        chip.connect("clicked", cancel)
        bubble.append(chip)
        edit = Gtk.GestureClick()

        def to_entry(*_):
            if grace["cancelled"]:
                return
            grace["cancelled"] = True
            self.entry.get_buffer().set_text(text)
            self.chat.remove(bubble)
            # a tap on the bubble means "let me fix it": the entry takes it
            self.entry.set_focusable(True)
            self.touch_focus = True
            self.entry.grab_focus()
        edit.connect("released", to_entry)
        bubble.label.add_controller(edit)

        def go():
            if chip.get_parent() is bubble:
                bubble.remove(chip)
            if not grace["cancelled"]:
                self.ask(text, bubble, "voice", asr_info)
            return False
        GLib.timeout_add(1500, go)

    # -- the empty chat -----------------------------------------------------
    # (questions to the model, as shown; it reads them in either language)
    CHIPS = (C_("question", "How much charge?"), C_("question", "Set an alarm"),
             C_("question", "How do I turn off the phone?"))
    CHIP_PREFILL = {C_("question", "Set an alarm"): C_("question", "Set an alarm for ")}

    def _make_chips(self):
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8, halign=Gtk.Align.END,
                      valign=Gtk.Align.END)
        box.add_css_class("a13-chips")
        for text in self.CHIPS:
            b = Gtk.Button(label=text, halign=Gtk.Align.END)
            b.add_css_class("a13-chip")
            b.set_focusable(False)
            b.connect("clicked", lambda _b, t=text: self._chip(t))
            box.append(b)
        return box

    def drop_chips(self):
        if self.chips is not None:
            self.chat.remove(self.chips)
            self.chips = None

    def _chip(self, text):
        if self.busy or self.recorder is not None or self._asr_token is not None:
            return
        pre = self.CHIP_PREFILL.get(text)
        if pre is None:
            self._touch()
            self.ask(text, self.add_bubble(text, True))
            return
        # the time is the person's: the entry gets the start with the cursor
        # at its end and the focus. GTK asks for the keyboard only on a tap
        # on the text view itself, so no space is kept for it here
        # (touch_focus off); if the keyboard does not come, a tap on the
        # entry brings it and the space (_entry_pressed)
        buf = self.entry.get_buffer()
        buf.set_text(pre)
        buf.place_cursor(buf.get_end_iter())
        self.touch_focus = False
        self.entry.set_focusable(True)
        self.entry.grab_focus()
        _debug("chip prefill", repr(self._text()), "focus", self.entry.has_focus())
        self._touch()   # the model starts loading (as on a tap on the entry)

    # -- requests -----------------------------------------------------------
    def send(self):
        text = self._text().strip()
        if not text or self.busy:
            return
        self.entry.get_buffer().set_text("")
        self.ask(text, self.add_bubble(text, True))

    def ask(self, text, user_bubble, source="typed", asr_info=None):
        self.drop_card("superseded")
        req = reqlog.Request(self.cfg, source, text, asr_info)
        self.busy = True
        self.round.set_mode("stop")
        reply = self.add_bubble("•••", False, "dots")
        t0 = time.monotonic()
        state = {"streaming": False, "done": False}

        def waiting():
            if state["done"] or state["streaming"]:
                return False
            dt = time.monotonic() - t0
            if self.app.facts.building:
                reply.set_text(_("Preparing the reference… Once only, about a minute."), "pending")
            elif not self.app.server_ready():
                # the request waits in app.request() until the server is up
                reply.set_text(_("Loading… The question is taken, an answer is coming."), "pending")
            elif dt >= 12:
                reply.set_text(_("A little longer…"), "pending")
            elif dt >= 4:
                reply.set_text(_("Thinking…"), "pending")
            return True
        GLib.timeout_add(500, waiting)
        self.cancel_ev = self.app.request(
            text,
            on_answer_text=lambda a: GLib.idle_add(self._stream, reply, a, state),
            on_done=lambda res: GLib.idle_add(self._done, reply, res, state, req))

    def _stream(self, bubble, text, state):
        if not state["done"] and text:
            state["streaming"] = True
            bubble.set_text(text)
        return False

    def _done(self, bubble, res, state, req):
        state["done"] = True
        self.busy = False
        self.cancel_ev = None
        self.round.set_mode("send" if self._text().strip() else "mic")
        self.app.set_state("idle")
        try:
            req.model(res, self.app.load_ms_since(req.t0))
        except Exception:  # noqa: BLE001
            log.exc("request log model")
        log.info("reply", kind=res.kind, tool=res.name if res.kind == "tool" else "-")
        if res.kind == "cancelled":
            bubble.set_text(_("Stopped."), "pending")
            req.finish("stopped")
            return False
        via = getattr(res, "via", None)
        if via:
            req.e["via"] = via
        if res.kind == "answer":
            # an answer of the phone's own model while the online service was
            # chosen says so (the service did not answer)
            bubble.set_text(res.name + ("\n" + _("(answered without the internet)") if via == "offline" else ""))
            req.finish("answered")
            return False
        if res.kind != "tool":
            self.chat.remove(bubble)
            if res.kind == "error" and str(res.name).startswith("online: "):
                self.add_bubble(ONLINE_ERRORS.get(str(res.name)[8:], ONLINE_ERRORS["server"]),
                                False, "error")
            elif res.kind == "error" and str(res.name) == "local: no model":
                self.add_bubble(_("No model chosen: Settings → Assistant."), False, "error")
            elif res.kind == "error" and str(res.name).startswith("server"):
                self.add_bubble(_("The model did not answer. Try again."), False, "error")
            else:
                self.add_bubble(_("I did not understand the request. Please say it differently."), False, "error")
            req.finish("error", reason=("%s: %s" % (res.kind, res.name))[:300])
            return False
        if res.name in actions.NO_CONFIRM:
            try:
                line = actions.run_unconfirmed(res.name, res.args)
                bubble.set_text(line)
                req.finish("answered", result=line)
            except actions.Refused as e:
                bubble.set_text(str(e))
                req.finish("not_resolved" if isinstance(e, actions.NotResolved) else "refused", reason=str(e))
            except Exception as e:  # noqa: BLE001
                log.exc("status")
                bubble.set_text(_("Could not find that out. Try again."), "error")
                req.finish("error", reason=repr(e)[:300])
            return False
        try:
            card = actions.card_for(res.name, res.args)
        except actions.Refused as e:
            bubble.set_text(str(e))
            req.finish("not_resolved" if isinstance(e, actions.NotResolved) else "refused", reason=str(e))
            return False
        except Exception as e:  # noqa: BLE001
            log.exc("card")
            bubble.set_text(_("Could not prepare the action. Try again."), "error")
            req.finish("error", reason=repr(e)[:300])
            return False
        self.chat.remove(bubble)
        self.show_card(card)
        self.req = req
        req.e["card"] = card.title
        return False

    # -- cards --------------------------------------------------------------
    def show_card(self, card):
        self.drop_card()
        self.hide_keyboard()
        self.drop_chips()
        view = CardView(card, int(self.cfg.card_guard_ms), self._confirm, self._cancel_card,
                        self._choose)
        self.pending_card = view
        self.chat.append(view)
        self.pin_bottom()
        self.app.set_state("card")

    def drop_card(self, outcome="dismissed"):
        if self.pending_card is not None:
            self.chat.remove(self.pending_card)
            self.pending_card = None
            self.app.set_state("idle")
            req, self.req = self.req, None
            if req is not None and outcome:
                req.finish(outcome)

    def _cancel_card(self):
        title = self.pending_card.card.title if self.pending_card else ""
        self.drop_card("cancelled")
        self.add_bubble(_("Cancelled: %s.") % (title[:1].lower() + title[1:]) if title else _("Cancelled."),
                        False, "pending")

    def _choose(self, sub):
        req, self.req = self.req, None
        if self.pending_card is not None:
            self.chat.remove(self.pending_card)
            self.pending_card = None
        self.show_card(sub)
        self.req = req
        if req is not None:
            req.e["card"] = sub.title

    def _confirm(self, view):
        card, edited = view.card, view.edited()
        req, self.req = self.req, None
        self.drop_card(None)
        bubble = self.add_bubble("•••", False, "dots")

        def run():
            try:
                line, undo = card.run(edited) if card.editable is not None else card.run()
                return line, undo, None
            except actions.Refused as e:
                return str(e), None, "refused: " + str(e)
            except Exception as e:  # noqa: BLE001
                log.exc("action %s" % card.title.split(":")[0])
                return None, None, repr(e)[:300]

        def finish(line, undo, err):
            launch = system.LAUNCH.get("result")
            if req is not None:
                if err is None:
                    req.finish("confirmed", result=line, launch=launch)
                else:
                    req.finish("error", reason=err, result=line, launch=launch)
            self._ran(bubble, line, undo, card if err is None else None)
            return False

        if card.opens_app:
            # on the main loop: the launch context asks the compositor for an
            # activation token, so the app comes to the front
            try:
                system.set_launch_context(self.get_display().get_app_launch_context())
            except Exception:  # noqa: BLE001
                log.exc("launch context")
                system.set_launch_context(None)
            finish(*run())
            system.LAUNCH["ctx"] = None
            return

        def work():
            res = run()
            GLib.idle_add(finish, *res)
        system.LAUNCH["result"] = None
        threading.Thread(target=work, daemon=True).start()

    def _ran(self, bubble, line, undo, card=None):
        if line is None:
            self.chat.remove(bubble)
            self.add_bubble(_("Could not do it. Try again."), False, "error")
            return False
        bubble.set_text(line)
        # an opened app comes to the front with its activation token; the
        # assistant stays open behind it, like any other app
        if undo is not None:
            chip = Gtk.Button(label=_("Undo"))
            chip.add_css_class("undo-chip")
            chip.set_focusable(False)
            chip.set_halign(Gtk.Align.START)

            def do_undo(_b):
                bubble.remove(chip)
                try:
                    undo()
                    bubble.set_text(line + " " + _("Undone."), "pending")
                except Exception:  # noqa: BLE001
                    log.exc("undo")
                    self.error_line()
            chip.connect("clicked", do_undo)
            bubble.append(chip)
        if card is not None and card.after is not None:
            # more comes later (the shell typing the SMS text into Chatty)
            after, card.after = card.after, None
            try:
                after(lambda new: bubble.set_text(new))
            except Exception:  # noqa: BLE001
                log.exc("after")
        return False

    # -- bubbles ------------------------------------------------------------
    def add_bubble(self, text, mine, *classes):
        self.drop_chips()
        b = Bubble(text, mine, *classes)
        self.chat.append(b)
        self.pin_bottom()
        return b

    def error_line(self):
        self.add_bubble(_("That did not work, try again."), False, "error")

    def set_status(self, text):
        if text:
            self.statusline.set_text(text)
        self.statusline.set_visible(bool(text))
        if text:
            self.pin_bottom()

    def set_loading(self, frac):
        if frac is None:
            self.loadline.set_visible(False)
        else:
            self.loadline.set_visible(True)
            self.loadline.set_fraction(frac)

    def demo(self, what):
        """screenshots only (A13_ASSISTANT_DEMO=chat|card|empty): sample
        content, no model; empty: the chips as on a fresh open"""
        if what == "empty":
            return
        self.touched = True
        self.add_bubble("Какой заряд?", True)
        self.add_bubble("Заряд 76 %, заряжается.", False)
        self.add_bubble("Как выключить телефон?", True)
        self.add_bubble("Держите кнопку питания сбоку справа около секунды и выберите «Выключить».", False)
        self.add_bubble("разбуди меня в 6:30 по будням", True)
        if what == "card":
            self.show_card(actions.Card("Будильник на 06:30 по будням", "Поставить",
                                        lambda: ("Готово (демо).", None)))

    def _on_close(self, *_):
        self.drop_card()
        if self.recorder is not None:
            self.recorder.cancel("close")
        self._asr_token = None
        self.asr.close()
        if self.cancel_ev is not None:
            self.cancel_ev.set()
        return False


# the online service's failures in plain words (api.py's categories)
ONLINE_ERRORS = {
    "no_network": _("No internet."), "dns": _("The service's address was not found."),
    "tls": _("The service failed the security check (certificate)."),
    "timeout": _("The service did not answer in time."), "auth": _("Wrong service key."),
    "billing": _("The service refused: payment or limit."),
    "no_model": _("The service has no such model."),
    "rate": _("Too many requests, try later."), "server": _("The service is not working now."),
    "format": _("The service answered in a way I could not read."),
    "bad_url": _("The service's address is wrong."),
    "no_key": _("No service key: Settings → Assistant."),
    "refused": _("The service does not accept connections."),
}

__all__ = ["Window", "pipeline"]
