// SPDX-License-Identifier: GPL-2.0-or-later
// The apps' windows on a phone:
// - they open maximized and stay so, as on Android: a window that gets
//   un-maximized (a drag on its header bar by touch, a key) is maximized
//   again once the drag is over (the gschema override also takes the
//   double click and the middle click on a title bar away). Fullscreen
//   windows and dialogs are left alone;
// - one app per screen (the ergonomist's M1), while workspaces are
//   dynamic (org.gnome.mutter dynamic-workspaces, true in the gschema
//   override; false gives back four fixed screens, M0): a new window of an
//   app goes to a screen of its own, the empty one GNOME keeps at the end,
//   and the phone shows it there. The screens are then the open apps in
//   the order they were opened, the newest at the right; the empty screen
//   after the last is the desktop. A dialog stays with its window.
//
// Which window is an app's own: mutter announces a Wayland window as soon
// as the app asks for one, before the app has said what it is (its app
// id, its title, its parent window: Chrome's windows, a portal's file
// chooser...), so the choice waits for the window's first state (its app
// id: an idle moment after it came, before anything is drawn), or for the
// window to be shown at the latest. Dialogs, popups and menus, windows
// with a parent, windows that cannot be maximized (fixed-size dialogs)
// and the windows that are not listed (skip taskbar) stay where they are
// and keep their size; a window that gets a parent soon after it was
// given a screen of its own goes back to its parent's screen.
//
// A new app's window goes to its screen with GNOME's slide between
// screens; GNOME copies the windows into the slide when it starts, so a
// window first shown during the slide (an app opened by another app)
// had no copy and GNOME's restacking threw at it: it is copied in then.
//
// After a turn of the screen (council 2; every monitors-changed: the
// accelerometer, the «Поворот» toggle, a call's portrait): the Shell's open
// menus close at once (they stayed open at their old place, half off the
// screen), then, once the work area has settled, every app window that is
// not maximized and can be is maximized again (Calls turned back to
// portrait stayed a floating card in mid-screen), a maximized one that is
// not the size of its work area is given it (getWorkAreaForMonitor(): with
// the keyboard's room, if the keyboard is up), and dialogs are fitted into
// the new work area. Other parts add their own steps (addTurnHook():
// B2's menus, the keyboard showing again for the same text field).
// The Calls window is always maximized: it is watched although a window
// whose smallest size does not fit is not maximizable while turned
// (mutter), and maximized as soon as it can be again.
//
// Navigation (council 2): when an app's last window closes (Chrome's
// «Выход», a call that ends), the window used last is shown, not the empty
// screen it leaves; a dialog wider or taller than the work area is fitted
// into it when it shows; a window that asks for attention (an app that
// runs already, started again from the grid: GNOME's «Окно … ожидает»)
// within a moment of a touch is simply brought to the front.
//
// Android apps (Waydroid's windows, android.js): a new Android window goes
// to the screen of its package's other window, or of the Android window it
// follows (an activity switch: one window goes, the next comes a moment
// later) or that has the focus (Android opened a picker); only one opened
// from its icon gets a screen of its own. When one goes, the window used
// last is shown only if no Android window came within android.SWITCH_MS
// (it was a VPN app's window, for a moment at each switch). An Android
// app's window always fills its work area (below the top bar, above the
// home handle, in both orientations; the coordinator's decision 12-01: "they
// simply open full screen, with their own keyboard"): maximized, and put
// back to it when Android asks for another size (an activity switch, an odd
// size) or leaves the maximized state, within REMAXIMIZE_MAX tries in
// REMAXIMIZE_SPAN_MS. The keyboard's room never shrinks it (keyboard.js:
// its strut is left out of the screens that hold an Android window), and an
// unlock does not touch it: only a real turn changes its size. Android's
// real dialogs (a window with a parent) are dialogs: centred over the app.
// Android's keyboard window is none of this: android.js places it over its
// app (not an app window here: no screen, no maximize, no "last window").
//
// The tablet (device.js; tablet council 1, #3): GNOME's windows. An app's
// window opens maximized (the owner, 12-14), once: no screen of its own and
// no re-maximize, so one the person un-maximizes floats, and the header's
// buttons maximize and close (the tablet's gschema override: edge tiling). The screens (workspaces) are GNOME's dynamic ones,
// as on the phone (the owner, 12-14), but a screen holds as many windows as
// the person puts there: a new window opens on the screen shown, also one
// opened from the app grid, and the overview drags windows between
// screens. After a turn a maximized window gets its work area, a floating
// one is kept inside it, and dialogs are fitted as on the phone. Upright,
// a window tiled to a half (a pair from landscape, or a drag to a side
// edge) is maximized instead; turned back to landscape, the windows that
// were tiled go back to their halves. The overview comes at the start and
// at an unlock with no window open; when the last app window closes,
// nothing is shown for it: closed by its header's × the clean desktop
// stays (the wallpaper and the top bar), closed in the overview the
// overview stays (the owner, 12-14).
//
// Not done here: mutter cannot be told from JS to drop a move that a
// client asked for (no grab-op API in mutter 50's GIR), and the crash seen
// on 11-27 (a touch's move request whose touch mutter no longer tied to a
// surface) happens while mutter checks the request, before any grab op
// starts: a re-maximize after it cannot avoid it.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WorkspaceAnimation from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import * as Android from './android.js';
import {TABLET} from './device.js';


const REMAXIMIZE_MS = 100;
const REMAXIMIZE_MAX = 3;      // a window that refuses is let be after this
const REMAXIMIZE_SPAN_MS = 2000;
const LATE_PARENT_MS = 3000;   // the last look for a parent that came late
const SETTLED_MS = 400;
const TURN_SETTLE_MS = 350;     // after the turn's last work-area change
const TURN_MAX_MS = 1500;       // ... but no later than this
const LAST_WINDOW_MS = 150;     // after a window went, before looking
const ATTENTION_TOUCH_MS = 2500; // a demand this soon after a touch is the person's

// Steps others add to every turn: addTurnHook('before', fn) runs at the
// turn (menus), addTurnHook('after', fn) once the work area has settled
// (the keyboard). fn(info): info = {landscape}. Returns an id for
// removeTurnHook(id).
const turnHooks = new Map();
let nextHook = 1;

export function addTurnHook(phase, fn) {
    const id = nextHook++;
    turnHooks.set(id, {phase, fn});
    return id;
}

export function removeTurnHook(id) {
    turnHooks.delete(id);
}

function runTurnHooks(phase, info) {
    for (const {phase: p, fn} of [...turnHooks.values()]) {
        if (p !== phase)
            continue;
        try {
            fn(info);
        } catch (e) {
            console.error(`a13-phone: apps: turn hook: ${e.message}`);
        }
    }
}

function isCalls(window) {
    return [window.get_gtk_application_id(), window.get_wm_class()]
        .some(id => id?.toLowerCase() === 'org.gnome.calls');
}

// min = max: a fixed-size window (a small dialog that is a toplevel)
function fixedSize(window) {
    if (typeof window.get_min_size !== 'function')
        return !window.can_maximize();
    const [okMin, minW, minH] = window.get_min_size();
    const [okMax, maxW, maxH] = window.get_max_size();
    return okMin && okMax && maxW > 0 && maxH > 0 && minW === maxW && minH === maxH;
}

function isDialog(window) {
    const type = window.get_window_type();
    return !window.is_fullscreen() && (type === Meta.WindowType.DIALOG ||
        type === Meta.WindowType.MODAL_DIALOG ||
        (type === Meta.WindowType.NORMAL && !!window.get_transient_for()));
}

function isMaximized(window) {
    return typeof window.is_maximized === 'function'
        ? window.is_maximized() : window.maximized_horizontally && window.maximized_vertically;
}

// the file chooser (the portal's, drawn by Nautilus): a dialog of its
// parent, as big as an app's window on the phone (in a turned screen's
// size it showed 1.3 rows of folders in portrait)
const CHOOSERS = ['org.gnome.nautilus', 'xdg-desktop-portal-gnome', 'xdg-desktop-portal-gtk'];

function isChooser(window) {
    return isDialog(window) && CHOOSERS.includes(window.get_wm_class()?.toLowerCase());
}

// the smallest frame a window takes: mutter keeps the client's minimum
// size in its buffer's terms (with a GTK window's shadows: Shotwell's
// welcome dialog, frame 791x382, says 843x434), so the shadows are taken
// off; [0, 0] when it has none
function minFrameSize(window) {
    if (typeof window.get_min_size !== 'function')
        return [0, 0];
    const [ok, minW, minH] = window.get_min_size();
    if (!ok)
        return [0, 0];
    const frame = window.get_frame_rect();
    const buffer = window.get_buffer_rect();
    return [Math.max(0, minW - Math.max(0, buffer.width - frame.width)),
        Math.max(0, minH - Math.max(0, buffer.height - frame.height))];
}

// a dialog within its work area: no wider or taller, centred over its
// parent (or the work area) and fully inside; the file chooser fills it.
// Never smaller than its minimum size (L, 12-02): a resize below it is
// refused by mutter's constraints anyway, and with a minimum that does
// not fit the work area mutter's clamp has no rectangle to clamp to
// ("No rect whose size to clamp to found!": the Shell died 20 s after
// one, while Shotwell imported). A dialog that cannot fit (Shotwell's
// «Импорт завершён» 576x1187, its welcome 791x382) keeps its size and is
// only moved: centred across the work area where it is too big (its
// middle on the screen, both edges off it), inside it where it fits.
// Mutter itself places a dialog attached to its parent (centred over
// it, GNOME's attach-modal-dialogs): that one is left to mutter. Back
// (Escape) closes such a dialog.
export function fitDialog(window) {
    if (!isDialog(window))
        return false;
    return fitWindow(window);
}

// (a dialog, or the tablet's floating window after a turn)
function fitWindow(window) {
    if (isMaximized(window) || !window.get_compositor_private())
        return false;
    const area = Main.layoutManager.getWorkAreaForMonitor(window.get_monitor());
    if (!area || area.width <= 0 || area.height <= 0)
        return false;
    const [minW, minH] = minFrameSize(window);
    const fits = minW <= area.width && minH <= area.height;
    if (isChooser(window) && fits) {
        const f = window.get_frame_rect();
        if (f.x === area.x && f.y === area.y && f.width === area.width && f.height === area.height)
            return false;
        console.log(`a13-phone: apps: file chooser ${f.width}x${f.height} -> ${area.width}x${area.height}`);
        window.move_resize_frame(true, area.x, area.y, area.width, area.height);
        return true;
    }
    const frame = window.get_frame_rect();
    // (a minimum that does not fit: its size stays as it is)
    const width = fits ? Math.min(frame.width, area.width) : frame.width;
    const height = fits ? Math.min(frame.height, area.height) : frame.height;
    const resize = width !== frame.width || height !== frame.height;
    if (!resize && window.is_attached_dialog())
        return false;
    const parent = window.get_transient_for()?.get_frame_rect() ?? area;
    let x = frame.x, y = frame.y;
    const outside = frame.x < area.x || frame.y < area.y ||
        frame.x + frame.width > area.x + area.width || frame.y + frame.height > area.y + area.height;
    if (resize || outside) {
        x = Math.round(parent.x + (parent.width - width) / 2);
        y = Math.round(parent.y + (parent.height - height) / 2);
    }
    // (too wide or too tall: centred across the work area on that axis)
    x = width <= area.width ? Math.clamp(x, area.x, area.x + area.width - width)
        : Math.round(area.x + (area.width - width) / 2);
    y = height <= area.height ? Math.clamp(y, area.y, area.y + area.height - height)
        : Math.round(area.y + (area.height - height) / 2);
    if (x === frame.x && y === frame.y && !resize)
        return false;
    console.log(`a13-phone: apps: ${isDialog(window) ? 'dialog' : 'window'} ${window.get_title()} ${frame.width}x${frame.height}+${frame.x}+${frame.y} -> ${width}x${height}+${x}+${y}${fits ? '' : ` (its minimum ${minW}x${minH} does not fit: size kept)`}`);
    if (!resize)
        window.move_frame(fits, x, y);
    else
        window.move_resize_frame(true, x, y, width, height);
    return true;
}

// the tablet: a window tiled to the left or right half of its work area
// (mutter's edge tiling: maximized vertically only, about half as wide)
function tiledSide(window) {
    if (typeof window.get_maximize_flags !== 'function' ||
        window.get_maximize_flags() !== Meta.MaximizeFlags.VERTICAL)
        return null;
    const area = Main.layoutManager.getWorkAreaForMonitor(window.get_monitor());
    const frame = window.get_frame_rect();
    if (!area || frame.width === 0 || frame.width > area.width * 0.75)
        return null;
    return frame.x + frame.width / 2 < area.x + area.width / 2 ? 'left' : 'right';
}

// the tablet: back to its half, as mutter's edge tiling had it
function tileTo(window, side) {
    const area = Main.layoutManager.getWorkAreaForMonitor(window.get_monitor());
    if (!area || !window.can_maximize())
        return;
    const width = Math.floor(area.width / 2);
    const x = side === 'left' ? area.x : area.x + area.width - width;
    console.log(`a13-phone: apps: ${window.get_wm_class()} back to the ${side} half`);
    window.unmaximize();
    window.set_maximize_flags?.(Meta.MaximizeFlags.VERTICAL);
    window.move_resize_frame(true, x, area.y, width, area.height);
}

function portrait() {
    const monitor = Main.layoutManager.primaryMonitor;
    return !!monitor && monitor.width <= monitor.height;
}

function inSession() {
    return !Main.sessionMode.isLocked && !Main.sessionMode.isGreeter;
}

// a window of an app: normal, not a dialog, not on every screen, listed,
// not Android's keyboard (android.js places that one over its app)
export function isAppWindow(window) {
    return window.get_window_type() === Meta.WindowType.NORMAL &&
        !window.get_transient_for() && !window.skip_taskbar &&
        !window.is_on_all_workspaces() && !window.is_attached_dialog() && !Android.isIme(window);
}

// the window's first state is known (see above)
function whenKnown(window, then) {
    if (window.get_client_type() !== Meta.WindowClientType.WAYLAND ||
        window.get_wm_class() !== null || window.get_compositor_private()?.visible) {
        then();
        return;
    }
    let ids = [];
    let idle = 0;
    const go = () => {
        ids.forEach(id => window.disconnect(id));
        ids = [];
        if (idle)
            return;
        idle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            then();
            return GLib.SOURCE_REMOVE;
        });
    };
    ids = [
        window.connect('notify::wm-class', go),
        window.connect('shown', go),
        window.connect('unmanaged', () => {
            ids.forEach(id => window.disconnect(id));
            ids = [];
            if (idle)
                GLib.source_remove(idle);
            idle = 1;
        }),
    ];
}

function maximize(window) {
    if (!window.can_maximize())
        return;
    // mutter 49 and later: is_maximized(), and maximize() without flags
    if (typeof window.is_maximized !== 'function') {
        window.maximize(Meta.MaximizeFlags.BOTH);
        return;
    }
    if (!window.is_maximized())
        window.maximize();
}

// an Android window's place: its screen's work area (the keyboard's room
// is not in it, keyboard.js)
function androidArea(window) {
    return window.get_work_area_current_monitor();
}

function fillsArea(window) {
    const area = androidArea(window);
    const frame = window.get_frame_rect();
    return (isMaximized(window) || !window.can_maximize()) && frame.x === area.x && frame.y === area.y &&
        frame.width === area.width && frame.height === area.height;
}

// an Android window maximized, and its frame the work area when Android
// drew another size all the same (or it cannot be maximized)
function fillArea(window, log = false) {
    if (window.can_maximize() && !isMaximized(window)) {
        if (log)
            console.log(`a13-phone: apps: ${window.get_wm_class()} maximized again`);
        maximize(window);
        return;
    }
    const area = androidArea(window);
    const frame = window.get_frame_rect();
    if (frame.width === 0 || frame.height === 0 || (frame.x === area.x && frame.y === area.y &&
        frame.width === area.width && frame.height === area.height))
        return;
    if (log)
        console.log(`a13-phone: apps: ${window.get_wm_class()} ${frame.width}x${frame.height} -> ${area.width}x${area.height}`);
    window.move_resize_frame(false, area.x, area.y, area.width, area.height);
}

export class Apps {
    constructor() {
        this._mutter = new Gio.Settings({schema_id: 'org.gnome.mutter'});
        this._grabbed = new Set();
        this._pending = new Set();       // windows that came while locked
        this._timers = new Map();
        this._lateTimers = new Set();
        this._android = Android.acquire();
        this._turnedLocked = false;
        global.display.connectObject(
            'window-created', (_display, window) => this._created(window),
            'grab-op-begin', (_display, window) => window && this._grabbed.add(window),
            'grab-op-end', (_display, window) => {
                if (!window)
                    return;
                this._grabbed.delete(window);
                this._remaximizeSoon(window);
            }, this);
        for (const actor of global.get_window_actors())
            this._watch(actor.meta_window);
        this._wasInSession = inSession();
        Main.sessionMode.connectObject('updated', () => {
            const now = inSession();
            if (now && !this._wasInSession)
                this._unlocked();
            this._wasInSession = now;
        }, this);
        // a turn: menus closed, windows fitted again
        this._turnTimer = 0;
        this._turnStarted = 0;
        Main.layoutManager.connectObject('monitors-changed', () => this._turned(), this);
        global.display.connectObject('workareas-changed', () => {
            if (this._turnTimer)
                this._settleSoon();
            // (the keyboard's room: the file chooser above the keys)
            else
                this._refitChoosers();
        }, this);
        // windows that ask for attention: to the front after a touch
        this._attention = Main.windowAttentionHandler ?? null;
        if (this._attention?._onWindowDemandsAttention) {
            global.display.disconnectObject(this._attention);
            global.display.connectObject(
                'window-demands-attention', (d, w) => this._demandsAttention(d, w),
                'window-marked-urgent', (d, w) => this._demandsAttention(d, w), this);
        }
        this._injections = new InjectionManager();
        this._injections.overrideMethod(WorkspaceAnimation.WorkspaceGroup.prototype, '_syncStacking',
            syncStacking => function () {
                for (const actor of global.get_window_actors()) {
                    if (this._windowRecords && this._shouldShowWindow(actor.meta_window) &&
                        !this._windowRecords.some(r => r.windowActor === actor))
                        this.add_child(this._createClone(actor));
                }
                syncStacking.call(this);
            });
    }

    destroy() {
        this._injections.clear();
        global.display.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        this._pending.clear();
        if (this._turnTimer)
            GLib.source_remove(this._turnTimer);
        this._turnTimer = 0;
        if (this._lastTimer)
            GLib.source_remove(this._lastTimer);
        this._lastTimer = 0;
        // GNOME's handler back
        const attention = this._attention;
        if (attention?._onWindowDemandsAttention) {
            global.display.connectObject(
                'window-demands-attention', attention._onWindowDemandsAttention.bind(attention),
                'window-marked-urgent', attention._onWindowDemandsAttention.bind(attention),
                attention);
        }
        this._attention = null;
        for (const actor of global.get_window_actors()) {
            actor.meta_window.disconnectObject(this);
            delete actor.meta_window._a13ChooserHeld;
            delete actor.meta_window._a13ChooserTimer;
        }
        for (const id of this._timers.values())
            GLib.source_remove(id);
        this._timers.clear();
        for (const id of this._lateTimers)
            GLib.source_remove(id);
        this._lateTimers.clear();
        this._grabbed.clear();
        Android.release();
        this._android = null;
    }

    get oneAppPerScreen() {
        if (TABLET)
            return false;
        return this._mutter.get_boolean('dynamic-workspaces');
    }

    _created(window) {
        whenKnown(window, () => this._adopt(window));
    }

    // a new window taken in: maximized, on a screen of its own; one that
    // came while the screen was locked (a call), once it is unlocked
    _adopt(window) {
        if (window.get_compositor_private() === null || window._a13Adopted)
            return;
        if (!inSession()) {
            this._pending.add(window);
            return;
        }
        window._a13Adopted = true;
        // a dialog: fitted into the work area once it shows
        if (!isAppWindow(window)) {
            if (isDialog(window))
                this._fitWhenShown(window);
            return;
        }
        // (a window too big for the turned screen is not maximizable
        // there, but it is an app's window all the same: Calls)
        const android = Android.isAndroid(window);
        if (!android && (fixedSize(window) ||
            !(window.can_maximize() || window.allows_resize?.() || isCalls(window))))
            return;
        this._watch(window);
        // the tablet: an app's window opens maximized, once (the owner,
        // 12-14); un-maximized by the person it stays so, and dialogs float
        if (TABLET) {
            if (window.get_compositor_private()?.visible) {
                maximize(window);
            } else {
                const id = window.connect('shown', () => {
                    window.disconnect(id);
                    if (isAppWindow(window))
                        maximize(window);
                });
            }
            return;
        }
        // once its first size is known
        if (window.get_compositor_private()?.visible) {
            if (android)
                fillArea(window);
            else
                maximize(window);
        } else {
            const id = window.connect('shown', () => {
                window.disconnect(id);
                if (android && isAppWindow(window))
                    fillArea(window);
                else if (window.can_maximize() && isAppWindow(window))
                    maximize(window);
            });
        }
        if (this.oneAppPerScreen) {
            const home = Android.isAndroid(window) ? this._android.screenFor(window) : null;
            if (home)
                this._toScreen(window, home);
            else
                this._ownScreen(window);
        }
        // two apps started at once: the second one's maximizing could
        // be lost while the first one went to its screen (the
        // designer's P5): looked at again, once settled
        for (const ms of [SETTLED_MS, 4 * SETTLED_MS]) {
            const timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                this._lateTimers.delete(timer);
                if (window.get_compositor_private())
                    this._remaximizeSoon(window);
                return GLib.SOURCE_REMOVE;
            });
            this._lateTimers.add(timer);
        }
    }

    // unlocked: the windows that came meanwhile, and the turns made
    // meanwhile (a call's portrait on the lock screen)
    _unlocked() {
        const pending = [...this._pending];
        this._pending.clear();
        for (const window of pending) {
            if (window.get_compositor_private())
                this._adopt(window);
        }
        this._settled({unlocked: true});
        this._homeIfEmpty();
    }

    // the tablet's home is the overview: shown at the start and at an
    // unlock while no app window is open (GNOME's start-in-overview left
    // the lock screen's curtain without its swipe: the overview, shown
    // under the lock at the start, kept the touches)
    _homeIfEmpty() {
        if (!TABLET || !inSession() || Main.overview.visible)
            return;
        const any = global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null)
            .some(w => isAppWindow(w) && !w.minimized);
        if (!any)
            Main.overview.show();
    }

    _watch(window) {
        if (!isAppWindow(window) || window._a13Watched)
            return;
        window._a13Watched = true;
        window._a13Remaximized = [];
        // (an Android window: also any other size it takes)
        if (Android.isAndroid(window))
            window.connectObject('size-changed', () => this._remaximizeSoon(window), this);
        window.connectObject(
            'notify::maximized-horizontally', () => this._remaximizeSoon(window),
            'notify::maximized-vertically', () => this._remaximizeSoon(window),
            'unmanaged', () => {
                window.disconnectObject(this);
                this._lastWindowSoon(window);
                this._grabbed.delete(window);
                const timer = this._timers.get(window);
                if (timer)
                    GLib.source_remove(timer);
                this._timers.delete(window);
            }, this);
    }

    // after the change (and after a drag: the end of the grab)
    _remaximizeSoon(window) {
        if (this._timers.has(window) || !window._a13Watched)
            return;
        this._timers.set(window, GLib.timeout_add(GLib.PRIORITY_DEFAULT, REMAXIMIZE_MS, () => {
            this._timers.delete(window);
            if (!inSession() || this._grabbed.has(window) || !isAppWindow(window) ||
                window.is_fullscreen() || window.minimized)
                return GLib.SOURCE_REMOVE;
            if (TABLET) {
                this._keepTiles(window);
                return GLib.SOURCE_REMOVE;
            }
            // (an Android window: maximized and exactly its work area)
            const android = Android.isAndroid(window);
            if (android ? fillsArea(window) : isMaximized(window) || !window.can_maximize())
                return GLib.SOURCE_REMOVE;
            const now = GLib.get_monotonic_time() / 1000;
            const recent = (window._a13Remaximized ?? []).filter(t => now - t < REMAXIMIZE_SPAN_MS);
            if (recent.length >= REMAXIMIZE_MAX)
                return GLib.SOURCE_REMOVE;
            window._a13Remaximized = [...recent, now];
            if (android)
                fillArea(window, true);
            else
                maximize(window);
            return GLib.SOURCE_REMOVE;
        }));
    }

    // the tablet: upright, a tiled window is maximized (its half
    // remembered for landscape); one the person maximizes, lets float or
    // tiles anew in landscape forgets it
    _keepTiles(window) {
        if (!portrait()) {
            // (not while a turn settles, nor its own return to the half)
            if (!this._turnTimer && !window._a13Turning)
                delete window._a13Tile;
            return;
        }
        const side = tiledSide(window);
        if (side) {
            window._a13Tile = side;
            maximize(window);
        } else if (!isMaximized(window)) {
            delete window._a13Tile;
        }
    }

    _fitWhenShown(window) {
        if (window.get_compositor_private()?.visible) {
            fitDialog(window);
            this._holdChooser(window);
            return;
        }
        const id = window.connect('shown', () => {
            window.disconnect(id);
            fitDialog(window);
            this._holdChooser(window);
        });
    }

    // the file chooser sizes itself again after it is shown (Nautilus
    // commits its own default size, 540x550 at the bottom): filled again
    // after every change of its size or place, a refusing one let be after
    // REMAXIMIZE_MAX tries in REMAXIMIZE_SPAN_MS
    _holdChooser(window) {
        if (!isChooser(window) || window._a13ChooserHeld)
            return;
        window._a13ChooserHeld = true;
        const refit = () => {
            if (window._a13ChooserTimer)
                return;
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REMAXIMIZE_MS, () => {
                this._lateTimers.delete(id);
                window._a13ChooserTimer = 0;
                if (!inSession() || this._grabbed.has(window) || !window.get_compositor_private())
                    return GLib.SOURCE_REMOVE;
                const now = GLib.get_monotonic_time() / 1000;
                const recent = (window._a13ChooserFits ?? []).filter(t => now - t < REMAXIMIZE_SPAN_MS);
                if (recent.length >= REMAXIMIZE_MAX)
                    return GLib.SOURCE_REMOVE;
                if (fitDialog(window))
                    window._a13ChooserFits = [...recent, now];
                return GLib.SOURCE_REMOVE;
            });
            window._a13ChooserTimer = id;
            this._lateTimers.add(id);
        };
        window.connectObject('size-changed', refit, 'position-changed', refit, this);
    }

    _refitChoosers() {
        if (!inSession())
            return;
        for (const actor of global.get_window_actors()) {
            if (isChooser(actor.meta_window))
                fitDialog(actor.meta_window);
        }
    }

    // --- after a turn

    _turned() {
        const monitor = Main.layoutManager.primaryMonitor;
        const landscape = !!monitor && monitor.width > monitor.height;
        // the Shell's menus first: closed at once (they are at their old
        // place)
        try {
            Main.panel.menuManager?.activeMenu?.close(BoxPointer.PopupAnimation.NONE);
        } catch (e) {
            console.warn(`a13-phone: apps: menus: ${e.message}`);
        }
        if (!inSession())
            this._turnedLocked = true;
        runTurnHooks('before', {landscape});
        this._turnInfo = {landscape};
        this._turnStarted = GLib.get_monotonic_time() / 1000;
        this._settleSoon();
    }

    _settleSoon() {
        if (this._turnTimer)
            GLib.source_remove(this._turnTimer);
        const left = this._turnStarted + TURN_MAX_MS - GLib.get_monotonic_time() / 1000;
        this._turnTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            Math.max(0, Math.min(TURN_SETTLE_MS, left)), () => {
                this._turnTimer = 0;
                this._settled();
                return GLib.SOURCE_REMOVE;
            });
    }

    // (unlocked: Android's windows only if the screen turned meanwhile)
    _settled({unlocked = false} = {}) {
        if (!inSession())
            return;
        const androidToo = !unlocked || this._turnedLocked;
        this._turnedLocked = false;
        for (const actor of global.get_window_actors()) {
            const window = actor.meta_window;
            if (window.minimized || window.is_fullscreen() || (!androidToo && Android.isAndroid(window)))
                continue;
            try {
                if (window._a13Watched && isAppWindow(window))
                    this._refit(window);
                else if (isDialog(window))
                    fitDialog(window);
            } catch (e) {
                console.warn(`a13-phone: apps: after the turn: ${e.message}`);
            }
        }
        runTurnHooks('after', this._turnInfo ?? {});
    }

    // an app window maximized again, at the size of its work area (the
    // tablet: see _refitTablet)
    _refit(window) {
        if (TABLET) {
            this._refitTablet(window);
            return;
        }
        if (Android.isAndroid(window)) {
            window._a13Remaximized = [];
            fillArea(window, true);
            return;
        }
        if (!isMaximized(window)) {
            if (window.can_maximize()) {
                window._a13Remaximized = [];
                maximize(window);
            }
            return;
        }
        const area = Main.layoutManager.getWorkAreaForMonitor(window.get_monitor());
        const frame = window.get_frame_rect();
        // (not shown yet: mutter sizes it when it maps)
        if (frame.width === 0 || frame.height === 0)
            return;
        if (!area || (frame.x === area.x && frame.y === area.y &&
            frame.width === area.width && frame.height === area.height))
            return;
        console.log(`a13-phone: apps: ${window.get_wm_class()} ${frame.width}x${frame.height} -> ${area.width}x${area.height} after the turn`);
        window.move_resize_frame(false, area.x, area.y, area.width, area.height);
    }

    _refitTablet(window) {
        if (portrait()) {
            const side = tiledSide(window);
            if (side) {
                window._a13Tile = side;
                maximize(window);
                return;
            }
        } else if (window._a13Tile && isMaximized(window)) {
            const side = window._a13Tile;
            delete window._a13Tile;
            // (its own notifications are not the person's change)
            window._a13Turning = true;
            tileTo(window, side);
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 4 * REMAXIMIZE_MS, () => {
                this._lateTimers.delete(id);
                delete window._a13Turning;
                return GLib.SOURCE_REMOVE;
            });
            this._lateTimers.add(id);
            return;
        }
        if (!isMaximized(window)) {
            fitWindow(window);
            return;
        }
        const area = Main.layoutManager.getWorkAreaForMonitor(window.get_monitor());
        const frame = window.get_frame_rect();
        if (!area || frame.width === 0 || frame.height === 0 || (frame.x === area.x &&
            frame.y === area.y && frame.width === area.width && frame.height === area.height))
            return;
        console.log(`a13-phone: apps: ${window.get_wm_class()} ${frame.width}x${frame.height} -> ${area.width}x${area.height} after the turn`);
        window.move_resize_frame(false, area.x, area.y, area.width, area.height);
    }

    // --- navigation

    // the last app window of a screen gone: the window used last, not
    // the empty screen
    _lastWindowSoon(gone) {
        if (!inSession() || gone.get_window_type() !== Meta.WindowType.NORMAL || Android.isIme(gone))
            return;
        if (this._lastTimer)
            GLib.source_remove(this._lastTimer);
        // an Android window: its successor may come (an activity switch)
        const android = Android.isAndroid(gone);
        const at = GLib.get_monotonic_time() / 1000;
        this._lastTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            android ? Android.SWITCH_MS : LAST_WINDOW_MS, () => {
                this._lastTimer = 0;
                if (!android || !this._android?.arrivedSince(at))
                    this._showLastWindow(gone);
                return GLib.SOURCE_REMOVE;
            });
    }

    _showLastWindow(gone) {
        // the tablet: nothing. A window closed by its header's × (or the
        // app's own keys) leaves the clean desktop; one closed in the
        // overview leaves the overview as it is (the owner, 12-14)
        if (TABLET)
            return;
        if (!inSession() || Main.overview.visible || Main.modalCount > 0)
            return;
        const focus = global.display.focus_window;
        if (focus && focus !== gone && focus.get_window_type() !== Meta.WindowType.DESKTOP)
            return;
        const workspace = global.workspace_manager.get_active_workspace();
        if (workspace.list_windows().some(w => w !== gone && isAppWindow(w) && !w.minimized))
            return;
        const next = global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null)
            .find(w => w !== gone && isAppWindow(w) && w.get_compositor_private());
        if (!next)
            return;
        console.log(`a13-phone: apps: ${gone.get_wm_class()} gone, ${next.get_wm_class()} shown`);
        Main.activateWindow(next);
    }

    // GNOME's «Окно … ожидает» notification, unless the person just
    // touched the screen: then the window is what they asked for
    _demandsAttention(display, window) {
        if (!window || window.has_focus() || window.is_skip_taskbar())
            return;
        const idle = global.backend.get_core_idle_monitor().get_idletime();
        if (inSession() && idle < ATTENTION_TOUCH_MS && !Main.overview.animationInProgress) {
            console.log(`a13-phone: apps: ${window.get_wm_class()} asks for attention, shown`);
            Main.activateWindow(window);
            return;
        }
        this._attention?._onWindowDemandsAttention(display, window);
    }

    // an Android window to the screen of the Android window it goes with
    _toScreen(window, home) {
        if (window.get_workspace() !== home)
            window.change_workspace(home);
        if (home === global.workspace_manager.get_active_workspace())
            return;
        const go = () => {
            if (window.get_workspace() === home && window.get_compositor_private())
                home.activate_with_focus(window, global.get_current_time());
        };
        if (Main.overview.visible) {
            const hiddenId = Main.overview.connect('hidden', () => {
                Main.overview.disconnect(hiddenId);
                go();
            });
        } else {
            go();
        }
    }

    // a screen of its own, if the current one has an app already
    _ownScreen(window) {
        const manager = global.workspace_manager;
        const current = window.get_workspace() ?? manager.get_active_workspace();
        const others = current.list_windows().filter(w => w !== window && isAppWindow(w));
        if (others.length === 0)
            return;
        let last = manager.get_workspace_by_index(manager.n_workspaces - 1);
        if (last.list_windows().some(w => w !== window && isAppWindow(w)))
            last = manager.append_new_workspace(false, global.get_current_time());
        const from = current;
        window.change_workspace(last);
        // not while the overview hides: its screens' scroll would switch
        // back to the screen it shows (GNOME's WorkspacesView)
        const go = () => {
            if (window.get_workspace() === last)
                last.activate_with_focus(window, global.get_current_time());
        };
        if (Main.overview.visible) {
            const hiddenId = Main.overview.connect('hidden', () => {
                Main.overview.disconnect(hiddenId);
                go();
            });
        } else {
            go();
        }
        // a parent that comes late (mutter has no signal for it): back to
        // it, checked when the window shows and a little later
        const back = () => {
            const parent = window.get_compositor_private() ? window.get_transient_for() : null;
            if (!parent || window._a13Home)
                return;
            window._a13Home = true;
            const home = parent.get_workspace() ?? from;
            window.change_workspace(home);
            home.activate_with_focus(window, global.get_current_time());
        };
        const id = window.connect('shown', () => {
            window.disconnect(id);
            back();
        });
        for (const ms of [300, LATE_PARENT_MS]) {
            const timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                this._lateTimers.delete(timer);
                back();
                return GLib.SOURCE_REMOVE;
            });
            this._lateTimers.add(timer);
        }
    }
}
