// SPDX-License-Identifier: GPL-2.0-or-later
// Android apps (Waydroid in multi-window mode: every Android task is a
// Wayland window of its own, app id "waydroid.<package>", the launchers
// ~/.local/share/applications/waydroid.<package>.desktop) in the phone's
// shell. Android does a lot by itself, and our phone behaviours, made for
// desktop apps, fought it ("the Android windows go crazy, especially when
// the keyboard opens", 12-01):
// - An activity switch inside an app (WhatsApp's start, a picker, a chat
//   opened from a list) is a window that goes and another that comes a
//   moment later. Within SWITCH_MS of an Android window going, the next
//   Android window is its successor: launch.js keeps the old picture until
//   it comes, apps.js shows no other app meanwhile
//   (it was a VPN app's window, always open: it took the focus, and the
//   screen turned for it) and puts the new window on the old one's screen,
//   rotate.js holds portrait through the gap. If the focus went to another
//   app all the same, the successor gets it back.
// - Android draws its own keyboard (LatinIME) inside the window: ours never
//   shows for an Android window (keyboard.js), and the bar's keyboard mark
//   is dimmed meanwhile (bottomBar.js), so the keyboard's room never shrinks
//   the work area under Android.
// - That keyboard is a Waydroid window of its own in multi-window mode
//   (app id "waydroid.<the IME's package>", com.android.inputmethod.latin):
//   not an app. It came maximized on a screen of its own, took the focus
//   from the app (so Android hid it again) and faded like a closing app
//   (12-02: "no keyboard at all in WhatsApp"). Now it is part of the app's
//   window (the user, 12-02: "the keyboard must come up INSIDE the Android
//   window"): on the app's screen, kept above it, as wide as it and on its
//   bottom edge (above the home handle), never maximized, no effect of
//   GNOME's or ours, no overview preview; the app keeps the focus. Nothing
//   else counts it as a window: no switch, card, fade, screen or turn.
// - Waydroid's full UI mode (one window, "waydroid", Android inside it,
//   its keyboard too) is one more Android window; an app opened from its
//   icon then comes inside it (launch.js shows that window, no new one).
// - Android apps are made for a phone held upright: portrait while one has
//   the focus (rotate.js), unless the person turns the screen by hand.
// Debug lines ("a13-phone: debug: android: ...") while
// $XDG_RUNTIME_DIR/a13-phone-debug exists.
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import * as WorkspaceThumbnail from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';
import * as WorkspaceAnimation from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import {has} from './device.js';

// an Android window that comes this soon after one went: an activity switch
export const SWITCH_MS = 1500;
// a launch from the app grid counts this long (a cold Waydroid start is slow)
const LAUNCH_MS = 30000;

const PREFIX = 'waydroid.';
// Waydroid's own full-screen window (full UI mode), and its wm class
const WAYDROID = 'waydroid';

const DEBUG_FILE = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'a13-phone-debug']);
function debug(text) {
    if (GLib.file_test(DEBUG_FILE, GLib.FileTest.EXISTS))
        console.log(`a13-phone: debug: android: ${text}`);
}

const now = () => GLib.get_monotonic_time() / 1000;

function ids(window) {
    let app = null;
    try {
        app = Shell.WindowTracker.get_default().get_window_app(window);
    } catch {
        app = null;
    }
    return [
        window.get_wm_class?.(),
        window.get_gtk_application_id?.(),
        window.get_sandboxed_app_id?.(),
        app?.get_id()?.replace(/\.desktop$/, ''),
    ].filter(Boolean).map(id => id.toLowerCase());
}

// the Android package a window shows ("com.whatsapp"), '' for Waydroid's
// own window, null for any other window
export function androidPackage(window) {
    if (!window)
        return null;
    const all = ids(window);
    const id = all.find(i => i.startsWith(PREFIX));
    if (id)
        return id.slice(PREFIX.length);
    return all.includes(WAYDROID) ? '' : null;
}

export function isAndroid(window) {
    return androidPackage(window) !== null;
}

// Android's keyboards (input methods): AOSP's (Waydroid's LatinIME), Gboard,
// SwiftKey, Yandex, FUTO, Heliboard, FlorisBoard, AnySoftKeyboard, Hacker's;
// any other package with "inputmethod" in its name
const IMES = new Set([
    'com.android.inputmethod.latin', 'com.google.android.inputmethod.latin',
    'com.touchtype.swiftkey', 'ru.yandex.androidkeyboard', 'org.futo.inputmethod.latin',
    'helium314.keyboard', 'dev.patrickgold.florisboard', 'com.menny.android.anysoftkeyboard',
    'org.pocketworkstation.pckeyboard',
]);

// the window is Android's keyboard
export function isIme(window) {
    const pkg = androidPackage(window);
    return !!pkg && (IMES.has(pkg) || pkg.includes('inputmethod'));
}

// Waydroid's full UI window (one window for all of Android), or null
export function fullUi() {
    return global.get_window_actors().map(a => a.meta_window).find(w =>
        androidPackage(w) === '' && appWindow(w) && !w.minimized) ?? null;
}

// the same for an app id ("waydroid.com.whatsapp.desktop")
export function isAndroidApp(appId) {
    return !!appId && appId.toLowerCase().startsWith(PREFIX);
}

function appWindow(window) {
    return window.get_window_type() === Meta.WindowType.NORMAL && !window.get_transient_for() &&
        !window.skip_taskbar && !isIme(window);
}

// the app window a window belongs to (a dialog's parent's, up the chain)
function rootOf(window) {
    let w = window;
    for (let i = 0; i < 8 && w?.get_transient_for(); i++)
        w = w.get_transient_for();
    return w;
}

const IME_TRIES = 3;          // the keyboard made the app's width this often ...
const IME_SPAN_MS = 2000;     // ... in this long, then left at its own width

function liveWorkspace(workspace) {
    if (!workspace)
        return null;
    const manager = global.workspace_manager;
    const index = workspace.index();
    return index >= 0 && index < manager.n_workspaces &&
        manager.get_workspace_by_index(index) === workspace ? workspace : null;
}

// The windows' comings and goings. Signals: 'arrived' (window): an
// Android window shown within SWITCH_MS of one that went; 'changed': a
// switch began or ended (rotate.js looks again).
class Tracker extends Signals.EventEmitter {
    constructor() {
        super();
        this._gone = null;          // {pkg, time, workspace} of the last Android window gone
        this._arrived = 0;          // when an Android window was last shown
        this._launched = new Map(); // package -> when its icon was tapped
        this._endId = 0;
        this._idles = new Set();
        this._imes = new Set();     // Android's keyboard windows
        this._app = null;           // the Android app window with the focus last
        this._appIds = [];
        this._placeId = 0;
        this._focusId = 0;
        global.display.connectObject(
            'window-created', (_d, window) => this._watch(window),
            'notify::focus-window', () => this._focusChanged(),
            'workareas-changed', () => this._placeSoon(), this);
        Main.layoutManager.connectObject('monitors-changed', () => this._placeSoon(), this);
        // the keyboard: no preview of its own in the overview
        this._injections = new InjectionManager();
        for (const proto of [Workspace.Workspace.prototype, WorkspaceThumbnail.WorkspaceThumbnail.prototype]) {
            if (typeof proto._isOverviewWindow !== 'function')
                continue;
            this._injections.overrideMethod(proto, '_isOverviewWindow', isOverviewWindow => function (window) {
                return !isIme(window) && isOverviewWindow.call(this, window);
            });
        }
        // ... and as a panel it is on every screen for mutter: shown only on
        // its app's, and in a slide between screens it goes with that one
        global.workspace_manager.connectObject('active-workspace-changed', () => this._syncImes(), this);
        this._injections.overrideMethod(WorkspaceAnimation.WorkspaceGroup.prototype, '_shouldShowWindow',
            shouldShowWindow => function (window) {
                if (!isIme(window))
                    return shouldShowWindow.call(this, window);
                return !!this._workspace && window._a13ImeHome === this._workspace;
            });
        for (const actor of global.get_window_actors())
            this._watch(actor.meta_window);
        this._focusChanged();
    }

    destroy() {
        this._injections.clear();
        global.display.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        for (const actor of global.get_window_actors())
            actor.meta_window.disconnectObject(this);
        this._followApp(null);
        this._imes.clear();
        for (const id of [this._placeId, this._focusId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._placeId = this._focusId = 0;
        if (this._endId)
            GLib.source_remove(this._endId);
        this._endId = 0;
        for (const id of this._idles)
            GLib.source_remove(id);
        this._idles.clear();
        this._gone = null;
    }

    _watch(window) {
        window.connectObject(
            'shown', () => {
                if (this._imes.has(window))
                    this._place(window);
                else
                    this._maybeIme(window);
                this._shown(window);
            },
            'notify::wm-class', () => this._maybeIme(window),
            'unmanaging', () => this._unmanaging(window), this);
        this._maybeIme(window);
    }

    // --- Android's keyboard window

    // a window found to be Android's keyboard: on the app's screen, above
    // it, never maximized; placed now (if drawn) and at each size it takes
    _maybeIme(window) {
        if (this._imes.has(window) || !window.get_compositor_private() || !isIme(window))
            return;
        this._imes.add(window);
        const app = this._imeApp();
        console.log(`a13-phone: android: keyboard window ${window.get_wm_class()} over ${app?.get_wm_class() ?? 'no app'}`);
        window._a13ImeTries = [];
        window.connectObject('size-changed', () => this._placeSoon(), this);
        // (a panel's type: mutter gives it no focus, neither when it maps
        // nor when it is touched, and keeps it above the apps; Android's
        // app keeps its focus, so Android keeps its keyboard up)
        try {
            window.set_type(Meta.WindowType.DOCK);
        } catch (e) {
            console.warn(`a13-phone: android: keyboard window type: ${e.message}`);
            if (!window.is_above())
                window.make_above();
        }
        this._place(window);
        if (window.has_focus())
            this._focusSoon();
    }

    // the Android app window the keyboard belongs to: the one with the
    // focus, else the one that had it last, else one on the screen shown
    _imeApp() {
        const focus = rootOf(global.display.focus_window);
        if (focus && isAndroid(focus) && appWindow(focus))
            return focus;
        if (this._app?.get_compositor_private())
            return this._app;
        const workspace = global.workspace_manager.get_active_workspace();
        return global.display.sort_windows_by_stacking(workspace.list_windows()).reverse()
            .find(w => isAndroid(w) && appWindow(w) && !w.minimized) ?? null;
    }

    _place(window) {
        if (!window.get_compositor_private())
            return;
        const app = this._imeApp();
        const workspace = app && !app.is_on_all_workspaces() ? app.get_workspace()
            : global.workspace_manager.get_active_workspace();
        window._a13ImeHome = workspace;
        if (workspace && !window.is_on_all_workspaces() && window.get_workspace() !== workspace)
            window.change_workspace(workspace);
        if (!this._syncIme(window))
            return;
        if (window.is_maximized?.())
            window.unmaximize();
        if (window.is_fullscreen())
            return;
        const frame = window.get_frame_rect();
        if (frame.width === 0 || frame.height === 0)
            return;
        // the app's frame (it fills its work area: above the home handle)
        const area = app && !app.minimized ? app.get_frame_rect()
            : window.get_work_area_current_monitor();
        if (area.width <= 0 || area.height <= 0)
            return;
        let width = frame.width;
        if (width !== area.width) {
            const at = now();
            const recent = window._a13ImeTries.filter(t => at - t < IME_SPAN_MS);
            if (recent.length < IME_TRIES) {
                window._a13ImeTries = [...recent, at];
                width = area.width;
            }
        }
        const height = frame.height;
        const x = Math.round(area.x + (area.width - width) / 2);
        // (its bottom on the app's: a keyboard window taller than the app,
        // with a see-through top, keeps its keys there too)
        const y = area.y + area.height - height;
        if (x === frame.x && y === frame.y && width === frame.width)
            return;
        debug(`keyboard ${frame.width}x${frame.height}+${frame.x}+${frame.y} -> ${width}x${height}+${x}+${y} (app ${area.width}x${area.height}+${area.x}+${area.y})`);
        if (width === frame.width)
            window.move_frame(true, x, y);
        else
            window.move_resize_frame(true, x, y, width, height);
    }

    // shown on its app's screen only (a panel is on all of them): on
    // another screen it waits below the screen's bottom edge (mutter
    // neither hides nor minimizes a panel; Android is not told)
    _syncIme(window) {
        if (!window.get_compositor_private() || !window.is_on_all_workspaces())
            return true;
        const home = window._a13ImeHome;
        const show = !home || home === global.workspace_manager.get_active_workspace();
        if (show) {
            if (window._a13ImeAway)
                debug('keyboard back with its app\'s screen');
            window._a13ImeAway = false;
            return true;
        }
        const frame = window.get_frame_rect();
        const monitor = global.display.get_monitor_geometry(window.get_monitor());
        const y = monitor.y + monitor.height + 100;
        if (!window._a13ImeAway)
            debug('keyboard away: its app\'s screen is not shown');
        window._a13ImeAway = true;
        if (frame.y !== y)
            window.move_frame(true, frame.x, y);
        return false;
    }

    _syncImes() {
        for (const window of this._imes)
            this._place(window);
    }

    _placeSoon() {
        if (this._placeId || this._imes.size === 0)
            return;
        this._placeId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._placeId = 0;
            for (const window of this._imes)
                this._place(window);
            return GLib.SOURCE_REMOVE;
        });
    }

    // the app window the keyboard follows (its size and place)
    _followApp(window) {
        if (this._app === window)
            return;
        for (const id of this._appIds)
            this._app?.disconnect(id);
        this._appIds = [];
        this._app = window;
        if (window) {
            this._appIds = [
                window.connect('size-changed', () => this._placeSoon()),
                window.connect('position-changed', () => this._placeSoon()),
                window.connect('unmanaging', () => this._followApp(null)),
            ];
        }
    }

    _focusChanged() {
        const focus = global.display.focus_window;
        if (focus && isIme(focus)) {
            this._focusSoon();
            return;
        }
        const root = rootOf(focus);
        if (root && isAndroid(root) && appWindow(root)) {
            this._followApp(root);
            this._placeSoon();
        }
    }

    // the keyboard took the focus (mutter gives it to a new window): back
    // to the app, whose text field it types into
    _focusSoon() {
        if (this._focusId)
            return;
        this._focusId = GLib.idle_add(GLib.PRIORITY_HIGH_IDLE, () => {
            this._focusId = 0;
            const focus = global.display.focus_window;
            if (!focus || !isIme(focus))
                return GLib.SOURCE_REMOVE;
            const app = this._imeApp();
            if (!app || !app.get_compositor_private())
                return GLib.SOURCE_REMOVE;
            debug(`the focus back to ${app.get_wm_class()} from its keyboard`);
            app.focus(global.get_current_time());
            return GLib.SOURCE_REMOVE;
        });
    }

    _shown(window) {
        if (!isAndroid(window) || !appWindow(window))
            return;
        const switching = this.switching();
        this._arrived = now();
        if (!switching)
            return;
        debug(`${window.get_wm_class()} came ${Math.round(now() - this._gone.time)} ms after ${this._gone.pkg} went: an activity switch`);
        this._endSwitch();
        this.emit('arrived', window);
        this._focusBack(window);
    }

    _unmanaging(window) {
        window.disconnectObject(this);
        if (this._imes.delete(window)) {
            debug(`keyboard window ${window.get_wm_class()} went`);
            return;
        }
        if (!isAndroid(window) || !appWindow(window) || !window.get_compositor_private())
            return;
        const workspace = window.is_on_all_workspaces() ? null : window.get_workspace();
        this._gone = {pkg: androidPackage(window), time: now(), workspace};
        // (GNOME's dynamic workspaces: the emptied screen stays meanwhile)
        if (workspace)
            Main.wm?.keepWorkspaceAlive?.(workspace, SWITCH_MS);
        debug(`${window.get_wm_class()} went`);
        if (this._endId)
            GLib.source_remove(this._endId);
        this._endId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SWITCH_MS, () => {
            this._endId = 0;
            debug('no Android window came: the switch is over');
            this.emit('changed');
            return GLib.SOURCE_REMOVE;
        });
        this.emit('changed');
    }

    _endSwitch() {
        if (this._endId)
            GLib.source_remove(this._endId);
        this._endId = 0;
        this.emit('changed');
    }

    // an Android window went less than SWITCH_MS ago and none came since
    switching() {
        return !!this._gone && now() - this._gone.time < SWITCH_MS && this._arrived < this._gone.time;
    }

    // the window that went, while switching
    get gone() {
        return this.switching() ? this._gone : null;
    }

    // an Android window was shown at or after `time` (ms, monotonic)
    arrivedSince(time) {
        return this._arrived >= time;
    }

    // the app grid launched this app (its .desktop id)
    launched(appId) {
        if (!isAndroidApp(appId))
            return;
        const pkg = appId.toLowerCase().slice(PREFIX.length).replace(/\.desktop$/, '');
        this._launched.set(pkg, now());
    }

    // Where a new Android window goes (apps.js, one app per screen): the
    // screen of its package's other window; else, unless its icon was just
    // tapped (a new app: a screen of its own), the screen of the Android
    // window it follows (an activity switch) or that has the focus (Android
    // opened another app's activity: a picker, a share). null: as any app.
    screenFor(window) {
        const pkg = androidPackage(window);
        if (pkg === null)
            return null;
        const sibling = global.get_window_actors().map(a => a.meta_window).find(w =>
            w !== window && appWindow(w) && !w.minimized && androidPackage(w) === pkg &&
            !w.is_on_all_workspaces() && w.get_workspace());
        const launched = this._launched.get(pkg);
        this._launched.delete(pkg);
        if (sibling)
            return sibling.get_workspace();
        if (launched && now() - launched < LAUNCH_MS)
            return null;
        // (the window that went: also when the new one was shown already)
        const gone = this._gone;
        if (gone && now() - gone.time < SWITCH_MS)
            return liveWorkspace(gone.workspace);
        const focus = global.display.focus_window;
        if (focus && focus !== window && isAndroid(focus) && !focus.is_on_all_workspaces())
            return focus.get_workspace();
        return null;
    }

    // the successor of an activity switch gets the focus, if another app
    // took it meanwhile (or nobody has it), not while the Shell is in front
    _focusBack(window) {
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._idles.delete(id);
            const focus = global.display.focus_window;
            if (!window.get_compositor_private() || focus === window || (focus && isAndroid(focus)) ||
                Main.overview.visible || Main.modalCount > 0 || Main.sessionMode.isLocked)
                return GLib.SOURCE_REMOVE;
            console.log(`a13-phone: android: the focus back to ${window.get_wm_class()} from ${focus?.get_wm_class() ?? 'nobody'}`);
            Main.activateWindow(window);
            return GLib.SOURCE_REMOVE;
        });
        this._idles.add(id);
    }
}

// a device without Waydroid (the tablet: device.js): nothing to follow,
// the same answers as a tracker that never saw an Android window
class NoTracker extends Signals.EventEmitter {
    screenFor() {
        return null;
    }

    arrivedSince() {
        return false;
    }

    switching() {
        return false;
    }

    launched() {
    }

    destroy() {
    }
}

let tracker = null;
let users = 0;

export function acquire() {
    if (!tracker)
        tracker = has('android') ? new Tracker() : new NoTracker();
    users++;
    return tracker;
}

export function release() {
    if (users === 0)
        return;
    users--;
    if (users === 0) {
        tracker.destroy();
        tracker = null;
    }
}

// the focus is an Android window's, or one is about to come back
// (keyboard.js, bottomBar.js), with no Shell field or menu in front
export function androidInFront() {
    if (Main.sessionMode.isLocked || Main.sessionMode.isGreeter || Main.overview.visible ||
        Main.modalCount > 0)
        return false;
    const focus = global.display.focus_window;
    if (focus)
        return isAndroid(focus) || isAndroid(focus.get_transient_for());
    return !!tracker?.switching();
}
