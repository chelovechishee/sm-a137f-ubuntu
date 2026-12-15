// SPDX-License-Identifier: GPL-2.0-or-later
// One-finger gestures for a phone without buttons under the screen
// (distances in millimetres of the panel, so that a turned screen keeps the
// same travel under the thumb):
// - a swipe up from the bottom edge goes home: from an app to the
//   overview, from the overview to the app grid, from the app grid back
//   to the app. In the overview a swipe down anywhere on its background
//   (not on a window, a screen's thumbnail, the dash or the search entry,
//   and not while searching) steps back one step the same way: from the
//   app grid to the windows, from the windows to the app. It may start on
//   an app's icon in the grid (the icons are most of it): a tap still
//   opens the app, and an icon is dragged only after a long press (tested:
//   a swipe down on an icon starts no drag). The
//   swipe is GNOME's own three-finger swipe of the
//   overview, done with one finger from the edge: the overview, then the
//   app grid, follow the finger (the overview's swipe tracker machinery:
//   Overview._gestureBegin/_gestureUpdate/_gestureEnd), a swipe let go
//   past half way (or flicked) settles with an ease-out, one let go
//   earlier springs back. A long swipe goes on to the app grid. It starts
//   on the handle's zone only, the middle of the bottom bar (1.3 times the
//   handle's width); the bar's sides are the camera and the keyboard
//   buttons (bottomBar.js). GNOME's own bottom swipe (the keyboard) is
//   off in the session (the login and lock screens keep it): the keyboard
//   is the bar's button now (new7's short swipe gave it only when let go
//   slowly: a natural short swipe is a flick, which is home);
// - a swipe sideways along the bottom edge goes to the neighbouring screen
//   (with one app per screen, the neighbouring app), GNOME's own workspace
//   slide following the finger: one screen per swipe, a rubber band at
//   the first and the last; the handle shifts with the finger. The first
//   few times a second app is open the handle nudges sideways, a hint;
// - a handle at the bottom, a third of the screen wide, shows that the
//   edge does something: it brightens and stretches the moment a finger
//   touches the edge, and fades as the overview comes up; a tap on it
//   does what the swipe does. The edge's strip (the handle's height) is
//   kept free of windows (a strut; bottomBar.js gives it the colour of
//   what is above it): the bottom bars of the apps (Calls' tabs,
//   Calendar's tool bar) end above it, and a touch on them never lands on
//   the handle (the designer's safe area; it follows the screen's turn).
//   The on-screen keyboard ends at the strip's top (keyboard.js), so the
//   bar stays under it and works as usual;
// - a touch or a swipe down on the top bar opens the notifications and
//   the calendar on its left half, the quick settings on its right half
//   (the bar's buttons open on a touch, and they take the touches there:
//   an edge swipe never starts; the bar's empty parts now do the same);
// - in the overview one finger moves between the workspaces (GNOME: three
//   fingers); a touch that starts on a window keeps dragging the window;
// - in the first sessions a hint tells about the swipes.
//
// The tablet (device.js; tablet council 1, #6): a 32-point strip (6 mm);
// the swipe home starts anywhere along the bottom edge between the bar's
// two buttons (the camera at the left end, the keyboard at the right, 12
// mm each), and goes home at 25 mm (or a flick), to the app grid from 50
// mm; a tap goes home on the handle only. The swipe sideways along the
// edge is the phone's: GNOME's slide to the neighbouring screen (workspace)
// following the finger, with the rubber band at the ends; a tablet's screen
// may hold several windows (apps.js), new ones open on the screen shown
// (the owner, 12-14: several screens, as on the phone).
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as OverviewControls from 'resource:///org/gnome/shell/ui/overviewControls.js';
import * as SwipeTracker from 'resource:///org/gnome/shell/ui/swipeTracker.js';

import * as Frames from './frames.js';
import {mm} from './unfold.js';
import {TABLET, pick} from './device.js';
import {tick} from './haptics.js';
import {_} from './i18n.js';

// the touch zone of the handle and the edge, the bottom bar's strip: 4.5
// mm, 36 points (new13, the person's choice after review 2; was 3 mm: the
// bar's side buttons were 3 mm tall); exact, as the keyboard's seam and
// the overview's padding count from it
const HANDLE_HEIGHT = pick(36, 32);
export const BAR_HEIGHT = HANDLE_HEIGHT;
export const MARK_WIDTH = 120;  // the handle's width (stylesheet.css)
const CENTRE_SHARE = 1.3;     // the handle's zone: this times its width
// the finger's way from the app to the overview (and as much again to the
// app grid): 61 mm, 0.4 of the portrait height (GNOME's three fingers
// take the whole height, too long a way for a thumb); at most 0.7 of a
// turned screen's height
const HOME_MM = pick(61, 50);
const HOME_MAX_SHARE = 0.7;
const HOME_START_MM = 1.5;    // the swipe up starts after this much,
const APP_START_MM = 2;       // the sideways one after this much: a
                              // diagonal start goes home
const APP_STEP_MM = 41;       // the way to the neighbouring screen
const RUBBER_MM = 4;          // past the first or the last screen
// the tablet: the bar's buttons at its ends, their marks' centres MARK_MM
// in from the side edges (the owner, 12-14: 6 mm sat too close to the
// edge), each button from the edge to 6 mm past its mark
export const MARK_MM = 10;
const SIDE_MM = MARK_MM + 6;
const HANDLE_SHIFT_MM = 6;    // the handle follows a quarter of the finger
const PRESS_MS = 80;          // the handle's reaction to a touch
const RELEASE_MS = 200;
const PRESS_SCALE = [1.25, 1.6];
const NUDGE_MS = 400;
const NUDGES = 3;
const NUDGE_STATE = 'a13-phone-nudges';
// the hint (design review 2 #12): one short sentence per session, in the
// first 4 sessions, each pointing with an arrow at what it is about
const HINT_SHOWN_S = 6;
const HINT_STATE = 'a13-phone-hint3-sessions';
const HINT_GAP = 12;             // bubble to its target, points

// [text, what the arrow points at] (the tablet: the swipe up starts
// anywhere along the edge, and a screen may hold several apps)
export const HINTS = [
    [pick(_('Swipe up from the handle: the windows, once more: all apps.'),
        _('Swipe up from the bottom edge: the windows, once more: all apps.')), 'handle'],
    [pick(_('Swipe sideways along the bottom edge: the next app.'),
        _('Swipe sideways along the bottom edge: the next desktop.')), 'handle'],
    [_('The button at the bottom right: the keyboard.'), 'keys'],
    [_('Pull the top bar down: notifications on the left, settings on the right.'), 'top'],
];

function inSession() {
    return !Main.sessionMode.isLocked && !Main.sessionMode.isGreeter &&
        Main.sessionMode.hasOverview;
}

// the middle of the monitor's work area, across: in landscape the
// notch strip (landscape.js) takes one side, and the handle sits under
// the middle of the windows, not of the glass (D5#13: 46 px apart)
function workMiddle(monitor) {
    const index = Main.layoutManager.monitors.indexOf(monitor);
    const area = index >= 0 ? Main.layoutManager.getWorkAreaForMonitor(index) : null;
    if (!area || area.width <= 0 || area.x < monitor.x ||
        area.x + area.width > monitor.x + monitor.width)
        return monitor.x + monitor.width / 2;
    return area.x + area.width / 2;
}

// the bottom bar's three zones on the screen (x from, x to): the
// camera's, the handle's, the keyboard's (left to right); the handle's
// round the work area's middle
export function barZones(monitor) {
    const centre = Math.round(MARK_WIDTH * CENTRE_SHARE);
    const left = Math.round(workMiddle(monitor) - centre / 2);
    // (the tablet: the buttons at the ends, the handle's tap zone in the
    // middle, the edge between them the swipe's: homeZone())
    if (TABLET) {
        const side = mm(SIDE_MM);
        const end = monitor.x + monitor.width;
        return [[monitor.x, monitor.x + side], [left, left + centre], [end - side, end]];
    }
    return [[monitor.x, left], [left, left + centre], [left + centre, monitor.x + monitor.width]];
}

// the touch is in the bottom edge's zone (`centre`: the handle's part)
function inBottomZone(x, y, centre = false) {
    const monitor = Main.layoutManager.bottomMonitor;
    if (!monitor || y < monitor.y + monitor.height - HANDLE_HEIGHT)
        return false;
    const [from, to] = centre ? homeZone(monitor) : [monitor.x, monitor.x + monitor.width];
    return x >= from && x < to;
}

// where the swipe home starts: the handle's zone (the phone), the edge
// between the bar's buttons (the tablet)
function homeZone(monitor) {
    const [left, centre, right] = barZones(monitor);
    return TABLET ? [left[1], right[0]] : centre;
}

// the bar's side buttons (bottomBar.js) are no overview background
function onBarButton(actor) {
    return actor.name === 'a13BarCamera' || actor.name === 'a13BarKeys';
}

// the overview's background: a swipe down there steps back
function onOverviewBackground(x, y) {
    if (Main.overview._overview?.controls?._searchController?.searchActive)
        return false;
    const dash = Main.overview.dash;
    let actor = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
    for (; actor; actor = actor.get_parent()) {
        if (actor.constructor.name === 'WindowPreview' ||
            actor.has_style_class_name?.('workspace-thumbnail') ||
            actor === dash || actor instanceof St.Entry || onBarButton(actor))
            return false;
    }
    return true;
}

// the screens with an app on them
function screensWithApps() {
    const wm = global.workspace_manager;
    let n = 0;
    for (let i = 0; i < wm.n_workspaces; i++) {
        if (wm.get_workspace_by_index(i).list_windows().some(w =>
            w.get_window_type() === 0 && !w.get_transient_for() && !w.skip_taskbar))
            n++;
    }
    return n;
}

function isOnWindowPreview(x, y) {
    let actor = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
    for (; actor; actor = actor.get_parent()) {
        if (actor.constructor.name === 'WindowPreview' ||
            actor.has_style_class_name?.('workspace-thumbnail'))
            return true;
    }
    return false;
}

// as wide as its box lets it be, and no wider than nothing at need
const PanelFiller = GObject.registerClass(
class PanelFiller extends St.Widget {
    _init() {
        super._init({reactive: true, x_expand: true, y_expand: true});
    }

    vfunc_get_preferred_width(_forHeight) {
        return [0, 10000];
    }
});

export class Gestures {
    constructor() {
        this._homeSwipe();
        this._appSwipe();

        // the top bar's empty parts: the left half up to the notch, the
        // right half from it (the buttons in it open on a touch already)
        this._fillers = [
            [new PanelFiller(), 'dateMenu', Main.panel._leftBox],
            [new PanelFiller(), 'quickSettings', Main.panel._rightBox],
        ];
        for (const [filler, role] of this._fillers) {
            const press = new Clutter.ClickGesture();
            press.set_recognize_on_press(true);
            press.connect('recognize', () => this._openMenu(role));
            filler.add_action(press);
        }

        this._handle = new St.Widget({
            name: 'a13HomeHandle',
            reactive: true,
            layout_manager: new Clutter.BinLayout(),
        });
        this._bar = new St.Widget({
            style_class: 'a13-home-handle',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        this._handle.add_child(this._bar);
        const tap = new Clutter.ClickGesture();
        tap.connect('recognize', () => this._home());
        this._handle.add_action(tap);
        // the strip under the windows: below the handle and the popups
        this._safeArea = new St.Widget({
            name: 'a13SafeArea',
            style_class: 'a13-safe-area',
        });
        Main.layoutManager.addChrome(this._safeArea, {
            affectsStruts: true,
            trackFullscreen: true,
        });
        Main.layoutManager.addTopChrome(this._handle, {
            affectsStruts: false,
            trackFullscreen: true,
        });

        // (at the Shell's exit the stage destroys them before the display's
        // last work-area change: no placing after that)
        for (const actor of [this._handle, this._safeArea])
            actor.connect('destroy', () => (this._chromeGone = true));
        Main.layoutManager.connectObject('monitors-changed', () => this._placeHandle(), this);
        // (the work area changes after a turn: the notch strip)
        global.display.connectObject('workareas-changed', () => this._placeHandle(), this);
        Main.sessionMode.connectObject('updated', () => this._sync(), this);
        Main.overview.connectObject(
            'showing', () => {
                this._syncWorkspaceSwipe();
                this._syncSafeArea();
            },
            'hidden', () => {
                this._syncWorkspaceSwipe();
                this._syncSafeArea();
            }, this);
        this._placeHandle();
        this._sync();
        this._maybeHint();
        this._nudgeWhenSecondApp();
    }

    // for assistant.js: its hold on the handle
    get handle() {
        return this._handle;
    }

    get bar() {
        return this._bar;
    }

    // for bottomBar.js: the strip under the windows; its look is the bar's
    // job from then on
    get safeArea() {
        return this._safeArea;
    }

    set stripLook(fn) {
        this._stripLook = fn;
        this._syncSafeArea();
    }

    destroy() {
        Main.layoutManager.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        Main.overview.disconnectObject(this);
        this._tracker.destroy();
        this._tracker = null;
        this._appTracker.destroy();
        this._appTracker = null;
        global.display.disconnectObject(this);
        if (this._settleId)
            GLib.source_remove(this._settleId);
        this._settleId = 0;
        if (this._nudgeId)
            GLib.source_remove(this._nudgeId);
        this._nudgeId = 0;
        for (const [filler] of this._fillers)
            filler.destroy();
        this._gnomeBottomSwipe(true);
        this._workspaceSwipe(false);
        this._hint?.destroy();
        this._hint = null;
        if (this._hintId)
            GLib.source_remove(this._hintId);
        this._hintId = 0;
        Main.layoutManager.removeChrome(this._handle);
        this._handle.destroy();
        Main.layoutManager.removeChrome(this._safeArea);
        this._safeArea.destroy();
    }

    _sync() {
        // in the session this module's bottom swipe does GNOME's job too
        this._gnomeBottomSwipe(!inSession());
        this._placeFillers();
        this._syncHandle();
        this._syncSafeArea();
        this._syncWorkspaceSwipe();
    }

    // after the panel (and extension.js) put the boxes' buttons back: the
    // left filler last, the right one first
    _placeFillers() {
        for (const [filler, , box] of this._fillers) {
            if (!inSession()) {
                filler.get_parent()?.remove_child(filler);
                continue;
            }
            if (filler.get_parent() !== box)
                box.add_child(filler);
            if (box === Main.panel._leftBox)
                box.set_child_above_sibling(filler, null);
            else
                box.set_child_below_sibling(filler, null);
        }
    }

    _gnomeBottomSwipe(on) {
        const gesture = Main.keyboard._bottomDragGesture;
        if (!gesture)
            return;
        const added = global.stage.get_actions().includes(gesture);
        if (on && !added)
            global.stage.add_action(gesture);
        else if (!on && added)
            global.stage.remove_action(gesture);
    }

    _placeHandle() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor || this._chromeGone)
            return;
        const [, [from, to]] = barZones(monitor);
        this._handle.set_size(to - from, HANDLE_HEIGHT);
        this._handle.set_position(from, monitor.y + monitor.height - HANDLE_HEIGHT);
        this._safeArea.set_size(monitor.width, HANDLE_HEIGHT);
        this._safeArea.set_position(monitor.x, monitor.y + monitor.height - HANDLE_HEIGHT);
    }

    // the strip stays (a strut that came and went would resize every
    // window); it is painted only under the windows of the session: the
    // overview, the lock and login screens show their background there
    _syncSafeArea() {
        if (this._stripLook) {
            this._stripLook();
            return;
        }
        this._safeArea.opacity = inSession() && !Main.overview.visible ? 255 : 0;
    }

    // (shown under the keyboard as well: it ends above the bar)
    _syncHandle() {
        this._handle.visible = inSession();
    }

    // one finger only while the workspaces show: the app grid pages with a
    // swipe tracker of its own
    _syncWorkspaceSwipe() {
        this._workspaceSwipe(inSession());
    }

    _workspaceSwipe(one) {
        const gesture = Main.overview._overview?.controls?._workspacesDisplay?._swipeTracker?._panGesture;
        if (!gesture)
            return;
        if (one && !this._panGesture) {
            this._panGesture = gesture;
            this._panLimits = [gesture.min_n_points, gesture.max_n_points];
            gesture.min_n_points = 1;
            gesture.max_n_points = 0;
            // a window dragged by one finger stays a drag
            this._panId = gesture.connect('should-handle-sequence', (g, event) => {
                if (g.get_n_points() > 0)
                    return true;
                const [x, y] = event.get_coords();
                return !isOnWindowPreview(x, y);
            });
        } else if (!one && this._panGesture) {
            [gesture.min_n_points, gesture.max_n_points] = this._panLimits;
            gesture.disconnect(this._panId);
            this._panGesture = null;
        }
    }

    // GNOME's swipe tracker (one finger, from the bottom edge only) driving
    // the overview's own gesture handlers
    _homeSwipe() {
        const modes = Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW;
        this._tracker = new SwipeTracker.SwipeTracker(global.stage,
            Clutter.Orientation.VERTICAL, modes, {
                allowDrag: true,
                allowScroll: false,
                name: 'a13-phone home swipe',
                phase: Clutter.EventPhase.CAPTURE,
            });
        this._tracker.allowLongSwipes = true;
        // touchpads have GNOME's own three-finger swipe already
        this._tracker._touchpadGesture?.destroy();
        this._tracker._touchpadGesture = null;
        const pan = this._tracker._panGesture;
        pan.max_n_points = 1;
        pan.set_begin_threshold(mm(HOME_START_MM));
        // a touch that starts at the bottom edge, or in the overview on its
        // background (that one only steps back, down)
        pan.connect('should-handle-sequence', (gesture, event) => {
            if (gesture.get_n_points() > 0 || !inSession() ||
                (Main.actionMode & modes) === 0)
                return false;
            const [x, y] = event.get_coords();
            this._edgeStart = inBottomZone(x, y, true);
            return this._edgeStart || (Main.overview.visible && onOverviewBackground(x, y));
        });
        // the handle answers the touch at once, before any move
        pan.connect('notify::state', () => {
            const state = pan.state;
            if (state === Clutter.GestureState.POSSIBLE)
                this._pressHandle(true);
            else if (state !== Clutter.GestureState.RECOGNIZING)
                this._pressHandle(false);
        });
        this._tracker.connect('begin', (tracker, monitor) => this._swipeBegin(tracker, monitor));
        this._tracker.connect('update', (tracker, progress) => {
            if (!this._swiping)
                return;
            if (this._downOnly)
                progress = Math.min(progress, this._startProgress);
            Main.overview._gestureUpdate(tracker, progress);
            this._lastProgress = progress;
            this._handle.opacity = 255 * Math.clamp(1 - progress, 0, 1);
            // a tick when a release here would land on another state than
            // the start's (the nearest snap point), once per new target
            const target = Math.round(progress);
            if (target !== this._snapTarget && target !== Math.round(this._startProgress))
                tick('confirm');
            this._snapTarget = target;
        });
        this._tracker.connect('end', (tracker, duration, endProgress) => {
            if (!this._swiping)
                return;
            this._swiping = false;
            if (this._downOnly)
                endProgress = Math.min(endProgress, this._startProgress);
            // the tablet: let go past a whole way (50 mm) from the app,
            // the app grid
            else if (TABLET && this._startProgress < 0.5 && this._lastProgress >= 1 &&
                     endProgress >= 1)
                endProgress = OverviewControls.ControlsState.APP_GRID;
            Main.overview._gestureEnd(tracker, duration, endProgress);
            this._settleLater(endProgress === 0 ? 'HIDING' : 'SHOWING');
            Frames.end(this._frameLabel);
            this._handle.ease({
                opacity: 255,
                duration,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        });
    }

    // GNOME ends the overview's gesture with an ease of its state whose
    // onComplete (not onStopped) finishes the opening or the closing. Any
    // other ease of the state before it ends (the handle's tap: the dash's
    // apps button, GNOME's own) stops it, and the overview stayed
    // "showing" for good: its cover pane over the app grid took every tap
    // (a folder did not open), and the next home swipe threw "Invalid
    // overview shown transition from SHOWING to SHOWING". Here the
    // opening (or closing) is finished when the ease stops short, unless
    // a new swipe has taken the state over (its own end finishes it).
    _settleLater(expected) {
        const adjustment = Main.overview._overview?.controls?._stateAdjustment;
        const transition = adjustment?.get_transition('value');
        if (!transition)
            return;
        transition.connect('stopped', (t, finished) => {
            if (finished || this._settleId)
                return;
            this._settleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._settleId = 0;
                const overview = Main.overview;
                if (adjustment.gestureInProgress || !overview.animationInProgress ||
                    overview._shownState !== expected)
                    return GLib.SOURCE_REMOVE;
                console.log(`a13-phone: overview: ${expected.toLowerCase()} finished after a stopped ease`);
                if (expected === 'SHOWING')
                    overview._showDone();
                else
                    overview._hideDone();
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    _swipeBegin(tracker, _monitor) {
        this._swiping = false;
        this._hideHint();
        // a hide asked while the overview was still opening (it hides at
        // the end of the opening): no new swipe of it meanwhile (GNOME's
        // gesture would throw); an opening that can no longer end (its ease
        // gone) is ended here, which starts the hide
        if (!Main.overview._shown && Main.overview._shownState === 'SHOWING') {
            const adjustment = Main.overview._overview?.controls?._stateAdjustment;
            if (Main.overview.animationInProgress && !adjustment?.get_transition('value')) {
                console.log('a13-phone: overview: showing finished on a swipe');
                Main.overview._showDone();
            }
            return;
        }
        this._downOnly = !this._edgeStart;
        if (this._downOnly && !Main.overview.visible)
            return;
        // from the app grid, at the edge: back to the app, at once
        const state = Main.overview._overview?.controls?._stateAdjustment?.value ?? 0;
        if (this._edgeStart && Main.overview.visible &&
            state > OverviewControls.ControlsState.WINDOW_PICKER + 0.5) {
            Frames.discard('handle press');
            Frames.pulse('overview close (gesture)');
            Main.overview.hide();
            return;
        }
        // the overview's state stays where the overview was last (the
        // startup leaves it at the window picker): from the app, it is 0
        const adjustment = Main.overview._overview?.controls?._stateAdjustment;
        if (!Main.overview.visible && adjustment && !adjustment.get_transition('value'))
            adjustment.value = OverviewControls.ControlsState.HIDDEN;
        // a long swipe goes on to the app grid; the step back is one step
        tracker.allowLongSwipes = !this._downOnly;
        if (!Main.overview.visible)
            this._frameLabel = 'overview open (gesture)';
        else if (this._downOnly)
            this._frameLabel = 'overview back (gesture)';
        else
            this._frameLabel = 'app grid open (gesture)';
        Frames.discard('handle press');
        Frames.begin(this._frameLabel);
        Main.overview._gestureBegin(tracker);
        this._startProgress = adjustment?.value ?? 0;
        this._lastProgress = this._startProgress;
        this._snapTarget = Math.round(this._startProgress);
        // GNOME's whole height is too long a way for one thumb
        tracker.distance = Math.min(mm(HOME_MM), global.screen_height * HOME_MAX_SHARE);
        this._swiping = true;
    }

    // GNOME's workspace slide (WorkspaceAnimation's own gesture handlers)
    // driven by one finger along the bottom edge
    _appSwipe() {
        this._appTracker = new SwipeTracker.SwipeTracker(global.stage,
            Clutter.Orientation.HORIZONTAL, Shell.ActionMode.NORMAL, {
                allowDrag: true,
                allowScroll: false,
                name: 'a13-phone app swipe',
                phase: Clutter.EventPhase.CAPTURE,
            });
        this._appTracker.allowLongSwipes = false;
        this._appTracker._touchpadGesture?.destroy();
        this._appTracker._touchpadGesture = null;
        const pan = this._appTracker._panGesture;
        pan.max_n_points = 1;
        pan.set_begin_threshold(mm(APP_START_MM));
        pan.connect('should-handle-sequence', (gesture, event) => {
            if (gesture.get_n_points() > 0 || !inSession() ||
                Main.overview.visible || Main.actionMode !== Shell.ActionMode.NORMAL)
                return false;
            const [x, y] = event.get_coords();
            return inBottomZone(x, y);
        });
        const animation = () => Main.wm._workspaceAnimation;
        this._appTracker.connect('begin', (tracker, monitor) => {
            this._hideHint();
            this._app = {startX: pan.get_centroid_abs().x, edgeX: null};
            // the keyboard was for the app being left
            if (Main.keyboard.visible)
                Main.keyboard._keyboard?.close(true);
            Frames.begin('app switch swipe');
            animation()._switchWorkspaceBegin(tracker, monitor);
            tracker.distance = mm(APP_STEP_MM);
        });
        this._appTracker.connect('update', (tracker, progress) => {
            if (!this._app)
                return;
            const x = pan.get_centroid_abs().x;
            this._handle.translation_x = Math.clamp((x - this._app.startX) / 4,
                -mm(HANDLE_SHIFT_MM), mm(HANDLE_SHIFT_MM));
            animation()._switchWorkspaceUpdate(tracker, this._rubberBand(progress, x));
        });
        this._appTracker.connect('end', (tracker, duration, endProgress) => {
            if (!this._app)
                return;
            this._app = null;
            animation()._switchWorkspaceEnd(tracker, duration, endProgress);
            Frames.end('app switch swipe');
            this._handle.ease({
                translation_x: 0,
                duration: RELEASE_MS,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            });
        });
    }

    // past the first or the last screen the slide goes on a third of the
    // finger's way, at most RUBBER_MM (GNOME stops dead there)
    _rubberBand(progress, x) {
        const group = Main.wm._workspaceAnimation._switchData?.baseMonitorGroup;
        const points = group?.getSnapPoints?.() ?? [];
        if (!group || points.length === 0)
            return progress;
        const first = Math.min(...points);
        const last = Math.max(...points);
        const atFirst = progress <= first + 1e-3;
        const atLast = progress >= last - 1e-3;
        if (!atFirst && !atLast) {
            this._app.edgeX = null;
            return progress;
        }
        this._app.edgeX ??= x;
        // left to right, a finger moving left goes on to the next screen
        let overshoot = -(x - this._app.edgeX) / 3;
        if (Clutter.get_default_text_direction() === Clutter.TextDirection.RTL)
            overshoot = -overshoot;
        // only beyond the end it is at (progress grows towards the last)
        if (!(atFirst && overshoot < 0) && !(atLast && overshoot > 0))
            return progress;
        overshoot = Math.clamp(overshoot, -mm(RUBBER_MM), mm(RUBBER_MM));
        return progress + overshoot / group.baseDistance;
    }

    // the first NUDGES times a second app is open, the handle slides
    // sideways and back: the swipe along it goes there
    _nudgeWhenSecondApp() {
        let before = screensWithApps();
        global.display.connectObject('window-created', () => {
            if (this._nudgeId)
                return;
            // once the new window has found its screen
            this._nudgeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
                this._nudgeId = 0;
                const now = screensWithApps();
                const second = before < 2 && now >= 2;
                before = now;
                if (second && inSession())
                    this._nudge();
                return GLib.SOURCE_REMOVE;
            });
        }, this);
        global.workspace_manager.connectObject('workspace-removed',
            () => (before = screensWithApps()), this);
    }

    _nudge() {
        const state = global.get_persistent_state('i', NUDGE_STATE);
        const shown = state ? state.deepUnpack() : 0;
        if (shown >= NUDGES || !this._handle.visible)
            return;
        global.set_persistent_state(NUDGE_STATE, new GLib.Variant('i', shown + 1));
        this._handle.ease({
            translation_x: -mm(HANDLE_SHIFT_MM),
            duration: NUDGE_MS / 2,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => this._handle.ease({
                translation_x: 0,
                duration: NUDGE_MS / 2,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            }),
        });
    }

    _pressHandle(pressed) {
        if (pressed === !!this._pressed)
            return;
        this._pressed = pressed;
        // (the frame meter: a press of the handle that is no home swipe)
        if (pressed && this._edgeStart)
            Frames.begin('handle press');
        else if (!pressed)
            Frames.end('handle press');
        const [x, y] = pressed ? PRESS_SCALE : [1, 1];
        this._bar.ease({
            scale_x: x,
            scale_y: y,
            duration: pressed ? PRESS_MS : RELEASE_MS,
            mode: pressed ? Clutter.AnimationMode.EASE_OUT_QUAD : Clutter.AnimationMode.EASE_OUT_BACK,
        });
        if (pressed)
            this._bar.add_style_pseudo_class('active');
        else
            this._bar.remove_style_pseudo_class('active');
    }

    // the handle's tap: a step home at once
    _home() {
        this._hideHint();
        if (!Main.overview.visible) {
            Main.overview.show();
            return;
        }
        // the dash's apps button switches the shown overview to the grid
        const state = Main.overview._overview?.controls?._stateAdjustment?.value ?? 0;
        const apps = Main.overview.dash?.showAppsButton;
        // (the overview's own signals mark its opening and closing by a tap)
        if (state < OverviewControls.ControlsState.APP_GRID - 0.5 && apps) {
            Frames.pulse('app grid open (tap)', 250);
            apps.checked = true;
        } else {
            Main.overview.hide();
        }
    }

    _openMenu(role) {
        const button = Main.panel.statusArea[role];
        this._hideHint();
        if (button?.menu && !button.menu.isOpen)
            button.menu.open(BoxPointer.PopupAnimation.FULL);
    }

    // the hint, in the first sessions after the extension came
    _maybeHint() {
        if (!inSession())
            return;
        const state = global.get_persistent_state('i', HINT_STATE);
        const shown = state ? state.deepUnpack() : 0;
        if (shown >= HINTS.length)
            return;
        global.set_persistent_state(HINT_STATE, new GLib.Variant('i', shown + 1));
        const show = () => {
            if (!inSession() || Main.overview.visible)
                return;
            this._showHint(...HINTS[shown]);
        };
        if (Main.layoutManager._startingUp)
            Main.layoutManager.connectObject('startup-complete', show, this);
        else
            show();
    }

    _hintTarget(what, monitor) {
        if (what === 'top')
            return monitor.x + monitor.width / 2;
        const actor = what === 'keys'
            ? Main.layoutManager.uiGroup.get_children().find(a => a.name === 'a13BarKeys')?.mark
            : this.handle;
        if (actor?.mapped) {
            const [x] = actor.get_transformed_position();
            return x + actor.width / 2;
        }
        return what === 'keys' ? monitor.x + monitor.width * 0.8 : monitor.x + monitor.width / 2;
    }

    _showHint(text, what) {
        this._hideHint();
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        const hint = new St.Widget({reactive: true});
        const arrow = new St.Widget({style_class: 'a13-hint-arrow', rotation_angle_z: 45});
        const bubble = new St.Label({style_class: 'a13-hint', text});
        bubble.clutter_text.line_wrap = true;
        hint.add_child(arrow);
        hint.add_child(bubble);
        const tap = new Clutter.ClickGesture();
        tap.connect('recognize', () => this._hideHint());
        hint.add_action(tap);
        this._hint = hint;
        Main.layoutManager.addTopChrome(hint, {affectsStruts: false});

        const width = Math.min(monitor.width - 32, 480);
        bubble.width = width;
        const height = bubble.get_preferred_height(width)[1];
        const [, side] = arrow.get_preferred_width(-1);
        const half = Math.ceil(side * Math.SQRT2 / 2);
        const x = Math.round(monitor.x + (monitor.width - width) / 2);
        const up = what === 'top';
        const y = up
            ? monitor.y + Main.panel.height + HINT_GAP
            : monitor.y + monitor.height - HANDLE_HEIGHT - HINT_GAP - height;
        hint.set_position(x, y - half);
        hint.set_size(width, height + 2 * half);
        bubble.set_position(0, half);
        const target = Math.min(Math.max(this._hintTarget(what, monitor) - x, 28), width - 28);
        arrow.set_size(side, side);
        arrow.set_pivot_point(0.5, 0.5);
        arrow.set_position(Math.round(target - side / 2),
            Math.round((up ? half : half + height) - side / 2));

        // never over the lock screen or the overview
        Main.sessionMode.connectObject('updated', () => {
            if (!inSession())
                this._hideHint();
        }, hint);
        Main.overview.connectObject('showing', () => this._hideHint(), hint);
        this._hintId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, HINT_SHOWN_S, () => {
            this._hintId = 0;
            this._hideHint();
            return GLib.SOURCE_REMOVE;
        });
    }

    _hideHint() {
        if (this._hintId)
            GLib.source_remove(this._hintId);
        this._hintId = 0;
        if (!this._hint)
            return;
        Main.layoutManager.removeChrome(this._hint);
        this._hint.destroy();
        this._hint = null;
    }
}
