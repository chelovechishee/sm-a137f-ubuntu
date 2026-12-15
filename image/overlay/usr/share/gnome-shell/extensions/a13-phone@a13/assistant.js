// SPDX-License-Identifier: GPL-2.0-or-later
// The assistant (org.a13.Assistant) is an app like the others: a screen of
// its own (apps.js, M1), in the overview and in the sideways app switch,
// closed the way any app is. What the Shell adds:
// - holding the home handle for half a second opens it, or goes to its
//   screen when it is open already; unlocked only. The hold shows: the
//   handle answers the touch at once (gestures.js), then from 200 ms widens
//   and brightens. Only a real hold opens it: a new touch of one finger on
//   the touchscreen, begun once the session is up (not in the first
//   1.5 s after the start or an unlock), held still for the whole half
//   second (any move over 1.5 mm, a second finger, a release, the overview
//   or the keyboard cancel it); the journal says each time why it opened
//   or not ("a13-phone: assistant: hold ..."). With the keyboard up (the
//   handle shows under it) there is no hold: the grid icon still opens it.
// - the app is activated over D-Bus by the hold only (it starts loading
//   its model then: the person's choice); every other call to it never
//   starts it (NO_AUTO_START).
// - the keyboard's overlap: the Shell makes every app's window end at the
//   keyboard's top (keyboard.js), so the app is told its overlap is 0
//   (SetKeyboardInset) when its window comes.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {mm} from './unfold.js';

export const APP_ID = 'org.a13.Assistant';
const BUS_PATH = '/org/a13/Assistant';
const IFACE = 'org.a13.Assistant1';

const HOLD_MS = 500;
const WIDEN_FROM_MS = 200;
const WIDEN_SCALE = 2.2;
const CANCEL_MM = 1.5;
const READY_US = 1500 * 1000;     // no hold this soon after the start or an unlock

function inSession() {
    return !Main.sessionMode.isLocked && !Main.sessionMode.isGreeter &&
        !Main.screenShield?.locked;
}

export function isAssistant(window) {
    if (!window)
        return false;
    const id = window?.get_gtk_application_id?.() ?? window?.get_wm_class?.();
    if (id === APP_ID)
        return true;
    return Shell.WindowTracker.get_default().get_window_app(window)?.get_id() === `${APP_ID}.desktop`;
}

// (only the hold's Activate may start the app)
function call(iface, method, args) {
    const flags = method === 'Activate' ? Gio.DBusCallFlags.NONE : Gio.DBusCallFlags.NO_AUTO_START;
    Gio.DBus.session.call(APP_ID, BUS_PATH, iface, method, args, null,
        flags, 5000, null, (conn, res) => {
            try {
                conn.call_finish(res);
            } catch (e) {
                console.warn(`a13-phone: assistant: ${method}: ${e.message}`);
            }
        });
}

function inset(points) {
    call(IFACE, 'SetKeyboardInset', new GLib.Variant('(i)', [points]));
}

export class Assistant {
    constructor(gestures) {
        this._gestures = gestures;

        const hold = new Clutter.LongPressGesture({
            name: 'a13-phone assistant hold',
            long_press_duration_ms: HOLD_MS,
            cancel_threshold: mm(CANCEL_MM),
        });
        this._readyAt = Main.layoutManager._startingUp ? Infinity : GLib.get_monotonic_time() + READY_US;
        Main.layoutManager.connectObject('startup-complete', () => {
            this._readyAt = GLib.get_monotonic_time() + READY_US;
        }, this);
        Main.sessionMode.connectObject('updated', () => {
            this._readyAt = GLib.get_monotonic_time() + READY_US;
        }, this);
        hold.connect('should-handle-sequence', (gesture, event) => {
            this._pressAt = 0;
            if (gesture.get_n_points() > 0 || !inSession() || Main.overview.visible ||
                Main.keyboard.visible || Main.actionMode !== Shell.ActionMode.NORMAL ||
                Main.layoutManager._startingUp || GLib.get_monotonic_time() < this._readyAt ||
                event.get_source_device?.()?.get_device_type?.() !== Clutter.InputDeviceType.TOUCHSCREEN_DEVICE)
                return false;
            this._pressAt = GLib.get_monotonic_time();
            return true;
        });
        hold.connect('notify::state', () => {
            if (hold.state === Clutter.GestureState.POSSIBLE)
                this._widenSoon();
            else if (hold.state !== Clutter.GestureState.RECOGNIZING)
                this._widenStop(true);
        });
        hold.connect('recognize', () => {
            this._widenStop(true);
            if (this._heldStill(hold))
                this._open();
        });
        gestures.handle.add_action(hold);
        this._hold = hold;

        // the keyboard's overlap is the Shell's job
        global.display.connectObject('window-created', (d, window) => this._created(window), this);
        if (this._window())
            inset(0);
    }

    destroy() {
        this._widenStop(true);
        this._gestures.handle.remove_action(this._hold);
        this._hold = null;
        global.display.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        if (this._window())
            inset(-1);
    }

    _window() {
        return global.display.list_all_windows().find(w => isAssistant(w) && !w.get_transient_for()) ?? null;
    }

    // the hold is real: one finger, still down where it began, for the
    // whole time (a touch whose end was lost, a second finger, a moved one
    // or a timer left from before do not open it); the journal says so
    _heldStill(hold) {
        const at = this._pressAt;
        this._pressAt = 0;
        const ms = at ? (GLib.get_monotonic_time() - at) / 1000 : 0;
        // (the gesture still has the point: Clutter saw no end of it; both
        // places in the handle's own coordinates)
        let down = false, moved = -1;
        if (at && hold.get_n_points() === 1) {
            try {
                const xy = p => Array.isArray(p) ? p : [p.x, p.y];
                const [x, y] = xy(hold.get_point_coords(0));
                const [x0, y0] = xy(hold.get_point_begin_coords(0));
                moved = Math.hypot(x - x0, y - y0);
                down = true;
            } catch (e) {
                console.warn(`a13-phone: assistant: the touch's place: ${e.message}`);
            }
        }
        const ok = down && moved <= mm(CANCEL_MM) * 1.5 && ms >= HOLD_MS - 30 &&
            inSession() && !Main.layoutManager._startingUp && !Main.overview.visible &&
            this._gestures.handle.visible;
        console.log(`a13-phone: assistant: hold ${ok ? 'opens it' : 'refused'}: ${Math.round(ms)} ms, ` +
            `${hold.get_n_points()} finger(s), touch ${down ? 'down' : 'not down'}, moved ${Math.round(moved)} pt`);
        return ok;
    }

    // open, or its screen when it is open
    _open() {
        const window = this._window();
        if (window) {
            // (to its screen: GNOME's own way, which takes the screen along)
            Main.activateWindow(window);
            return;
        }
        call('org.freedesktop.Application', 'Activate', new GLib.Variant('(a{sv})', [{}]));
    }

    _created(window) {
        const check = () => {
            if (isAssistant(window))
                inset(0);
        };
        if (window.get_gtk_application_id() || window.get_wm_class()) {
            check();
            return;
        }
        window.connectObject('notify::wm-class', () => {
            window.disconnectObject(this);
            check();
        }, this);
    }

    // 200-500 ms into the hold: the handle widens and brightens
    _widenSoon() {
        this._widenStop(false);
        this._widenId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WIDEN_FROM_MS, () => {
            this._widenId = 0;
            const bar = this._gestures.bar;
            bar.add_style_pseudo_class('active');
            bar.ease({
                scale_x: WIDEN_SCALE,
                duration: HOLD_MS - WIDEN_FROM_MS,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    // the hold is over: the handle as it was
    _widenStop(settle) {
        if (this._widenId)
            GLib.source_remove(this._widenId);
        this._widenId = 0;
        if (!settle)
            return;
        const bar = this._gestures.bar;
        if (bar.scale_x === 1 && !bar.get_transition('scale-x'))
            return;
        bar.remove_style_pseudo_class('active');
        bar.ease({scale_x: 1, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_BACK});
    }
}
