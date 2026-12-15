// SPDX-License-Identifier: GPL-2.0-or-later
// The turn as a suggestion (the person's wish, 12-08): with Auto Rotate
// off («Поворот: По кнопке», the default), turning the phone does not turn
// the screen. Once the phone has settled in another orientation, a small
// round button with a turning phone comes up at the top-left corner of the
// screen as it is now (Android's rotation suggestion); a tap turns the
// screen to the way the phone is held, the same turn as the «Поворот»
// menu's (rotate.js: a turn by hand). Untouched, it goes after SHOW_MS, and
// it goes at once when the phone is turned back.
//
// When it comes:
// - the orientation must stay for SETTLE_MS (iio-sensor-proxy itself
//   needs a tilt past about 35 degrees to change it, and keeps the old one
//   while the phone lies flat), and the phone must not lie flat (its tilt
//   face-up or face-down), so a wobble in the hand or the table offers
//   nothing;
// - upside down (bottom-up) is never offered (as on Android phones: the
//   camera's notch at the bottom, the top bar under the thumb);
// - not while the screen is held in one orientation for an app or a call
//   (rotate.js AppOrientation: a call, an alarm on the lock screen,
//   «Калькулятор», «Звонки», «Календарь», «Камера», Android apps, windows
//   too big for landscape): those stay portrait, and the button would only
//   be turned back;
// - not in the overview (GNOME closes it when the screen turns) nor over a
//   menu or dialog that holds the input (the tap would not reach it); a
//   turn made meanwhile is offered once they close, while it is fresh;
// - not on the lock screen nor its PIN pad (they hold the input: a tap
//   would not reach the button; Android phones keep their lock screen
//   portrait): it stays as it is, and once unlocked, the phone held
//   another way is offered;
// - over a full-screen window (a video), yes, in the screen's own corner;
// - not while the screen is dark: the accelerometer is let go then (its
//   readings cost power), and claimed again when the screen lights up.
//   The orientation iio-sensor-proxy gives right after a claim is the one
//   from its last claim (it keeps it while the phone lies flat), so the
//   first readings only set where the phone is: nothing is offered from
//   them.
//
// The accelerometer is claimed on a D-Bus connection of our own: mutter
// claims it on the shell's shared system bus connection while Auto Rotate
// is on, and iio-sensor-proxy keeps one claim per connection, so mutter's
// release would have taken ours with it.
//
// The button: a dark disc (white glyph: a phone between two turning
// arrows) mm(6.5) wide in a mm(9.5) touch target, mm(1.5) in from the
// corner of the work area (under the top bar, off the notch strip) and
// under an app's title bar (over its first button, a tap meant for «Назад»
// would have turned the screen); over a full-screen window, from the
// screen's own corner. It
// comes out of its corner on a soft spring, its two axes on springs of
// their own so it wobbles a little like jelly, then the phone in it turns
// the way the screen would (90 degrees, or 180 from one landscape to the
// other), the arrows pointing that way. A finger down squashes it in, and
// it springs back; a tap and it shrinks away as the screen turns.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Frames from './frames.js';
import {tick} from './haptics.js';
import {mm, Spring} from './unfold.js';
import {pick} from './device.js';
import {_} from './i18n.js';

const NAME = _('Rotate the screen');

const ICON = Gio.FileIcon.new(Gio.File.new_for_uri(import.meta.url).get_parent()
    .get_child('icons').get_child('a13-rotate-symbolic.svg'));

// the phone must stay in its new orientation this long
const SETTLE_MS = 600;
// shown this long once it is up (Android: a few seconds), longer while a
// finger is on it
const SHOW_MS = 6000;
// after a claim, the readings this long only set where the phone is
const WARM_UP_MS = 1200;
// a turn noticed while the overview or a menu held the input: offered
// when they close, if this fresh
const FRESH_MS = 4000;
const RETRY_MS = 400;
// while it is up: still nothing in the way? (a menu opened over it: away,
// a tap on it would only close the menu)
const WATCH_MS = 300;

// the tablet's button is twice the phone's (the owner, 12-14: a 10" screen
// held further away), its touch target with it
const DISC_MM = pick(6.5, 13);
const TARGET_MM = pick(9.5, 19);
// the disc this far in from the corner, its touch target then reaching the edge
const INSET_MM = pick(1.5, 3);
// the apps' title bar (libadwaita's header bar at the phone's text size
// 1.4: 63 points): the button comes under it, not over its first button
// («Открыть», «Назад»), where a tap meant for the app would turn the screen
const TITLE_BAR_PT = 63;
const GLYPH_MM = pick(3.6, 7.2);

// out of its corner: x and y on springs of their own (y a bit softer),
// both under-damped: a little wobble
const IN_X = {omega: 17, zeta: 0.5};
const IN_Y = {omega: 14, zeta: 0.42};
const FROM = 0.35;
// away: firm, no wobble
const OUT = {omega: 24, zeta: 0.95};
// a finger on it, as the PIN pad's keys
const PRESS = 0.86;
const PRESS_X = {omega: 40, zeta: 0.62};
const PRESS_Y = {omega: 31, zeta: 0.55};
const BACK_X = {omega: 23, zeta: 0.42};
const BACK_Y = {omega: 18, zeta: 0.36};
// the phone in it turning, after it is out
const TURN = {omega: 11, zeta: 0.55};
const TURN_DELAY_MS = 180;

const BUS_NAME = 'net.hadess.SensorProxy';
const BUS_PATH = '/net/hadess/SensorProxy';

// iio-sensor-proxy's orientations as mutter's transforms (rotate.js:
// left side up = 90, the camera on the right; right side up = 270)
const TRANSFORMS = new Map([['normal', 0], ['left-up', 1], ['right-up', 3]]);
const FLAT = new Set(['face-up', 'face-down']);

const DEBUG_FILE = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'a13-phone-debug']);
function debug(text) {
    if (GLib.file_test(DEBUG_FILE, GLib.FileTest.EXISTS))
        console.log(`a13-phone: debug: rotate button: ${text}`);
}

const now = () => GLib.get_monotonic_time() / 1000;

// The accelerometer's orientation and tilt, claimed on a connection of
// our own; changed(orientation, tilt, warm) on every change
class Accelerometer {
    constructor(changed) {
        this._changed = changed;
        this._want = false;
        this._claimed = false;
        this._proxy = null;
        this._warmUntil = 0;
        this._cancel = new Gio.Cancellable();
        this._connect().catch(e => {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.warn(`a13-phone: rotate button: no sensor proxy: ${e.message}`);
        });
    }

    async _connect() {
        const address = Gio.dbus_address_get_for_bus_sync(Gio.BusType.SYSTEM, this._cancel);
        this._bus = await new Promise((resolve, reject) => {
            Gio.DBusConnection.new_for_address(address,
                Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
                Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
                null, this._cancel, (o, result) => {
                    try {
                        resolve(Gio.DBusConnection.new_for_address_finish(result));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
        if (this._cancel.is_cancelled()) {
            this._bus.close(null, null);
            return;
        }
        this._proxy = await new Promise((resolve, reject) => {
            Gio.DBusProxy.new(this._bus, Gio.DBusProxyFlags.DO_NOT_AUTO_START,
                null, BUS_NAME, BUS_PATH, BUS_NAME, this._cancel, (o, result) => {
                    try {
                        resolve(Gio.DBusProxy.new_finish(result));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
        this._proxy.connectObject(
            'g-properties-changed', () => this._report(),
            // iio-sensor-proxy (re)started: its claims are gone
            'notify::g-name-owner', () => {
                this._claimed = false;
                this._sync();
            }, this);
        this._sync();
    }

    get orientation() {
        return this._proxy?.get_cached_property('AccelerometerOrientation')?.unpack() ?? 'undefined';
    }

    get tilt() {
        return this._proxy?.get_cached_property('AccelerometerTilt')?.unpack() ?? 'undefined';
    }

    get cancellable() {
        return this._cancel;
    }

    // claimed, and past the first readings (which only set where the phone is)
    get warm() {
        return this._claimed && now() >= this._warmUntil;
    }

    set wanted(on) {
        if (on === this._want)
            return;
        this._want = on;
        this._sync();
    }

    _report() {
        if (this._claimed)
            this._changed(this.orientation, this.tilt, this.warm);
    }

    _sync() {
        const proxy = this._proxy;
        if (!proxy)
            return;
        const has = !!proxy.g_name_owner &&
            !!proxy.get_cached_property('HasAccelerometer')?.unpack();
        const claim = this._want && has;
        if (claim === this._claimed)
            return;
        this._claimed = claim;
        if (claim)
            this._warmUntil = now() + WARM_UP_MS;
        debug(`${claim ? 'claim' : 'release'} the accelerometer`);
        proxy.call(claim ? 'ClaimAccelerometer' : 'ReleaseAccelerometer', null,
            Gio.DBusCallFlags.NONE, -1, this._cancel, (p, result) => {
                try {
                    p.call_finish(result);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.warn(`a13-phone: rotate button: ${e.message}`);
                }
            });
    }

    destroy() {
        this._cancel.cancel();
        this._proxy?.disconnectObject(this);
        this._proxy = null;
        // (closing our connection drops the claim with it)
        this._bus?.close(null, null);
        this._bus = null;
    }
}

// The round button
const RotateButton = GObject.registerClass({
    Signals: {'tapped': {}, 'touched': {}},
}, class A13RotateButton extends St.Widget {
    _init() {
        const target = mm(TARGET_MM);
        super._init({
            name: 'a13RotateButton',
            reactive: true,
            can_focus: false,
            accessible_name: NAME,
            width: target,
            height: target,
            visible: false,
            layout_manager: new Clutter.BinLayout(),
        });
        this._disc = new St.Widget({
            style_class: 'a13-rotate-button',
            width: mm(DISC_MM),
            height: mm(DISC_MM),
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
            layout_manager: new Clutter.BinLayout(),
        });
        // the glyph turns in a box of its own: mirrored and turned in one
        // actor, Clutter mirrors after turning (the phone turned the
        // wrong way)
        this._glyph = new St.Bin({
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        this._icon = new St.Icon({
            style_class: 'a13-rotate-button-icon',
            gicon: ICON,
            icon_size: mm(GLYPH_MM),
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        this._glyph.set_child(this._icon);
        this._disc.add_child(this._glyph);
        this.add_child(this._disc);

        // the disc's size as it comes and goes (out), squashed by a
        // finger (press), the phone in it turning (0..1 of `_angle`)
        this._out = {x: 0, y: 0};
        this._press = {x: 1, y: 1};
        this._sx = new Spring(p => {
            this._out.x = p;
            this._apply();
        });
        this._sy = new Spring(p => {
            this._out.y = p;
            this._apply();
        });
        this._px = new Spring(p => {
            this._press.x = p;
            this._apply();
        });
        this._py = new Spring(p => {
            this._press.y = p;
            this._apply();
        });
        this._px.progress = 1;
        this._py.progress = 1;
        this._angle = 0;
        this._turn = new Spring(p => (this._glyph.rotation_angle_z = p * this._angle));
        this._turnTimer = 0;
        this._down = null;
        this._leaving = false;
        this.connect('destroy', () => {
            for (const s of [this._sx, this._sy, this._px, this._py, this._turn])
                s.stop();
            if (this._turnTimer)
                GLib.source_remove(this._turnTimer);
            this._turnTimer = 0;
        });
    }

    get shown() {
        return this.visible && !this._leaving;
    }

    get down() {
        return this._down !== null;
    }

    _apply() {
        const sx = this._out.x * this._press.x;
        const sy = this._out.y * this._press.y;
        this._disc.set_scale(Math.max(sx, 0.01), Math.max(sy, 0.01));
        // fades in over the first half of its way out (and out likewise)
        const p = Math.min(this._out.x, this._out.y);
        this._disc.opacity = Math.round(255 * Math.min(Math.max((p - FROM) / (0.85 - FROM), 0), 1));
        // out of its corner (the top-left): from a little up and left
        const lag = mm(1.6);
        this._disc.translation_x = Math.round((1 - Math.min(this._out.x, 1)) * -lag);
        this._disc.translation_y = Math.round((1 - Math.min(this._out.y, 1)) * -lag);
    }

    // comes out (or, already out, turns its phone the new way); `quarters`:
    // the screen's turn in counter-clockwise quarters (mutter's transforms
    // turn the picture counter-clockwise)
    show(quarters) {
        // Clutter's z angle turns clockwise on the screen
        const angle = quarters === 3 ? 90 : -90 * quarters;
        const again = this.shown && angle !== this._angle;
        if (this.shown && !again)
            return;
        this._angle = angle;
        // arrows that point the way it turns (the glyph's arrows go clockwise)
        this._icon.scale_x = angle > 0 ? 1 : -1;
        Frames.pulse('rotate button', 900);
        if (!this.shown) {
            if (!this.visible) {
                this._sx.progress = FROM;
                this._sy.progress = FROM;
                this.visible = true;
            }
            this._leaving = false;
            this._sx.settle(1, IN_X);
            this._sy.settle(1, IN_Y);
        }
        this._turn.progress = 0;
        if (this._turnTimer)
            GLib.source_remove(this._turnTimer);
        this._turnTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TURN_DELAY_MS, () => {
            this._turnTimer = 0;
            this._turn.settle(1, TURN);
            return GLib.SOURCE_REMOVE;
        });
    }

    // away on a firm spring (or, `atOnce`, gone now: the screen turned)
    hide(atOnce = false) {
        if (!this.visible || (this._leaving && !atOnce))
            return;
        this._leaving = true;
        this._down = null;
        this._disc.remove_style_pseudo_class('active');
        if (this._turnTimer)
            GLib.source_remove(this._turnTimer);
        this._turnTimer = 0;
        const gone = () => {
            if (!this._leaving)
                return;
            this._leaving = false;
            this.visible = false;
            this._turn.progress = 0;
            this._px.progress = 1;
            this._py.progress = 1;
        };
        if (atOnce) {
            this._sx.progress = 0;
            this._sy.progress = 0;
            gone();
            return;
        }
        Frames.pulse('rotate button', 500);
        const small = p => p < FROM / 2;
        this._sx.settle(0, OUT, gone, Math.min(this._sx.velocity, 0), small);
        this._sy.settle(0, OUT, null, Math.min(this._sy.velocity, 0), small);
    }

    vfunc_touch_event(event) {
        const type = event.type();
        if (type === Clutter.EventType.TOUCH_BEGIN && this._down === null)
            this._pressed('touch');
        else if (type === Clutter.EventType.TOUCH_END && this._down === 'touch')
            this._released(true);
        else if (type === Clutter.EventType.TOUCH_CANCEL && this._down === 'touch')
            this._released(false);
        return Clutter.EVENT_STOP;
    }

    vfunc_button_press_event(event) {
        if (event.get_button() === Clutter.BUTTON_PRIMARY && this._down === null)
            this._pressed('pointer');
        return Clutter.EVENT_STOP;
    }

    vfunc_button_release_event() {
        if (this._down === 'pointer')
            this._released(true);
        return Clutter.EVENT_STOP;
    }

    vfunc_leave_event(event) {
        if (this._down === 'pointer')
            this._released(false);
        return super.vfunc_leave_event(event);
    }

    _pressed(how) {
        if (!this.shown)
            return;
        this._down = how;
        this._disc.add_style_pseudo_class('active');
        this._px.settle(PRESS, PRESS_X);
        this._py.settle(PRESS, PRESS_Y);
        this.emit('touched');
    }

    _released(tap) {
        this._down = null;
        this._disc.remove_style_pseudo_class('active');
        this._px.settle(1, BACK_X);
        this._py.settle(1, BACK_Y);
        if (tap && this.shown)
            this.emit('tapped');
        else
            this.emit('touched');   // (its time starts again)
    }
});

// When to offer the turn, and the turn on a tap. `toggle`: rotate.js's
// RotateToggle (its _turn, _transform, orientation-lock); `apps`: its
// AppOrientation
export class RotateSuggestion {
    constructor(toggle, apps) {
        this._toggle = toggle;
        this._apps = apps;
        this._settleTimer = 0;
        this._hideTimer = 0;
        this._retryTimer = 0;
        this._watchTimer = 0;
        this._offer = null;         // the transform the button turns to
        this._seenAt = 0;           // when the phone settled in a new way
        this._lastOrientation = null;
        this._locked = Main.sessionMode.isLocked;

        this._button = new RotateButton();
        Main.layoutManager.addTopChrome(this._button, {affectsStruts: false, trackFullscreen: false});
        this._button.connect('tapped', () => this._tapped());
        this._button.connect('touched', () => this._startHideTimer());

        this._sensor = new Accelerometer((orientation, tilt, warm) =>
            this._changed(orientation, tilt, warm));

        this._touchscreen = toggle._touchscreen;
        this._touchscreen.connectObject('changed::orientation-lock', () => this._syncClaim(), this);
        global.backend.get_monitor_manager().connectObject(
            'notify::panel-orientation-managed', () => this._syncClaim(), this);
        // the screen turned (by the button, the menu, an app's or a call's
        // want): a new start
        Main.layoutManager.connectObject('monitors-changed', () => this._turned(), this);
        Main.overview.connectObject('showing', () => this._hide(), this);
        Main.sessionMode.connectObject('updated', () => this._recheck(), this);
        global.display.connectObject('in-fullscreen-changed', () => this._place(), this);

        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_CONNECT_SIGNALS,
            null, 'org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig', this._sensor.cancellable, (o, result) => {
                try {
                    this._displayConfig = Gio.DBusProxy.new_for_bus_finish(result);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.warn(`a13-phone: rotate button: no DisplayConfig: ${e.message}`);
                    return;
                }
                this._displayConfig.connectObject('g-properties-changed', () => this._syncClaim(), this);
                this._syncClaim();
            });
        this._syncClaim();
    }

    destroy() {
        for (const t of ['_settleTimer', '_hideTimer', '_retryTimer', '_watchTimer']) {
            if (this[t])
                GLib.source_remove(this[t]);
            this[t] = 0;
        }
        this._touchscreen.disconnectObject(this);
        global.backend.get_monitor_manager().disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        Main.overview.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        global.display.disconnectObject(this);
        this._displayConfig?.disconnectObject(this);
        this._displayConfig = null;
        this._sensor.destroy();
        this._sensor = null;
        Main.layoutManager.removeChrome(this._button);
        this._button.destroy();
        this._button = null;
    }

    // «По кнопке»: an accelerometer, and Auto Rotate off by the person
    // (not held off for an app's or a call's want)
    _active() {
        return global.backend.get_monitor_manager().panel_orientation_managed &&
            this._touchscreen.get_boolean('orientation-lock') && !this._apps?._held;
    }

    // the screen dark (power save), as screenOff.js reads it
    _screenDark() {
        return (this._displayConfig?.get_cached_property('PowerSaveMode')?.unpack() ?? 0) !== 0;
    }

    _syncClaim() {
        if (!this._sensor)
            return;
        const dark = this._screenDark();
        const claim = this._active() && !dark;
        this._sensor.wanted = claim;
        if (!claim) {
            this._cancelSettle();
            this._lastOrientation = null;
            this._hide(dark);
        }
    }

    // the screen's turn now
    _screen() {
        const monitor = Main.layoutManager.primaryMonitor;
        const t = this._toggle._transform ?? 0;
        // (the toggle reads it asynchronously after monitors-changed; the
        // monitor's shape is right at once)
        if (monitor && (monitor.width > monitor.height) !== (t % 2 === 1))
            return monitor.width > monitor.height ? this._toggle._landscape : 0;
        return t;
    }

    // why not now: a reason, or null
    _held() {
        if (!this._active())
            return 'off';
        if (this._screenDark())
            return 'dark';
        if (this._apps?.holding())
            return 'held for an app or a call';
        if (Main.sessionMode.isLocked)
            return 'locked';
        if (Main.overview.visible)
            return 'overview';
        // (a menu, a dialog: a tap outside it would only close it)
        const grab = global.stage.get_grab_actor();
        if (grab && !grab.contains(this._button))
            return 'a menu or dialog holds the input';
        return null;
    }

    _changed(orientation, tilt, warm) {
        debug(`sensor ${orientation} ${tilt}${warm ? '' : ' (warming up)'}`);
        if (!warm) {
            // where the phone is, nothing to offer
            this._lastOrientation = orientation;
            return;
        }
        // an orientation's change must hold SETTLE_MS (a tilt change alone
        // does not start the wait)
        if (orientation === this._lastOrientation) {
            // laid down flat: not wanted now
            if (FLAT.has(tilt) && this._button.shown) {
                debug(`laid flat (${tilt}): away`);
                this._hide();
            }
            return;
        }
        this._lastOrientation = orientation;
        this._cancelSettle();
        // turned back the way the screen is (or elsewhere): away at once
        if (this._button.shown && TRANSFORMS.get(orientation) !== this._offer)
            this._hide();
        this._settleTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_MS, () => {
            this._settleTimer = 0;
            this._seenAt = now();
            this._consider();
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelSettle() {
        if (this._settleTimer)
            GLib.source_remove(this._settleTimer);
        this._settleTimer = 0;
        if (this._retryTimer)
            GLib.source_remove(this._retryTimer);
        this._retryTimer = 0;
    }

    // the phone settled (or what held the offer let go): offer the turn
    // if the phone is held another way than the screen is
    _consider() {
        if (this._retryTimer)
            GLib.source_remove(this._retryTimer);
        this._retryTimer = 0;
        if (!this._sensor?.warm)
            return;
        const orientation = this._sensor.orientation;
        const tilt = this._sensor.tilt;
        const target = TRANSFORMS.get(orientation);
        const screen = this._screen();
        if (target === undefined || target === screen) {
            debug(`nothing to offer (${orientation}, screen ${screen})`);
            this._hide();
            return;
        }
        if (FLAT.has(tilt)) {
            debug(`flat (${tilt}): nothing offered`);
            this._hide();
            return;
        }
        const why = this._held();
        if (why) {
            debug(`not now: ${why}`);
            this._hide();
            // the overview or a menu: again while the turn is fresh
            if (why !== 'off' && why !== 'dark' && why !== 'locked' &&
                now() - this._seenAt < FRESH_MS) {
                this._retryTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RETRY_MS, () => {
                    this._retryTimer = 0;
                    this._consider();
                    return GLib.SOURCE_REMOVE;
                });
            }
            return;
        }
        if (this._button.shown && this._offer === target)
            return;
        this._offer = target;
        this._place();
        debug(`offer ${target} (screen ${screen})`);
        this._button.show((target - screen + 4) % 4);
        this._startHideTimer();
        if (!this._watchTimer) {
            this._watchTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WATCH_MS, () => {
                if (!this._button?.shown) {
                    this._watchTimer = 0;
                    return GLib.SOURCE_REMOVE;
                }
                const why = this._held();
                if (!why)
                    return GLib.SOURCE_CONTINUE;
                debug(`in the way: ${why}`);
                this._watchTimer = 0;
                this._hide();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    // the session locked or unlocked: unlocked, the phone held another
    // way than the screen is offered (a fresh start)
    _recheck() {
        const locked = Main.sessionMode.isLocked;
        const unlocked = this._locked && !locked;
        this._locked = locked;
        if (this._button.shown && this._held())
            this._hide();
        if (unlocked)
            this._fresh();
    }

    // AppOrientation's want may have changed (rotate.js): held, away;
    // let go (the portrait app or the call left), the phone held another
    // way is offered
    wantChanged() {
        const holding = !!this._apps?.holding();
        const letGo = this._holding && !holding;
        this._holding = holding;
        if (holding && this._button?.shown)
            this._hide();
        if (letGo)
            this._fresh();
    }

    _turned() {
        this._hide(true);
        // the screen came back from an app's or a call's turn, or was
        // turned by the menu: if the phone is held another way, offered
        // (after our own tap the phone is held as the screen is: nothing)
        this._fresh();
    }

    // offered if the phone is held another way than the screen is, after
    // SETTLE_MS
    _fresh() {
        if (!this._sensor?.warm)
            return;
        this._seenAt = now();
        this._cancelSettle();
        this._settleTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_MS, () => {
            this._settleTimer = 0;
            this._consider();
            return GLib.SOURCE_REMOVE;
        });
    }

    _place() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor || !this._button)
            return;
        // the work area's corner (under the top bar, off the notch
        // strip), over a full-screen window (a video) the screen's; under
        // an app's title bar either way (a full-screen app shows its own
        // title bar or a player's controls there when touched)
        let {x, y} = monitor;
        if (!monitor.inFullscreen)
            ({x, y} = Main.layoutManager.getWorkAreaForMonitor(monitor.index));
        // the disc INSET_MM in from the corner and the title bar
        const inset = mm(INSET_MM) - (mm(TARGET_MM) - mm(DISC_MM)) / 2;
        this._button.set_position(Math.round(x + inset),
            Math.round(y + TITLE_BAR_PT + inset));
    }

    _startHideTimer() {
        if (this._hideTimer)
            GLib.source_remove(this._hideTimer);
        this._hideTimer = 0;
        if (!this._button?.shown)
            return;
        this._hideTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SHOW_MS, () => {
            this._hideTimer = 0;
            if (this._button.down) {
                this._startHideTimer();
                return GLib.SOURCE_REMOVE;
            }
            debug('not taken: away');
            this._hide();
            return GLib.SOURCE_REMOVE;
        });
    }

    _hide(atOnce = false) {
        if (this._hideTimer)
            GLib.source_remove(this._hideTimer);
        this._hideTimer = 0;
        this._button?.hide(atOnce);
    }

    _tapped() {
        const target = this._offer;
        if (target === null)
            return;
        tick('key');
        console.log(`a13-phone: rotate: turned by the button to ${target}`);
        this._hide();
        this._toggle._turn(target).catch(e => console.warn(`a13-phone: rotate button: ${e.message}`));
    }
}
