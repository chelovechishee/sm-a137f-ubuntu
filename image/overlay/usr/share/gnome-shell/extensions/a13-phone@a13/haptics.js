// SPDX-License-Identifier: GPL-2.0-or-later
// Short ticks from the vibrator under the finger (council: a key of the
// on-screen keyboard, a long press, a confirmed gesture), the sound
// profile that follows «Не беспокоить», and the ringtone's output kept out
// of the sound menu; and a new message's sound and buzz.
//
// tick(kind) asks feedbackd (org.sigxcpu.Feedback, the session bus) for the
// event a13-tick-<kind> under the app id org.a13.Phone: one asynchronous
// D-Bus message, no process, no waiting (about 1 ms to the motor on the
// twin; feedbackd is started by D-Bus if needed). What a tick is (its length, always at full strength: a coin motor
// needs the full voltage to spin up at once) is in the user's feedbackd
// theme, ~/.config/feedbackd/themes/a13.json, next to the call's vibration
// (a13-ringtone ticks / vibra). Ticks closer together than the motor can
// follow are dropped.
// «Вибрация при нажатии» is feedbackd's own per-app setting: the profile of
// org.a13.Phone, "full" (on, the default) or "silent" (off); a13-ringtone
// touch on|off. «Не беспокоить» does not stop the ticks: they are in the
// theme's "quiet" profile.
//
// «Не беспокоить» (org.gnome.desktop.notifications show-banners = false,
// GNOME's switch and our tile) sets feedbackd's profile to "quiet": an
// incoming call vibrates without a sound, messages too; off, "full" again.
// The alarm (GNOME Clocks plays it itself) is not feedbackd's and rings.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {_} from './i18n.js';

const BUS_NAME = 'org.sigxcpu.Feedback';
const BUS_PATH = '/org/sigxcpu/Feedback';
const APP_ID = 'org.a13.Phone';
const APP_PATH = '/org/sigxcpu/feedbackd/application/org-a13-phone/';
const KINDS = new Set(['key', 'long-press', 'confirm']);
// the motor spins up in 30-50 ms and has no brake: one tick at a time
const GAP_MS = 45;

let settings = null;    // feedbackd's per-app settings (null: no feedbackd)
let enabled = true;
let last = 0;

function setUp() {
    if (settings !== null)
        return;
    const source = Gio.SettingsSchemaSource.get_default();
    if (!source?.lookup('org.sigxcpu.feedbackd.application', true)) {
        settings = false;
        return;
    }
    settings = new Gio.Settings({schema_id: 'org.sigxcpu.feedbackd.application', path: APP_PATH});
    const read = () => (enabled = settings.get_string('profile') !== 'silent');
    settings.connect('changed::profile', read);
    read();
}

// a tick: 'key', 'long-press' or 'confirm'
export function tick(kind) {
    setUp();
    if (!settings || !enabled || !KINDS.has(kind))
        return;
    const now = GLib.get_monotonic_time() / 1000;
    if (now - last < GAP_MS)
        return;
    last = now;
    Gio.DBus.session.call(BUS_NAME, BUS_PATH, BUS_NAME, 'TriggerFeedback',
        new GLib.Variant('(ssa{sv}i)', [APP_ID, `a13-tick-${kind}`, {}, -1]),
        null, Gio.DBusCallFlags.NONE, -1, null, (bus, result) => {
            try {
                bus.call_finish(result);
            } catch (e) {
                console.warn(`a13-phone: haptics: ${e.message}`);
            }
        });
}

// A new message's sound and buzz. GNOME 50 sounds a notification only when
// its app names a sound in it (a freedesktop app's sound-name/sound-file);
// a GApplication's (Chatty's SMS) has none, and GNOME does not ask feedbackd
// (Phosh does). So a message (notifications.js says which) gets feedbackd's
// event, under the app's own id (feedbackd's per-app setting applies), at
// feedbackd's profile: "full", the sound at the notification level
// («Системные звуки») and a short buzz; "quiet" under «Не беспокоить», the
// buzz only. Every message sounds, also the 2nd and 3rd of a burst; ones
// closer together than ALERT_GAP_MS follow one another, at most
// ALERT_QUEUE waiting. Without feedbackd: the shell's own sound player.
const ALERT_GAP_MS = 1200;
const ALERT_QUEUE = 3;
const FALLBACK_SOUND = 'message-new-instant';

const alerts = [];
let alertTimer = 0;
let lastAlert = -ALERT_GAP_MS;
let dnd = null;

function playFallback() {
    dnd ??= new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
    if (dnd.get_boolean('show-banners'))
        global.display.get_sound_player().play_from_theme(FALLBACK_SOUND, _('Message'), null);
}

function nextAlert() {
    if (alertTimer || !alerts.length)
        return;
    const now = GLib.get_monotonic_time() / 1000;
    const wait = Math.ceil(lastAlert + ALERT_GAP_MS - now);
    if (wait > 0) {
        alertTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, wait, () => {
            alertTimer = 0;
            nextAlert();
            return GLib.SOURCE_REMOVE;
        });
        return;
    }
    lastAlert = now;
    const [appId, event] = alerts.shift();
    setUp();
    if (!settings) {
        playFallback();
    } else {
        Gio.DBus.session.call(BUS_NAME, BUS_PATH, BUS_NAME, 'TriggerFeedback',
            new GLib.Variant('(ssa{sv}i)', [appId, event, {}, -1]),
            null, Gio.DBusCallFlags.NONE, 5000, null, (bus, result) => {
                try {
                    bus.call_finish(result);
                } catch (e) {
                    console.warn(`a13-phone: haptics: ${event}: ${e.message}`);
                    playFallback();
                }
            });
    }
    console.log(`a13-phone: haptics: ${event} for ${appId}`);
    nextAlert();
}

// feedbackd's `event` (message-new-sms, message-new-email) for app `appId`
export function messageAlert(appId, event) {
    if (alerts.length >= ALERT_QUEUE)
        return;
    alerts.push([appId, event]);
    nextAlert();
}

export function stopAlerts() {
    if (alertTimer)
        GLib.source_remove(alertTimer);
    alertTimer = 0;
    alerts.length = 0;
    dnd = null;
}

// feedbackd's profile follows «Не беспокоить» while it lives
export class QuietFollowsDnd {
    constructor() {
        const source = Gio.SettingsSchemaSource.get_default();
        if (!source?.lookup('org.sigxcpu.feedbackd', true))
            return;
        this._feedback = new Gio.Settings({schema_id: 'org.sigxcpu.feedbackd'});
        this._notifications = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
        this._notifications.connectObject('changed::show-banners', () => this._sync(), this);
        this._sync();
    }

    _sync() {
        const profile = this._notifications.get_boolean('show-banners') ? 'full' : 'quiet';
        if (this._feedback.get_string('profile') !== profile) {
            this._feedback.set_string('profile', profile);
            console.log(`a13-phone: haptics: feedbackd's profile ${profile}`);
        }
    }

    destroy() {
        this._notifications?.disconnectObject(this);
        this._notifications = null;
        this._feedback = null;
    }
}

// The ringtone's own output, a13-ring (WirePlumber, a13-sound.conf), has to
// be a sink of PipeWire's PulseAudio server (feedbackd's sound waits until
// its stream is linked to one), so GNOME lists it as an output "Ringtone
// (internal, do not choose)" (a13-sound.conf's node.description; before
// 12-11 Russian, still matched for a phone with the old file). The sound
// menu leaves it out: picking it would put every sound at the
// loudspeaker's full level.
const RING_SINK = 'a13-ring';
const RING_DESCRIPTIONS = ['Ringtone (internal, do not choose)', 'Звонок (служебный, не выбирать)'];

export class HideRingOutput {
    constructor() {
        this._slider = null;
        this._tries = 0;
        this._waitId = 0;
        this._hide();
    }

    // (GNOME's indicators may still be on their way at startup)
    _hide() {
        const slider = Main.panel.statusArea.quickSettings?._volumeOutput?._output;
        if (!slider?._deviceItems || !slider._control) {
            if (this._tries++ < 40) {
                this._waitId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                    this._waitId = 0;
                    this._hide();
                    return GLib.SOURCE_REMOVE;
                });
            }
            return;
        }
        this._slider = slider;
        const control = slider._control;
        const isRing = id => {
            const device = control.lookup_output_id(id);
            if (!device)
                return false;
            const stream = control.lookup_stream_id(device.get_stream_id());
            return stream ? stream.get_name() === RING_SINK
                : device.get_origin() === '' && RING_DESCRIPTIONS.includes(device.get_description());
        };
        const addDevice = slider._addDevice;
        slider._addDevice = function (id) {
            if (!isRing(id))
                addDevice.call(this, id);
        };
        for (const id of [...slider._deviceItems.keys()]) {
            if (isRing(id))
                slider._removeDevice(id);
        }
    }

    destroy() {
        if (this._waitId)
            GLib.source_remove(this._waitId);
        this._waitId = 0;
        // (the prototype's again; the ring item comes back only with a new sink)
        if (this._slider)
            delete this._slider._addDevice;
        this._slider = null;
    }
}
