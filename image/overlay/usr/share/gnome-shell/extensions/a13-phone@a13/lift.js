// SPDX-License-Identifier: GPL-2.0-or-later
// Lift to wake, the Shell's side (the judging is a13-lift's, a root
// daemon that reads the accelerometer).
//
// To the daemon: $XDG_RUNTIME_DIR/a13-lift.json, written whenever something
// in it changes:
//   {"enabled": the person's switch (org.a13.phone lift-to-wake,
//    «Лицо и разблокировка» › «Включать при подъёме»),
//    "screen": "on"|"off" (mutter's power-save mode),
//    "by": "key"|"lift"|"other" (what turned the screen so: the power key
//    and lifts through powerKey.js, anything else is "other"),
//    "lift": {"seq": N, "used": bool} (what came of lift N)}
// The daemon arms the accelerometer while the screen is off and the switch
// is on; the file goes away with the module (nothing armed).
//
// From the daemon: /run/a13-lift/wake, {"seq": N, "trigger": ..., "at": ...},
// replaced for each lift. With the screen off and the switch on, a new one
// lights the screen as the power key does (powerKey.js: the lock screen,
// its curtain away, face unlock as on any wake). Then, if within
// QUICK_OFF_MS nothing touches the screen, no key is pressed and the phone
// is not unlocked (face unlock included), the screen goes off again: a
// pocket, a bag, a bump. Either way the outcome goes back in the file
// ("used"): the daemon pauses after a few unused ones. Another wake in the
// meantime (a call, a notification) keeps the screen on, no outcome.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const SCHEMA = 'org.a13.phone';
const KEY = 'lift-to-wake';
const RUN_DIR = '/run/a13-lift';
const WAKE = 'wake';
const STATE = 'a13-lift.json';
const QUICK_OFF_MS = 6000;
// powerKey.js's note of who turned the screen, good for this long after
const TURNED_MS = 2000;
const RETRY_S = 5;

const POWER_SAVE_ON = 0;
const POWER_SAVE_OFF = 3;

const DisplayConfigIface = `<node>
  <interface name="org.gnome.Mutter.DisplayConfig">
    <property name="PowerSaveMode" type="i" access="readwrite"/>
  </interface>
</node>`;
const DisplayConfigProxy = Gio.DBusProxy.makeProxyWrapper(DisplayConfigIface);

function now() {
    return GLib.get_monotonic_time() / 1000;
}

function note(text) {
    console.log(`a13-phone: lift: ${text}`);
}

function readJson(path) {
    try {
        const [, bytes] = GLib.file_get_contents(path);
        const d = JSON.parse(new TextDecoder().decode(bytes));
        return d && typeof d === 'object' ? d : null;
    } catch {
        return null;
    }
}

export class Lift {
    constructor(powerKey) {
        this._powerKey = powerKey ?? null;
        this._path = GLib.build_filenamev([GLib.get_user_runtime_dir(), STATE]);
        this._state = {enabled: true, screen: 'on', by: 'other', lift: null};
        this._pending = null;           // {seq, timerId} while a lift waits for use
        this._seq = readJson(`${RUN_DIR}/${WAKE}`)?.seq ?? 0;
        this._mode = POWER_SAVE_ON;

        const schema = Gio.SettingsSchemaSource.get_default()?.lookup(SCHEMA, true);
        this._settings = schema?.has_key(KEY) ? new Gio.Settings({settings_schema: schema}) : null;
        if (!this._settings)
            console.warn(`a13-phone: lift: no ${SCHEMA} ${KEY}: lift to wake stays on`);
        this._settings?.connectObject(`changed::${KEY}`, () => this._write(), this);

        this._displayConfig = new DisplayConfigProxy(Gio.DBus.session,
            'org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
            (proxy, error) => {
                if (error) {
                    console.warn(`a13-phone: lift: no DisplayConfig: ${error.message}`);
                    return;
                }
                if (!this._displayConfig)
                    return;
                this._mode = proxy.PowerSaveMode ?? POWER_SAVE_ON;
                this._state.screen = this._dark ? 'off' : 'on';
                this._propertiesId = proxy.connect('g-properties-changed',
                    () => this._syncPowerSave());
                this._write();
            });

        this._watch();
        this._write();
    }

    destroy() {
        this._finish(null);
        this._settings?.disconnectObject(this);
        this._settings = null;
        if (this._propertiesId)
            this._displayConfig?.disconnect(this._propertiesId);
        this._displayConfig = null;
        if (this._retryId)
            GLib.source_remove(this._retryId);
        this._retryId = 0;
        this._monitor?.cancel();
        this._monitor = null;
        try {
            Gio.File.new_for_path(this._path).delete(null);
        } catch {}
        this._destroyed = true;
    }

    get _enabled() {
        return this._settings ? this._settings.get_boolean(KEY) : true;
    }

    // as powerKey.js: standby (1) to off (3) are dark
    get _dark() {
        return this._mode >= 1 && this._mode <= POWER_SAVE_OFF;
    }

    _write() {
        if (this._destroyed)
            return;
        this._state.enabled = this._enabled;
        try {
            GLib.file_set_contents(this._path, JSON.stringify(this._state));
        } catch (e) {
            console.warn(`a13-phone: lift: ${this._path}: ${e.message}`);
        }
    }

    // the daemon's folder: watched once it exists (the daemon may start
    // after the Shell)
    _watch() {
        this._retryId = 0;
        if (!GLib.file_test(RUN_DIR, GLib.FileTest.IS_DIR)) {
            this._retryId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, RETRY_S, () => {
                this._watch();
                return GLib.SOURCE_REMOVE;
            });
            GLib.Source.set_name_by_id(this._retryId, '[a13-phone] lift folder');
            return;
        }
        try {
            this._monitor = Gio.File.new_for_path(RUN_DIR).monitor_directory(
                Gio.FileMonitorFlags.WATCH_MOVES, null);
        } catch (e) {
            console.warn(`a13-phone: lift: ${RUN_DIR}: ${e.message}`);
            return;
        }
        this._monitor.connect('changed', (_m, file, other, type) => {
            const name = type === Gio.FileMonitorEvent.RENAMED ? other?.get_basename() : file?.get_basename();
            if (name === WAKE)
                this._wakeFile();
        });
        // (a lift written before the watch began is old news)
        this._seq = Math.max(this._seq, readJson(`${RUN_DIR}/${WAKE}`)?.seq ?? 0);
    }

    _wakeFile() {
        const d = readJson(`${RUN_DIR}/${WAKE}`);
        const seq = Number.isInteger(d?.seq) ? d.seq : 0;
        if (seq <= this._seq)
            return;
        this._seq = seq;
        if (!this._enabled || !this._dark || this._pending)
            return;
        note(`lift ${seq} (${d.trigger}): screen on`);
        if (this._powerKey) {
            this._powerKey.wake('lift');
        } else {
            // (no powerKey.js: a13-powerkey has the key) as it does
            this._turned = {by: 'lift', at: now()};
            if (this._displayConfig)
                this._displayConfig.PowerSaveMode = POWER_SAVE_ON;
            Main.screenShield?._wakeUpScreen?.();
        }
        this._pending = {seq, timerId: 0};
        this._pending.timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, QUICK_OFF_MS, () => {
            if (this._pending)
                this._pending.timerId = 0;
            this._quickOff();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._pending.timerId, '[a13-phone] lift unused');
        // anything from the person: used
        global.stage.connectObject('captured-event', (_actor, event) => {
            switch (event.type()) {
            case Clutter.EventType.TOUCH_BEGIN:
            case Clutter.EventType.BUTTON_PRESS:
            case Clutter.EventType.KEY_PRESS:
                this._finish(true);
                break;
            }
            return Clutter.EVENT_PROPAGATE;
        }, this);
        Main.sessionMode.connectObject('updated', () => {
            if (!Main.sessionMode.isLocked && !Main.sessionMode.isGreeter)
                this._finish(true);
        }, this);
        // another wake (a call, a notification) after this one: its screen
        Main.screenShield?.connectObject('wake-up-screen', () => this._finish(null), this);
    }

    _quickOff() {
        if (!this._pending)
            return;
        note(`lift ${this._pending.seq} not used: screen off`);
        this._finish(false);
        if (!this._dark) {
            if (this._powerKey) {
                this._powerKey.sleep('lift');
            } else {
                this._turned = {by: 'lift', at: now()};
                Main.screenShield?._maybeCancelDialog?.();
                if (this._displayConfig)
                    this._displayConfig.PowerSaveMode = POWER_SAVE_OFF;
            }
        }
    }

    // the outcome of the waiting lift: used (true), not (false), or none
    // to report (null)
    _finish(used) {
        const pending = this._pending;
        if (!pending)
            return;
        this._pending = null;
        if (pending.timerId)
            GLib.source_remove(pending.timerId);
        global.stage.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        Main.screenShield?.disconnectObject(this);
        if (used === null)
            return;
        if (used)
            note(`lift ${pending.seq} used`);
        this._state.lift = {seq: pending.seq, used};
        this._write();
    }

    _syncPowerSave() {
        const mode = this._displayConfig?.PowerSaveMode;
        if (typeof mode !== 'number' || mode === this._mode)
            return;
        const wasDark = this._dark;
        this._mode = mode;
        if (wasDark === this._dark)
            return;
        const turned = this._powerKey ? this._powerKey.turned : this._turned;
        const by = turned && now() - turned.at < TURNED_MS ? turned.by : 'other';
        if (this._powerKey)
            this._powerKey.turned = null;
        this._turned = null;
        // the screen off while a lift waits: the key (the person had it in
        // hand) or anything else (not used)
        if (this._dark && this._pending)
            this._finish(by === 'key');
        this._state.screen = this._dark ? 'off' : 'on';
        this._state.by = by;
        this._write();
    }
}
