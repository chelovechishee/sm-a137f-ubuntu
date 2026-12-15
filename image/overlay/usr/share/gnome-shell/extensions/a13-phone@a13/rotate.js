// SPDX-License-Identifier: GPL-2.0-or-later
// Turning the screen, from the quick settings' one «Поворот» tile (GNOME's
// own Auto Rotate tile is hidden, council 2): with an accelerometer
// (iio-sensor-proxy, mutter's panel_orientation_managed) a tap switches
// Auto Rotate on and off (off: the screen stays as it is now; orientation
// lock), the subtitle says «Авто» while it is on, else the orientation it
// stays in, and the menu has «Авто» first, then the three turns. Without
// an accelerometer a tap switches between portrait and landscape (on:
// landscape) and the menu has the turns only. A turn chosen in the menu
// switches Auto Rotate off, as Android does.
// With Auto Rotate off the screen turns by a button (12-08, the person's
// wish, and the default: orientation-lock true in 90-a13.gschema.override):
// turning the phone brings up a small round button at the screen's
// top-left corner, a tap turns the screen (rotateButton.js). So the tile
// chooses between «Авто» (the screen turns by itself, mutter) and «По
// кнопке» (subtitle and menu items), a tap switches between the two. The turn is mutter's monitor
// configuration (DisplayConfig's ApplyMonitorsConfig, temporary: no "keep
// these settings?" dialog, and the phone starts in portrait again).
//
// Some apps are made for a wide screen only (a desktop layout of two panes,
// wider than the phone's 540 points): while one of LANDSCAPE_APPS has the
// focus (its window or one of its dialogs), the screen turns to landscape
// by itself (the side the toggle last used), and back to what it was once
// another app has the focus. The overview and the lock screen keep the
// app's landscape: GNOME closes the overview whenever the screen turns,
// so turning it there would close it at once (the screen turns back when
// a window of another app is chosen in it).
// Others are portrait only (council 2): PORTRAIT_APPS, Clocks while its
// alarm rings, and any app window whose smallest size does not fit the
// turned screen (Calls' ringing page is 541 points tall, the turned work
// area 459: its Answer button was a 1.75 mm sliver above the bottom bar).
// While one has the focus the screen is portrait. Android apps (Waydroid's
// windows, android.js) are portrait too: made for a phone held upright, and
// turned, Waydroid's window was resized under Android, which laid it out
// again; also through an activity switch (no window has the focus for a
// moment, or another app had it: a VPN app), so the accelerometer stays held.
// A call (calls.js: one ringing, dialling, talking or held) turns the
// screen to portrait whatever has the focus, also on the lock screen, and
// it is turned back once the call is over (Android's call screen is
// portrait only). An alarm ringing on the lock screen does the same (its
// card, lockNotes.js, is made for portrait).
// While a turn is wanted this way, the accelerometer is held off
// (orientation-lock on, as the toggle does; given back afterwards), so
// turning the phone does not undo it. A turn the person makes by hand
// (this toggle, the «Поворот» menu) meanwhile wins: nothing is turned back
// after it while the same app (or the same call) is in front.
// The tablet (device.js) has none of these turns: its apps are windows
// that fit either way, and it has no calls; its screen turns only by the
// person's button or tile (the owner, 12-14).
//
// Mutter's transforms turn the picture counter-clockwise: 90 is the
// accelerometer's "left side up" (the phone turned clockwise, the camera on
// the right), 270 its "right side up" (the camera on the left: Android's
// usual landscape).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';

import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';


import * as Android from './android.js';
import * as Calls from './calls.js';
import * as Frames from './frames.js';
import {BAR_HEIGHT} from './gestures.js';
import {RotateSuggestion} from './rotateButton.js';
import {TABLET, has} from './device.js';
import {_} from './i18n.js';

const PORTRAIT = 0;
const CAMERA_RIGHT = 1;
const CAMERA_LEFT = 3;
const TEMPORARY = 1;

const T = {
    title: _('Rotate'), auto: _('Auto'), button: _('By button'), portrait: _('Portrait'),
    left: _('Landscape, camera on the left'), right: _('Landscape, camera on the right'),
    landscape: _('Landscape'),
};

// apps that turn the screen to landscape while they have the focus: any of
// a window's app id (desktop file without .desktop), Wayland app id / WM
// class, or its instance, compared without case
// (empty: a VPN app was here; the user asked on 12-01 that it no longer turn the screen)
const LANDSCAPE_APPS = [];
// and apps that turn it back to portrait: their windows are taller than a
// turned screen (Calculator: at least 616 points, the screen leaves 476;
// Calls; Calendar: its month hung off the bottom), so turned they hang off
// its bottom edge with the lowest keys; and «Камера» (Snapshot): it turns
// the sensor's picture by the sensor's own mounting only, not by the
// screen's turn, so turned with the screen its viewfinder showed the world
// a quarter turn askew (as on a stock phone, the camera stays portrait)
const PORTRAIT_APPS = ['org.gnome.Calculator', 'org.gnome.Calls', 'org.gnome.Calendar',
    'org.gnome.Snapshot'];
// portrait while its alarm rings
const CLOCKS = 'org.gnome.clocks';
// focus changes that come and go faster than this (a menu, a dialog) turn
// nothing
const SETTLE_MS = 350;
// a call: at once
const CALL_MS = 0;

// a journal line per decision, only while the file
// $XDG_RUNTIME_DIR/a13-phone-debug exists (as keyboard.js)
const DEBUG_FILE = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'a13-phone-debug']);
function debug(text) {
    if (GLib.file_test(DEBUG_FILE, GLib.FileTest.EXISTS))
        console.log(`a13-phone: debug: rotate: ${text}`);
}

const STATE_SIG = '(ua((ssss)a(siiddada{sv})a{sv})a(iiduba(ssss)a{sv})a{sv})';

function displayConfig(method, parameters, replyType) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call('org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig', 'org.gnome.Mutter.DisplayConfig',
            method, parameters, replyType ? new GLib.VariantType(replyType) : null,
            Gio.DBusCallFlags.NONE, -1, null, (conn, result) => {
                try {
                    resolve(conn.call_finish(result));
                } catch (e) {
                    reject(e);
                }
            });
    });
}

const unpack = v => v instanceof GLib.Variant ? v.deepUnpack() : v;

// the builtin panel's logical monitor turned to `transform`, the others as
// they are
export async function setTransform(transform) {
    const [serial, monitors, logicals] =
        (await displayConfig('GetCurrentState', null, STATE_SIG)).deepUnpack();
    const modeOf = new Map();
    let builtin = null;
    for (const [[connector], modes, props] of monitors) {
        const current = modes.find(m => unpack(m[6]['is-current'])) ??
            modes.find(m => unpack(m[6]['is-preferred'])) ?? modes[0];
        modeOf.set(connector, current[0]);
        if (unpack(props['is-builtin']))
            builtin = connector;
    }
    const config = logicals.map(([x, y, scale, t, primary, specs]) => {
        const connectors = specs.map(([connector]) => connector);
        const ours = builtin ? connectors.includes(builtin) : primary;
        return [x, y, scale, ours ? transform : t, primary,
            connectors.map(c => [c, modeOf.get(c), {}])];
    });
    await displayConfig('ApplyMonitorsConfig',
        new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})', [serial, TEMPORARY, config, {}]), null);
}

// the builtin panel's turn now (or the primary monitor's)
export async function getTransform() {
    const [, monitors, logicals] =
        (await displayConfig('GetCurrentState', null, STATE_SIG)).deepUnpack();
    const builtin = monitors.find(([, , props]) => unpack(props['is-builtin']))?.[0][0];
    const logical = logicals.find(([, , , , primary, specs]) =>
        builtin ? specs.some(([c]) => c === builtin) : primary);
    return logical ? logical[3] : PORTRAIT;
}

const isLandscape = t => t % 2 === 1;

const RotateToggle = GObject.registerClass({
    Signals: {'turned-by-hand': {}},
}, class RotateToggle extends QuickSettings.QuickMenuToggle {
    _init() {
        super._init({
            title: T.title,
            iconName: 'object-rotate-right-symbolic',
            toggleMode: false,
        });
        this._landscape = CAMERA_LEFT;
        this.menu.setHeader('object-rotate-right-symbolic', T.title);
        this._touchscreen = new Gio.Settings({
            schema_id: 'org.gnome.settings-daemon.peripherals.touchscreen',
        });
        // AppOrientation (set by Rotate): while it holds the accelerometer
        // off for an app or a call, Auto Rotate is still the person's choice
        this._apps = null;
        this._autoItem = new PopupMenu.PopupMenuItem(T.auto);
        this._autoItem.connect('activate', () => this._setAuto(true));
        this.menu.addMenuItem(this._autoItem);
        this._buttonItem = new PopupMenu.PopupMenuItem(T.button);
        this._buttonItem.connect('activate', () => this._setAuto(false));
        this.menu.addMenuItem(this._buttonItem);
        this._modesEnd = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this._modesEnd);
        this._items = new Map();
        for (const [transform, label] of [[PORTRAIT, T.portrait], [CAMERA_LEFT, T.left],
            [CAMERA_RIGHT, T.right]]) {
            const item = new PopupMenu.PopupMenuItem(label);
            item.connect('activate', () => this._turn(transform));
            this.menu.addMenuItem(item);
            this._items.set(transform, item);
        }
        this._transform = PORTRAIT;
        this.connect('clicked', () => {
            if (this._managed())
                this._setAuto(!this._isAuto());
            else
                this._turn(isLandscape(this._transform) ? PORTRAIT : this._landscape);
        });
        Main.layoutManager.connectObject('monitors-changed', () => this._sync(), this);
        this._touchscreen.connectObject('changed::orientation-lock', () => this._show(), this);
        global.backend.get_monitor_manager().connectObject(
            'notify::panel-orientation-managed', () => this._show(), this);
        this._sync();
    }

    // an accelerometer to follow
    _managed() {
        return global.backend.get_monitor_manager().panel_orientation_managed;
    }

    // Auto Rotate as the person set it (on also while AppOrientation holds
    // the accelerometer off for a while)
    _isAuto() {
        return this._managed() &&
            (!this._touchscreen.get_boolean('orientation-lock') || !!this._apps?._held);
    }

    // Auto Rotate on, or off (the screen stays as it is now)
    _setAuto(on) {
        if (!this._managed())
            return;
        if (on) {
            // an app or a call wants a turn now: it keeps the accelerometer
            // held off (unlocked, the sensor would turn the screen at once,
            // and the app's want turn it back), Auto Rotate on after it
            if (this._apps?.takeHold())
                return;
            this._touchscreen.set_boolean('orientation-lock', false);
        } else {
            // the person's own lock: AppOrientation lets go of its hold
            // (and turns nothing back)
            this.emit('turned-by-hand');
            this._touchscreen.set_boolean('orientation-lock', true);
        }
        this._show();
    }

    async _sync() {
        let transform;
        try {
            transform = await getTransform();
        } catch (e) {
            console.warn(`a13-phone: rotate: ${e.message}`);
            return;
        }
        if (this._destroyed)
            return;
        this._transform = transform;
        if (isLandscape(transform))
            this._landscape = transform;
        this._show();
    }

    // the tile and its menu as things are now
    _show() {
        if (this._destroyed)
            return;
        const managed = this._managed();
        const auto = this._isAuto();
        const landscape = isLandscape(this._transform);
        this.checked = managed ? auto : landscape;
        this.subtitle = auto ? T.auto : managed ? T.button : landscape ? T.landscape : T.portrait;
        this._autoItem.visible = managed;
        this._buttonItem.visible = managed;
        this._modesEnd.visible = managed;
        this._autoItem.setOrnament(auto ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
        this._buttonItem.setOrnament(managed && !auto
            ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
        for (const [t, item] of this._items) {
            item.setOrnament(!auto && t === this._transform
                ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
        }
    }

    async _turn(transform, byHand = true) {
        if (byHand)
            this.emit('turned-by-hand');
        if (isLandscape(transform))
            this._landscape = transform;
        // the accelerometer would turn it back: Auto Rotate off
        const manager = global.backend.get_monitor_manager();
        if (byHand && manager.panel_orientation_managed &&
            !this._touchscreen.get_boolean('orientation-lock'))
            this._touchscreen.set_boolean('orientation-lock', true);
        Frames.begin('rotation');
        try {
            if (transform !== this._transform)
                await setTransform(transform);
        } catch (e) {
            console.warn(`a13-phone: rotate: ${e.message}`);
        }
        Frames.end('rotation');
    }

    destroy() {
        this._destroyed = true;
        Main.layoutManager.disconnectObject(this);
        this._touchscreen.disconnectObject(this);
        global.backend.get_monitor_manager().disconnectObject(this);
        super.destroy();
    }
});

function matchesApp(names, window) {
    if (!window)
        return false;
    const app = Shell.WindowTracker.get_default().get_window_app(window);
    const ids = [
        app?.get_id()?.replace(/\.desktop$/, ''),
        window.get_wm_class(),
        window.get_wm_class_instance(),
        window.get_gtk_application_id(),
        window.get_sandboxed_app_id(),
    ].filter(Boolean).map(id => id.toLowerCase());
    return names.some(name => ids.includes(name.toLowerCase()));
}

// Turned, the strip that keeps the apps off the camera's notch
// (landscape.js): as wide as the top bar was tall before it grew 1.5
// times (stylesheet.css, 12-01; the notch is 65 pixels deep, the strip
// 90 at the default text size and 140 %); the apps keep their room.
export const BAR_SCALE = 1.5;
export function notchStripWidth() {
    // (a device without a notch, the tablet: no strip; device.js)
    if (!has('notch'))
        return 0;
    return Math.round(Main.panel.height / BAR_SCALE);
}

// the work area of the screen turned to landscape (logical points): the
// long side less the notch strip (notchStripWidth()), the
// short side less the top bar and the home handle's strip; the keyboard's
// room is left out on purpose (a window must not turn the screen because
// the keyboard came up)
function landscapeArea() {
    const monitor = Main.layoutManager.primaryMonitor;
    if (!monitor)
        return null;
    const top = Main.panel.height;
    const long = Math.max(monitor.width, monitor.height);
    const short = Math.min(monitor.width, monitor.height);
    return {width: long - notchStripWidth(), height: short - top - BAR_HEIGHT};
}

// an app's window whose smallest size does not fit the turned screen
export function tooBigForLandscape(window) {
    if (!window || window.get_window_type() !== Meta.WindowType.NORMAL ||
        window.is_fullscreen() || typeof window.get_min_size !== 'function')
        return false;
    const [ok, width, height] = window.get_min_size();
    const area = landscapeArea();
    return !!ok && !!area && (width > area.width || height > area.height);
}

// the screen turned for LANDSCAPE_APPS, the portrait-only apps or a call
class AppOrientation {
    constructor(toggle) {
        this._toggle = toggle;
        this._touchscreen = toggle._touchscreen;
        this._auto = null;          // {before, turned} while turned by us
        this._byHand = null;        // the want the person turned against
        this._held = false;         // orientation-lock set on by us
        this._timer = 0;
        this._calls = Calls.acquire();
        this._calls.connectObject('changed', () => {
            const inCall = this._calls.inCall || !!this._calls.ringingAlarm;
            if (inCall !== this._inCall) {
                this._inCall = inCall;
                this._queue(CALL_MS);
            }
        }, this);
        this._inCall = false;
        // (an activity switch began or ended)
        this._android = Android.acquire();
        this._android.connectObject('changed', () => this._queue(), this);
        global.display.connectObject('notify::focus-window', () => this._queue(), this);
        // (locked or unlocked while an alarm rings)
        Main.sessionMode.connectObject('updated', () => this._queue(CALL_MS), this);
        // (a turn by the accelerometer: is the focused window still fine?)
        Main.layoutManager.connectObject('monitors-changed', () => this._queue(), this);
        toggle.connectObject('turned-by-hand', () => {
            // the person's own choice: kept, nothing turned back, and the
            // orientation lock is theirs now
            this._auto = null;
            this._byHand = this._wanted()?.key ?? null;
            this._held = false;
        }, this);
        this._touchscreen.connectObject('changed::orientation-lock', () => {
            // changed by someone else (the tile, GNOME's Auto Rotate): theirs;
            // Auto Rotate turned on again: the apps' and calls' wants count
            // again
            if (this._settingLock)
                return;
            this._held = false;
            if (!this._touchscreen.get_boolean('orientation-lock')) {
                this._byHand = null;
                this._queue();
            }
        }, this);
        this._queue();
    }

    destroy() {
        global.display.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        this._toggle.disconnectObject(this);
        this._touchscreen.disconnectObject(this);
        this._calls.disconnectObject(this);
        Calls.release();
        this._android.disconnectObject(this);
        Android.release();
        this._android = null;
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
        this._hold(false);
    }

    // Auto Rotate turned on by the person while a turn is wanted: the
    // accelerometer stays held off by us (true), given back once the want
    // is over
    takeHold() {
        const managed = global.backend.get_monitor_manager().panel_orientation_managed;
        if (!managed || !this._wanted() ||
            !this._touchscreen.get_boolean('orientation-lock'))
            return false;
        this._byHand = null;
        this._held = true;
        this._toggle._show();
        this._queue(CALL_MS);
        return true;
    }

    // the screen held in one orientation for an app or a call (no turn
    // by the button then: rotateButton.js)
    holding() {
        return this._wanted() !== null && this._byHand === null;
    }

    // the turn wanted now and why ({transform, key}), or null
    _wanted() {
        // the tablet: apps are windows that fit either way and it has no
        // calls: the screen turns only when the person asks (the button,
        // the «Поворот» tile; the owner, 12-14: Chrome turned it upright)
        if (TABLET)
            return null;
        // a call: portrait, whatever is in front; an alarm ringing on the
        // lock screen too (its card's large time and two buttons are made
        // for portrait)
        if (this._calls.inCall || (this._calls.ringingAlarm && Main.sessionMode.isLocked))
            return {transform: PORTRAIT, key: 'call'};
        const window = global.display.focus_window;
        const app = window?.get_transient_for() ?? window;
        // an Android app, or one about to come back (one key for all: a
        // turn by hand stays through its activities)
        if (Android.isAndroid(app) || Android.isAndroid(window) ||
            (this._android.switching() && !Main.overview.visible))
            return {transform: PORTRAIT, key: 'android'};
        // (nothing focused: the overview, the lock screen: as it is; after
        // a call, back)
        if (!window) {
            return this._auto && this._auto.key !== 'call'
                ? {transform: this._auto.turned, key: this._auto.key} : null;
        }
        const key = `window ${app.get_stable_sequence()}`;
        const is = names => matchesApp(names, window) || matchesApp(names, app);
        if (is(LANDSCAPE_APPS))
            return {transform: this._toggle._landscape, key};
        if (is(PORTRAIT_APPS) || (is([CLOCKS]) && this._calls.ringingAlarm) ||
            tooBigForLandscape(app) || tooBigForLandscape(window))
            return {transform: PORTRAIT, key};
        return null;
    }

    _queue(ms = SETTLE_MS) {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timer = 0;
            this._sync().catch(e => console.warn(`a13-phone: rotate: ${e.message}`));
            return GLib.SOURCE_REMOVE;
        });
    }

    // the accelerometer held off (orientation-lock on) while a turn is
    // wanted, given back after
    _hold(on) {
        const managed = global.backend.get_monitor_manager().panel_orientation_managed;
        if (on === this._held || (on && !managed))
            return;
        const locked = this._touchscreen.get_boolean('orientation-lock');
        if (on && locked)
            return;     // locked already, by the person
        this._held = on;
        if (on !== locked) {
            this._settingLock = true;
            this._touchscreen.set_boolean('orientation-lock', on);
            this._settingLock = false;
        }
        this._toggle._show();
    }

    async _sync() {
        const want = this._wanted();
        debug(`want ${JSON.stringify(want)}, ours ${JSON.stringify(this._auto)}, by hand ${this._byHand}, held ${this._held}`);
        if (!want || want.key !== this._byHand)
            this._byHand = null;
        this.onSync?.();
        // our turn no longer wanted (another app, or one that wants the
        // other side, the call over): back, if it is still as we left it
        if (this._auto && (!want || isLandscape(want.transform) !== isLandscape(this._auto.turned))) {
            const {before, turned} = this._auto;
            this._auto = null;
            if (await getTransform() === turned)
                await this._toggle._turn(before, false);
        }
        const keep = want !== null && this._byHand === null;
        if (!keep) {
            this._hold(false);
            return;
        }
        this._hold(true);
        if (this._auto)
            return;
        const before = await getTransform();
        if (isLandscape(before) === isLandscape(want.transform))
            return;
        this._auto = {before, turned: want.transform, key: want.key};
        const why = want.key === 'call' ? 'a call' : want.key === 'android' ? 'an Android app'
            : global.display.focus_window?.get_wm_class();
        console.log(`a13-phone: rotate: ${isLandscape(want.transform) ? 'landscape' : 'portrait'} for ${why}`);
        await this._toggle._turn(want.transform, false);
    }
}

export const Rotate = GObject.registerClass(
class Rotate extends QuickSettings.SystemIndicator {
    _init() {
        super._init();
        const toggle = new RotateToggle();
        this.quickSettingsItems.push(toggle);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this);
        this._apps = new AppOrientation(toggle);
        toggle._apps = this._apps;
        this._suggestion = new RotateSuggestion(toggle, this._apps);
        this._apps.onSync = () => this._suggestion?.wantChanged();
    }

    // org.a13.Phone.Rotate: 'portrait', 'landscape' (the side turned to
    // last) or 'toggle'; a turn by hand (the person asked for it)
    async turn(how) {
        const toggle = this.quickSettingsItems[0];
        if (!toggle)
            return false;
        await toggle._sync();
        const landscape = how === 'landscape' ||
            (how === 'toggle' && !isLandscape(toggle._transform ?? PORTRAIT));
        if (how !== 'portrait' && how !== 'landscape' && how !== 'toggle')
            return false;
        await toggle._turn(landscape ? toggle._landscape : PORTRAIT);
        return true;
    }

    destroy() {
        this._suggestion?.destroy();
        this._suggestion = null;
        this._apps?.destroy();
        this._apps = null;
        if (this.quickSettingsItems[0])
            this.quickSettingsItems[0]._apps = null;
        this.quickSettingsItems.forEach(item => item.destroy());
        this.quickSettingsItems = [];
        super.destroy();
    }
});
