// SPDX-License-Identifier: GPL-2.0-or-later
// Back: a swipe in from the left or the right edge (the ergonomist's G-B).
// - Where: a strip 3 mm wide along either side, below the top bar and
//   above the bottom edge's strip (that one is home's); while the
//   on-screen keyboard is up, only above it, so the keys at its sides
//   stay keys. Inside the apps (libadwaita's own swipes, a photo viewer,
//   carousels) a swipe that starts 3 mm in or more is the app's.
// - It starts after 3 mm inward, clearly sideways (at least 1.5 times as
//   far in as up or down); until then the touch is the app's as well: a
//   tap in the strip, even one that rolls a little inward, is the app's
//   (a button at the screen's edge, the assistant's microphone). Only once
//   it starts does the app get the touch cancelled.
// - What it shows: a half pill grows out of the edge at the finger's
//   height, 7 mm tall, following the finger up to 12 mm wide and a little
//   past with a rubber band's resistance, with "‹" fading in from 3 mm.
//   At 10 mm, or flicked inward after 4 mm, it is taken: the pill turns
//   solid and the arrow swells (80 ms); back under 8 mm, it is not.
//   Let go before, it slides back into the edge on a soft spring; taken,
//   it shrinks away (120 ms) as the step back happens.
// - The step back, the first that applies: an open menu of the Shell
//   closes (Escape); the keyboard hides; in the
//   overview, one step back (app grid -> windows -> the app); a dialog
//   gets Escape; so does a dialog inside the app's window (libadwaita's
//   AdwDialog, also as a bottom sheet: found through the app's
//   accessibility tree, see InWindowDialogs); else the app gets Alt+Left,
//   its own "back" (Chrome, Files, Settings and libadwaita's pages),
//   except where the table below says otherwise. It never closes an app.
//   (The apps' header bars have no close button on the phone: the way out
//   of a dialog is this, or the dialog's own button.)
// Council 2 (new19):
// - The Shell's own modal dialogs (the password dialog of polkit, the
//   power-off dialog...) and an open folder of the app grid take every
//   touch for themselves (a grab: the stage's gesture never saw the swipe,
//   back did nothing there). Each gets a gesture of its own while it is
//   open. Back then hides the keyboard first, then sends Escape to the
//   dialog; in a folder it closes the folder.
// - In the app grid and a folder, a touch that starts in an edge strip is
//   the back gesture's: the grid's page swipe is off until it ends (it
//   took the swipe before, "app grid page swipe").
// - Settings in its split view (turned: the list beside the page) gets
//   nothing (Alt+Left jumped to another panel), only Escape for a dialog
//   open in it.
// - Every Shell modal dialog is kept within the work area (below the top
//   bar, above the bottom bar's strip and the keyboard's room); others can
//   follow the modals with onShellModal() (the keyboard lifts the dialog).

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as OverviewControls from 'resource:///org/gnome/shell/ui/overviewControls.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import * as Frames from './frames.js';
import {BAR_HEIGHT} from './gestures.js';
import {mm, Spring, OPEN, animationsOn, rubber} from './unfold.js';
import {pick, PT_PER_MM} from './device.js';
import {tick} from './haptics.js';

const EDGE_MM = 3;
const START_MM = 3;
const SIDEWAYS = 1.5;            // inward at least this times the move up or down
const COMMIT_MM = 10;
const UNCOMMIT_MM = 8;
// points per ms inward (64 mm/s; the tablet's in its own millimetres)
const FLICK = pick(0.5, 64 * PT_PER_MM / 1000);
const FLICK_MIN_MM = 4;
const PILL_MM = [12, 7];        // the half pill's width when taken, height
const ARROW_FROM_MM = 3;
const COMMIT_MS = 80;
const GONE_MS = 120;
// what "back" is, per app (desktop app id, without .desktop): 'none' for
// nothing, 'escape', or the default Alt+Left. A terminal takes Alt+Left
// (and Escape) for itself.
const APP_KEYS = {
    'org.gnome.Ptyxis': 'none',
    'org.gnome.Terminal': 'none',
    'org.gnome.Console': 'none',
};
// Settings wider than this (logical points) shows its list and a page
// side by side: Alt+Left there opens another panel
const SETTINGS_SPLIT = 720;
// the grid's page swipe given back at the latest this long after an edge
// touch (if the touch's end was not seen)
const GRID_SWIPE_BACK_MS = 3000;

// Shell modal dialogs, for the keyboard (A2k): fn(dialog, 'open' | 'close')
const modalHooks = new Map();
let nextModalHook = 1;

export function onShellModal(fn) {
    const id = nextModalHook++;
    modalHooks.set(id, fn);
    return id;
}

export function offShellModal(id) {
    modalHooks.delete(id);
}

function runModalHooks(dialog, what) {
    for (const fn of [...modalHooks.values()]) {
        try {
            fn(dialog, what);
        } catch (e) {
            console.error(`a13-phone: back: modal hook: ${e.message}`);
        }
    }
}

function appDisplay() {
    return Main.overview._overview?.controls?._appDisplay ?? null;
}

// the open folder of the app grid, or null
function openFolder() {
    const dialog = appDisplay()?._currentDialog;
    return dialog?._isOpen ? dialog : null;
}

// AT-SPI (the accessibility bus): roles and states, atspi-constants.h
const ROLE_ALERT = 2;
const ROLE_DIALOG = 16;
const STATE_ACTIVE = 1;
const STATE_SHOWING = 25;
const A11Y_TIMEOUT_MS = 250;     // the whole look; past it, Alt+Left
const A11Y_DEPTH = 7;            // a dialog is this near the window's root
const A11Y_NODES = 400;
const ACCESSIBLE = 'org.a11y.atspi.Accessible';
const ROOT_PATH = '/org/a11y/atspi/accessible/root';

function hasState(states, state) {
    return ((states[state >> 5] ?? 0) & (1 << (state & 31))) !== 0;
}

// Is a dialog open inside a window? libadwaita draws its dialogs (and, on
// a narrow window, its bottom sheets) in the app's own window: the Shell
// sees one surface either way. GTK 4 publishes every window's widgets on
// the accessibility bus with their roles, so: the app's accessible root
// (by the window's process), its active window, and under it, breadth
// first, an accessible with the role "dialog" or "alert" that is showing.
// Every call is asynchronous with a timeout (an app busy with its own
// work never blocks the Shell), and the whole look is given up after
// A11Y_TIMEOUT_MS: the answer is then "unknown".
class InWindowDialogs {
    constructor() {
        this._bus = null;
        this._names = new Map();         // pid -> the app's bus name
        this._cancellable = new Gio.Cancellable();
    }

    destroy() {
        this._cancellable.cancel();
        this._bus = null;
    }

    _call(connection, name, path, iface, method, args, type) {
        return new Promise((resolve, reject) => {
            connection.call(name, path, iface, method, args, new GLib.VariantType(type),
                Gio.DBusCallFlags.NO_AUTO_START, A11Y_TIMEOUT_MS, this._cancellable,
                (c, result) => {
                    try {
                        resolve(c.call_finish(result).deepUnpack());
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    async _connect() {
        if (this._bus && !this._bus.is_closed())
            return this._bus;
        const [address] = await this._call(Gio.DBus.session, 'org.a11y.Bus', '/org/a11y/bus',
            'org.a11y.Bus', 'GetAddress', null, '(s)');
        this._bus = await new Promise((resolve, reject) => {
            Gio.DBusConnection.new_for_address(address,
                Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
                Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
                null, this._cancellable, (o, result) => {
                    try {
                        resolve(Gio.DBusConnection.new_for_address_finish(result));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
        return this._bus;
    }

    async _appName(bus, pid) {
        const known = this._names.get(pid);
        if (known)
            return known;
        const [apps] = await this._call(bus, 'org.a11y.atspi.Registry', ROOT_PATH,
            ACCESSIBLE, 'GetChildren', null, '(a(so))');
        const pids = await Promise.all(apps.map(([name]) =>
            this._call(bus, 'org.freedesktop.DBus', '/org/freedesktop/DBus',
                'org.freedesktop.DBus', 'GetConnectionUnixProcessID',
                new GLib.Variant('(s)', [name]), '(u)').then(([p]) => p, () => 0)));
        this._names.clear();
        apps.forEach(([name], i) => pids[i] && this._names.set(pids[i], name));
        return this._names.get(pid) ?? null;
    }

    async _find(window) {
        const bus = await this._connect();
        const name = await this._appName(bus, window.get_pid());
        if (!name)
            return null;
        const children = async path => (await this._call(bus, name, path, ACCESSIBLE,
            'GetChildren', null, '(a(so))'))[0].map(([, p]) => p);
        const role = async path => (await this._call(bus, name, path, ACCESSIBLE,
            'GetRole', null, '(u)'))[0];
        const states = async path => (await this._call(bus, name, path, ACCESSIBLE,
            'GetState', null, '(au)'))[0];
        // the app's windows: the active one (the focused window), else all
        const windows = await children(ROOT_PATH);
        const active = [];
        await Promise.all(windows.map(async p => {
            if (hasState(await states(p), STATE_ACTIVE))
                active.push(p);
        }));
        let level = active.length ? active : windows;
        let seen = 0;
        for (let depth = 0; depth < A11Y_DEPTH && level.length && seen < A11Y_NODES; depth++) {
            const next = await Promise.all(level.map(children));
            level = next.flat();
            seen += level.length;
            const roles = await Promise.all(level.map(p => role(p).catch(() => 0)));
            const dialogs = level.filter((p, i) => roles[i] === ROLE_DIALOG || roles[i] === ROLE_ALERT);
            for (const p of dialogs) {
                if (hasState(await states(p), STATE_SHOWING))
                    return p;
            }
        }
        return null;
    }

    // true, false, or null (unknown: no accessibility bus, too slow)
    async isOpen(window) {
        let timeoutId = 0;
        const timeout = new Promise(resolve => {
            timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, A11Y_TIMEOUT_MS, () => {
                timeoutId = 0;
                resolve(undefined);
                return GLib.SOURCE_REMOVE;
            });
        });
        try {
            const found = await Promise.race([this._find(window), timeout]);
            return found === undefined ? null : !!found;
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.debug(`a13-phone: back: no accessibility answer: ${e.message}`);
            return null;
        } finally {
            if (timeoutId)
                GLib.source_remove(timeoutId);
        }
    }
}

function inSession() {
    return !Main.sessionMode.isLocked && !Main.sessionMode.isGreeter;
}

export class Back {
    constructor() {
        this._keys = Clutter.get_default_backend().get_default_seat()
            .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        this._dialogs = new InWindowDialogs();

        this._pill = new St.Widget({
            name: 'a13BackPill',
            style_class: 'a13-back-pill',
            reactive: false,
            visible: false,
            clip_to_allocation: true,
            layout_manager: new Clutter.BinLayout(),
        });
        this._arrow = new St.Label({
            style_class: 'a13-back-arrow',
            text: '‹',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
            opacity: 0,
        });
        this._arrow.set_pivot_point(0.5, 0.5);
        this._pill.add_child(this._arrow);
        Main.layoutManager.uiGroup.add_child(this._pill);
        // the arrow's font found now, at the session's start: Pango asked
        // fontconfig for it at the first gesture (on the phone 9-14 ms
        // runs of the main thread in its first frames)
        this._arrow.get_preferred_width(-1);
        this._spring = new Spring(p => this._show(p));

        this._pan = this._makePan();
        global.stage.add_action_full('a13-phone back', Clutter.EventPhase.CAPTURE, this._pan);

        // the grabs: the Shell's modal dialogs and the grid's folders
        this._grabbed = new Map();       // actor -> its pan
        this._injections = new InjectionManager();
        const back = this;
        this._injections.overrideMethod(ModalDialog.ModalDialog.prototype, 'pushModal',
            pushModal => function (...args) {
                const had = this._hasModal;
                const result = pushModal.call(this, ...args);
                try {
                    if (!had && this._hasModal) {
                        back._fitModal(this);
                        back._attach(this);
                        runModalHooks(this, 'open');
                    }
                } catch (e) {
                    console.warn(`a13-phone: back: modal: ${e.message}`);
                }
                return result;
            });
        this._injections.overrideMethod(ModalDialog.ModalDialog.prototype, 'popModal',
            popModal => function (...args) {
                const had = this._hasModal;
                const result = popModal.call(this, ...args);
                if (had) {
                    back._detach(this);
                    runModalHooks(this, 'close');
                }
                return result;
            });
        this._injections.overrideMethod(AppDisplay.AppFolderDialog.prototype, 'popup',
            popup => function (...args) {
                const result = popup.call(this, ...args);
                if (this._isOpen)
                    back._attach(this);
                return result;
            });
        this._injections.overrideMethod(AppDisplay.AppFolderDialog.prototype, 'popdown',
            popdown => function (...args) {
                back._detach(this);
                return popdown.call(this, ...args);
            });
        this._gridSwipeOff = [];
        this._gridSwipeTimer = 0;
    }

    _makePan() {
        const pan = new Clutter.PanGesture({
            name: 'a13-phone back',
            pan_axis: Clutter.PanAxis.X,
            max_n_points: 1,
        });
        pan.set_begin_threshold(mm(START_MM));
        pan.connect('should-handle-sequence', (gesture, event) => {
            if (gesture.get_n_points() > 0 || !inSession())
                return false;
            const [x, y] = event.get_coords();
            this._side = this._edgeSide(x, y);
            this._from = [x, y];
            if (this._side !== 0)
                this._gridSwipe(false);
            return this._side !== 0;
        });
        pan.connect('may-recognize', () => {
            const [inward, across] = this._moved(pan);
            return inward >= mm(START_MM) && inward >= SIDEWAYS * across;
        });
        pan.connect('recognize', () => this._begin(pan));
        pan.connect('pan-update', () => this._update(pan));
        pan.connect('end', () => this._end(pan, true));
        pan.connect('cancel', () => this._end(pan, false));
        return pan;
    }

    // a gesture of its own for an actor that holds a grab
    _attach(actor) {
        if (this._grabbed.has(actor) || !this._pill)
            return;
        const pan = this._makePan();
        actor.add_action_full('a13-phone back', Clutter.EventPhase.CAPTURE, pan);
        this._grabbed.set(actor, pan);
        actor.connectObject('destroy', () => this._grabbed.delete(actor), this);
    }

    _detach(actor) {
        const pan = this._grabbed.get(actor);
        if (!pan)
            return;
        this._grabbed.delete(actor);
        actor.disconnectObject(this);
        actor.remove_action(pan);
    }

    // a Shell modal within the work area: GNOME centres it on the whole
    // monitor (the password dialog ran under the top and the bottom bars)
    _fitModal(dialog) {
        const constraint = dialog._monitorConstraint;
        if (constraint && 'workArea' in constraint && !constraint.workArea)
            constraint.workArea = true;
    }

    // the grid's (and an open folder's) page swipe off while an edge touch
    // lasts, on again after
    _gridSwipe(on) {
        if (this._gridSwipeTimer) {
            GLib.source_remove(this._gridSwipeTimer);
            this._gridSwipeTimer = 0;
        }
        if (on) {
            for (const tracker of this._gridSwipeOff)
                tracker.enabled = true;
            this._gridSwipeOff = [];
            return;
        }
        if (!Main.overview.visible)
            return;
        const trackers = [appDisplay()?._swipeTracker, openFolder()?._view?._swipeTracker]
            .filter(t => t?.enabled);
        for (const tracker of trackers) {
            tracker.enabled = false;
            this._gridSwipeOff.push(tracker);
        }
        if (this._gridSwipeOff.length) {
            this._gridSwipeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, GRID_SWIPE_BACK_MS, () => {
                this._gridSwipeTimer = 0;
                this._gridSwipe(true);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    destroy() {
        this._injections.clear();
        for (const actor of [...this._grabbed.keys()])
            this._detach(actor);
        this._gridSwipe(true);
        global.stage.remove_action(this._pan);
        this._pan = null;
        this._spring.stop();
        this._pill.destroy();
        this._pill = null;
        this._keys = null;
        this._dialogs.destroy();
    }

    // 1 at the left edge (inward is right), -1 at the right one, else 0
    _edgeSide(x, y) {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return 0;
        const top = monitor.y + Main.panel.height;
        let bottom = monitor.y + monitor.height - BAR_HEIGHT;  // the home swipe's strip
        // the keyboard's keys stay keys
        const keyboard = Main.keyboard._keyboard;
        if (Main.keyboard.visible && keyboard?.mapped) {
            const [, ky] = keyboard.get_transformed_position();
            bottom = Math.min(bottom, ky);
        }
        if (y < top || y >= bottom)
            return 0;
        if (x >= monitor.x && x < monitor.x + mm(EDGE_MM))
            return 1;
        if (x < monitor.x + monitor.width && x >= monitor.x + monitor.width - mm(EDGE_MM))
            return -1;
        return 0;
    }

    // the finger's way in and up or down since it touched (points)
    _moved(pan) {
        const point = pan.get_centroid_abs();
        const [x0, y0] = this._from;
        return [(point.x - x0) * this._side, Math.abs(point.y - y0)];
    }

    _begin(pan) {
        Frames.begin('back gesture');
        this._spring.stop();
        this._pill.remove_all_transitions();
        this._arrow.remove_all_transitions();
        const point = pan.get_centroid_abs();
        this._y = point.y;
        this._committed = false;
        this._pill.style_pseudo_class = null;
        this._pill.visible = true;
        this._update(pan);
    }

    // `inward` in points of the finger's way in
    _show(progress) {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        const [width, height] = PILL_MM.map(mm);
        const w = Math.max(0, width * rubber(progress));
        // (a little taller as it stretches: soft)
        const h = height * (0.92 + 0.08 * Math.min(progress, 1.2));
        this._pill.set_size(Math.round(w), Math.round(h));
        const x = this._side > 0 ? monitor.x : monitor.x + monitor.width - w;
        const y = Math.clamp(this._y - h / 2, monitor.y, monitor.y + monitor.height - h);
        this._pill.set_position(Math.round(x), Math.round(y));
        this._pill.set_style(this._side > 0
            ? `border-radius: 0 ${Math.round(h / 2)}px ${Math.round(h / 2)}px 0;`
            : `border-radius: ${Math.round(h / 2)}px 0 0 ${Math.round(h / 2)}px;`);
        const from = ARROW_FROM_MM / COMMIT_MM;
        if (!this._committed)
            this._arrow.opacity = Math.round(255 * Math.clamp((progress - from) / (1 - from), 0, 1));
    }

    _update(pan) {
        const [inward] = this._moved(pan);
        const progress = Math.max(inward, 0) / mm(COMMIT_MM);
        this._spring.progress = progress;
        if (!this._committed && inward >= mm(COMMIT_MM))
            this._commit(true);
        else if (this._committed && inward < mm(UNCOMMIT_MM))
            this._commit(false);
    }

    _commit(on) {
        this._committed = on;
        if (on) {
            tick('confirm');
            this._pill.add_style_pseudo_class('active');
        } else
            this._pill.remove_style_pseudo_class('active');
        this._arrow.opacity = 255;
        this._arrow.ease({
            scale_x: on ? 1.15 : 1,
            scale_y: on ? 1.15 : 1,
            duration: COMMIT_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _end(pan, released) {
        this._gridSwipe(true);
        Frames.end('back gesture');
        const [inward] = this._moved(pan);
        const speed = pan.get_velocity().get_x() * this._side;
        const taken = released &&
            (this._committed || (speed > FLICK && inward >= mm(FLICK_MIN_MM)));
        if (!taken) {
            // back into the edge, softly
            if (!animationsOn()) {
                this._hide();
                return;
            }
            this._spring.settle(0, OPEN, () => this._hide(), speed * 1000 / mm(COMMIT_MM),
                p => p <= 0.01);
            return;
        }
        if (!this._committed)
            this._commit(true);
        this._pill.ease({
            opacity: 0,
            scale_x: 0.6,
            scale_y: 0.6,
            duration: animationsOn() ? GONE_MS : 0,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => this._hide(),
        });
        this._pill.set_pivot_point(this._side > 0 ? 0 : 1, 0.5);
        this.back();
    }

    _hide() {
        this._spring.stop();
        this._pill.visible = false;
        this._pill.set({opacity: 255, scale_x: 1, scale_y: 1});
        this._arrow.set({opacity: 0, scale_x: 1, scale_y: 1});
        this._committed = false;
        this._pill.remove_style_pseudo_class('active');
    }

    // one step back
    back() {
        // the notification history page (B2's history.js), not modal
        if (Main.panel.statusArea.dateMenu?._a13History?.close())
            return 'history';
        if ((Main.actionMode & Shell.ActionMode.POPUP) !== 0 ||
            Main.panel.menuManager?.activeMenu) {
            this._key(Clutter.KEY_Escape);
            return 'shell escape';
        }
        if (Main.keyboard.visible) {
            Main.keyboard.close();
            return 'keyboard';
        }
        if ((Main.actionMode & Shell.ActionMode.SYSTEM_MODAL) !== 0) {
            this._key(Clutter.KEY_Escape);
            return 'shell modal escape';
        }
        const folder = openFolder();
        if (Main.overview.visible && folder) {
            folder.popdown();
            return 'folder';
        }
        if (Main.overview.visible) {
            const state = Main.overview._overview?.controls?._stateAdjustment?.value ?? 0;
            const apps = Main.overview.dash?.showAppsButton;
            if (state > OverviewControls.ControlsState.WINDOW_PICKER + 0.5 && apps)
                apps.checked = false;
            else
                Main.overview.hide();
            return 'overview';
        }
        const window = global.display.focus_window;
        if (!window)
            return 'nothing';
        // a menu or popover of the app's open (an xdg popup): Escape
        // closes it, Alt+Left would go to the page under it
        const popups = [Meta.WindowType.DROPDOWN_MENU, Meta.WindowType.POPUP_MENU, Meta.WindowType.MENU];
        if (global.display.list_all_windows().some(w => popups.includes(w.get_window_type()) &&
            w.get_pid() === window.get_pid())) {
            this._key(Clutter.KEY_Escape);
            return 'popup escape';
        }
        const type = window.get_window_type();
        if (type === Meta.WindowType.DIALOG || type === Meta.WindowType.MODAL_DIALOG ||
            window.get_transient_for()) {
            this._key(Clutter.KEY_Escape);
            return 'dialog escape';
        }
        const app = Shell.WindowTracker.get_default().get_window_app(window);
        const id = (app?.get_id() ?? window.get_gtk_application_id() ?? '').replace(/\.desktop$/, '');
        let what = APP_KEYS[id] ?? 'alt-left';
        if (id === 'org.gnome.Settings' && window.get_frame_rect().width >= SETTINGS_SPLIT)
            what = 'dialog-only';
        if (what === 'escape')
            this._key(Clutter.KEY_Escape);
        else if (what === 'alt-left' || what === 'dialog-only')
            this._appBack(window, id, what === 'dialog-only');
        return `${id}: ${what}`;
    }

    // Alt+Left (unless `dialogOnly`), or Escape to a dialog open inside
    // the window
    async _appBack(window, id, dialogOnly = false) {
        const open = await this._dialogs.isOpen(window);
        // (the window may have gone, or another taken the focus, meanwhile)
        if (!this._keys || global.display.focus_window !== window)
            return;
        const key = open ? 'escape' : dialogOnly ? 'nothing (split view)' : 'alt-left';
        if (open)
            this._key(Clutter.KEY_Escape);
        else if (!dialogOnly)
            this._key(Clutter.KEY_Left, Clutter.KEY_Alt_L);
        this.lastAppBack = `${id}: ${key}${open === null ? ' (dialog unknown)' : ''}`;
        console.debug(`a13-phone: back: ${this.lastAppBack}`);
    }

    _key(keyval, modifier = 0) {
        const time = Clutter.get_current_event_time() * 1000 || global.get_current_time() * 1000;
        const {PRESSED, RELEASED} = Clutter.KeyState;
        if (modifier)
            this._keys.notify_keyval(time, modifier, PRESSED);
        this._keys.notify_keyval(time, keyval, PRESSED);
        this._keys.notify_keyval(time, keyval, RELEASED);
        if (modifier)
            this._keys.notify_keyval(time, modifier, RELEASED);
    }
}
