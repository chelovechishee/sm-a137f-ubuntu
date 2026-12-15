# SPDX-License-Identifier: GPL-2.0-or-later
"""The executor: the allow-list of actions, what each card says, and what
runs after the tap.

Rules (the user's, 2026-11-27):
- every action that changes anything shows a card with the exact action and
  its arguments and runs only after a tap on its button;
- NO_CONFIRM below is the only exemption list (reading and showing);
- no action deletes, overwrites, installs or runs commands; anything not in
  ACTIONS is refused;
- arguments are checked again here (enums, ranges, formats), whatever the
  grammar let through; subprocesses get argv lists, model text never runs.
"""
import re

from . import contacts, system
from .i18n import C_, _

# The only actions that run without a confirmation card: they read and show,
# there is nothing to undo. (A plain text answer is not an action at all.)
NO_CONFIRM = {"get_status"}

# the words of the cards and lines: English, translated (i18n.py)
DAYS = {"mon": C_("weekday, short", "Mon"), "tue": C_("weekday, short", "Tue"),
        "wed": C_("weekday, short", "Wed"), "thu": C_("weekday, short", "Thu"),
        "fri": C_("weekday, short", "Fri"), "sat": C_("weekday, short", "Sat"),
        "sun": C_("weekday, short", "Sun")}
WEEKDAYS = ["mon", "tue", "wed", "thu", "fri"]
APPS = {"phone": C_("app name", "Calls"), "messages": C_("app name", "Chats (SMS)"),
        "contacts": C_("app name", "Contacts"), "clocks": C_("app name", "Clocks"),
        "calendar": C_("app name", "Calendar"), "calculator": C_("app name", "Calculator"),
        "files": C_("app name", "Files"), "browser": C_("app name", "Browser"),
        "photos": C_("app name", "Photos"), "music": C_("app name", "Music"),
        "video": C_("app name", "Videos"), "settings": C_("app name", "Settings"),
        "text_editor": C_("app name", "Text Editor"), "resources": C_("app name", "Resources"),
        "disk_usage": C_("app name", "Disk Usage"), "camera": C_("app name", "Camera"),
        "compass": C_("app name", "Compass"), "maps": C_("app name", "Maps"),
        "weather": C_("app name", "Weather"), "recorder": C_("app name", "Sound Recorder")}
PAGES = {"wifi": C_("settings page", "Wi-Fi"), "bluetooth": C_("settings page", "Bluetooth"),
         "display": C_("settings page", "Display"), "sound": C_("settings page", "Sound"),
         "power": C_("settings page", "Power"), "notifications": C_("settings page", "Notifications"),
         "accessibility": C_("settings page", "Accessibility"),
         "appearance": C_("settings page", "Appearance"),
         "datetime": C_("settings page", "Date & Time"), "apps": C_("settings page", "Apps"),
         "about": C_("settings page", "About"), "privacy": C_("settings page", "Privacy"),
         "lock_screen": C_("settings page", "Lock Screen"),
         "battery": C_("settings page", "Battery"),
         "face": C_("settings page", "Face & Unlock"),
         "assistant": C_("settings page", "Assistant"), "extras": C_("settings page", "Extras")}
FEATURES = {"wifi": C_("feature", "Wi-Fi"), "bluetooth": C_("feature", "Bluetooth"),
            "airplane_mode": C_("feature", "airplane mode"),
            "dark_style": C_("feature", "dark style"),
            "do_not_disturb": C_("feature", "Do Not Disturb")}
ORIENT = {"portrait": _("Rotate the screen: portrait"),
          "landscape": _("Rotate the screen: landscape"), "toggle": _("Rotate the screen")}


class Refused(Exception):
    """a reply the executor will not act on; str() is the line to show"""


class NotResolved(Refused):
    """a well-formed request whose target is not there (no such contact, the
    app is not installed); logged as not_resolved"""


def days_text(days):
    days = list(days or [])
    if not days:
        return ""
    if days == WEEKDAYS:
        return " " + C_("alarm days", "on weekdays")
    if days == ["sat", "sun"]:
        return " " + C_("alarm days", "at weekends")
    if len(days) == 7:
        return " " + C_("alarm days", "every day")
    return " (" + ", ".join(DAYS[d] for d in days) + ")"


def dur_text(h, m, s):
    parts = []
    if h:
        parts.append(C_("duration", "%d h") % h)
    if m:
        parts.append(C_("duration", "%d min") % m)
    if s:
        parts.append(C_("duration", "%d s") % s)
    return " ".join(parts) or C_("duration", "%d s") % 0


class Card:
    """What the confirmation card shows and does.
    title: the action in plain words with its arguments; detail: a second
    line (e.g. the number's last digits); button: the confirm label;
    choices: [(label, Card)] when the person must pick first (several
    contacts); editable: the SMS text the person may change; opens_app: the
    action brings another app to the front in its own window (the assistant
    stays open behind it);
    run(): does it, returns (result line, undo or None)."""

    def __init__(self, title, button, run, detail="", editable=None, choices=None, opens_app=False):
        self.title, self.button, self._run = title, button, run
        self.detail, self.editable, self.choices = detail, editable, choices
        self.opens_app = opens_app
        # after(update): set by run() when more comes later on the main loop
        # (the shell typing the SMS text into Chatty); update(line) replaces
        # the result line
        self.after = None

    def run(self, edited=None):
        return self._run(edited) if self.editable is not None else self._run()


def _int(v, lo, hi, refusal):
    try:
        v = int(v)
    except (TypeError, ValueError):
        raise Refused(refusal)
    if not lo <= v <= hi:
        raise Refused(refusal)
    return v


# what the person says for themselves (in the model's language)
SELF_WORDS = {"me", "myself", "my number", "to me",
              "мне", "себе", "я", "меня", "мой номер", "на мой номер", "самому себе", "сам себе",
              "самой себе", "мне самому", "мне самой"}


def _contact_cards(to, make):
    """call/sms: resolve the name; one match -> its card, several -> choices"""
    to = (to or "").strip()
    if not to:
        raise Refused(_("I did not understand to whom."))
    if to.lower().strip(" .!") in SELF_WORDS:
        # the phone's own number is not readable from the SIM here
        raise NotResolved(_("The phone does not know its own number. Say to whom: for example, "
                              "“text my daughter …”."))
    found = contacts.find(to)
    if not found:
        raise NotResolved(_("No contact “%s” in the address book.") % to)
    cards = [make(name, number) for name, number in found]
    if len(cards) == 1:
        return cards[0]
    return Card(_("Who did you mean?"), "", None,
                choices=[("%s, …%s" % (n, num[-4:]), c) for (n, num), c in zip(found, cards)])


def sms_line(typed, copied):
    """the result line after Chatty opened: typed is the shell's TypeText
    answer (None: not asked)"""
    if typed == "typed":
        return _("Opened the chat in “Chats” and typed the text. Check it and tap “Send”.")
    if typed == "not-empty" or not copied:
        return _("Opened the chat in “Chats”: check the text and tap “Send”.")
    return _("Opened the chat in “Chats”. Check the text and tap “Send”. "
             "If the field is empty: the text is copied, hold a finger on the field "
             "and choose “Paste”.")


def card_for(tool, args):
    """canonical (tool, args) -> Card (or Refused). get_status is not here:
    it runs at once (NO_CONFIRM)."""
    args = args or {}
    if tool == "call":
        def make(name, number):
            return Card(_("Call: %s") % name, C_("button", "Call"),
                        lambda: (system.dial(number), (_("Calling: %s") % name, None))[1],
                        detail=_("number …%s") % number[-4:] if len(number) >= 4 else number,
                        opens_app=True)
        return _contact_cards(args.get("to"), make)
    if tool == "send_sms":
        text = (args.get("text") or "").strip()
        if not text:
            raise Refused(_("I did not understand the text of the message."))

        def make(name, number):
            card = None

            def go(edited):
                body = (edited or text).strip()
                copied, chatty = system.sms_draft(number, body)
                if chatty and len(body) <= system.TYPE_TEXT_MAX and system.type_text_available():
                    card.after = lambda update: system.type_text(
                        system.CHATTY, body, lambda r: update(sms_line(r, copied)))
                    return _("Opened the chat in “Chats”, typing the text…"), None
                return sms_line(None, copied), None
            card = Card(_("SMS: %s") % name, C_("button", "Open in “Chats”"), go,
                        detail=_("number …%s") % number[-4:], editable=text, opens_app=True)
            return card
        return _contact_cards(args.get("to"), make)
    if tool == "set_alarm":
        t = str(args.get("time", ""))
        if not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", t):
            raise Refused(_("I did not understand the time of the alarm."))
        days = [d for d in system.DAY_INDEX if d in set(args.get("days") or [])]
        label = (args.get("label") or "").strip()[:60]
        title = _("Alarm at %s") % t + days_text(days)
        detail = _("“%s”") % label if label else (_("once") if not days else "")

        def go():
            undo = system.alarm_add(t, days, label)
            return _("Done: alarm at %s.") % (t + days_text(days)), undo
        return Card(title, C_("button", "Set"), go, detail=detail)
    if tool == "set_timer":
        bad = _("I did not understand the duration.")
        h = _int(args.get("hours") or 0, 0, 23, bad)
        m = _int(args.get("minutes") or 0, 0, 59 if h else 999, bad)
        s = _int(args.get("seconds") or 0, 0, 59 if (h or m) else 3600, bad)
        total = h * 3600 + m * 60 + s
        if not 1 <= total <= 24 * 3600:
            raise Refused(_("I did not understand how long the timer is."))
        d = dur_text(h, m, s)

        def go():
            undo = system.timer_start(total, _("Timer %s") % d)
            return _("Timer for %s started.") % d, undo
        return Card(_("Timer for %s") % d, C_("button", "Start"), go)
    if tool == "open_app":
        app = args.get("app")
        if app not in APPS:
            raise Refused(_("I do not know such an app."))
        if system.app_info(app) is None:
            raise NotResolved(_("The app “%s” is not installed.") % APPS[app])

        def go():
            system.open_app(app)
            return _("Opening: %s.") % APPS[app], None
        return Card(_("Open the app “%s”") % APPS[app], C_("button", "Open"), go, opens_app=True)
    if tool == "open_settings":
        page = args.get("page")
        if page not in PAGES:
            raise Refused(_("I do not know such a part of Settings."))

        def go():
            system.open_settings(page)
            return _("Opening Settings: %s.") % PAGES[page], None
        return Card(_("Open Settings: %s") % PAGES[page], C_("button", "Open"), go, opens_app=True)
    if tool == "toggle":
        f = args.get("feature")
        if f not in FEATURES or not isinstance(args.get("on"), bool):
            raise Refused(_("I did not understand what to turn on."))
        on = args["on"]
        title = (_("Turn on %s") if on else _("Turn off %s")) % FEATURES[f]
        verb = C_("button", "Turn on") if on else C_("button", "Turn off")

        def go():
            undo = system.toggle(f, on)
            return (_("Turned on: %s.") if on else _("Turned off: %s.")) % FEATURES[f], undo
        return Card(title, verb, go)
    if tool in ("set_volume", "set_brightness"):
        vol = tool == "set_volume"
        level = _("Volume: %d %%") if vol else _("Brightness: %d %%")
        ch = args.get("change")
        allowed = ("up", "down", "mute", "unmute") if vol else ("up", "down")
        if args.get("level") is not None:
            lvl = _int(args["level"], 0, 100, _("I did not understand the level."))
            title, kw = level % lvl, {"level": lvl}
        elif ch in allowed:
            title = {"up": _("Volume: up") if vol else _("Brightness: up"),
                     "down": _("Volume: down") if vol else _("Brightness: down"),
                     "mute": _("Mute the sound"), "unmute": _("Unmute the sound")}[ch]
            kw = {"change": ch}
        else:
            raise Refused(_("I did not understand what volume to set.") if vol else
                          _("I did not understand what brightness to set."))

        def go():
            pct, undo = (system.volume_set if vol else system.brightness_set)(**kw)
            if kw.get("change") in ("mute", "unmute"):
                return (_("Sound off.") if kw["change"] == "mute" else _("Sound on.")), undo
            return (level % pct + "." if pct is not None else _("Done.")), undo
        return Card(title, C_("button", "Do it"), go)
    if tool == "rotate_screen":
        o = args.get("orientation")
        if o not in ORIENT:
            raise Refused(_("I did not understand how to rotate the screen."))

        def go():
            new, undo = system.rotate(o)
            return (_("The screen is in landscape.") if new % 2 else
                    _("The screen is in portrait.")), undo
        return Card(ORIENT[o], C_("button", "Rotate"), go)
    raise Refused(_("I cannot do that."))


STATUS_WHAT = {"battery", "memory", "storage", "network", "wifi", "bluetooth", "time", "date"}


def run_unconfirmed(tool, args):
    """the NO_CONFIRM actions -> the line to show"""
    if tool not in NO_CONFIRM:
        raise Refused(_("I cannot do that."))
    w = (args or {}).get("what")
    if w not in STATUS_WHAT:
        raise Refused(_("I do not know how to find that out."))
    return system.status(w)
