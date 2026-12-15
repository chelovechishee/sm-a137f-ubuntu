// SPDX-License-Identifier: GPL-2.0-or-later
// Calls of an Android app in Waydroid (WhatsApp), for calls.js's watcher:
// they ring, show on the lock screen, black the screen at the ear and
// answer like a phone call of GNOME Calls.
//
// What Android tells: Waydroid's bridge passes each Android notification to
// GNOME as a freedesktop one (desktop-entry "waydroid.<package>"), with
// Android's category and its buttons (notifications.js keeps them as
// _a13Fdo and says 'notify'). WhatsApp's call is a notification of category
// "call": while it rings it has «Отклонить» and «Ответить», during the call
// «Завершить» (Android's words, in Android's language); Android withdraws it
// when the call is over (the bridge's CloseNotification; notifications.js
// keeps the notification itself and says 'withdrawn').
// A call without buttons (Android's CallStyle may draw its buttons itself and
// pass none) rings until Android's sound says it was answered:
// a13-waydroid-route's mode 3 (in a call of an app) makes it a call that is
// on; its "Answer" then opens the app's own call screen (the notification's
// default action), and "Decline" only silences the ring.
//
// What the phone does for it:
// - the ring: feedbackd's phone-incoming-call (the person's ringtone at the
//   ring level, a13.ring in WirePlumber; the buzz; «Не беспокоить» = buzz
//   only), looping until answered, declined, silenced or over. Android's own
//   ringtone for WhatsApp is off in WhatsApp's settings (a test call on the phone), so
//   one ring sounds, not two;
// - a13-waydroid-route@UID.service (root, via polkit) for the length of the
//   call: Android's earpiece/loudspeaker choice applied to the phone's sound
//   card, and its answer in /run/a13-waydroid/route ("host": "earpiece"),
//   which this reads for proximity.js (the screen black at the ear only when
//   the sound is on the earpiece).
// Never logs who calls: only states.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

import {fdoNotes, withdrawals} from './notifications.js';

const ACTIVE = 1;
const INCOMING = 5;
const ROUTE_FILE = '/run/a13-waydroid/route';
const IN_COMMUNICATION = 3;
const FEEDBACK = 'org.sigxcpu.Feedback';
const FEEDBACK_PATH = '/org/sigxcpu/Feedback';
// Android's words on a call's buttons (Russian and English)
const ANSWER = /ответ|принять|answer|accept/i;
const DECLINE = /отклон|сбросить|decline|reject|dismiss/i;
const HANGUP = /заверш|положить|hang ?up|end call|^end$/i;
// a ring that nobody ends (a lost withdrawal) stops by itself
const RING_MAX_S = 90;

function note(text) {
    console.log(`a13-phone: android calls: ${text}`);
}

function systemd(method, unit) {
    Gio.DBus.system.call('org.freedesktop.systemd1', '/org/freedesktop/systemd1',
        'org.freedesktop.systemd1.Manager', method, new GLib.Variant('(ss)', [unit, 'replace']),
        null, Gio.DBusCallFlags.NONE, -1, null, (bus, result) => {
            try {
                bus.call_finish(result);
            } catch (e) {
                console.warn(`a13-phone: android calls: ${method} ${unit}: ${e.message}`);
            }
        });
}

export class AndroidCalls extends Signals.EventEmitter {
    constructor() {
        super();
        this._calls = new Map();     // notification -> {n, info, state, silenced}
        this._next = 1;
        this._route = {};
        this._ringId = 0;
        this._ringWanted = false;
        this._routeUnit = `a13-waydroid-route@${new Gio.Credentials().get_unix_user()}.service`;
        this._routeOn = false;
        fdoNotes.connectObject('notify', (e, n) => this._note(n), this);
        withdrawals.connectObject('withdrawn', (e, n) => this._over(n), this);
        try {
            this._monitor = Gio.File.new_for_path(ROUTE_FILE).monitor_file(
                Gio.FileMonitorFlags.WATCH_MOVES, null);
            this._monitor.connectObject('changed', () => this._readRoute(), this);
        } catch (e) {
            console.warn(`a13-phone: android calls: ${ROUTE_FILE}: ${e.message}`);
        }
        this._readRoute();
    }

    destroy() {
        fdoNotes.disconnectObject(this);
        withdrawals.disconnectObject(this);
        this._monitor?.disconnectObject(this);
        this._monitor?.cancel();
        this._monitor = null;
        for (const call of this._calls.values())
            call.n.disconnectObject(this);
        this._calls.clear();
        this._ring(false);
        this._routing(false);
    }

    // --- from Android

    _note(n) {
        const info = n._a13Fdo;
        if (!info)
            return;
        let call = this._calls.get(n);
        if (info.category !== 'call') {
            if (call)
                this._over(n);
            return;
        }
        const labels = info.actionLabels ?? [];
        const answer = labels.findIndex(l => ANSWER.test(l));
        const fresh = !call;
        // not a ringing or ongoing call: buttons that are none of a call's
        // («Перезвонить», «Сообщение» of a missed call), or no buttons and
        // not ongoing (Android's FLAG_ONGOING_EVENT -> resident)
        const callButtons = labels.some(l => ANSWER.test(l) || DECLINE.test(l) || HANGUP.test(l));
        if (fresh && (labels.length ? !callButtons : !info.resident)) {
            note(`${info.app}: a "call" notification that is no call (${labels.length} buttons)`);
            return;
        }
        if (fresh) {
            call = {n, info, path: `android:${this._next++}`, state: INCOMING, silenced: false};
            this._calls.set(n, call);
            n.connectObject('destroy', () => this._over(n), this);
        }
        call.info = info;
        if (answer >= 0)
            call.state = INCOMING;
        else if (labels.some(l => HANGUP.test(l)) || this._route.mode === IN_COMMUNICATION)
            call.state = ACTIVE;
        // (no buttons at all: as it was; a fresh one rings)
        note(`${info.app}: ${fresh ? 'a call' : 'the call'} ${call.state === INCOMING
            ? 'rings' : 'is on'} (${labels.length} buttons)`);
        this._update();
    }

    _over(n) {
        const call = this._calls.get(n);
        if (!call)
            return;
        n.disconnectObject(this);
        this._calls.delete(n);
        note(`${call.info.app}: the call is over`);
        this._update();
    }

    _readRoute() {
        let route = {};
        try {
            const [, bytes] = GLib.file_get_contents(ROUTE_FILE);
            route = JSON.parse(new TextDecoder().decode(bytes)) ?? {};
        } catch {
        }
        const changed = route.mode !== this._route.mode || route.host !== this._route.host;
        this._route = route;
        if (!changed)
            return;
        // a call without buttons is on once Android talks
        if (route.mode === IN_COMMUNICATION) {
            for (const call of this._calls.values()) {
                if (call.state === INCOMING && !(call.info.actionLabels ?? []).length)
                    call.state = ACTIVE;
            }
        }
        this._update();
    }

    _update() {
        const calls = [...this._calls.values()];
        this._ring(calls.some(c => c.state === INCOMING && !c.silenced));
        this._routing(calls.length > 0);
        this.emit('changed');
    }

    // --- what the phone does

    _ring(on) {
        if (on === this._ringWanted)
            return;
        this._ringWanted = on;
        if (this._ringTimer)
            GLib.source_remove(this._ringTimer);
        this._ringTimer = 0;
        if (on) {
            this._ringTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, RING_MAX_S, () => {
                this._ringTimer = 0;
                note(`still ringing after ${RING_MAX_S} s: silenced`);
                for (const call of this._calls.values())
                    call.silenced = true;
                this._update();
                return GLib.SOURCE_REMOVE;
            });
        }
        if (!on) {
            if (this._ringId) {
                Gio.DBus.session.call(FEEDBACK, FEEDBACK_PATH, FEEDBACK, 'EndFeedback',
                    new GLib.Variant('(u)', [this._ringId]), null, Gio.DBusCallFlags.NONE, -1,
                    null, null);
            }
            this._ringId = 0;
            return;
        }
        const app = [...this._calls.values()][0]?.info.app ?? 'waydroid';
        // timeout 0: until EndFeedback
        Gio.DBus.session.call(FEEDBACK, FEEDBACK_PATH, FEEDBACK, 'TriggerFeedback',
            new GLib.Variant('(ssa{sv}i)', [app, 'phone-incoming-call', {}, 0]),
            new GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, 5000, null, (bus, result) => {
                let id = 0;
                try {
                    [id] = bus.call_finish(result).deepUnpack();
                } catch (e) {
                    console.warn(`a13-phone: android calls: the ring: ${e.message}`);
                    return;
                }
                if (this._ringWanted) {
                    this._ringId = id;
                } else {
                    Gio.DBus.session.call(FEEDBACK, FEEDBACK_PATH, FEEDBACK, 'EndFeedback',
                        new GLib.Variant('(u)', [id]), null, Gio.DBusCallFlags.NONE, -1, null,
                        null);
                }
            });
    }

    _routing(on) {
        if (on === this._routeOn)
            return;
        this._routeOn = on;
        systemd(on ? 'StartUnit' : 'StopUnit', this._routeUnit);
    }

    // --- for calls.js

    get calls() {
        return [...this._calls.values()].map(c => ({
            path: c.path,
            inbound: true,
            state: c.state,
            // (the lock screen's card shows it under the name)
            number: c.info.appName || 'WhatsApp',
            name: c.n.title || c.info.appName || 'WhatsApp',
            app: c.info.app,
            android: true,
            earpiece: this._route.host === 'earpiece',
            // (what the lock screen's card can do for it: its buttons)
            canAnswer: this._can(c, ANSWER),
            canHangup: this._can(c, c.state === INCOMING ? DECLINE : HANGUP),
        }));
    }

    get active() {
        return [...this._calls.values()].some(c => c.state === ACTIVE);
    }

    has(path) {
        return path?.startsWith?.('android:') ?? false;
    }

    _byPath(path) {
        return [...this._calls.values()].find(c => c.path === path) ?? null;
    }

    _can(call, pattern) {
        const i = (call.info.actionLabels ?? []).findIndex(l => pattern.test(l));
        return i >= 0 && !!call.n.actions?.[i];
    }

    _press(call, pattern) {
        const i = (call.info.actionLabels ?? []).findIndex(l => pattern.test(l));
        const action = i >= 0 ? call.n.actions?.[i] : null;
        if (!action)
            return false;
        action.activate();
        return true;
    }

    accept(path) {
        const call = this._byPath(path);
        if (!call)
            return;
        call.silenced = true;
        // the button, or the app's own call screen
        if (this._press(call, ANSWER)) {
            note('answered');
        } else {
            note('no answer button: the app\'s call screen');
            call.n.activate();
        }
        this._update();
    }

    hangup(path) {
        const call = this._byPath(path);
        if (!call)
            return;
        call.silenced = true;
        const done = call.state === INCOMING
            ? this._press(call, DECLINE) : this._press(call, HANGUP);
        note(done ? (call.state === INCOMING ? 'declined' : 'hung up')
            : 'no button for it: the ring silenced');
        this._update();
    }

    silence(path) {
        const call = this._byPath(path);
        if (!call)
            return;
        call.silenced = true;
        note('the ring silenced');
        this._update();
    }
}
