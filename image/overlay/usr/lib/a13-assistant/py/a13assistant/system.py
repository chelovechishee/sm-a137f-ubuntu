# SPDX-License-Identifier: GPL-2.0-or-later
"""What the executor does on the phone: small, separate functions over
D-Bus, GSettings and a few commands (argv lists, never a shell). Each change
returns an undo callable where one makes sense. The journal gets only which
app was launched and how (never a number or a text).

Launching another app: the assistant runs in its own systemd unit
(a13-assistant.service), so a plain child would die with it when the window
closes. Apps are therefore started through D-Bus activation (each in its own
unit), and a process we must exec ourselves is moved into its own
app-a13assistant-*.scope at once. The launch context comes from the window
(LAUNCH["ctx"], a GdkAppLaunchContext), so the app gets an XDG activation
token and comes to the front."""
import datetime
import glob
import os
import shutil
import subprocess
import threading
import time
import urllib.parse
import uuid

from gi.repository import Gio, GLib

from . import config, log
from .i18n import C_, _

SESSION = None
SYSTEM = None


def _bus(system=False):
    global SESSION, SYSTEM
    if system:
        if SYSTEM is None:
            SYSTEM = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
        return SYSTEM
    if SESSION is None:
        SESSION = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    return SESSION


def call(name, path, iface, method, args=None, reply=None, system=False, timeout=5000):
    r = _bus(system).call_sync(name, path, iface, method, args,
                               GLib.VariantType(reply) if reply else None,
                               Gio.DBusCallFlags.NONE, timeout, None)
    return r.unpack() if r is not None else None


def get_prop(name, path, iface, prop, system=False):
    return call(name, path, "org.freedesktop.DBus.Properties", "Get",
                GLib.Variant("(ss)", (iface, prop)), "(v)", system)[0]


def set_prop(name, path, iface, prop, value, system=False):
    call(name, path, "org.freedesktop.DBus.Properties", "Set",
         GLib.Variant("(ssv)", (iface, prop, value)), None, system)


# ------------------------------------------------------------- launching --
LAUNCH = {"ctx": None, "result": None}


def _note(result):
    LAUNCH["result"] = result
    log.info("launch", result=result)


def _scope_pid(pid, name):
    """move a process we started into its own transient scope (out of the
    assistant's unit), as GNOME Shell does for the apps it starts"""
    unit = "app-a13assistant-%s-%d.scope" % (name, pid)
    try:
        call("org.freedesktop.systemd1", "/org/freedesktop/systemd1", "org.freedesktop.systemd1.Manager",
             "StartTransientUnit",
             GLib.Variant("(ssa(sv)a(sa(sv)))", (unit, "fail", [
                 ("PIDs", GLib.Variant("au", [pid])),
                 ("CollectMode", GLib.Variant("s", "inactive-or-failed"))], [])), "(o)")
        return True
    except GLib.Error as e:
        log.info("scope failed", unit=unit, error=e.message[:80])
        return False


def _token(info):
    ctx = LAUNCH["ctx"]
    if ctx is None:
        return None
    try:
        return ctx.get_startup_notify_id(info, [])
    except Exception:  # noqa: BLE001
        log.exc("activation token")
        return None


def spawn_scoped(argv, name, info=None):
    """exec argv in its own scope; the activation token goes in the
    environment (GApplication forwards it to a running instance)"""
    env = dict(os.environ)
    tok = _token(info) if info is not None else None
    if tok:
        env["XDG_ACTIVATION_TOKEN"] = tok
    p = subprocess.Popen(argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         start_new_session=True, env=env)
    _scope_pid(p.pid, name)
    threading.Thread(target=p.wait, daemon=True).start()
    _note("ok exec %s" % name)
    return p


def _launched(_ctx, info, platform_data):
    """a desktop file GIO had to exec (not D-Bus activatable): give it a scope.
    GIO also emits this for a D-Bus activation, with pid 0: never scope that
    (systemd reads PID 0 as the caller, which moved the assistant itself into
    app-a13assistant-<app>-0.scope)."""
    try:
        pid = platform_data.lookup_value("pid", None)
        if pid is not None and pid.get_int32() > 0:
            _scope_pid(pid.get_int32(), (info.get_id() or "app").replace(".desktop", ""))
    except Exception:  # noqa: BLE001
        log.exc("launched")


def set_launch_context(ctx):
    if ctx is not None:
        ctx.connect("launched", _launched)
    LAUNCH["ctx"] = ctx
    LAUNCH["result"] = None


def _platform(info):
    """platform data for a D-Bus call into a GApplication: the activation
    token (GTK sets it as the startup id, so the window it presents next comes
    to the front) and the working directory"""
    pd = {"cwd": GLib.Variant("ay", os.path.expanduser("~").encode() + b"\0")}
    tok = _token(info) if info is not None else None
    if tok:
        pd["activation-token"] = GLib.Variant("s", tok)
        pd["desktop-startup-id"] = GLib.Variant("s", tok)
    return pd


def _app_id(info):
    return (info.get_id() or "").removesuffix(".desktop")


def _app_path(app_id):
    return "/" + app_id.replace(".", "/").replace("-", "_")


# The D-Bus calls below are synchronous, so a refusal is seen (GIO's own
# D-Bus launch is fire-and-forget: it said "ok" for every Open that Chatty
# refused). The bus starts a service that is not running; 12 s covers
# Chatty's ~8 s cold start.
APP_TIMEOUT = 12000


def app_activate(info):
    """org.freedesktop.Application.Activate with the token"""
    aid = _app_id(info)
    call(aid, _app_path(aid), "org.freedesktop.Application", "Activate",
         GLib.Variant("(a{sv})", (_platform(info),)), None, timeout=APP_TIMEOUT)
    _note("ok activate %s" % aid)


def app_action(info, action, params):
    """org.freedesktop.Application.ActivateAction (params: a list of Variants)"""
    aid = _app_id(info)
    call(aid, _app_path(aid), "org.freedesktop.Application", "ActivateAction",
         GLib.Variant("(sava{sv})", (action, params, _platform(info))), None, timeout=APP_TIMEOUT)
    _note("ok action %s %s" % (aid, action))


def app_command_line(info, args):
    """org.gtk.Application.CommandLine: what `app ARGS` sends to a running
    instance, with the token. For an app that takes URIs only on its command
    line (Chatty: HANDLES_COMMAND_LINE without HANDLES_OPEN, so a D-Bus Open
    is refused with NotSupported)."""
    aid = _app_id(info)
    argv = [a.encode() + b"\0" for a in [aid] + list(args)]
    call(aid, _app_path(aid), "org.gtk.Application", "CommandLine",
         GLib.Variant("(oaaya{sv})", ("/org/a13/Assistant/CommandLine", argv, _platform(info))),
         "(i)", timeout=APP_TIMEOUT)
    _note("ok cmdline %s" % aid)


def launch_info(info, uris=None):
    """launch a desktop app (with URIs); raises on failure, notes the result.
    A D-Bus activatable app gets our own synchronous Activate/Open (an error
    falls back to its Exec line); others are exec'd by GIO in their own scope."""
    if info.get_boolean("DBusActivatable"):
        aid = _app_id(info)
        try:
            if uris:
                call(aid, _app_path(aid), "org.freedesktop.Application", "Open",
                     GLib.Variant("(asa{sv})", (uris, _platform(info))), None, timeout=APP_TIMEOUT)
                _note("ok open %s" % aid)
            else:
                app_activate(info)
            return
        except GLib.Error as e:
            log.info("dbus launch failed", app=aid, error=e.message[:120])
    try:
        ok = info.launch_uris(uris, LAUNCH["ctx"]) if uris else info.launch([], LAUNCH["ctx"])
    except GLib.Error as e:
        _note("error exec %s: %s" % (info.get_id(), e.message[:120]))
        raise
    if not ok:
        _note("error exec %s: launch returned false" % info.get_id())
        raise RuntimeError("launch failed")
    _note("ok exec %s" % info.get_id())


def run(argv, timeout=5):
    try:
        p = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                           timeout=timeout, text=True)
        return p.returncode, p.stdout
    except (OSError, subprocess.TimeoutExpired):
        return -1, ""


def has_owner(name):
    try:
        return call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
                    "NameHasOwner", GLib.Variant("(s)", (name,)), "(b)")[0]
    except GLib.Error:
        return False


# ---------------------------------------------------------------- toggles --
RFKILL = ("org.gnome.SettingsDaemon.Rfkill", "/org/gnome/SettingsDaemon/Rfkill",
          "org.gnome.SettingsDaemon.Rfkill")


def wifi_get():
    return bool(get_prop("org.freedesktop.NetworkManager", "/org/freedesktop/NetworkManager",
                         "org.freedesktop.NetworkManager", "WirelessEnabled", system=True))


def wifi_set(on):
    rc, _ = run(["nmcli", "radio", "wifi", "on" if on else "off"])
    if rc != 0:
        set_prop("org.freedesktop.NetworkManager", "/org/freedesktop/NetworkManager",
                 "org.freedesktop.NetworkManager", "WirelessEnabled", GLib.Variant("b", on), system=True)


def bt_get():
    return not get_prop(*RFKILL, "BluetoothAirplaneMode")


def bt_set(on):
    set_prop(*RFKILL, "BluetoothAirplaneMode", GLib.Variant("b", not on))


def airplane_get():
    return bool(get_prop(*RFKILL, "AirplaneMode"))


def airplane_set(on):
    set_prop(*RFKILL, "AirplaneMode", GLib.Variant("b", on))


def _iface():
    return Gio.Settings.new("org.gnome.desktop.interface")


def dark_get():
    return _iface().get_string("color-scheme") == "prefer-dark"


def dark_set(on):
    s = _iface()
    s.set_string("color-scheme", "prefer-dark" if on else "default")
    Gio.Settings.sync()


def dnd_get():
    return not Gio.Settings.new("org.gnome.desktop.notifications").get_boolean("show-banners")


def dnd_set(on):
    Gio.Settings.new("org.gnome.desktop.notifications").set_boolean("show-banners", not on)
    Gio.Settings.sync()


TOGGLES = {"wifi": (wifi_get, wifi_set), "bluetooth": (bt_get, bt_set),
           "airplane_mode": (airplane_get, airplane_set), "dark_style": (dark_get, dark_set),
           "do_not_disturb": (dnd_get, dnd_set)}


def toggle(feature, on):
    get, put = TOGGLES[feature]
    try:
        before = get()
    except GLib.Error:
        before = None
    put(on)
    if before is None or before == on:
        return None
    return lambda: put(before)


# ----------------------------------------------------------------- volume --
SINK = "@DEFAULT_AUDIO_SINK@"


def volume_get():
    rc, out = run(["wpctl", "get-volume", SINK])
    if rc != 0:
        return None, None
    parts = out.split()
    try:
        return float(parts[1]), "[MUTED]" in out
    except (IndexError, ValueError):
        return None, None


def volume_set(level=None, change=None):
    """-> (new percent or None, undo)"""
    before, muted = volume_get()
    if change == "mute":
        run(["wpctl", "set-mute", SINK, "1"])
    elif change == "unmute":
        run(["wpctl", "set-mute", SINK, "0"])
    elif change in ("up", "down"):
        run(["wpctl", "set-mute", SINK, "0"])
        run(["wpctl", "set-volume", "-l", "1.0", SINK, "10%+" if change == "up" else "10%-"])
    else:
        run(["wpctl", "set-mute", SINK, "0"])
        run(["wpctl", "set-volume", "-l", "1.0", SINK, "%.2f" % (max(0, min(100, int(level))) / 100)])
    after, _ = volume_get()

    def undo():
        if before is not None:
            run(["wpctl", "set-volume", "-l", "1.0", SINK, "%.2f" % before])
        if muted is not None:
            run(["wpctl", "set-mute", SINK, "1" if muted else "0"])
    return (round(after * 100) if after is not None else None), undo


# ------------------------------------------------------------- brightness --
def _backlight():
    devs = sorted(glob.glob("/sys/class/backlight/*"))
    return devs[0] if devs else None


def brightness_get():
    d = _backlight()
    if not d:
        return None, None
    try:
        return int(open(d + "/brightness").read()), int(open(d + "/max_brightness").read())
    except (OSError, ValueError):
        return None, None


def _brightness_put(raw):
    d = _backlight()
    call("org.freedesktop.login1", "/org/freedesktop/login1/session/auto",
         "org.freedesktop.login1.Session", "SetBrightness",
         GLib.Variant("(ssu)", ("backlight", os.path.basename(d), raw)), None, system=True)


def brightness_set(level=None, change=None):
    cur, mx = brightness_get()
    if cur is None:
        raise RuntimeError("no backlight")
    if change == "up":
        new = cur + mx * 15 // 100
    elif change == "down":
        new = cur - mx * 15 // 100
    else:
        new = mx * max(0, min(100, int(level))) // 100
    new = max(mx * 5 // 100, min(mx, new))  # never darker than 5 %
    _brightness_put(new)
    return round(100 * new / mx), (lambda: _brightness_put(cur))


# --------------------------------------------------------------- rotation --
STATE_SIG = "(ua((ssss)a(siiddada{sv})a{sv})a(iiduba(ssss)a{sv})a{sv})"
DC = ("org.gnome.Mutter.DisplayConfig", "/org/gnome/Mutter/DisplayConfig",
      "org.gnome.Mutter.DisplayConfig")


def _display_state():
    return call(*DC, "GetCurrentState", None, STATE_SIG)


def transform_get():
    serial, monitors, logicals, _ = _display_state()
    builtin = next((m[0][0] for m in monitors if m[2].get("is-builtin")), None)
    for x, y, scale, t, primary, specs, _p in logicals:
        if (builtin and any(s[0] == builtin for s in specs)) or (not builtin and primary):
            return t
    return 0


def transform_set(transform):
    serial, monitors, logicals, _ = _display_state()
    mode_of, builtin = {}, None
    for (connector, _v, _p, _s), modes, props in monitors:
        cur = next((m for m in modes if m[6].get("is-current")), None) or \
            next((m for m in modes if m[6].get("is-preferred")), modes[0])
        mode_of[connector] = cur[0]
        if props.get("is-builtin"):
            builtin = connector
    cfg = []
    for x, y, scale, t, primary, specs, _p in logicals:
        conns = [s[0] for s in specs]
        ours = (builtin in conns) if builtin else primary
        cfg.append((x, y, scale, transform if ours else t, primary,
                    [(c, mode_of[c], {}) for c in conns]))
    call(*DC, "ApplyMonitorsConfig",
         GLib.Variant("(uua(iiduba(ssa{sv}))a{sv})", (serial, 1, cfg, {})), None)


def rotate(orientation):
    before = transform_get()
    if orientation == "toggle":
        new = 0 if before % 2 else 3
    else:
        new = 0 if orientation == "portrait" else 3  # 3: the camera on the left
    if new != before:
        transform_set(new)
    return new, (lambda: transform_set(before)) if new != before else None


# ------------------------------------------------------------------- apps --
APP_IDS = {
    "phone": ["org.gnome.Calls"], "messages": ["sm.puri.Chatty"],
    "contacts": ["org.gnome.Contacts"], "clocks": ["org.gnome.clocks"],
    "calendar": ["org.gnome.Calendar"], "calculator": ["org.gnome.Calculator"],
    "files": ["org.gnome.Nautilus"],
    "browser": ["google-chrome", "com.google.Chrome", "org.gnome.Epiphany", "firefox"],
    "photos": ["org.gnome.Loupe", "org.gnome.eog", "org.gnome.Shotwell", "shotwell"],
    "camera": ["org.gnome.Snapshot"], "compass": ["org.a13.Compass"],
    "music": ["org.gnome.Decibels", "org.gnome.Music", "rhythmbox", "org.gnome.Rhythmbox3"],
    "video": ["org.gnome.Showtime", "org.gnome.Totem"], "settings": ["org.gnome.Settings"],
    "maps": ["org.gnome.Maps"], "weather": ["org.gnome.Weather"],
    "recorder": ["org.gnome.SoundRecorder"],
    "text_editor": ["org.gnome.TextEditor", "org.gnome.gedit"],
    # hidden from the grid: only the owner's fine-tuned model names them
    "resources": ["net.nokyan.Resources", "org.gnome.SystemMonitor"], "disk_usage": ["org.gnome.baobab"],
}
HIDDEN_APPS = ("resources", "disk_usage")


def app_info(app):
    for i in APP_IDS.get(app, []):
        try:
            info = Gio.DesktopAppInfo.new(i + ".desktop")
        except TypeError:
            info = None
        if info is not None:
            return info
    return None


def open_app(app):
    info = app_info(app)
    if info is None:
        raise LookupError(app)
    launch_info(info)


PANELS = {"wifi": "wifi", "bluetooth": "bluetooth", "display": "display", "sound": "sound",
          "power": "power", "notifications": "notifications", "accessibility": "universal-access",
          "appearance": "background", "datetime": "system", "apps": "applications", "about": "system",
          "privacy": "privacy", "lock_screen": "background", "battery": "a13-battery",
          "face": "a13-face", "assistant": "a13-assistant", "extras": "a13-extras"}
# our panels show only when what they talk to is installed (Settings'
# shell/cc-panel-loader.c, cc-a13-panels.patch)
PANEL_NEEDS = {"a13-battery": "/usr/bin/a13-battery-report",
               "a13-face": "/usr/share/dbus-1/system-services/org.a13.Face.service"}


def apps_available():
    """the open_app names whose app is installed (the generic prompt's list)"""
    return [a for a in APP_IDS if a not in HIDDEN_APPS and app_info(a) is not None]


def pages_available():
    out = []
    for page, panel in PANELS.items():
        need = PANEL_NEEDS.get(panel)
        if need and not os.path.exists(need):
            continue
        out.append(page)
    return out


def open_settings(page):
    """Settings' own "launch-panel" action over D-Bus (as GNOME Shell's search
    does): activated in its own unit, with the activation token"""
    panel = PANELS.get(page, "")
    try:
        info = Gio.DesktopAppInfo.new("org.gnome.Settings.desktop")
    except TypeError:
        info = None
    pdata = {}
    tok = _token(info) if info is not None else None
    if tok:
        pdata["activation-token"] = GLib.Variant("s", tok)
        pdata["desktop-startup-id"] = GLib.Variant("s", tok)
    try:
        call("org.gnome.Settings", "/org/gnome/Settings", "org.freedesktop.Application", "ActivateAction",
             GLib.Variant("(sava{sv})", ("launch-panel", [GLib.Variant("(sav)", (panel, []))], pdata)),
             None, timeout=8000)
        _note("ok dbus org.gnome.Settings launch-panel %s" % panel)
    except GLib.Error as e:
        _note("error dbus org.gnome.Settings: %s" % e.message[:120])
        spawn_scoped(["gnome-control-center", panel], "gnome-control-center", info)


# ------------------------------------------------------------ calls, sms --
def phone_number(number):
    """what a tel:/sms: handler parses: + and digits only"""
    n = "".join(ch for ch in number if ch.isdigit())
    return ("+" + n) if number.strip().startswith("+") else n


def dial(number):
    """Calls' own "dial" action over D-Bus (what `gnome-calls --dial` sends),
    with the token: its call window comes to the front. Without the D-Bus
    service: gnome-calls --dial in its own scope; without Calls: tel:."""
    number = phone_number(number)
    info = app_info("phone")
    if info is not None:
        try:
            app_action(info, "dial", [GLib.Variant("s", number)])
            return
        except GLib.Error as e:
            log.info("calls dial failed", error=e.message[:120])
    exe = shutil.which("gnome-calls")
    if exe:
        spawn_scoped([exe, "--dial=" + number], "gnome-calls", info)
    else:
        try:
            Gio.AppInfo.launch_default_for_uri("tel:" + number, LAUNCH["ctx"])
            _note("ok default tel:")
        except GLib.Error as e:
            _note("error default tel: %s" % e.message[:120])
            raise


def copy_text(text):
    """the text on the clipboard (the assistant's window has the focus at
    the confirm tap, so the compositor takes the offer; Mutter keeps text
    after the owner goes)"""
    import gi
    gi.require_version("Gdk", "4.0")
    from gi.repository import Gdk
    disp = Gdk.Display.get_default()
    if disp is None:
        return False
    data = GLib.Bytes.new(text.encode())
    prov = Gdk.ContentProvider.new_union([
        Gdk.ContentProvider.new_for_bytes("text/plain;charset=utf-8", data),
        Gdk.ContentProvider.new_for_bytes("text/plain", data)])
    return disp.get_clipboard().set_content(prov)


def sms_draft(number, text):
    """Chatty opens the thread for the number in front; the person presses
    Send there, so the message is Chatty's own and stays in the thread.
    Chatty (0.8) takes an sms: URI only on its command line (a D-Bus Open is
    refused), so the URI goes as `chatty sms:N?body=T` over org.gtk.Application.
    The text is also put on the clipboard: Chatty 0.8.9 opens the thread with
    an empty entry (it does not fill the body in). Returns (copied, chatty):
    the text is on the clipboard; Chatty itself took the URI (only then may
    the shell type the text in, see type_text)."""
    number = phone_number(number)
    uri = "sms:%s?body=%s" % (number, urllib.parse.quote(text, safe=""))
    try:
        copied = bool(copy_text(text))
    except Exception:  # noqa: BLE001
        log.exc("clipboard")
        copied = False
    info = app_info("messages")
    if info is not None:
        try:
            app_command_line(info, [uri])
            return copied, True
        except GLib.Error as e:
            log.info("chatty command line failed", error=e.message[:120])
        exe = shutil.which("chatty")
        if exe:
            spawn_scoped([exe, uri], "chatty", info)
            return copied, True
    try:
        Gio.AppInfo.launch_default_for_uri(uri, LAUNCH["ctx"])
        _note("ok default sms:")
    except GLib.Error as e:
        _note("error default sms: %s" % e.message[:120])
        raise
    return copied, False


# The shell extension types the SMS text into Chatty's focused entry
# (org.a13.Phone.TypeText, the extension's D-Bus method). Asked only right after a
# confirmed send_sms that Chatty took; the shell itself waits for Chatty's
# window and entry, so the call may take up to TYPE_TEXT_WAIT_MS.
PHONE_BUS = ("org.a13.Phone", "/org/a13/Phone", "org.a13.Phone")
CHATTY = "sm.puri.Chatty"
TYPE_TEXT_MAX = 1000
TYPE_TEXT_WAIT_MS = 4000


def type_text_available():
    """the shell's bus name is there and has TypeText (an older extension
    has only Rotate: then the clipboard alone)"""
    try:
        if not has_owner(PHONE_BUS[0]):
            return False
        xml = call(PHONE_BUS[0], PHONE_BUS[1], "org.freedesktop.DBus.Introspectable",
                   "Introspect", None, "(s)", timeout=1000)[0]
        return 'name="TypeText"' in xml
    except GLib.Error as e:
        log.info("type text introspect", error=e.message[:120])
        return False


def type_text(app_id, text, done):
    """async: done(result) on the main loop; result is the shell's answer
    (typed | not-empty | no-window | no-entry | busy | refused) or
    "absent" / "error" when the call itself failed"""
    def finished(bus, res):
        try:
            r = bus.call_finish(res).unpack()[0]
        except GLib.Error as e:
            unknown = e.matches(Gio.dbus_error_quark(), Gio.DBusError.UNKNOWN_METHOD) or \
                e.matches(Gio.dbus_error_quark(), Gio.DBusError.SERVICE_UNKNOWN)
            r = "absent" if unknown else "error"
            log.info("type text failed", error=e.message[:120])
        log.info("type text", result=r, chars=len(text))
        done(r)
    _bus().call(PHONE_BUS[0], PHONE_BUS[1], PHONE_BUS[2], "TypeText",
                GLib.Variant("(ss)", (app_id, text)), GLib.VariantType("(s)"),
                Gio.DBusCallFlags.NONE, TYPE_TEXT_WAIT_MS + 2000, None, finished)


# ----------------------------------------------------------------- alarms --
CLOCKS = "org.gnome.clocks"
# Clocks' days: Monday 1 .. Sunday 7 (0 is dropped as invalid)
DAY_INDEX = {d: i for i, d in enumerate(["mon", "tue", "wed", "thu", "fri", "sat", "sun"], 1)}


def _clocks_quit():
    """Clocks reads its alarms only at start and writes them back later, so a
    running Clocks is asked to quit first (a13-alarm-wake starts it again
    before the alarm)."""
    if not has_owner(CLOCKS):
        return
    try:
        call(CLOCKS, "/org/gnome/clocks", "org.gtk.Actions", "Activate",
             GLib.Variant("(sava{sv})", ("quit", [], {})), None)
    except GLib.Error:
        pass
    for _ in range(30):
        if not has_owner(CLOCKS):
            return
        time.sleep(0.1)


def _alarm_variant(hour, minute, days, label, aid):
    d = {"name": GLib.Variant("s", label or ""), "id": GLib.Variant("s", aid),
         "hour": GLib.Variant("i", hour), "minute": GLib.Variant("i", minute),
         "days": GLib.Variant("ai", sorted(DAY_INDEX[x] for x in days)),
         "snooze_minutes": GLib.Variant("i", 10), "ring_minutes": GLib.Variant("i", 5),
         # without "active" (or a ring_time) Clocks 50 reads the alarm as off
         "active": GLib.Variant("b", True)}
    return d


def _alarm_dicts():
    """the alarms as a list of {key: GLib.Variant} (types kept as Clocks wrote them)"""
    v = Gio.Settings.new(CLOCKS).get_value("alarms")
    out = []
    for i in range(v.n_children()):
        a = v.get_child_value(i)
        d = {}
        for j in range(a.n_children()):
            e = a.get_child_value(j)
            d[e.get_child_value(0).get_string()] = e.get_child_value(1).get_variant()
        out.append(d)
    return out


def _alarms_put(items):
    Gio.Settings.new(CLOCKS).set_value("alarms", GLib.Variant("aa{sv}", items))
    Gio.Settings.sync()


def alarm_add(time_hhmm, days, label):
    h, m = (int(x) for x in time_hhmm.split(":"))
    aid = uuid.uuid4().hex
    _clocks_quit()
    # (Clocks is started again before the alarm by a13-alarm-wake, which
    # follows the alarms in Clocks' settings)
    _alarms_put(_alarm_dicts() + [_alarm_variant(h, m, days, label, aid)])

    def undo():
        _clocks_quit()
        _alarms_put([a for a in _alarm_dicts() if "id" not in a or a["id"].get_string() != aid])
    return undo


# ----------------------------------------------------------------- timers --
def timer_start(total_s, label):
    unit = "a13-timer-%d" % int(time.time() * 1000)
    at = datetime.datetime.now() + datetime.timedelta(seconds=total_s)
    ring = os.path.join(config.LIB, "a13-ring")
    rc, _ = run(["systemd-run", "--user", "--quiet", "--collect", "--unit=" + unit,
                 "--on-calendar=" + at.strftime("%Y-%m-%d %H:%M:%S"),
                 "--timer-property=AccuracySec=1s", "--timer-property=RemainAfterElapse=no",
                 ring, label])
    if rc != 0:
        raise RuntimeError("systemd-run timer")
    return lambda: run(["systemctl", "--user", "stop", unit + ".timer"])


# ----------------------------------------------------------------- status --
# the answers' words: English, translated (i18n.py); a month as it stands
# after the day's number (Russian: the genitive)
MONTHS = [C_("after a day", "January"), C_("after a day", "February"),
          C_("after a day", "March"), C_("after a day", "April"), C_("after a day", "May"),
          C_("after a day", "June"), C_("after a day", "July"), C_("after a day", "August"),
          C_("after a day", "September"), C_("after a day", "October"),
          C_("after a day", "November"), C_("after a day", "December")]
WEEKDAYS = [C_("weekday", "Monday"), C_("weekday", "Tuesday"), C_("weekday", "Wednesday"),
            C_("weekday", "Thursday"), C_("weekday", "Friday"), C_("weekday", "Saturday"),
            C_("weekday", "Sunday")]


def _gb(n):
    return ("%.1f" % (n / 2**30)).replace(".", C_("decimal separator", "."))


def status(what):
    now = datetime.datetime.now()
    if what == "time":
        return _("It is %s.") % now.strftime("%H:%M")
    if what == "date":
        return _("Today is %(weekday)s, %(day)d %(month)s.") % {
            "weekday": WEEKDAYS[now.weekday()], "day": now.day, "month": MONTHS[now.month - 1]}
    if what == "battery":
        p = "/org/freedesktop/UPower/devices/DisplayDevice"
        pct = get_prop("org.freedesktop.UPower", p, "org.freedesktop.UPower.Device", "Percentage", True)
        st = get_prop("org.freedesktop.UPower", p, "org.freedesktop.UPower.Device", "State", True)
        line = {1: C_("assistant answer", "Battery %d %%, charging."),
                4: C_("assistant answer", "Battery %d %%, fully charged.")}.get(
                    st, C_("assistant answer", "Battery %d %%."))
        return line % round(pct)
    if what == "memory":
        mi = {}
        for line in open("/proc/meminfo"):
            k, v = line.split(":", 1)
            mi[k] = int(v.split()[0]) * 1024
        return _("Free memory: %s GB of %s GB.") % (_gb(mi["MemAvailable"]), _gb(mi["MemTotal"]))
    if what == "storage":
        st = os.statvfs(os.path.expanduser("~"))
        return _("Free space: %s GB of %s GB.") % (_gb(st.f_bavail * st.f_frsize), _gb(st.f_blocks * st.f_frsize))
    if what == "wifi":
        if not wifi_get():
            return _("Wi-Fi is off.")
        rc, out = run(["nmcli", "-t", "-f", "TYPE,STATE,CONNECTION", "device"])
        for line in out.splitlines():
            parts = line.split(":", 2)
            if len(parts) == 3 and parts[0] == "wifi" and parts[1] == "connected":
                return _("Wi-Fi is on, connected to the network “%s”.") % parts[2]
        return _("Wi-Fi is on, but not connected to any network.")
    if what == "bluetooth":
        try:
            on = bt_get()
        except GLib.Error:
            on = None
        return {True: _("Bluetooth is on."), False: _("Bluetooth is off.")}.get(
            on, _("Could not find out whether Bluetooth is on."))
    if what == "network":
        try:
            objs = call("org.freedesktop.ModemManager1", "/org/freedesktop/ModemManager1",
                        "org.freedesktop.DBus.ObjectManager", "GetManagedObjects", None,
                        "(a{oa{sa{sv}}})", True)[0]
        except GLib.Error:
            return _("The mobile network is not available.")
        for path, ifaces in objs.items():
            m = ifaces.get("org.freedesktop.ModemManager1.Modem", {})
            g = ifaces.get("org.freedesktop.ModemManager1.Modem.Modem3gpp", {})
            q = m.get("SignalQuality", (0, False))[0]
            op = g.get("OperatorName") or ""
            if m.get("State", 0) >= 8:  # registered or better
                if op:
                    return _("The network is there (%s), signal %d %%.") % (op, q)
                return _("The network is there, signal %d %%.") % q
            return _("No network: the phone is not registered.")
        return _("The mobile network is not available.")
    return _("I do not know how to find that out.")


def screensaver_active():
    try:
        return bool(call("org.gnome.ScreenSaver", "/org/gnome/ScreenSaver", "org.gnome.ScreenSaver",
                         "GetActive", None, "(b)")[0])
    except GLib.Error:
        return False
