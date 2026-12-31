// SPDX-License-Identifier: GPL-2.0-or-later
// Popups that unfold out of the place that opened them, on a soft spring,
// and fold back the same way:
// - the menus with a pointer (the date menu, the quick settings, the app
//   and background menus): a soft bubble that swells out of the touch on
//   the top bar (or out of its source), evenly on both axes, a little past
//   its size and back (one small, damped rebound), with a faint wobble of
//   its width behind its height, and shrinks back the same way;
// - the submenus of the quick settings (the power-off menu, Wi-Fi,
//   Bluetooth...): they open downwards on the same spring;
// - the app folders: they still grow out of their icon, on the spring,
//   and wait ready (parked) while the overview stays (FolderParking);
// - the dialogs (powering off, logging out...): they swell from 92 %.
// Every animation starts from where the last one left the popup, so a
// close in the middle of an opening folds back from there. The spring is
// stepped frame by frame and no step is longer than MAX_STEP_MS: a slow
// frame (the first one paints the whole menu) no longer eats the
// animation, it only holds it up. The menus' contents are kept as an image
// while they move (offscreen): GNOME painted the whole menu again for
// every frame of its animation, on the phone longer than a frame. Once a
// menu is open and still, the image is dropped again: kept, every change
// inside the menu (a scrolled list, a toggle, a slider) painted the whole
// menu into it again, where the screen otherwise paints only what
// changed.
//
// The top bar's menus are no longer hidden when they close: they are
// "parked", still shown in a layer of their own that then paints nothing
// and takes no touch. A hidden menu had to be shown again for every
// opening, and Clutter takes every actor shown again for changed: the
// first frame of every opening painted the whole menu, the images of its
// parts included (on the phone 155-280 ms; the frames after it 6-9 ms).
// Parked, the menu keeps its image and the images of its parts, and an
// opening paints only that image. What changed in a parked menu (a new
// notification, the battery's level) is painted into its image at an
// idle moment, through a clone of one pixel; the first such painting
// after the start or after a change of style warms the menu. What GNOME
// does when a menu is shown (the notifications' times, marking them
// seen, the power-off item's check) is done when a parked menu opens.
// The date menu cannot be opened on the lock screen: GNOME's changes to
// it there (a calendar without events, built anew on locking and again
// on unlocking; the notifications and world clocks hidden and shown
// again) are left out, so an unlocked phone does not paint it anew.
//
// And the parts of the top bar's menus (the calendar, each
// notification, the quick settings' rows...) are each kept as an image of
// their own while they do not change (Clutter's "on idle" redirect): a
// change in one part (a list scrolled, a toggle) no longer paints all the
// others again (headless: a scrolled list's frame 1.8 -> 0.5 ms, the
// calendar not painted at all). With animations off (Settings,
// Accessibility) everything opens at once.
//
// The top bar's menus also open without restyling all of their contents:
// GNOME's menu got the :focus pseudo class when it took the keyboard focus
// on opening (and lost it on closing), and :last-child when it was raised
// over its siblings, a frame later: each change restyled every widget of
// the menu (some 200 in the date menu: CSS matching, then a new layout and
// paint), four times per opening and closing. Now the menu sits alone in
// a plain layer of its own (no siblings, no :last-child) and St's focus
// handling of the menu's top actor is skipped (it only set the pseudo
// class; no style uses it).
//
// The top bar's menus also follow the finger (the ergonomist's G-T): a
// touch shows a faint bubble at once and nothing more; a tap (lifted
// without a move) opens the menu with the spring. When the finger moves
// down, the bubble's lower edge goes with it 1:1 (the menu's own height
// is the way to full size), and past full size with a rubber band's
// resistance; let go past 35 % or flicked down it opens (from the
// finger's speed, so a flick overshoots a little more), else it shrinks
// back. On an open menu a swipe up that starts on its background (not in
// the list of notifications, not on a slider) shrinks it the same way,
// the lower edge under the finger; past 35 % up or flicked up it folds.
//
// Spring: an ideal damped spring, x'' = -w^2 (x - target) - 2 z w x'. To
// open w = 19/s, z = 0.66: 90 % after about 115 ms, 6 % overshoot of the
// way (3 % of the size), one rebound of 0.2 %, still after about 330 ms;
// to close w = 26/s, z = 0.9: gone after about 180 ms. The width's wobble
// is a second, looser spring (w 34/s, z 0.35) that chases the first one,
// at most 1.2 % off it.
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Calendar from 'resource:///org/gnome/shell/ui/calendar.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import {PT_PER_MM} from './device.js';
import * as Frames from './frames.js';
import * as Timings from './timings.js';
import {tick} from './haptics.js';
import {whenRevoked} from './touchGrabs.js';

// real millimetres of the glass in points: the device's own (device.js;
// the phone's panel: 1080x2408 pixels on 68.6x152.9 mm, at scale 2)
export {PT_PER_MM};
export const mm = n => Math.round(n * PT_PER_MM);

export const OPEN = {omega: 19, zeta: 0.66};
export const CLOSE = {omega: 26, zeta: 0.9};
const SUBMENU = {omega: 26, zeta: 1};
// the other popups keep the earlier, firmer spring
const FIRM = {omega: 22, zeta: 0.78};
const WOBBLE = {omega: 34, zeta: 0.35};
const WOBBLE_MAX = 0.012;
const MAX_STEP_MS = 50;
const SUBSTEP_S = 0.002;
const CLOSE_SPEED = -3;          // a close starts at least this fast (per second)

// a menu at the start of its swelling: this share of its size, and
// opaque from FADE_SHARE of the way on
const BUBBLE_START = 0.55;
const FADE_SHARE = 0.3;
const START = 0.02;              // not quite 0: the first frame paints it
const UNMUTE = 0.9;              // the menu takes touches from here on

// the top bar's pull-down
const PULL_MM = 25;              // the way to full size, at least
const PEEK = 0.07;               // the bubble a touch shows at once
const PULL_START_MM = 2;
const PULL_OPEN = 0.35;
const CLOSE_LIFT = 0.35;         // a swipe up folds back past this share
const FLICK = 0.3;               // pt/ms, GNOME's swipe tracker's flick
const RUBBER_MAX = 0.06;         // past the end: at most this much more

// GNOME's shade behind an open folder (appDisplay.js, not exported)
const FOLDER_SHADE = new Cogl.Color({red: 0, green: 0, blue: 0, alpha: 204});
const NO_SHADE = new Cogl.Color({red: 0, green: 0, blue: 0, alpha: 0});
const FOLDER_SHADE_MS = 200;

// a menu's parts kept as images of their own: subtrees of this many
// actors (the date menu's calendar is some 100)
const CHUNK_MIN = 5;
const CHUNK_MAX = 150;

// a parked menu's image is painted again once the phone has been left
// alone this long (the first time: warmed), the next menu's a frame later
const REFRESH_IDLE_MS = 1500;
// ...and only if the phone is still left alone
const REFRESH_QUIET_MS = 400;
// ...and, after a change inside a parked menu, this long after it if the
// phone is still alone; sooner after unlocking
const REFRESH_AGAIN_S = 20;
const REFRESH_UNLOCKED_MS = 600;

const now = () => GLib.get_monotonic_time() / 1000;

// The layer of a top-bar menu: while the menu is parked it paints nothing
// and takes no touch (Clutter would pick it: it is shown).
const MenuLayer = GObject.registerClass(
class A13MenuLayer extends Clutter.Actor {
    _init() {
        super._init({name: 'a13MenuLayer'});
        this.parked = false;
    }

    vfunc_paint(context) {
        if (!this.parked)
            super.vfunc_paint(context);
    }

    vfunc_pick(context) {
        // (a pick of its own: Clutter then leaves the children to it)
        if (this.parked)
            return;
        for (const child of this.get_children())
            child.pick(context);
    }
});

// a disposed actor (any property read would log a critical)
function gone(actor) {
    const name = GObject.Object.prototype.toString.call(actor);
    return name.includes('DISPOSED') || name.includes('FINALIZED');
}

// The clones of one pixel that paint an image ahead (a parked menu's,
// a folder's grid) go into one actor kept at the bottom of uiGroup for
// the session, not into uiGroup itself: St gives :first-child to the
// first shown child of uiGroup, so a clone put first and taken away
// moved it to and from the overview (the window group is hidden there),
// and each move restyled the overview's whole tree (729 actors with
// the app grid: headless 2-3.5 ms, on the phone a 20-35 ms frame; an
// app grid's opening warmed two folders: four such frames at its end).
let paintSpot = null;

function addPaintClone(clone) {
    if (!paintSpot || gone(paintSpot) || !paintSpot.get_parent()) {
        paintSpot = new Clutter.Actor({name: 'a13PaintSpot', reactive: false});
        Main.layoutManager.uiGroup.insert_child_at_index(paintSpot, 0);
    }
    paintSpot.add_child(clone);
}

function dropPaintSpot() {
    if (paintSpot && !gone(paintSpot))
        paintSpot.destroy();
    paintSpot = null;
}

// The menu closed but kept shown. GNOME lets windows bypass the
// compositor again once the menu is hidden (boxpointer.js): here once it
// is parked.
function park(bp) {
    const layer = bp._a13Layer;
    if (!layer || layer.parked || !bp.visible)
        return false;
    layer.parked = true;
    layer.queue_redraw();
    global.compositor.enable_unredirect();
    layer.onPark?.(true);
    return true;
}

function unpark(bp) {
    const layer = bp._a13Layer;
    if (!layer?.parked)
        return;
    layer.parked = false;
    global.compositor.disable_unredirect();
    layer.onPark?.(false);
}

function countActors(actor, counts) {
    let n = 1;
    for (const child of actor.get_children())
        n += countActors(child, counts);
    counts.set(actor, n);
    return n;
}

// the largest subtrees of at most CHUNK_MAX actors get the "on idle"
// redirect; `chunked` remembers what they had
function chunkMenu(box, chunked) {
    const counts = new Map();
    countActors(box, counts);
    const walk = actor => {
        for (const child of actor.get_children()) {
            const n = counts.get(child);
            if (n > CHUNK_MAX) {
                walk(child);
            } else if (n >= CHUNK_MIN && !chunked.has(child)) {
                chunked.set(child, child.offscreen_redirect);
                child.set_offscreen_redirect(child.offscreen_redirect |
                    Clutter.OffscreenRedirect.ON_IDLE);
                child.connectObject('destroy', () => chunked.delete(child), chunked);
            }
        }
    };
    walk(box);
}

export function animationsOn() {
    return St.Settings.get().enable_animations;
}

// the finger's speed along one axis, in points per ms, over its last 80 ms
export class Velocity {
    constructor() {
        this._samples = [];
    }

    add(value, time = now()) {
        this._samples.push([time, value]);
        while (this._samples.length > 2 && time - this._samples[0][0] > 80)
            this._samples.shift();
    }

    get() {
        if (this._samples.length < 2)
            return 0;
        const [t0, v0] = this._samples[0];
        const [t1, v1] = this._samples[this._samples.length - 1];
        return t1 > t0 ? (v1 - v0) / (t1 - t0) : 0;
    }
}

// A progress from 0 (folded) to 1 (open) that `apply` shows; set it
// directly (a finger) or let it settle on the spring.
export class Spring {
    constructor(apply) {
        this._apply = apply;
        this._progress = 0;
        this._velocity = 0;
        this._timeline = null;
    }

    get progress() {
        return this._progress;
    }

    set progress(p) {
        this.stop();
        this._progress = p;
        this._velocity = 0;
        this._apply(p);
    }

    get velocity() {
        return this._velocity;
    }

    get running() {
        return !!this._timeline;
    }

    // to `target`, from where it is now, at `velocity` (per second; by
    // default the one it has); done() once there, or once finished(p)
    settle(target, params, done = null, velocity = this._velocity, finished = null) {
        this._target = target;
        this._params = params;
        this._done = done;
        this._finished = finished;
        this._velocity = velocity;
        if (!animationsOn()) {
            this._finish();
            return;
        }
        if (this._timeline)
            return;
        this._last = null;
        this._timeline = new Clutter.Timeline({
            actor: global.stage,
            duration: 1000,
            repeat_count: -1,
        });
        this._timeline.connect('new-frame', () => this._step());
        this._timeline.start();
    }

    stop() {
        if (!this._timeline)
            return;
        this._timeline.stop();
        this._timeline.run_dispose();
        this._timeline = null;
    }

    _step() {
        const t = now();
        let dt = this._last === null ? 1000 / 60 : Math.min(t - this._last, MAX_STEP_MS);
        this._last = t;
        dt /= 1000 * St.Settings.get().slow_down_factor;
        const {omega, zeta} = this._params;
        let x = this._progress;
        let v = this._velocity;
        for (let left = dt; left > 0; left -= SUBSTEP_S) {
            const h = Math.min(SUBSTEP_S, left);
            v += (-omega * omega * (x - this._target) - 2 * zeta * omega * v) * h;
            x += v * h;
        }
        this._progress = x;
        this._velocity = v;
        if (this._finished?.(x) ||
            (Math.abs(x - this._target) < 0.003 && Math.abs(v) < 0.05)) {
            this._finish();
            return;
        }
        try {
            this._apply(x);
        } catch (e) {
            // (what it moves is gone: never again, every frame)
            this.stop();
            console.warn(`a13-phone: spring: ${e.message}`);
        }
    }

    _finish() {
        this.stop();
        this._progress = this._target;
        this._velocity = 0;
        this._apply(this._target);
        const done = this._done;
        this._done = null;
        done?.();
    }
}

// A menu's frame without the frame's image. GNOME's BoxPointer draws its
// frame and arrow with Cairo into an image as large as the menu (the date
// menu: 1000x2174 pixels), drawn again at every change of the menu's size
// or arrow, and uploaded to the GPU at the next opening: on the phone
// 200-410 ms of the opening's first frame (perf P1; the upload converts
// every byte, from memory the CPU reads slowly). The theme's menus have
// no arrow and no frame colour (Yaru: only -arrow-rise; the visible
// background is the menu's content's own CSS), so that image held
// nothing: an empty actor takes its place (allocated as GNOME allocates
// the frame, painting nothing). A theme that colours the arrow or the
// frame keeps GNOME's.
function dropFrame(bp) {
    if (bp._a13Frame || !(bp._border instanceof St.DrawingArea) || !bp.get_stage())
        return false;
    const node = bp.get_theme_node();
    const coloured = name => {
        const [found, color] = node.lookup_color(name, false);
        return found && color.alpha > 0;
    };
    if (coloured('-arrow-background-color') ||
        (node.get_length('-arrow-border-width') > 0 && coloured('-arrow-border-color')))
        return false;
    const blank = new Clutter.Actor({name: 'a13NoFrame', reactive: false});
    // (GNOME asks the frame for a new image when the arrow moves)
    blank.queue_repaint = () => {};
    bp._a13Frame = bp._border;
    bp.replace_child(bp._border, blank);
    bp._border = blank;
    return true;
}

function restoreFrame(bp) {
    const frame = bp._a13Frame;
    if (!frame || gone(bp))
        return;
    delete bp._a13Frame;
    const blank = bp._border;
    bp.replace_child(blank, frame);
    bp._border = frame;
    blank.destroy();
    frame.queue_repaint();
}

// the stage point of the touch or click being handled, if any
function pressPoint() {
    const event = Clutter.get_current_event();
    if (!event)
        return null;
    const T = Clutter.EventType;
    if (![T.BUTTON_PRESS, T.TOUCH_BEGIN, T.BUTTON_RELEASE, T.TOUCH_END].includes(event.type()))
        return null;
    return event.get_coords();
}

function centreOf(actor) {
    if (!actor?.mapped)
        return null;
    const [x, y] = actor.get_transformed_position();
    const [w, h] = actor.get_transformed_size();
    return [x + w / 2, y + h / 2];
}

// the menu's pivot: the opening point on the side it hangs from
function placePivot(bp) {
    const origin = bp._a13Origin;
    const box = bp.get_allocation_box();
    const w = box.get_width();
    const h = box.get_height();
    if (!origin || !w || !h)
        return;
    const [px, py] = bp.get_parent()?.get_transformed_position() ?? [0, 0];
    const fx = Math.clamp((origin[0] - px - box.x1) / w, 0, 1);
    const fy = Math.clamp((origin[1] - py - box.y1) / h, 0, 1);
    switch (bp._arrowSide) {
    case St.Side.TOP:
        bp.set_pivot_point(fx, 0);
        break;
    case St.Side.BOTTOM:
        bp.set_pivot_point(fx, 1);
        break;
    case St.Side.LEFT:
        bp.set_pivot_point(0, fy);
        break;
    case St.Side.RIGHT:
        bp.set_pivot_point(1, fy);
        break;
    }
}

// the finger's way from no menu to the full one: the way of the bubble's
// lower edge (it grows from BUBBLE_START of its height), so that edge
// stays under the finger
function pullSpan(bp) {
    return Math.max(mm(PULL_MM), (bp.height || 0) * (1 - BUBBLE_START));
}

// past the end, the finger meets a soft resistance: a quarter of its way
// at first, never more than RUBBER_MAX
export function rubber(p) {
    if (p <= 1)
        return Math.max(p, 0);
    return 1 + RUBBER_MAX * Math.tanh((p - 1) / (4 * RUBBER_MAX));
}

// a value that chases another on a loose spring of its own, in real time
class Lag {
    constructor() {
        this._value = null;
    }

    reset(value) {
        this._value = value;
        this._velocity = 0;
        this._time = now();
    }

    // where it is now, chasing `target`
    chase(target) {
        const t = now();
        if (this._value === null || t - this._time > 200) {
            this.reset(target);
            return target;
        }
        const {omega, zeta} = WOBBLE;
        let left = Math.min(t - this._time, MAX_STEP_MS) / (1000 * St.Settings.get().slow_down_factor);
        this._time = t;
        for (; left > 0; left -= SUBSTEP_S) {
            const h = Math.min(SUBSTEP_S, left);
            this._velocity += (-omega * omega * (this._value - target) -
                2 * zeta * omega * this._velocity) * h;
            this._value += this._velocity * h;
        }
        return this._value;
    }
}

// The menu's contents as an image while it moves (its own scale and
// opacity then paint nothing again), and painted as they are once it is
// open and still (a change inside then paints only what changed). The
// switch back is left to an idle moment just after the spring has come to
// rest: it paints the whole menu once.
function setCached(bp, on) {
    if (bp._a13UncacheId) {
        GLib.source_remove(bp._a13UncacheId);
        bp._a13UncacheId = 0;
    }
    if (on) {
        if (!bp._a13Cached) {
            bp._a13Cached = true;
            bp.bin.set_offscreen_redirect(Clutter.OffscreenRedirect.ALWAYS);
        }
        return;
    }
    if (!bp._a13Cached)
        return;
    const drop = () => {
        bp._a13UncacheId = 0;
        bp._a13Cached = false;
        bp.bin.set_offscreen_redirect(Clutter.OffscreenRedirect.AUTOMATIC_FOR_OPACITY);
        return GLib.SOURCE_REMOVE;
    };
    if (!bp.visible)
        drop();
    else
        bp._a13UncacheId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, drop);
}

function applyBox(bp, p) {
    const spring = bp._a13Spring;
    const moving = spring?.running || bp._a13Tracking;
    // the size, evenly on both axes; the width wobbles a little behind
    // the height once the finger has let go
    const size = BUBBLE_START + (1 - BUBBLE_START) * p;
    let lag = 0;
    if (spring?.running && !bp._a13Tracking) {
        lag = Math.clamp((bp._a13Lag.chase(p) - p) * (1 - BUBBLE_START),
            -WOBBLE_MAX, WOBBLE_MAX);
    } else {
        bp._a13Lag.reset(p);
    }
    bp.scale_y = size;
    bp.scale_x = size + lag;
    bp.opacity = Math.round(255 * Math.clamp(p / FADE_SHARE, 0, 1));
    if (bp._a13Opening && p >= UNMUTE)
        bp._muteInput = false;
    setCached(bp, moving || Math.abs(p - 1) > 0.001);
}

function resetBox(bp) {
    bp.set_scale(1, 1);
    bp.translation_x = bp.translation_y = 0;
}

export function boxSpring(bp) {
    if (!bp._a13Spring) {
        bp._a13Lag = new Lag();
        bp._a13Spring = new Spring(p => applyBox(bp, p));
        bp._a13AllocId = bp.connect('notify::allocation', () => {
            if (bp._a13Spring?.running || bp._a13Tracking)
                placePivot(bp);
        });
        bp.connect('destroy', () => {
            bp._a13Spring?.stop();
            if (bp._a13UncacheId)
                GLib.source_remove(bp._a13UncacheId);
            bp._a13UncacheId = 0;
        });
    }
    return bp._a13Spring;
}

function releaseBox(bp) {
    if (!bp._a13Spring)
        return;
    bp._a13Spring.stop();
    bp._a13Spring = null;
    bp.disconnect(bp._a13AllocId);
    if (bp._a13UncacheId)
        GLib.source_remove(bp._a13UncacheId);
    bp._a13UncacheId = 0;
    bp._a13Cached = false;
    bp.bin.set_offscreen_redirect(Clutter.OffscreenRedirect.AUTOMATIC_FOR_OPACITY);
    resetBox(bp);
    if (bp.visible)
        bp.opacity = 255;
}

// the menu on its way open, from wherever it is
export function openBox(bp, onComplete = null, velocity = undefined) {
    const spring = boxSpring(bp);
    bp._a13Opening = true;
    bp._a13OpenDone = onComplete ?? bp._a13OpenDone ?? null;
    placePivot(bp);
    setCached(bp, true);
    spring.settle(1, OPEN, () => {
        bp._muteInput = false;
        const done = bp._a13OpenDone;
        bp._a13OpenDone = null;
        done?.();
    }, velocity);
}

export class Unfold {
    constructor() {
        this._injections = new InjectionManager();
        this._boxes = new Set();
        this._menus();
        // (the login screen has no overview: its dash threw there)
        if (Main.overview._overview)
            this._folders();
        this._dialogs();
        this._calm = [];
        for (const role of ['dateMenu', 'quickSettings'])
            this._calmMenu(Main.panel.statusArea[role]?.menu);
        this._pullDown = new PullDown();
        // the menus' parts as images of their own; new parts (new
        // notifications) once the menu is parked, or at every opening
        // where menus are not parked (the login screen)
        this._chunked = new Map();
        if (!Main.sessionMode.isGreeter) {
            this._parking = new Parking(this._calm, this._chunked);
        } else {
            for (const role of ['dateMenu', 'quickSettings']) {
                const menu = Main.panel.statusArea[role]?.menu;
                if (!menu?.box)
                    continue;
                menu.connectObject('open-state-changed', (m, open) => {
                    if (open)
                        chunkMenu(m.box, this._chunked);
                }, this._chunked);
            }
        }
        // the frames of the open, still menus, in the journal
        this._watches = [];
        for (const [role, tag] of [['dateMenu', 'date menu'], ['quickSettings', 'quick settings']]) {
            const menu = Main.panel.statusArea[role]?.menu;
            const bp = menu?._boxPointer;
            if (bp) {
                this._watches.push(Timings.watchOpen(tag, menu,
                    () => !bp._a13Spring?.running && !bp._a13Tracking && !bp._a13Cached));
            }
        }
        // the quick settings' submenus: their class is GNOME's own, not
        // exported; found on the first submenu there is
        Main.panel.statusArea.quickSettings?.menu?.connectObject('open-state-changed',
            () => this._submenus(), this);
        this._submenus();
    }

    destroy() {
        this._parking?.destroy();
        this._parking = null;
        this._folderParking?.destroy();
        this._folderParking = null;
        dropPaintSpot();
        this._watches.forEach(unwatch => unwatch());
        this._watches = [];
        for (const role of ['dateMenu', 'quickSettings'])
            Main.panel.statusArea[role]?.menu?.disconnectObject(this._chunked);
        for (const [actor, redirect] of this._chunked) {
            actor.disconnectObject(this._chunked);
            actor.set_offscreen_redirect(redirect);
        }
        this._chunked.clear();
        Main.panel.statusArea.quickSettings?.menu?.disconnectObject(this);
        this._sheet?.destroy();
        this._sheet = null;
        this._pullDown.destroy();
        for (const [menu, layer, ids] of this._calm) {
            const actor = menu.actor;
            menu.disconnectObject(layer);
            for (const id of ids)
                actor.disconnect(id);
            const parent = layer.get_parent();
            const visible = actor.visible;
            layer.remove_child(actor);
            parent?.insert_child_above(actor, layer);
            actor.visible = visible;
            layer.destroy();
        }
        this._calm = [];
        this._injections.clear();
        for (const bp of this._boxes)
            releaseBox(bp);
        this._boxes.clear();
        for (const bp of this._frames) {
            bp.disconnectObject(this._frames);
            restoreFrame(bp);
        }
        this._frames.clear();
    }

    // the menu in a layer of its own, and no :focus on its top actor
    _calmMenu(menu) {
        const actor = menu?.actor;
        const parent = actor?.get_parent();
        if (!parent)
            return;
        const layer = new MenuLayer();
        // (a child added to a parent is shown)
        const visible = actor.visible;
        parent.insert_child_above(layer, actor);
        parent.remove_child(actor);
        layer.add_child(actor);
        actor.visible = visible;
        const ids = ['key-focus-in', 'key-focus-out'].map(signal =>
            actor.connect(signal, () => GObject.signal_stop_emission_by_name(actor, signal)));
        // GNOME raises the menu among its siblings: the layer now
        menu.connectObject('open-state-changed', (m, open) => {
            if (open)
                layer.get_parent()?.set_child_above_sibling(layer, null);
        }, layer);
        this._calm.push([menu, layer, ids]);
    }

    _menus() {
        const boxes = this._boxes;
        const frames = this._frames = new Set();
        const dropFrames = bp => {
            if (!dropFrame(bp))
                return;
            frames.add(bp);
            bp.connectObject('destroy', () => frames.delete(bp), frames);
        };
        // the top bar's menus at once (they are warmed while closed)
        for (const item of Object.values(Main.panel.statusArea)) {
            const bp = item?.menu?._boxPointer;
            if (bp)
                dropFrames(bp);
        }
        this._injections.overrideMethod(BoxPointer.BoxPointer.prototype, 'open',
            open => function (animate, onComplete) {
                dropFrames(this);
                if (!animate || !animationsOn()) {
                    this._a13Spring?.stop();
                    resetBox(this);
                    if (this._a13Spring)
                        setCached(this, false);
                    unpark(this);
                    return open.call(this, animate, onComplete);
                }
                boxes.add(this);
                const spring = boxSpring(this);
                this._a13Origin = pressPoint() ?? centreOf(this._sourceActor) ?? this._a13Origin;
                this._muteKeys = false;
                if (!this.visible || this._a13Layer?.parked) {
                    this._muteInput = true;
                    spring.progress = START;
                }
                unpark(this);
                this.show();
                openBox(this, onComplete ?? null);
            });
        this._injections.overrideMethod(BoxPointer.BoxPointer.prototype, 'close',
            close => function (animate, onComplete) {
                // (GNOME closes the input method's popup at its exit, after
                // it was disposed: the designer's P6)
                if (gone(this) || !this.visible || this._a13Layer?.parked)
                    return;
                this._a13Opening = false;
                this._a13OpenDone = null;
                if (!animate || !animationsOn()) {
                    this._a13Spring?.stop();
                    resetBox(this);
                    if (this._a13Layer) {
                        this.remove_all_transitions();
                        this._muteInput = true;
                        this._muteKeys = true;
                        this.opacity = 0;
                        park(this);
                        onComplete?.();
                        return;
                    }
                    close.call(this, BoxPointer.PopupAnimation.NONE, onComplete);
                    if (this._a13Spring)
                        setCached(this, false);
                    return;
                }
                boxes.add(this);
                const spring = boxSpring(this);
                this._muteInput = true;
                this._muteKeys = true;
                this.remove_all_transitions();
                placePivot(this);
                setCached(this, true);
                spring.settle(0, CLOSE, () => {
                    // (parked, it keeps its image)
                    if (!park(this)) {
                        this.hide();
                        setCached(this, false);
                    }
                    resetBox(this);
                    this.opacity = 0;
                    onComplete?.();
                }, Math.min(spring.velocity, CLOSE_SPEED), p => p <= 0.03);
            });
    }

    // the submenus of the quick settings: the rows under one move down as
    // it opens (GNOME: 75 ms of height, then 75 ms of fade)
    _submenus() {
        if (this._submenuProto)
            return;
        const grid = Main.panel.statusArea.quickSettings?.menu?._grid;
        const item = grid?.get_children().find(c => c.menu?.constructor?.name === 'QuickToggleMenu');
        if (!item)
            return;
        const proto = item.menu.constructor.prototype;
        this._submenuProto = proto;
        const springOf = menu => {
            menu._a13Spring ??= new Spring(p => {
                const q = Math.clamp(p, 0, 1);
                menu.actor.height = Math.round(menu._a13Height * q);
                menu.box.opacity = Math.round(255 * Math.clamp((q - 0.3) / 0.5, 0, 1));
            });
            return menu._a13Spring;
        };
        const height = menu => {
            const previous = menu.actor.height;
            menu.actor.height = -1;
            const [, natural] = menu.actor.get_preferred_height(-1);
            menu.actor.height = previous;
            return Math.max(natural, 1);
        };
        const qsMenu = Main.panel.statusArea.quickSettings.menu;
        this._sheet = new QsSheet(qsMenu);
        const sheet = this._sheet;
        this._injections.overrideMethod(proto, 'open',
            open => function (animate) {
                if (this.isOpen)
                    return;
                touchRows(this.box);
                if (qsLandscape() && qsMenu.isOpen && sheet.open(this)) {
                    this._a13Spring?.stop();
                    this.isOpen = true;
                    this.emit('open-state-changed', true);
                    return;
                }
                if (!animate || !animationsOn()) {
                    this._a13Spring?.stop();
                    open.call(this, animate);
                    return;
                }
                const spring = springOf(this);
                const wasShown = this.actor.visible;
                this.actor.show();
                this._a13Height = height(this);
                this.isOpen = true;
                if (!spring.running)
                    spring.progress = wasShown ? this.actor.height / this._a13Height : 0;
                spring.settle(1, SUBMENU, () => {
                    this.actor.height = -1;
                    this.box.opacity = 255;
                });
                this.emit('open-state-changed', true);
            });
        this._injections.overrideMethod(proto, 'close',
            close => function (animate) {
                if (!this.isOpen)
                    return;
                if (sheet.menu === this) {
                    this.isOpen = false;
                    sheet.close(this, animate);
                    this.emit('open-state-changed', false);
                    return;
                }
                if (!animate || !animationsOn()) {
                    this._a13Spring?.stop();
                    close.call(this, animate);
                    return;
                }
                const spring = springOf(this);
                this._a13Height = height(this);
                if (!spring.running)
                    spring.progress = this.actor.height / this._a13Height;
                spring.settle(0, CLOSE, () => {
                    this.actor.hide();
                    this.emit('menu-closed');
                }, Math.min(spring.velocity, CLOSE_SPEED), p => p <= 0.01);
                this.isOpen = false;
                this.emit('open-state-changed', false);
            });
    }

    // the folder grows out of its icon (GNOME's way, on the spring); its
    // grid is kept as an image, and the closed folder parked (see
    // FolderParking)
    _folders() {
        const parking = this._folderParking = new FolderParking();
        const springOf = dialog => {
            dialog._a13Spring ??= new Spring(p => {
                const from = dialog._a13From;
                const child = dialog.child;
                if (!from || !child)
                    return;
                child.translation_x = from.x * (1 - p);
                child.translation_y = from.y * (1 - p);
                child.scale_x = from.sx + (1 - from.sx) * p;
                child.scale_y = from.sy + (1 - from.sy) * p;
                child.opacity = Math.round(255 * Math.clamp(p / FADE_SHARE, 0, 1));
            });
            return dialog._a13Spring;
        };
        // the icon's place and size as seen from the folder at rest
        const from = dialog => {
            const child = dialog.child;
            const [sx, sy] = dialog._source.get_transformed_position();
            const [dx, dy] = child.get_transformed_position();
            return {
                x: sx - (dx - child.translation_x),
                y: sy - (dy - child.translation_y),
                sx: dialog._source.width / child.width,
                sy: dialog._source.height / child.height,
            };
        };
        const proto = AppDisplay.AppFolderDialog.prototype;
        this._injections.overrideMethod(proto, 'popup',
            popup => function () {
                if (this._isOpen) {
                    popup.call(this);
                    return;
                }
                parking.add(this);
                const parked = parking.unpark(this);
                Frames.begin('folder open');
                popup.call(this);
                if (!this._isOpen) {
                    Frames.discard('folder open');
                    if (parked)
                        parking.park(this);
                    return;
                }
                // shown already: no new allocation comes to start the
                // zoom (GNOME starts it in vfunc_allocate)
                if (this._needsZoomAndFade && this.has_allocation())
                    this._zoomAndFadeIn();
            });
        this._injections.overrideMethod(proto, 'popdown',
            popdown => function (callback) {
                // (parked, the folder is shown: GNOME would keep the
                // callback for a fold that does not come)
                if (callback && parking.parked(this)) {
                    callback();
                    callback = undefined;
                }
                popdown.call(this, callback);
            });
        this._injections.overrideMethod(proto, '_zoomAndFadeIn',
            zoomIn => function () {
                if (!animationsOn() || !this._source || !this.child) {
                    zoomIn.call(this);
                    Frames.end('folder open');
                    return;
                }
                const spring = springOf(this);
                if (!spring.running) {
                    this.child.set({translation_x: 0, translation_y: 0, scale_x: 1, scale_y: 1});
                    this._a13From = from(this);
                    spring.progress = 0;
                }
                this.ease({
                    background_color: FOLDER_SHADE,
                    duration: FOLDER_SHADE_MS,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
                parking.cache(this);
                spring.settle(1, FIRM, () => Frames.end('folder open'));
                this._needsZoomAndFade = false;
                if (this._sourceMappedId === 0) {
                    this._sourceMappedId = this._source.connect(
                        'notify::mapped', this._zoomAndFadeOut.bind(this));
                }
            });
        this._injections.overrideMethod(proto, '_zoomAndFadeOut',
            zoomOut => function () {
                if (!this._isOpen)
                    return;
                Frames.end('folder open');
                if (!animationsOn() || !this._source?.mapped || !this._a13From) {
                    this._a13Spring?.stop();
                    zoomOut.call(this);
                    return;
                }
                Frames.begin('folder close');
                const spring = springOf(this);
                parking.cache(this);
                this.remove_transition('background-color');
                this.ease({
                    background_color: NO_SHADE,
                    duration: FOLDER_SHADE_MS,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
                spring.settle(0, CLOSE, () => {
                    this.child.set({
                        translation_x: 0,
                        translation_y: 0,
                        scale_x: 1,
                        scale_y: 1,
                        opacity: 255,
                    });
                    // parked while the overview stays (GNOME: hidden)
                    if (!parking.park(this))
                        this.hide();
                    Frames.end('folder close');
                    this._popdownCallbacks.forEach(func => func());
                    this._popdownCallbacks = [];
                }, Math.min(spring.velocity, CLOSE_SPEED), p => p <= 0.02);
                this._needsZoomAndFade = false;
            });
    }

    // the dialogs swell into place as GNOME fades them in, and shrink a
    // little as it fades them out
    _dialogs() {
        // (GNOME destroys a dialog once it has faded out, while the spring
        // may still run)
        const springOf = dialog => {
            if (!dialog._a13Spring) {
                dialog._a13Spring = new Spring(p => {
                    const layout = dialog.dialogLayout;
                    if (dialog._a13Gone || !layout)
                        return;
                    const s = 0.92 + 0.08 * p;
                    layout.set_pivot_point(0.5, 0.5);
                    layout.set_scale(s, s);
                });
                const gone = () => {
                    dialog._a13Gone = true;
                    dialog._a13Spring.stop();
                };
                dialog.connect('destroy', gone);
                dialog.dialogLayout?.connect('destroy', gone);
            }
            return dialog._a13Spring;
        };
        const proto = ModalDialog.ModalDialog.prototype;
        this._injections.overrideMethod(proto, '_fadeOpen',
            fadeOpen => function (...args) {
                fadeOpen.call(this, ...args);
                if (!this._shouldFadeIn || !animationsOn() || !this.dialogLayout)
                    return;
                const spring = springOf(this);
                if (!spring.running)
                    spring.progress = 0;
                spring.settle(1, FIRM);
            });
        this._injections.overrideMethod(proto, 'close',
            close => function (...args) {
                const closing = this.state !== ModalDialog.State.CLOSED &&
                    this.state !== ModalDialog.State.CLOSING;
                close.call(this, ...args);
                if (closing && this._shouldFadeOut && animationsOn() && this.dialogLayout)
                    springOf(this).settle(0.5, CLOSE, () => springOf(this).stop());
            });
    }
}


// Turned, a quick-settings submenu (Wi-Fi, «Поворот», the power menu...)
// does not open under its tile: there it pushed the rest of the panel
// below the screen's edge (D5#3). It slides in from the right over the
// tiles' column, under a ‹ row that closes it, while the tiles slide a
// little left and fade, on the menus' opening spring (ω 19, ζ 0.66); a
// list longer than the column scrolls (by touch too). The sliders stay.
const SHEET_TILE_SHIFT = 0.3;    // the tiles' way left, of the column's width
const DRAG_START = 12;           // pt: a touch that moves this far scrolls

// A submenu's rows for a thumb (stylesheet.css: 56 points tall): the name
// takes the row's width, so the check (or the selected network's tick)
// sits at the right end, not just after the name (D3#13).
function touchRows(actor) {
    if (actor._ornamentIcon && !actor._a13Rows) {
        actor._a13Rows = true;
        const label = actor.get_children().find(c => c instanceof St.Label);
        if (label)
            label.x_expand = true;
        if (actor._ornamentIcon.get_parent() === actor)
            actor.set_child_above_sibling(actor._ornamentIcon, null);
    }
    for (const child of actor.get_children())
        touchRows(child);
}

export function qsLandscape() {
    const monitor = Main.layoutManager.primaryMonitor;
    return !!monitor && monitor.width > monitor.height;
}

class QsSheet {
    constructor(qsMenu) {
        this._qs = qsMenu;
        this._frame = new St.Widget({
            name: 'a13QsSheet',
            style_class: 'a13-qs-sheet-frame',
            layout_manager: new Clutter.BinLayout(),
            clip_to_allocation: true,
            reactive: true,
            visible: false,
        });
        this._inner = new St.BoxLayout({
            style_class: 'a13-qs-sheet',
            x_expand: true,
            y_expand: true,
        });
        setVerticalBox(this._inner);
        this._back = new St.Button({
            style_class: 'a13-qs-sheet-back',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            can_focus: true,
        });
        this._backLabel = new St.Label({
            style_class: 'a13-qs-sheet-back-label',
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._back.set_child(this._backLabel);
        this._back.connect('clicked', () => this._menu?.close(true));
        this._viewport = new St.BoxLayout({x_expand: true});
        setVerticalBox(this._viewport);
        this._scroll = new St.ScrollView({
            style_class: 'a13-qs-sheet-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.EXTERNAL,
            x_expand: true,
            y_expand: true,
            child: this._viewport,
        });
        this._inner.add_child(this._back);
        this._inner.add_child(this._scroll);
        this._frame.add_child(this._inner);
        qsMenu.actor.add_child(this._frame);
        this._dragScroll();
        // (the panel folding: the sheet goes at once, it is outside it)
        qsMenu.connectObject('open-state-changed', (m, open) => {
            if (!open)
                this._finish();
        }, this);
        this._spring = new Spring(p => this._apply(p));
        this._tiles = [];
        // no dimming of the panel: the sheet is the submenu's own place
        const dim = qsMenu._setDimmed;
        this._dim = dim;
        const sheet = this;
        qsMenu._setDimmed = function (on) {
            if (on && sheet._menu)
                return;
            dim.call(this, on);
        };
    }

    get menu() {
        return this._menu;
    }

    destroy() {
        this._spring.stop();
        if (this._menu)
            this._putBack();
        this._qs._setDimmed = this._dim;
        this._qs.disconnectObject(this);
        this._frame.destroy();
    }

    // the tiles' column: where the one-column tiles are, the grid's height
    _place() {
        const grid = this._qs._grid;
        const layout = grid.layout_manager;
        this._tiles = grid.get_children().filter(c => c.visible && c !== layout._overlay &&
            (layout.get_child_meta(grid, c)?.columnSpan ?? 1) === 1);
        if (!this._tiles.length)
            return false;
        let x1 = Infinity, x2 = -Infinity;
        for (const tile of this._tiles) {
            const [x] = tile.get_transformed_position();
            const [w] = tile.get_transformed_size();
            x1 = Math.min(x1, x);
            x2 = Math.max(x2, x + w);
        }
        let [, gy] = grid.get_transformed_position();
        let [, gh] = grid.get_transformed_size();
        // (the grid in qsPhone.js's scroll view: its visible part)
        const view = grid.get_parent()?.get_parent();
        if (view instanceof St.ScrollView) {
            const [, vy] = view.get_transformed_position();
            const [, vh] = view.get_transformed_size();
            gh = Math.min(gy + gh, vy + vh) - Math.max(gy, vy);
            gy = Math.max(gy, vy);
        }
        const [ox, oy] = this._qs.actor.get_transformed_position();
        this._frame.set_position(Math.round(x1 - ox), Math.round(gy - oy));
        this._frame.set_size(Math.round(x2 - x1), Math.round(gh));
        return true;
    }

    open(menu) {
        if (this._menu && this._menu !== menu)
            this._finish();
        if (this._menu !== menu) {
            if (!this._place())
                return false;
            this._menu = menu;
            const actor = menu.actor;
            this._home = {
                parent: actor.get_parent(),
                index: actor.get_parent()?.get_children().indexOf(actor) ?? -1,
                constraints: actor.get_constraints(),
            };
            for (const c of this._home.constraints)
                actor.remove_constraint(c);
            this._home.parent?.remove_child(actor);
            this._viewport.add_child(actor);
            actor.add_action(this._pan);
            actor.height = -1;
            actor.show();
            menu.box.opacity = 255;
            // (the ‹ row names it: the submenu's own title row goes, and the
            // rows have the room)
            this._header = menu._header?.visible ? menu._header : null;
            this._header?.hide();
            this._backLabel.text = `‹   ${menu.sourceActor?.title ?? ''}`;
            this._scroll.vadjustment.value = 0;
            this._frame.show();
            this._spring.progress = 0;
        }
        this._spring.settle(1, OPEN);
        return true;
    }

    close(menu, animate) {
        if (menu !== this._menu)
            return;
        if (!animate || !animationsOn()) {
            this._finish();
            return;
        }
        this._spring.settle(0, CLOSE, () => this._finish(),
            Math.min(this._spring.velocity, CLOSE_SPEED), p => p <= 0.01);
    }

    _apply(p) {
        const width = this._frame.width;
        this._inner.translation_x = Math.round((1 - p) * width);
        const q = Math.clamp(p, 0, 1);
        for (const tile of this._tiles) {
            tile.translation_x = -Math.round(q * SHEET_TILE_SHIFT * width);
            tile.opacity = Math.round(255 * Math.clamp(1 - q * 1.4, 0, 1));
        }
    }

    // the submenu back under its tile (hidden, as GNOME leaves it closed)
    _finish() {
        const menu = this._menu;
        if (!menu)
            return;
        this._spring.stop();
        this._putBack();
        menu.actor.height = 0;
        menu.actor.hide();
        menu.emit('menu-closed');
    }

    _putBack() {
        const menu = this._menu;
        const actor = menu.actor;
        this._menu = null;
        this._header?.show();
        this._header = null;
        for (const tile of this._tiles) {
            tile.translation_x = 0;
            tile.opacity = 255;
        }
        this._tiles = [];
        this._frame.hide();
        this._inner.translation_x = 0;
        actor.remove_action(this._pan);
        if (actor.get_parent() === this._viewport)
            this._viewport.remove_child(actor);
        const {parent, index, constraints} = this._home;
        if (parent && !actor.get_parent()) {
            if (index >= 0)
                parent.insert_child_at_index(actor, index);
            else
                parent.add_child(actor);
        }
        for (const c of constraints)
            actor.add_constraint(c);
        this._home = null;
    }

    // a finger moved up or down over the list scrolls it (St's scroll view
    // takes only the wheel); a touch that does not move stays a tap. The
    // gesture is on the submenu itself while it is here: an open submenu
    // holds a grab on its own actor, so no touch reaches the scroll view
    // (or the sheet) around it.
    _dragScroll() {
        const pan = new Clutter.PanGesture({pan_axis: Clutter.PanAxis.Y});
        pan.set_begin_threshold(DRAG_START);
        let start = null;
        pan.connect('recognize', gesture => {
            start = {y: gesture.get_centroid_abs().y, value: this._scroll.vadjustment.value};
        });
        pan.connect('pan-update', gesture => {
            if (!start)
                return;
            const adj = this._scroll.vadjustment;
            adj.value = Math.clamp(start.value - (gesture.get_centroid_abs().y - start.y),
                adj.lower, Math.max(adj.lower, adj.upper - adj.page_size));
        });
        pan.connect('end', () => (start = null));
        pan.connect('cancel', () => (start = null));
        this._pan = pan;
    }
}

function setVerticalBox(box) {
    if ('orientation' in box)
        box.orientation = Clutter.Orientation.VERTICAL;
    else
        box.vertical = true;
}

function walkActors(actor, fn) {
    fn(actor);
    for (const child of actor.get_children())
        walkActors(child, fn);
}

// The top bar's menus parked while closed, and their images kept up to
// date at idle moments (see the top of this file).
class Parking {
    constructor(calm, chunked) {
        this._chunked = chunked;
        this._injections = new InjectionManager();
        this._entries = [];
        for (const [menu, layer] of calm) {
            const bp = menu._boxPointer;
            if (!bp?.bin)
                continue;
            // (dirty: changed since its image was last painted; at first
            // it has none)
            const entry = {menu, bp, layer, top: menu.actor, dirty: true};
            bp._a13Layer = layer;
            // A change inside the menu (a new notification, the battery's
            // level, a toggle) asks for a new layout of its parents: the
            // menu's box sees it. Nothing else is painted again (perf P6).
            bp.bin.connectObject('queue-relayout', () => this._changed(entry), this);
            layer.onPark = parked => {
                if (parked)
                    chunkMenu(menu.box, chunked);
                else
                    this._wake(entry);
            };
            // hidden by GNOME while parked: GNOME then let windows bypass
            // the compositor again, as park() did already
            bp.connectObject('notify::visible', () => {
                if (!bp.visible && layer.parked) {
                    layer.parked = false;
                    global.compositor.disable_unredirect();
                }
            }, this);
            // the quick settings' top actor, hidden by GNOME once its menu
            // has closed
            if (entry.top !== bp) {
                entry.top.hide = function () {
                    if (!layer.parked)
                        Clutter.Actor.prototype.hide.call(this);
                };
            }
            this._entries.push(entry);
        }
        this._keepDateMenu();
        // the screen's state (mutter's power-save mode: 0 on), as gsd-power
        // and the power key set it
        this._powerSave = 0;
        this._cancel = new Gio.Cancellable();
        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_CONNECT_SIGNALS,
            null, 'org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig', this._cancel, (o, result) => {
                try {
                    this._displayConfig = Gio.DBusProxy.new_for_bus_finish(result);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.warn(`a13-phone: menus: no DisplayConfig: ${e.message}`);
                    return;
                }
                const sync = () => {
                    this._powerSave = this._displayConfig.get_cached_property('PowerSaveMode')?.unpack() ?? 0;
                };
                this._displayConfig.connectObject('g-properties-changed', sync, this);
                sync();
            });
        this._monitor = global.backend.get_core_idle_monitor();
        this._watch = this._monitor.add_idle_watch(REFRESH_IDLE_MS, () => this._refreshAll());
        Main.sessionMode.connectObject('updated', () => {
            if (Main.sessionMode.isLocked || this._soonWatch)
                return;
            this._soonWatch = this._monitor.add_idle_watch(REFRESH_UNLOCKED_MS, () => {
                this._monitor.remove_watch(this._soonWatch);
                this._soonWatch = 0;
                this._refreshAll();
            });
        }, this);
    }

    destroy() {
        this._cancel.cancel();
        this._displayConfig?.disconnectObject(this);
        this._displayConfig = null;
        if (this._watch)
            this._monitor.remove_watch(this._watch);
        this._watch = 0;
        if (this._soonWatch)
            this._monitor.remove_watch(this._soonWatch);
        this._soonWatch = 0;
        if (this._againId)
            GLib.source_remove(this._againId);
        this._againId = 0;
        this._stopPainting();
        Main.sessionMode.disconnectObject(this);
        for (const [actor] of this._visibility)
            delete actor.visible;
        this._visibility.clear();
        this._injections.clear();
        for (const {bp, layer, top} of this._entries) {
            bp.disconnectObject(this);
            bp.bin.disconnectObject(this);
            layer.onPark = null;
            delete bp._a13Layer;
            if (top !== bp)
                delete top.hide;
            if (!layer.parked)
                continue;
            // hidden, as GNOME leaves a closed menu
            layer.parked = false;
            global.compositor.disable_unredirect();
            bp.hide();
            bp.opacity = 0;
            if (top !== bp)
                top.hide();
        }
        this._entries = [];
    }

    // What GNOME does when the menu is shown (mapped): marks the
    // notifications seen and writes their times anew (messageList.js), or
    // checks again whether the power-off items are allowed (system.js).
    _wake({menu}) {
        const dateMenu = Main.panel.statusArea.dateMenu;
        if (menu === dateMenu?.menu && dateMenu._messageList?.mapped) {
            walkActors(dateMenu._messageList, actor => {
                if (actor._notificationToMessage instanceof Map) {
                    actor._notificationToMessage.forEach((message, notification) => {
                        notification.acknowledged = true;
                    });
                } else if (typeof actor._updateText === 'function' && 'datetime' in actor) {
                    actor._updateText();
                }
            });
        }
        if (menu === Main.panel.statusArea.quickSettings?.menu) {
            this._systemItem ??= (() => {
                let found = null;
                walkActors(menu.box, actor => {
                    if (!found && typeof actor._systemActions?.forceUpdate === 'function')
                        found = actor;
                });
                return found;
            })();
            if (this._systemItem?.mapped)
                this._systemItem._systemActions.forceUpdate();
        }
    }

    // The date menu cannot be opened on the lock screen: it keeps its
    // calendar's events, its notifications and its world clocks across
    // the lock (GNOME: a new calendar without events, the notifications
    // and the clocks hidden; and back on unlocking).
    _keepDateMenu() {
        this._visibility = new Map();
        const dateMenu = Main.panel.statusArea.dateMenu;
        if (!dateMenu?._setEventSource || !dateMenu._getEventSource)
            return;
        const hasEvents = dm => dm._eventSource && !(dm._eventSource instanceof Calendar.EmptyEventSource);
        this._injections.overrideMethod(dateMenu, '_getEventSource',
            getEventSource => function () {
                return hasEvents(this) ? this._eventSource : getEventSource.call(this);
            });
        this._injections.overrideMethod(dateMenu, '_setEventSource',
            setEventSource => function (source) {
                if (source === this._eventSource)
                    return;
                if (Main.sessionMode.isLocked && hasEvents(this) &&
                    source instanceof Calendar.EmptyEventSource) {
                    source.destroy?.();
                    return;
                }
                setEventSource.call(this, source);
            });
        // their visibility as GNOME sets it while locked, applied once
        // unlocked (it sets it again then, too)
        for (const actor of [dateMenu._messageList, dateMenu._displaysSection]) {
            if (!actor)
                continue;
            this._visibility.set(actor, undefined);
            const visibility = this._visibility;
            Object.defineProperty(actor, 'visible', {
                configurable: true,
                get() {
                    return this.is_visible();
                },
                set(visible) {
                    if (Main.sessionMode.isLocked) {
                        visibility.set(this, visible);
                        return;
                    }
                    visibility.set(this, undefined);
                    if (visible)
                        this.show();
                    else
                        this.hide();
                },
            });
        }
        Main.sessionMode.connectObject('updated', () => {
            if (Main.sessionMode.isLocked)
                return;
            for (const [actor, visible] of this._visibility) {
                if (visible !== undefined)
                    actor.visible = visible;
            }
        }, this);
    }

    // at an idle moment: the menus' images painted again (or, the first
    // time, the menus parked and warmed), one menu a frame
    _refreshAll() {
        if (this._painting || this._nextId || this._dark())
            return;
        this._next(this._entries.filter(entry => entry.dirty || !entry.layer.parked));
    }

    // locked, the curtain down or the screen off: no menu can open, and
    // nobody sees anything
    _dark() {
        return Main.sessionMode.isLocked || !!Main.screenShield?.active || this._powerSave !== 0;
    }

    // Something in a parked menu changed: its image is painted again when
    // the phone is next left alone (the idle watch), or REFRESH_AGAIN_S
    // later if it is alone already (a notification arriving while nobody
    // touches the phone). Never while dark: unlocking paints what changed.
    _changed(entry) {
        entry.dirty = true;
        if (this._againId || !entry.layer.parked || this._dark())
            return;
        this._againId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, REFRESH_AGAIN_S, () => {
            this._againId = 0;
            if (this._monitor.get_idletime() >= REFRESH_QUIET_MS)
                this._refreshAll();
            return GLib.SOURCE_REMOVE;
        });
    }

    _next(queue) {
        this._nextId = 0;
        const entry = queue.shift();
        if (!entry || this._dark() ||
            this._monitor.get_idletime() < REFRESH_QUIET_MS)
            return;
        const {menu, bp, layer} = entry;
        let passes = 1;
        if (menu.isOpen || bp._a13Spring?.running) {
            passes = 0;
        } else if (!layer.parked) {
            // (the quick settings' box stays shown in its hidden top actor)
            if (bp.mapped)
                passes = 0;
            else
                passes = this._parkHidden(entry) ? 2 : 0;
        }
        const then = () => {
            this._nextId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
                this._next(queue);
                return GLib.SOURCE_REMOVE;
            });
        };
        if (passes) {
            entry.dirty = false;
            this._paint(entry, passes, passes > 1 ? 'warmed' : 'image painted again', then);
        } else {
            then();
        }
    }

    // a closed menu shown, parked: laid out where it opens, with what the
    // date menu shows on opening (today, the day's events)
    _parkHidden({menu, bp, layer, top}) {
        if (!menu.sourceActor || !bp.get_parent())
            return false;
        bp.setPosition(menu.sourceActor, menu._arrowAlignment);
        boxSpring(bp);
        const dateMenu = Main.panel.statusArea.dateMenu;
        if (menu === dateMenu?.menu) {
            const today = new Date();
            dateMenu._calendar?.setDate(today);
            dateMenu._date?.setDate(today);
            dateMenu._eventsItem?.setDate(today);
        }
        layer.parked = true;
        bp._muteInput = true;
        bp._muteKeys = true;
        bp.opacity = 0;
        top.show();
        // (GNOME keeps windows from bypassing the compositor while it is
        // shown: as hidden, here)
        if (!bp.visible) {
            bp.show();
            global.compositor.enable_unredirect();
        }
        setCached(bp, true);
        chunkMenu(menu.box, this._chunked);
        return true;
    }

    // The menu's image painted (the parts that changed), through a clone
    // of one pixel at 1/255 under everything. The first time twice: the
    // parts' own images are made only once they no longer change.
    _paint(entry, passes, tag, done, start = Timings.now()) {
        const clone = new Clutter.Clone({
            source: entry.bp.bin,
            width: 1,
            height: 1,
            opacity: 1,
            reactive: false,
        });
        addPaintClone(clone);
        this._painting = {clone};
        this._painting.id = global.stage.connect('after-paint', () => {
            this._stopPainting();
            if (--passes > 0) {
                entry.bp.bin.queue_redraw();
                this._paint(entry, passes, tag, done, start);
                return;
            }
            const role = entry.menu === Main.panel.statusArea.dateMenu?.menu ? 'date menu' : 'quick settings';
            console.log(`a13-phone: timing: ${role} ${tag} in ${(Timings.now() - start).toFixed(0)} ms`);
            done();
        });
    }

    _stopPainting() {
        if (this._nextId)
            GLib.source_remove(this._nextId);
        this._nextId = 0;
        if (!this._painting)
            return;
        global.stage.disconnect(this._painting.id);
        this._painting.clone.destroy();
        this._painting = null;
    }
}

// The app folders: a closed folder is "parked" rather than hidden while
// the overview stays: still shown, but out of the screen, transparent and
// taking no touch (a transparent actor is still picked: out of the
// screen it is not). GNOME hid a closed folder and showed it again at
// every opening, so the whole folder was mapped and laid out again and
// painted anew (headless 15-25 ms of main-thread work in the opening's
// first two frames; on the phone a visible stall). The folder's grid is
// kept as an image (Clutter's offscreen redirect, always): while the
// folder is parked nothing in it changes, and an opening paints that
// image (the title is painted as it is: the keyboard focus the opening
// gives its edit button restyles it). When the overview hides, the
// parked folders are hidden too (else showing the overview would map them
// again); once it is shown and touch has been still for FOLDER_IDLE_MS,
// every folder of the app grid is made (GNOME made a folder at its first
// opening), parked and its grid's image painted through a clone of one
// pixel, one folder a frame.
const PARK_SCREENS = 3;        // a parked folder this many screens left
const FOLDER_IDLE_MS = 250;

class FolderParking {
    constructor() {
        this._dialogs = new Set();
        this._monitor = global.backend.get_core_idle_monitor();
        this._timeoutId = 0;
        this._watch = 0;
        this._nextId = 0;
        this._painting = null;
        // an empty actor kept last in the overview's group: St gives
        // :last-child to the group's last shown child, and the folders
        // parked (shown) and hidden again moved it between the overview
        // (391 actors) and a folder (150-180), each move a restyle of
        // that tree, the overview's at every showing
        const group = Main.layoutManager.overviewGroup;
        this._end = new Clutter.Actor({name: 'a13OverviewEnd', reactive: false});
        group.add_child(this._end);
        group.connectObject('child-added', (_group, child) => {
            if (child !== this._end)
                group.set_child_above_sibling(this._end, null);
        }, this);
        Main.overview.connectObject(
            'shown', () => this._soon(),
            'hiding', () => this._stop(),
            'hidden', () => this._hideAll(), this);
        // (the app grid is filled when it is first shown)
        Main.overview.dash?.showAppsButton?.connectObject('notify::checked', button => {
            if (button.checked && Main.overview.visibleTarget)
                this._soon();
        }, this);
        if (Main.overview.visibleTarget && !Main.overview.animationInProgress)
            this._soon();
    }

    destroy() {
        this._stop();
        Main.layoutManager.overviewGroup.disconnectObject(this);
        this._end.destroy();
        this._end = null;
        Main.overview.disconnectObject(this);
        Main.overview.dash?.showAppsButton?.disconnectObject(this);
        for (const dialog of this._dialogs) {
            dialog.disconnectObject(this);
            if (this.unpark(dialog))
                dialog.hide();
            dialog._view?.set_offscreen_redirect(Clutter.OffscreenRedirect.AUTOMATIC_FOR_OPACITY);
            delete dialog._a13Warmed;
        }
        this._dialogs.clear();
    }

    add(dialog) {
        if (this._dialogs.has(dialog))
            return;
        this._dialogs.add(dialog);
        dialog.connectObject('destroy', () => this._dialogs.delete(dialog), this);
    }

    parked(dialog) {
        return !!dialog._a13Parked;
    }

    // the grid as an image, from now on
    cache(dialog) {
        this.add(dialog);
        dialog._view?.set_offscreen_redirect(Clutter.OffscreenRedirect.ALWAYS);
    }

    // a closed folder parked (shown if it was hidden); false where it is
    // to be hidden (the overview going or gone)
    park(dialog) {
        if (dialog._isOpen || !Main.overview.visibleTarget || !dialog.get_parent())
            return false;
        this.cache(dialog);
        dialog._a13Parked = true;
        dialog.set({
            translation_x: -PARK_SCREENS * global.stage.width,
            opacity: 0,
        });
        if (!dialog.visible)
            dialog.show();
        return true;
    }

    unpark(dialog) {
        if (!dialog._a13Parked)
            return false;
        dialog._a13Parked = false;
        // (it stays reactive while parked: out of the screen nothing
        // reaches it, and making it reactive again had Clutter look for
        // what is under every pointer and touch again, 2 ms)
        dialog.set({translation_x: 0, opacity: 255});
        return true;
    }

    _hideAll() {
        this._stop();
        for (const dialog of this._dialogs) {
            if (this.unpark(dialog))
                dialog.hide();
        }
    }

    _soon() {
        this._stop();
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FOLDER_IDLE_MS, () => {
            this._timeoutId = 0;
            if (this._monitor.get_idletime() >= FOLDER_IDLE_MS) {
                this._warmAll();
            } else {
                this._watch = this._monitor.add_idle_watch(FOLDER_IDLE_MS, () => {
                    this._unwatch();
                    this._warmAll();
                });
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _unwatch() {
        if (this._watch)
            this._monitor.remove_watch(this._watch);
        this._watch = 0;
    }

    _stop() {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
        this._unwatch();
        if (this._nextId)
            GLib.source_remove(this._nextId);
        this._nextId = 0;
        this._stopPainting();
    }

    _warmAll() {
        if (!Main.overview.visibleTarget || Main.overview.animationInProgress)
            return;
        // (the app grid still coming in: after its last frame)
        if (Main.overview._overview?.controls?._stateAdjustment?.get_transition?.('value')) {
            this._soon();
            return;
        }
        const icons = Main.overview._overview?.controls?._appDisplay?._folderIcons ?? [];
        this._next([...icons]);
    }

    // the next folder made, parked and its grid painted
    _next(queue) {
        this._nextId = 0;
        if (!Main.overview.visibleTarget)
            return;
        const icon = queue.shift();
        if (!icon)
            return;
        const then = () => {
            this._nextId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
                this._next(queue);
                return GLib.SOURCE_REMOVE;
            });
        };
        const start = Timings.now();
        // (also sizes the folder for the screen as turned now: extension.js)
        icon._ensureFolderDialog?.();
        const dialog = icon._dialog;
        if (!dialog || dialog._isOpen || dialog._a13Spring?.running ||
            (dialog.visible && !dialog._a13Parked) ||
            (!dialog._a13Parked && !this.park(dialog))) {
            then();
            return;
        }
        // the first time twice: the grid moves its apps forward a frame
        // after its first layout (extension.js)
        const first = !dialog._a13Warmed;
        this._paint(dialog, first ? 2 : 1, () => {
            if (first)
                console.log(`a13-phone: timing: folder ${icon.name ?? ''} ready in ${(Timings.now() - start).toFixed(0)} ms`);
            dialog._a13Warmed = true;
            then();
        });
    }

    _paint(dialog, passes, done) {
        // (the folder's box, faded as at the start of an opening: its
        // grid's image, and Clutter's way of painting a faded box, made
        // ready)
        const clone = new Clutter.Clone({
            source: dialog.child,
            width: 1,
            height: 1,
            opacity: 1,
            reactive: false,
        });
        addPaintClone(clone);
        this._painting = {clone};
        this._painting.id = global.stage.connect('after-paint', () => {
            this._stopPainting();
            if (--passes > 0)
                this._paint(dialog, passes, done);
            else
                done();
        });
    }

    _stopPainting() {
        if (!this._painting)
            return;
        global.stage.disconnect(this._painting.id);
        this._painting.clone.destroy();
        this._painting = null;
    }
}

// The top bar's menus follow the finger that opened them (G-T), and a
// swipe up on one folds it back. Another top-bar menu (the chip's panel,
// topBar.js) joins them with followFinger(menu, tag), which gives back the
// way to undo it.
let pullDown = null;

export function followFinger(menu, tag) {
    if (!pullDown || !menu?._boxPointer)
        return () => {};
    const owner = pullDown;
    owner._add(menu, tag);
    return () => owner._remove(menu);
}

class PullDown {
    constructor() {
        this._menus = [];
        pullDown = this;
        for (const role of ['dateMenu', 'quickSettings']) {
            const menu = Main.panel.statusArea[role]?.menu;
            if (menu?._boxPointer)
                this._add(menu, role === 'dateMenu' ? 'date menu' : 'quick settings');
        }
    }

    _add(menu, tag) {
        this._menus.push(menu);
        // (the frame meter's stretches: "<menu> open (tap)", turned
        // into "<menu> pull" once the finger moves it, "<menu> close",
        // "<menu> fold (swipe)")
        menu._a13FrameTag = tag;
        // after GNOME's menu manager took its grab: the finger's own
        // grab goes over it
        menu.connectObject('open-state-changed', (m, open) => {
            if (open) {
                Frames.begin(`${tag} open (tap)`);
                this._follow(m);
                if (this._pull?.menu !== m)
                    Frames.end(`${tag} open (tap)`);
            } else {
                this._end(false);
                if (!Frames.isOpen(`${tag} fold`))
                    Frames.pulse(`${tag} close`);
            }
        }, this);
        this._swipeUp(menu);
    }

    _remove(menu) {
        if (!this._menus.includes(menu))
            return;
        if (this._pull?.menu === menu)
            this._end(false);
        this._menus = this._menus.filter(m => m !== menu);
        menu.disconnectObject(this);
        const bp = menu._boxPointer;
        if (bp?._a13Swipe) {
            bp.remove_action(bp._a13Swipe);
            bp._a13Swipe = null;
        }
    }

    destroy() {
        this._end(false);
        for (const menu of [...this._menus])
            this._remove(menu);
        if (pullDown === this)
            pullDown = null;
    }

    // from the touch (or the click) that opened the menu, until it ends
    _follow(menu) {
        const event = Clutter.get_current_event();
        const T = Clutter.EventType;
        if (!event || ![T.TOUCH_BEGIN, T.BUTTON_PRESS].includes(event.type()) || !animationsOn())
            return;
        this._end(false);
        const bp = menu._boxPointer;
        const catcher = new Clutter.Actor({
            reactive: true,
            width: global.stage.width,
            height: global.stage.height,
        });
        Main.layoutManager.uiGroup.add_child(catcher);
        this._pull = {
            menu,
            bp,
            catcher,
            startY: event.get_coords()[1],
            tracking: false,
            velocity: new Velocity(),
        };
        catcher.connect('event', (actor, ev) => this._event(ev));
        const grab = this._pull.grab = global.stage.grab(catcher);
        // (another grab over it, the ear's cover: the finger's end will not
        // come here, touchGrabs.js)
        whenRevoked(grab, () => {
            if (this._pull?.grab === grab)
                this._end(false, true);
        });
        // (GNOME's open has set the spring going: a faint bubble only, the
        // finger decides the rest)
        bp._a13Tracking = true;
        boxSpring(bp).settle(PEEK, OPEN);
    }

    _event(event) {
        const pull = this._pull;
        if (!pull)
            return Clutter.EVENT_PROPAGATE;
        const T = Clutter.EventType;
        const type = event.type();
        // (one finger: GJS gives every event's sequence a wrapper of its
        // own, they cannot be compared; a second finger ends the pull too)
        if (type === T.TOUCH_UPDATE || type === T.MOTION) {
            this._move(event.get_coords()[1], event.get_time());
            return Clutter.EVENT_STOP;
        }
        if (type === T.TOUCH_END || type === T.BUTTON_RELEASE) {
            this._end(true);
            return Clutter.EVENT_STOP;
        }
        if (type === T.TOUCH_CANCEL) {
            this._end(false);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_STOP;
    }

    _move(y, time) {
        const pull = this._pull;
        pull.velocity.add(y, time);
        if (!pull.tracking) {
            if (Math.abs(y - pull.startY) < mm(PULL_START_MM))
                return;
            pull.tracking = true;
            Frames.relabel(`${pull.menu._a13FrameTag} open (tap)`, `${pull.menu._a13FrameTag} pull`);
            const spring = boxSpring(pull.bp);
            spring.stop();
            pull.base = spring.progress;
            pull.baseY = y;
        }
        const p = pull.base + (y - pull.baseY) / pullSpan(pull.bp);
        boxSpring(pull.bp).progress = rubber(p);
        // a tick when a release here would open it (once per crossing)
        const past = boxSpring(pull.bp).progress >= PULL_OPEN;
        if (past && !pull.past)
            tick('confirm');
        pull.past = past;
    }

    // released: open or fold back; dropped: as it was; `undone`: another
    // grab took the finger, the menu closed again
    _end(released, undone = false) {
        const pull = this._pull;
        if (!pull)
            return;
        this._pull = null;
        Frames.end(`${pull.menu._a13FrameTag} open (tap)`);
        Frames.end(`${pull.menu._a13FrameTag} pull`);
        pull.grab?.dismiss();
        pull.catcher.destroy();
        pull.bp._a13Tracking = false;
        if (undone) {
            if (pull.menu.isOpen)
                pull.menu.close(BoxPointer.PopupAnimation.FULL);
            return;
        }
        // a tap (or the touch taken away): open
        if (!pull.tracking) {
            if (pull.menu.isOpen)
                openBox(pull.bp);
            return;
        }
        const speed = pull.velocity.get();
        const spring = boxSpring(pull.bp);
        const open = released
            ? speed > FLICK || (speed > -FLICK && spring.progress >= PULL_OPEN)
            : true;
        const velocity = speed * 1000 / pullSpan(pull.bp);
        if (open && pull.menu.isOpen) {
            openBox(pull.bp, null, velocity);
        } else if (pull.menu.isOpen) {
            spring._velocity = velocity;
            pull.menu.close(BoxPointer.PopupAnimation.FULL);
        }
    }

    // a swipe up on the open menu's background folds it with the finger
    _swipeUp(menu) {
        const bp = menu._boxPointer;
        const pan = new Clutter.PanGesture({pan_axis: Clutter.PanAxis.Y});
        pan.set_begin_threshold(mm(PULL_START_MM));
        pan.connect('should-handle-sequence', (gesture, event) => {
            if (gesture.get_n_points() > 0 || !menu.isOpen || !animationsOn())
                return false;
            for (let a = global.stage.get_event_actor(event); a && a !== bp; a = a.get_parent()) {
                if (a instanceof St.ScrollView || a instanceof St.Entry ||
                    a.constructor.name === 'Slider' || a.constructor.name === 'QuickSlider')
                    return false;
            }
            return true;
        });
        let state = null;
        pan.connect('recognize', gesture => {
            Frames.begin(`${menu._a13FrameTag} fold (swipe)`);
            const spring = boxSpring(bp);
            state = {
                startY: gesture.get_centroid_abs().y,
                base: spring.progress,
                velocity: new Velocity(),
            };
            bp._a13Tracking = true;
            spring.stop();
        });
        pan.connect('pan-update', gesture => {
            if (!state)
                return;
            const y = gesture.get_centroid_abs().y;
            state.velocity.add(y, Clutter.get_current_event_time() || undefined);
            const p = state.base + Math.min(y - state.startY, 0) / pullSpan(bp);
            boxSpring(bp).progress = rubber(p);
            // a tick when a release here would fold it (once per crossing)
            const past = boxSpring(bp).progress <= 1 - CLOSE_LIFT;
            if (past && !state.past)
                tick('confirm');
            state.past = past;
        });
        const finish = released => {
            if (!state)
                return;
            const speed = state.velocity.get();
            state = null;
            Frames.end(`${menu._a13FrameTag} fold (swipe)`);
            bp._a13Tracking = false;
            const spring = boxSpring(bp);
            const velocity = speed * 1000 / pullSpan(bp);
            const close = released &&
                (speed < -FLICK || (speed < FLICK && spring.progress <= 1 - CLOSE_LIFT));
            if (close && menu.isOpen) {
                spring._velocity = velocity;
                menu.close(BoxPointer.PopupAnimation.FULL);
            } else if (menu.isOpen) {
                openBox(bp, null, velocity);
            }
        };
        pan.connect('end', () => finish(true));
        pan.connect('cancel', () => finish(false));
        bp.add_action(pan);
        bp._a13Swipe = pan;
    }
}
