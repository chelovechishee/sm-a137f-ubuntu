// SPDX-License-Identifier: GPL-2.0-or-later
// What rings: a phone call (GNOME Calls) or an alarm (GNOME Clocks).
// Several parts of the extension follow them: the screen turns to portrait
// for a call (rotate.js), the lock screen shows a card with Answer and
// Decline or Snooze and Stop (lockNotes.js), the Calls window is kept
// maximized (apps.js). They share one watcher, made by the first part that
// asks for it (acquire()) and gone with the last (release()), so
// extension.js needs no change.
//
// Calls: Calls publishes its calls on the session bus, an object manager
// at /org/gnome/Calls with one org.gnome.Calls.Call object per call
// (Inbound, State, Id = the number, DisplayName = the contact's name;
// Accept(), Hangup()). It sends no notification for a ringing call, only
// its window and, later, «Пропущенный вызов». State is libcall-ui's
// CuiCallState: 1 active, 2 held, 3 calling, 4 alerting, 5 incoming,
// 6 waiting, 7 disconnected.
// Clocks: a ringing alarm is a notification of org.gnome.clocks (id
// "alarm-clock-elapsed", title «Будильник», body the alarm's name) with
// the buttons «Остановить» (app.stop-alarm) and «Отложить»
// (app.snooze-alarm); Clocks withdraws it when the alarm stops or is
// snoozed. Withdrawn notifications stay in the list (notifications.js):
// the alarm's then stops ringing here and loses its two buttons, which
// would act on an alarm that is over.
//
// While a call or an alarm rings the screen stays on: an idle inhibitor of
// the session (gsd-power then neither dims nor blanks the screen while
// unlocked) and, as gsd-power ignores inhibitors on the lock screen (it
// blanked a ringing call there after ~6 s on the twin), the lock screen is
// woken again every KEEP_AWAKE_MS (GNOME's wake-up, as a new notification
// does; mutter's ResetIdletime is for tests only) and the screen lit again
// if it went dark; the screen is woken when the ringing starts. While Clocks' ringing
// window is in front (unlocked), its alarm comes without a banner over it.
//
// Android apps' calls (WhatsApp in Waydroid, androidCalls.js) join Calls'
// calls in the same list ("android": true, a path "android:N"): they ring,
// show on the lock screen and black the screen at the ear the same way;
// while one is on (not only while it rings) the session does not go idle,
// as Android keeps the screen on during an app's call (a video call).
//
// The watcher also makes the calls' two helpers, which follow it: the screen
// black at the ear during a call (proximity.js) and the volume keys that
// silence a ringing call (callKeys.js).
//
// A call that is on (lock-call): the lock screen shows it with its time, the
// loudspeaker, the microphone and «Завершить» (lockNotes.js). Calls tells no
// call's time on the bus, so the watcher notes when it first sees each call
// active ("since", monotonic µs; one that was already on when the shell
// started counts from then). The loudspeaker and the microphone are those
// of GNOME Calls' own call screen: callaudiod's interface
// org.mobian_project.CallAudio on the session bus, which here is
// a13-callaudio (tools/a13-callaudio.c: EnableSpeaker(b), MuteMic(b), the
// properties SpeakerState and MicState, 0 off, 1 on, with
// PropertiesChanged). Calls (libcall-ui) calls the same methods, so a change
// made on either side is the same state; the watcher follows the properties
// ("speaker", "muted", 'changed') for the lock screen and the screen at the
// ear. An Android app's call has neither: its sound is Android's
// (a13-waydroid-route), so its card shows only what its notification's
// buttons can do.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

import {withdrawals} from './notifications.js';
import {AndroidCalls} from './androidCalls.js';
import {CallKeys} from './callKeys.js';
import {EarScreen} from './proximity.js';
import {has} from './device.js';

const CALLS_NAME = 'org.gnome.Calls';
const CALLS_PATH = '/org/gnome/Calls';
const CALL_IFACE = 'org.gnome.Calls.Call';
const CLOCKS_ID = 'org.gnome.clocks';

export const CallState = {
    ACTIVE: 1, HELD: 2, CALLING: 3, ALERTING: 4, INCOMING: 5, WAITING: 6, DISCONNECTED: 7,
};
const LIVE = new Set([1, 2, 3, 4, 5, 6]);
const RINGING = new Set([CallState.INCOMING, CallState.WAITING]);

const INHIBIT_IDLE = 8;
const KEEP_AWAKE_MS = 2000;
const AUDIO_NAME = 'org.mobian_project.CallAudio';
const AUDIO_PATH = '/org/mobian_project/CallAudio';
// a call that is on, which one the lock screen shows first: talking, then
// one being dialled, then one held
const LIVE_ORDER = [CallState.ACTIVE, CallState.CALLING, CallState.ALERTING, CallState.HELD];

function note(text) {
    console.log(`a13-phone: calls: ${text}`);
}

// the lock screen awake a while longer: GNOME's own wake-up (gsd-power
// then keeps the screen on for its "temporary unidle" time); nothing while
// unlocked (the inhibitor is enough there)
function keepLit() {
    try {
        Main.screenShield?._wakeUpScreen?.();
    } catch (e) {
        console.warn(`a13-phone: calls: wake: ${e.message}`);
    }
}

// the screen on (from power saving), and the lock screen's clock
export function wakeScreen() {
    Gio.DBus.session.call('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
        'org.freedesktop.DBus.Properties', 'Set',
        new GLib.Variant('(ssv)', ['org.gnome.Mutter.DisplayConfig', 'PowerSaveMode',
            new GLib.Variant('i', 0)]),
        null, Gio.DBusCallFlags.NONE, -1, null, (c, r) => {
            try {
                c.call_finish(r);
            } catch (e) {
                console.warn(`a13-phone: calls: screen on: ${e.message}`);
            }
        });
    try {
        Main.screenShield?._wakeUpScreen?.();
    } catch (e) {
        console.warn(`a13-phone: calls: wake: ${e.message}`);
    }
}

function windowOf(appId) {
    return global.display.list_all_windows().find(w => {
        const app = Shell.WindowTracker.get_default().get_window_app(w);
        return [app?.get_id()?.replace(/\.desktop$/, ''), w.get_gtk_application_id(), w.get_wm_class()]
            .some(id => id?.toLowerCase() === appId.toLowerCase());
    }) ?? null;
}

// the Calls window, the one that shows the call
export function callsWindow() {
    return windowOf(CALLS_NAME);
}

export function clocksWindow() {
    return windowOf(CLOCKS_ID);
}

// an Android app's window (Waydroid's multi-window mode: one per app,
// "waydroid.<package>"), or Waydroid's single window
export function androidWindow(appId) {
    return windowOf(appId) ?? windowOf('Waydroid') ?? windowOf('waydroid');
}

// the window to bring up for a call
export function windowFor(call) {
    return call?.android ? androidWindow(call.app) : callsWindow();
}

class Watch extends Signals.EventEmitter {
    constructor() {
        super();
        this._calls = new Map();         // object path -> the Call proxy
        this._alarms = new Set();        // Clocks' ringing notifications
        this._cancellable = new Gio.Cancellable();
        this._inhibitCookie = 0;
        this._inhibiting = false;
        this._wasRinging = false;
        this._retry = 0;
        this._since = new Map();         // call path -> first seen active (monotonic µs)
        this._audio = null;              // a13-callaudio's proxy
        this._speaker = false;
        this._muted = false;
        this._audioWatch = Gio.bus_watch_name(Gio.BusType.SESSION, AUDIO_NAME,
            Gio.BusNameWatcherFlags.NONE, () => this._audioUp(), () => this._audioDown());
        // Calls (its daemon, started with the session) on the bus: its
        // object manager, again whenever Calls starts anew
        this._nameWatch = Gio.bus_watch_name(Gio.BusType.SESSION, CALLS_NAME,
            Gio.BusNameWatcherFlags.NONE, () => this._connect(), () => this._disconnect());
        Main.messageTray.connectObject('source-added', (tray, source) => this._source(source), this);
        for (const source of Main.messageTray.getSources())
            this._source(source);
        withdrawals.connectObject('withdrawn', (w, n) => this._alarmOver(n), this);
        // (a device without calls, the tablet: Clocks' alarms only)
        this._android = null;
        try {
            if (has('calls')) {
                this._android = new AndroidCalls();
                this._android.connectObject('changed', () => this._changed(), this);
            }
        } catch (e) {
            this._android = null;
            console.error(`a13-phone: calls: android calls: ${e.message}\n${e.stack}`);
        }
        this._helpers = [];
        for (const Helper of has('calls') ? [EarScreen, CallKeys] : []) {
            try {
                this._helpers.push(new Helper(this));
            } catch (e) {
                console.error(`a13-phone: calls: ${Helper.name}: ${e.message}\n${e.stack}`);
            }
        }
    }

    destroy() {
        for (const helper of this._helpers.splice(0))
            helper.destroy();
        this._android?.disconnectObject(this);
        this._android?.destroy();
        this._android = null;
        withdrawals.disconnectObject(this);
        Gio.bus_unwatch_name(this._nameWatch);
        Gio.bus_unwatch_name(this._audioWatch);
        this._audio?.disconnectObject(this);
        this._audio = null;
        this._cancellable.cancel();
        this._disconnect(false);
        Main.messageTray.disconnectObject(this);
        for (const source of Main.messageTray.getSources())
            source.disconnectObject(this);
        this._alarms.clear();
        this._inhibit(false);
        this._keepAwake(false);
    }

    // --- calls

    _connect() {
        if (this._manager || this._connecting)
            return;
        this._connecting = true;
        Gio.DBusObjectManagerClient.new_for_bus(Gio.BusType.SESSION,
            Gio.DBusObjectManagerClientFlags.DO_NOT_AUTO_START, CALLS_NAME, CALLS_PATH,
            null, this._cancellable, (o, result) => {
                this._connecting = false;
                let manager;
                try {
                    manager = Gio.DBusObjectManagerClient.new_for_bus_finish(result);
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    // (Calls busy starting: a timeout) once more, later
                    console.warn(`a13-phone: calls: no object manager yet: ${e.message}`);
                    this._retryLater();
                    return;
                }
                this._manager = manager;
                manager.connectObject(
                    'object-added', (m, object) => this._added(object),
                    'object-removed', (m, object) => this._removed(object),
                    'interface-proxy-properties-changed', () => this._changed(),
                    'notify::name-owner', () => this._reload(), this);
                this._reload();
            });
    }

    _retryLater() {
        if (this._retry)
            return;
        this._retry = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
            this._retry = 0;
            this._connect();
            return GLib.SOURCE_REMOVE;
        });
    }

    _disconnect(update = true) {
        if (this._retry)
            GLib.source_remove(this._retry);
        this._retry = 0;
        this._manager?.disconnectObject(this);
        this._manager = null;
        this._calls.clear();
        if (update)
            this._changed();
    }

    _reload() {
        this._calls.clear();
        for (const object of this._manager?.get_objects() ?? [])
            this._added(object, false);
        this._changed();
    }

    _added(object, update = true) {
        const iface = object.get_interface(CALL_IFACE);
        if (iface)
            this._calls.set(object.get_object_path(), iface);
        if (update)
            this._changed();
    }

    _removed(object) {
        this._calls.delete(object.get_object_path());
        this._changed();
    }

    _call(path, proxy) {
        const get = (name, fallback) => {
            const v = proxy.get_cached_property(name);
            return v ? v.unpack() : fallback;
        };
        const number = get('Id', '');
        return {
            path,
            inbound: get('Inbound', false),
            state: get('State', 0),
            number,
            name: get('DisplayName', '') || number,
        };
    }

    // every call Calls knows, as {path, inbound, state, number, name, since}
    // (since: when it was first seen active, monotonic µs, or 0)
    get calls() {
        return [...this._calls].map(([path, proxy]) => this._call(path, proxy))
            .concat(this._android?.calls ?? [])
            .map(c => ({...c, since: this._since.get(c.path) ?? 0}));
    }

    // the call that is on and does not ring (talking, dialling, held), the
    // one the lock screen shows, or null
    get liveCall() {
        const calls = this.calls;
        for (const state of LIVE_ORDER) {
            const call = calls.find(c => c.state === state);
            if (call)
                return call;
        }
        return null;
    }

    // each call's start: the first time it is seen active; forgotten with it
    _noteSince() {
        const calls = [...this._calls].map(([path, proxy]) => this._call(path, proxy))
            .concat(this._android?.calls ?? []);
        const paths = new Set(calls.map(c => c.path));
        for (const path of [...this._since.keys()]) {
            if (!paths.has(path))
                this._since.delete(path);
        }
        for (const c of calls) {
            if (c.state === CallState.ACTIVE && !this._since.has(c.path))
                this._since.set(c.path, GLib.get_monotonic_time());
        }
    }

    // --- the call's sound: Calls' loudspeaker and microphone (a13-callaudio)

    _audioUp() {
        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null, AUDIO_NAME, AUDIO_PATH, AUDIO_NAME, this._cancellable, (o, r) => {
                let audio;
                try {
                    audio = Gio.DBusProxy.new_for_bus_finish(r);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.warn(`a13-phone: calls: callaudio: ${e.message}`);
                    return;
                }
                this._audio?.disconnectObject(this);
                this._audio = audio;
                audio.connectObject('g-properties-changed', () => this._readAudio(), this);
                this._readAudio();
            });
    }

    _audioDown() {
        this._audio?.disconnectObject(this);
        this._audio = null;
        this._readAudio();
    }

    _readAudio() {
        const get = name => this._audio?.get_cached_property(name)?.unpack();
        const speaker = get('SpeakerState') === 1;
        const muted = get('MicState') === 0;
        if (speaker === this._speaker && muted === this._muted)
            return;
        if (speaker !== this._speaker)
            note(`the loudspeaker ${speaker ? 'on' : 'off'}`);
        if (muted !== this._muted)
            note(`the microphone ${muted ? 'muted' : 'on'}`);
        this._speaker = speaker;
        this._muted = muted;
        this.emit('changed');
    }

    // the call's sound can be switched here (a13-callaudio is there)
    get audio() {
        return !!this._audio;
    }

    // the call's sound on the loudspeaker
    get speaker() {
        return this._speaker;
    }

    // the microphone muted
    get muted() {
        return this._muted;
    }

    _audioMethod(method, on) {
        if (!this._audio)
            return;
        note(`${method} ${on}`);
        this._audio.call(method, new GLib.Variant('(b)', [on]), Gio.DBusCallFlags.NONE, -1,
            null, (p, r) => {
                try {
                    const [ok] = p.call_finish(r).deepUnpack();
                    if (!ok)
                        console.warn(`a13-phone: calls: ${method} ${on}: refused`);
                } catch (e) {
                    console.warn(`a13-phone: calls: ${method} ${on}: ${e.message}`);
                }
                // (refused: whoever shows it goes back to what it is)
                this.emit('changed');
            });
    }

    setSpeaker(on) {
        this._audioMethod('EnableSpeaker', on);
    }

    setMuted(on) {
        this._audioMethod('MuteMic', on);
    }

    // a call in progress (ringing, dialling, talking, held)
    get inCall() {
        return this.calls.some(c => LIVE.has(c.state));
    }

    // the call that rings, or null
    get ringingCall() {
        return this.calls.find(c => c.inbound && RINGING.has(c.state)) ?? null;
    }

    _method(path, method) {
        const proxy = this._calls.get(path);
        if (!proxy)
            return;
        note(method);
        proxy.call(method, null, Gio.DBusCallFlags.NONE, -1, null, (p, r) => {
            try {
                p.call_finish(r);
            } catch (e) {
                console.warn(`a13-phone: calls: ${method}: ${e.message}`);
            }
        });
    }

    accept(path) {
        if (this._android?.has(path))
            this._android.accept(path);
        else
            this._method(path, 'Accept');
    }

    hangup(path) {
        if (this._android?.has(path))
            this._android.hangup(path);
        else
            this._method(path, 'Hangup');
    }

    // the ringing's sound and vibration off; the call still rings on screen
    silence(path) {
        if (this._android?.has(path))
            this._android.silence(path);
        else
            this._method(path, 'Silence');
    }

    // --- alarms

    // (one that is over has no buttons, also when GNOME brings it back at
    // its next start)
    _isAlarm(source, notification) {
        if (source.policy?.id !== CLOCKS_ID || notification._a13Withdrawn)
            return false;
        let buttons = null;
        try {
            buttons = notification._serialized?.recursiveUnpack()?.buttons ?? null;
        } catch {
        }
        if (buttons)
            return buttons.some(b => b.action === 'app.stop-alarm');
        return notification.id === 'alarm-clock-elapsed' && notification.actions.length > 0;
    }

    _source(source) {
        if (source.policy?.id !== CLOCKS_ID)
            return;
        source.connectObject('notification-added', (s, n) => this._noteAdded(s, n), this);
        for (const n of source.notifications)
            this._noteAdded(source, n, false);
    }

    _noteAdded(source, notification, fresh = true) {
        if (!this._isAlarm(source, notification) || this._alarms.has(notification))
            return;
        // Clocks' ringing page in front: no banner over its time and buttons
        // (this runs before the tray asks for the banner)
        const focus = global.display.focus_window;
        if (fresh && !Main.sessionMode.isLocked && focus && focus === clocksWindow())
            notification.acknowledged = true;
        this._alarms.add(notification);
        notification.connectObject('destroy', () => {
            this._alarms.delete(notification);
            this._changed();
        }, this);
        this._changed();
    }

    // Clocks withdrew a ringing alarm's notification: it rings no more
    _alarmOver(notification) {
        if (!this._alarms.delete(notification))
            return;
        notification.disconnectObject(this);
        notification.clearActions();
        // (and so it is kept: GNOME saves the app's notifications on a count
        // change)
        try {
            if (notification._serialized) {
                const kept = notification._serialized.deepUnpack();
                delete kept.buttons;
                notification._serialized = new GLib.Variant('a{sv}', kept);
                notification.source?.countUpdated?.();
            }
        } catch (e) {
            console.warn(`a13-phone: calls: the alarm's buttons: ${e.message}`);
        }
        this._changed();
    }

    // the ringing alarm: {title, body, notification, stop(), snooze()} or null
    get ringingAlarm() {
        const notification = [...this._alarms].pop();
        if (!notification)
            return null;
        const actions = notification.actions ?? [];
        let buttons = [];
        try {
            buttons = notification._serialized?.recursiveUnpack()?.buttons ?? [];
        } catch {
        }
        const find = (name, index) => {
            const i = buttons.findIndex(b => b.action === name);
            return actions[i >= 0 ? i : index] ?? null;
        };
        const stop = find('app.stop-alarm', 0);
        const snooze = find('app.snooze-alarm', 1);
        return {
            notification,
            title: notification.title ?? '',
            body: notification.body ?? '',
            stop: () => stop?.activate(),
            snooze: snooze ? () => snooze.activate() : null,
        };
    }

    // --- both

    get ringing() {
        return !!(this.ringingCall || this._alarms.size);
    }

    _changed() {
        this._noteSince();
        const ringing = this.ringing;
        if (ringing !== this._wasRinging) {
            this._wasRinging = ringing;
            note(ringing ? 'ringing' : 'not ringing');
            this._keepAwake(ringing);
            if (ringing)
                wakeScreen();
        }
        // (an Android app's call keeps the session from idling while it is on)
        this._inhibit(ringing || !!this._android?.active);
        this.emit('changed');
    }

    // the screen kept on also on the lock screen: the idle time reset, the
    // screen lit if it went dark
    _keepAwake(on) {
        if (this._awakeTimer) {
            GLib.source_remove(this._awakeTimer);
            this._awakeTimer = 0;
        }
        const manager = global.backend.get_monitor_manager();
        manager.disconnectObject(this);
        if (!on)
            return;
        this._awakeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, KEEP_AWAKE_MS, () => {
            keepLit();
            return GLib.SOURCE_CONTINUE;
        });
        GLib.Source.set_name_by_id(this._awakeTimer, '[a13-phone] ringing: screen kept on');
        // (mutter gives no getter: the mode is DisplayConfig's PowerSaveMode)
        manager.connectObject('power-save-mode-changed', () => {
            Gio.DBus.session.call('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
                'org.freedesktop.DBus.Properties', 'Get',
                new GLib.Variant('(ss)', ['org.gnome.Mutter.DisplayConfig', 'PowerSaveMode']),
                new GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, -1, null, (c, r) => {
                    let mode = 0;
                    try {
                        mode = c.call_finish(r).deepUnpack()[0].unpack();
                    } catch {
                    }
                    if (mode !== 0 && this._awakeTimer) {
                        note('the screen went dark while ringing: lit again');
                        wakeScreen();
                    }
                });
        }, this);
    }

    // the screen kept on: the session's idle inhibitor
    _inhibit(on) {
        if (on === this._inhibiting)
            return;
        this._inhibiting = on;
        if (!on) {
            if (this._inhibitCookie) {
                Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager',
                    'org.gnome.SessionManager', 'Uninhibit',
                    new GLib.Variant('(u)', [this._inhibitCookie]), null,
                    Gio.DBusCallFlags.NONE, -1, null, (c, r) => {
                        try {
                            c.call_finish(r);
                        } catch (e) {
                            console.warn(`a13-phone: calls: uninhibit: ${e.message}`);
                        }
                    });
            }
            this._inhibitCookie = 0;
            return;
        }
        Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.gnome.SessionManager', 'Inhibit',
            new GLib.Variant('(susu)', ['a13-phone', 0, 'ringing', INHIBIT_IDLE]),
            new GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, -1, null, (c, r) => {
                let cookie = 0;
                try {
                    [cookie] = c.call_finish(r).deepUnpack();
                } catch (e) {
                    console.warn(`a13-phone: calls: inhibit: ${e.message}`);
                    return;
                }
                // (an older one still held: this one is not needed)
                if (this._inhibitCookie) {
                    Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager',
                        'org.gnome.SessionManager', 'Uninhibit', new GLib.Variant('(u)', [cookie]),
                        null, Gio.DBusCallFlags.NONE, -1, null, null);
                    return;
                }
                this._inhibitCookie = cookie;
                // (the ringing stopped meanwhile)
                if (!this._inhibiting) {
                    this._inhibiting = true;
                    this._inhibit(false);
                }
            });
    }
}

let watch = null;
let users = 0;

// the shared watcher; every acquire() wants one release()
export function acquire() {
    if (!watch)
        watch = new Watch();
    users++;
    return watch;
}

export function release() {
    if (users === 0)
        return;
    users--;
    if (users === 0) {
        watch.destroy();
        watch = null;
    }
}
