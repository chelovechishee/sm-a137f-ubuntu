// SPDX-License-Identifier: GPL-2.0-or-later
// «Батарея»'s eyes in the Shell (the counter: /usr/lib/a13-battery; shown in
// Settings › «Батарея»): what is on
// the screen, for the battery use by app.
// - Events, one JSON line each, appended to
//   ~/.local/state/a13-battery/events-DAY.jsonl: the screen on or off
//   (mutter's power-save mode), the app in front (its desktop id; '' for
//   the home screen, the overview and the lock screen), the backlight's
//   level (0..1 of its maximum, after it has settled for SETTLE_MS, when it
//   moved by MIN_STEP or more). The first line of a run says all three
//   ("start"), the last one "end" (the screen is then not known).
// - Samples: the screen going on or off, an app closing and the charger in
//   or out (UPower's display device) start a13-battery-sample@REASON.service
//   in systemd's user manager: the counters then, so the window ends there.
// Nothing runs between those events: no timer, no polling.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const DIR = GLib.build_filenamev([GLib.get_user_state_dir(), 'a13-battery']);
const SETTLE_MS = 3000;
const MIN_STEP = 0.02;
const POWER_SAVE_ON = 0;

function appId() {
    if (Main.sessionMode.isLocked || Main.overview.visible)
        return '';
    const window = global.display.focus_window;
    if (!window)
        return '';
    let app = null;
    try {
        app = Shell.WindowTracker.get_default().get_window_app(window);
    } catch {
        app = null;
    }
    const id = app?.get_id() ?? '';
    // a window without a .desktop file ("window:42") counts as the screen's
    return id.startsWith('window:') ? '' : id.replace(/\.desktop$/, '');
}

export class BatteryWatch {
    constructor() {
        this._lines = [];
        this._writing = false;
        this._on = true;
        this._app = appId();
        this._bri = this._brightness();
        this._briTimer = 0;
        this._backlights = [];
        this._upower = null;
        this._upState = null;
        this._cancel = new Gio.Cancellable();
        GLib.mkdir_with_parents(DIR, 0o755);

        this._monitors = global.backend.get_monitor_manager();
        this._monitors.connectObject(
            'power-save-mode-changed', () => this._readPower(),
            'monitors-changed', () => this._watchBacklights(), this);
        global.display.connectObject('notify::focus-window', () => this._appChanged(), this);
        Main.overview.connectObject('showing', () => this._appChanged(),
            'hidden', () => this._appChanged(), this);
        Main.sessionMode.connectObject('updated', () => this._appChanged(), this);
        Shell.AppSystem.get_default().connectObject('app-state-changed', (_s, app) => {
            if (app.state === Shell.AppState.STOPPED)
                this._sample('app');
        }, this);
        this._watchBacklights();
        this._watchCharger();
        this._write({start: 1, on: this._on, app: this._app, bri: this._bri});
        this._readPower();
    }

    destroy() {
        this._cancel.cancel();
        if (this._briTimer)
            GLib.source_remove(this._briTimer);
        this._briTimer = 0;
        for (const b of this._backlights)
            b.disconnectObject(this);
        this._backlights = [];
        this._monitors.disconnectObject(this);
        global.display.disconnectObject(this);
        Main.overview.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        Shell.AppSystem.get_default().disconnectObject(this);
        this._upower?.disconnectObject(this);
        this._upower = null;
        this._write({end: 1});
    }

    // ---- the screen
    _readPower() {
        // mutter has no getter for the mode: DisplayConfig's PowerSaveMode
        Gio.DBus.session.call('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
            'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', ['org.gnome.Mutter.DisplayConfig', 'PowerSaveMode']),
            new GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, -1, this._cancel, (c, r) => {
                let mode;
                try {
                    mode = c.call_finish(r).deepUnpack()[0].unpack();
                } catch {
                    return;
                }
                const on = mode === POWER_SAVE_ON;
                if (on === this._on)
                    return;
                this._on = on;
                this._app = appId();
                this._write({on, app: this._app});
                this._sample('screen');
            });
    }

    _appChanged() {
        const id = appId();
        if (id === this._app)
            return;
        this._app = id;
        this._write({app: id});
    }

    // ---- the backlight
    _brightness() {
        for (const m of global.backend.get_monitor_manager().get_monitors()) {
            const b = m.is_active?.() ? m.get_backlight?.() : null;
            if (b && b.brightnessMax > 0)
                return Math.round(1000 * b.brightness / b.brightnessMax) / 1000;
        }
        return null;
    }

    _watchBacklights() {
        for (const b of this._backlights)
            b.disconnectObject(this);
        this._backlights = global.backend.get_monitor_manager().get_monitors()
            .map(m => m.get_backlight?.()).filter(Boolean);
        for (const b of this._backlights)
            b.connectObject('notify::brightness', () => this._brightnessMoved(), this);
    }

    _brightnessMoved() {
        // a slider drag or a ramp: once it has settled
        if (this._briTimer)
            GLib.source_remove(this._briTimer);
        this._briTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_MS, () => {
            this._briTimer = 0;
            const bri = this._brightness();
            if (bri !== null && (this._bri === null || Math.abs(bri - this._bri) >= MIN_STEP)) {
                this._bri = bri;
                this._write({bri});
            }
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._briTimer, '[a13-phone] battery: brightness settles');
    }

    // ---- the charger
    _watchCharger() {
        Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.DO_NOT_AUTO_START, null,
            'org.freedesktop.UPower', '/org/freedesktop/UPower/devices/DisplayDevice',
            'org.freedesktop.UPower.Device', this._cancel, (_o, r) => {
                try {
                    this._upower = Gio.DBusProxy.new_for_bus_finish(r);
                } catch {
                    return;
                }
                this._upState = this._chargerState();
                this._upower.connectObject('g-properties-changed', () => {
                    const state = this._chargerState();
                    if (state !== this._upState) {
                        // (the first state known: no change to sample)
                        if (this._upState !== null)
                            this._sample('charger');
                        this._upState = state;
                    }
                }, this);
            });
    }

    _chargerState() {
        // UPower's states: 2 discharging, 3 empty, 6 pending discharge; the
        // rest is the charger (charging, full, pending charge) or unknown
        const state = this._upower?.get_cached_property('State')?.unpack();
        return state === undefined ? null : ![2, 3, 6].includes(state);
    }

    // ---- out
    _sample(reason) {
        Gio.DBus.session.call('org.freedesktop.systemd1', '/org/freedesktop/systemd1',
            'org.freedesktop.systemd1.Manager', 'StartUnit',
            new GLib.Variant('(ss)', [`a13-battery-sample@${reason}.service`, 'replace']),
            null, Gio.DBusCallFlags.NONE, -1, null, (c, r) => {
                try {
                    c.call_finish(r);
                } catch (e) {
                    console.log(`a13-phone: battery: no sample: ${e.message}`);
                }
            });
    }

    _write(fields) {
        const day = GLib.DateTime.new_now_local().format('%Y-%m-%d');
        const line = JSON.stringify({t: GLib.get_real_time() / 1e6, ...fields});
        this._lines.push([`${DIR}/events-${day}.jsonl`, `${line}\n`]);
        this._flush();
    }

    _flush() {
        // one append at a time, in order, off the main loop's back
        if (this._writing || !this._lines.length)
            return;
        this._writing = true;
        const [path, text] = this._lines.shift();
        const file = Gio.File.new_for_path(path);
        file.append_to_async(Gio.FileCreateFlags.NONE, GLib.PRIORITY_LOW, null, (_f, r) => {
            let stream;
            try {
                stream = file.append_to_finish(r);
            } catch (e) {
                console.log(`a13-phone: battery: ${path}: ${e.message}`);
                this._writing = false;
                this._flush();
                return;
            }
            stream.write_bytes_async(new GLib.Bytes(new TextEncoder().encode(text)),
                GLib.PRIORITY_LOW, null, (s, r2) => {
                    try {
                        s.write_bytes_finish(r2);
                    } catch (e) {
                        console.log(`a13-phone: battery: ${path}: ${e.message}`);
                    }
                    s.close_async(GLib.PRIORITY_LOW, null, (s2, r3) => {
                        try {
                            s2.close_finish(r3);
                        } catch {
                        }
                        this._writing = false;
                        this._flush();
                    });
                });
        });
    }
}
