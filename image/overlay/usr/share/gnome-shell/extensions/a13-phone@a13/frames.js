// SPDX-License-Identifier: GPL-2.0-or-later
// The frame meter: how smooth the animations are, in the journal; and
// the watch (below), always on, a line for a slow one only. The meter is off
// unless $XDG_RUNTIME_DIR/a13-phone-frames exists (touch it or remove it,
// no restart: a file monitor, no timer, sees it). Off it costs nothing per
// frame: no signal of the stage is connected, and the gesture code's marks
// (begin/end below) are one null check each.
//
// On, every frame of the stage is recorded: when it reached the panel (the
// onscreen's frame callback, Cogl's presentation time of the page flip; on
// a screen without one, the headless tests', the end of the paint stands
// in) and how long the Shell's main thread worked on it (from the frame
// clock's dispatch, before-update, to after-paint: the layout up to
// before-paint, the paint after it). The frames are put in stretches named
// by what animates: the gesture code marks a stretch's beginning and its
// end (the finger let go), GNOME's own animations by their signals (the
// overview's showing/shown/hiding/hidden, the window manager's map and
// destroy, the app grid's and the workspaces' swipe trackers); after its
// end a stretch takes the frames until the stage is still (IDLE_MS
// without a frame), so the settling after a release is in it. At a
// stretch's close one journal line:
//   a13-phone: frames: <label>: N frames over T ms, mean X ms, p95 Y ms,
//   max Z ms, missed M, longest gap G ms, CPU per frame p95 C ms, first
//   frame F ms, layout p95 L ms, paint p95 P ms, pauses K, refresh R Hz,
//   clock vblank|presented|paint
// X/Y/Z: the time between two frames on the panel; missed: those longer
// than 1.5 refresh periods; a time over PAUSE_MS is a pause (a finger held
// still, nothing to draw), left out of X/Y/Z/M and counted in K, but G is
// the longest of all; first frame: from the mark to the first frame on the
// panel (a touch's answer). Every 60 s while on, the same line for all the
// minute's frames ("all 60 s", with the stretches closed in it).
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const FLAG = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'a13-phone-frames']);
const IDLE_MS = 100;        // still this long after its end: a stretch closes
const FIRST_WAIT_MS = 1000; // an ended stretch waits this long for a first frame
const AFTER_END_MS = 3000;  // and closes this long after its end at the latest
const OPEN_MAX_MS = 20000;  // a stretch never ended closes after this
const PAUSE_MS = 250;       // a longer time between two frames is a pause
const SUMMARY_S = 60;

const now = () => GLib.get_monotonic_time() / 1000;

let meter = null;
let watch = null;

// the gesture code's marks: a stretch begins (again, if it is settling),
// ends (it closes once the stage is still), begins and ends `ms` later
export function begin(label) {
    meter?.begin(label);
    watch?.begin(label, true);
}

export function end(label) {
    meter?.end(label);
    watch?.end(label);
}

export function pulse(label, ms = 0) {
    meter?.pulse(label, ms);
    watch?.pulse(label, ms, true);
}

// an open stretch gets another name (a menu's opening turned into a pull)
export function relabel(from, to) {
    meter?.relabel(from, to);
    watch?.relabel(from, to);
}

// an open stretch dropped, no line (a press that became a swipe)
export function discard(label) {
    meter?.discard(label);
    watch?.discard(label);
}

export function isOpen(prefix) {
    return (meter?.isOpen(prefix) || watch?.isOpen(prefix)) ?? false;
}

function percentile(values, p) {
    if (!values.length)
        return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

const ms = v => v.toFixed(1);

function record() {
    return {pres: [], cpu: [], layout: [], paint: []};
}

function line(label, rec, refresh, clock, extra = '') {
    const {pres} = rec;
    const intervals = [];
    let gap = 0, pauses = 0;
    for (let i = 1; i < pres.length; i++) {
        const d = pres[i] - pres[i - 1];
        gap = Math.max(gap, d);
        if (d > PAUSE_MS)
            pauses++;
        else
            intervals.push(d);
    }
    const mean = intervals.length ? intervals.reduce((a, b) => a + b, 0) / intervals.length : 0;
    const missed = intervals.filter(d => d > 1.5 * refresh).length;
    const span = pres.length ? pres[pres.length - 1] - pres[0] : 0;
    const first = rec.start !== undefined && pres.length
        ? `, first frame ${ms(Math.max(0, pres[0] - rec.start))} ms` : '';
    return `a13-phone: frames: ${label}: ${pres.length} frames over ${Math.round(span)} ms, ` +
        `mean ${ms(mean)} ms, p95 ${ms(percentile(intervals, 0.95))} ms, ` +
        `max ${ms(intervals.length ? Math.max(...intervals) : 0)} ms, missed ${missed}, ` +
        `longest gap ${ms(gap)} ms, CPU per frame p95 ${ms(percentile(rec.cpu, 0.95))} ms` +
        `${first}, layout p95 ${ms(percentile(rec.layout, 0.95))} ms, ` +
        `paint p95 ${ms(percentile(rec.paint, 0.95))} ms, pauses ${pauses}, ` +
        `refresh ${Math.round(1000 / refresh)} Hz, clock ${clock}${extra}`;
}

// GNOME's own animations, by their signals, for the meter and the watch
// (the target's begin/end/pulse, with `false`: not a touch's)
function hook(target) {
    const overview = Main.overview;
    const unless = (prefixes, fn) => () => {
        if (!prefixes.some(p => target.isOpen(p)))
            fn();
    };
    overview.connectObject(
        'showing', unless(['overview', 'app grid'], () => target.begin('overview open (tap)', false)),
        'shown', () => target.end('overview open (tap)'),
        'hiding', unless(['overview', 'app grid'], () => target.begin('overview close (tap)', false)),
        'hidden', () => target.end('overview close (tap)'), target);
    const controls = overview._overview?.controls;
    // the dash's apps button, a search: the overview's state moves
    controls?._stateAdjustment?.connectObject('notify::value',
        unless(['overview', 'app grid'], () => target.pulse('overview state (other)', 0, false)), target);
    const grid = controls?._appDisplay;
    grid?._swipeTracker?.connectObject(
        'begin', () => target.begin('app grid page swipe', false),
        'end', () => target.end('app grid page swipe'), target);
    // the pages' scroll without a swipe: the page dots, a drag, a new page
    // (a plain handler: GNOME's tracker of connectObject() reached for the
    // adjustment once it was gone, at the Shell's exit)
    const adjustment = grid?._adjustment;
    if (adjustment) {
        target._scrollHandler = [adjustment, adjustment.connect('notify::value',
            unless(['app grid page swipe'], () => target.pulse('app grid scroll', 0, false)))];
    }
    controls?._workspacesDisplay?._swipeTracker?.connectObject(
        'begin', () => target.begin('overview workspace swipe', false),
        'end', () => target.end('overview workspace swipe'), target);
    // GNOME's own swipe (a touchpad's); the phone's one finger is gestures.js'
    Main.wm._workspaceAnimation?._swipeTracker?.connectObject(
        'begin', () => target.begin('app switch swipe (gnome)', false),
        'end', () => target.end('app switch swipe (gnome)'), target);
    const normal = actor =>
        actor?.meta_window?.get_window_type() === Meta.WindowType.NORMAL;
    global.window_manager.connectObject(
        'map', (wm, actor) => {
            if (normal(actor))
                target.pulse('app open', 250, false);
        },
        'destroy', (wm, actor) => {
            if (normal(actor))
                target.pulse('app close', 250, false);
        },
        'switch-workspace', unless(['app switch swipe'], () => target.pulse('workspace slide', 250, false)),
        target);
    // the views are new after a change of the screen (a turn)
    Main.layoutManager.connectObject('monitors-changed', () => {
        target.monitorsChanged?.();
        if (!target.isOpen('rotation'))
            target.pulse('rotation (display change)', 0, false);
    }, target);
}

function unhook(target) {
    const controls = Main.overview._overview?.controls;
    if (target._scrollHandler) {
        const [adjustment, id] = target._scrollHandler;
        target._scrollHandler = null;
        try {
            adjustment.disconnect(id);
        } catch {
            // (gone)
        }
    }
    for (const object of [Main.overview, controls?._stateAdjustment,
        controls?._appDisplay?._swipeTracker,
        controls?._workspacesDisplay?._swipeTracker,
        Main.wm._workspaceAnimation?._swipeTracker,
        global.window_manager, Main.layoutManager])
        object?.disconnectObject(target);
}

class Meter {
    constructor() {
        this._open = new Map();     // label -> stretch (a record with start, ended)
        this._views = new Map();    // stage view -> {onscreen, closure, clock}
        this._minute = record();
        this._closed = 0;           // stretches closed this minute
        this._refresh = 1000 / 60;
        this._clock = 'paint';
        this._last = 0;             // the last frame's paint or presentation
        this._update = null;        // this frame's before-update, before-paint
        this._painting = null;
        this._checkId = 0;
        const stage = global.stage;
        stage.connectObject(
            'before-update', () => {
                this._update ??= now();
            },
            'before-paint', () => {
                this._painting ??= now();
            },
            'after-paint', (s, view) => this._painted(view),
            // (a frame without a paint, no damage: the next one starts anew)
            'after-update', () => {
                this._update = null;
                this._painting = null;
            }, this);
        hook(this);
        this._summaryId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, SUMMARY_S, () => {
            this._summary();
            this._expire();
            return GLib.SOURCE_CONTINUE;
        });
        console.log('a13-phone: frames: meter on');
    }

    destroy() {
        for (const label of [...this._open.keys()])
            this._close(label, ' (meter off)');
        this._summary();
        if (this._checkId)
            GLib.source_remove(this._checkId);
        this._checkId = 0;
        GLib.source_remove(this._summaryId);
        global.stage.disconnectObject(this);
        unhook(this);
        this._detachAll();
        console.log('a13-phone: frames: meter off');
    }

    monitorsChanged() {
        this._detachAll();
    }

    // the onscreen's frame callback gives the presentation times; the
    // onscreen is held while it has the callback (Cogl frees a closure with
    // its onscreen: it must not go before the callback is removed)
    _attach(view) {
        let entry = this._views.get(view);
        if (entry)
            return entry;
        entry = {onscreen: null, closure: null, clock: 'paint'};
        try {
            const onscreen = view.get_onscreen();
            if (onscreen instanceof Cogl.Onscreen) {
                entry.closure = onscreen.add_frame_callback((o, event, info) =>
                    this._presentedOn(entry, event, info));
                entry.onscreen = onscreen;
                entry.clock = 'presented';
            }
        } catch (e) {
            console.warn(`a13-phone: frames: no frame callback: ${e.message}`);
        }
        const rate = view.get_refresh_rate();
        if (rate > 1)
            this._refresh = 1000 / rate;
        this._views.set(view, entry);
        return entry;
    }

    _detachAll() {
        for (const entry of this._views.values()) {
            if (entry.closure)
                entry.onscreen.remove_frame_callback(entry.closure);
        }
        this._views.clear();
    }

    _presentedOn(entry, event, info) {
        if (event !== Cogl.FrameEvent.COMPLETE)
            return;
        const t = now();
        let at = info.get_presentation_time_us() / 1000;
        if (!(at > 0) || Math.abs(at - t) > 1000)
            at = t;
        else
            entry.clock = info.is_hw_clock() ? 'vblank' : 'presented';
        this._clock = entry.clock;
        const rate = info.get_refresh_rate();
        if (rate > 1)
            this._refresh = 1000 / rate;
        this._presented(at);
    }

    _presented(at) {
        this._last = now();
        this._minute.pres.push(at);
        for (const stretch of this._open.values())
            stretch.pres.push(at);
    }

    _painted(view) {
        const t = now();
        const entry = this._attach(view);
        if (this._update !== null) {
            const painting = this._painting ?? t;
            const cpu = t - this._update, layout = painting - this._update, paint = t - painting;
            for (const rec of [this._minute, ...this._open.values()]) {
                rec.cpu.push(cpu);
                rec.layout.push(layout);
                rec.paint.push(paint);
            }
        }
        if (!entry.closure) {
            this._clock = 'paint';
            this._presented(t);
        }
        this._last = t;
    }

    begin(label) {
        const stretch = this._open.get(label);
        if (stretch) {
            stretch.ended = null;
            return;
        }
        this._open.set(label, {...record(), start: now(), ended: null});
    }

    end(label) {
        const stretch = this._open.get(label);
        if (!stretch)
            return;
        stretch.ended = Math.max(stretch.ended ?? 0, now());
        this._watch();
    }

    pulse(label, duration = 0) {
        this.begin(label);
        const stretch = this._open.get(label);
        stretch.ended = now() + duration;
        this._watch();
    }

    relabel(from, to) {
        const stretch = this._open.get(from);
        if (!stretch || this._open.has(to))
            return;
        this._open.delete(from);
        this._open.set(to, stretch);
    }

    discard(label) {
        this._open.delete(label);
    }

    isOpen(prefix) {
        for (const label of this._open.keys()) {
            if (label.startsWith(prefix))
                return true;
        }
        return false;
    }

    // ended stretches close once the stage is still
    _watch() {
        if (this._checkId)
            return;
        this._checkId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            const t = now();
            let waiting = false;
            for (const [label, stretch] of [...this._open]) {
                if (stretch.ended === null)
                    continue;
                const since = t - stretch.ended;
                const still = t - Math.max(stretch.ended, this._last) > IDLE_MS &&
                    (stretch.pres.length > 0 || since > FIRST_WAIT_MS);
                if (still || since > AFTER_END_MS)
                    this._close(label);
                else
                    waiting = true;
            }
            if (waiting)
                return GLib.SOURCE_CONTINUE;
            this._checkId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    _expire() {
        const t = now();
        for (const [label, stretch] of [...this._open]) {
            if (stretch.ended === null && t - stretch.start > OPEN_MAX_MS)
                this._close(label, ' (no end)');
        }
    }

    _close(label, why = '') {
        const stretch = this._open.get(label);
        this._open.delete(label);
        this._closed++;
        console.log(line(label, stretch, this._refresh, this._clock, why));
    }

    _summary() {
        const minute = this._minute;
        this._minute = record();
        const closed = this._closed;
        this._closed = 0;
        if (minute.pres.length || closed)
            console.log(line(`all ${SUMMARY_S} s`, minute, this._refresh, this._clock, `, stretches ${closed}`));
    }
}

// The watch: always on (unless $XDG_RUNTIME_DIR/a13-phone-noslow exists at
// login), one journal line per slow stretch, nothing else:
//   a13-phone: slow: <label> <T> ms, <M>/<N> missed, worst <W> ms at <A>
//   ms[, first frame <F> ms]
// for a stretch (the same labels as the meter's) with more than SLOW_SHARE
// of its frames missed (at least two) or a frame over SLOW_FRAME_MS, or,
// begun by a touch (the gesture code's marks), a first frame later than
// SLOW_FIRST_MS after it. T: from the mark to the last frame; missed and
// worst as the meter's (the time between two paints; a pause over PAUSE_MS
// is left out); A: when the worst frame was painted, from the mark (to
// line it up with the journal's other lines: what ran then). At most a line a second: the ones in between are counted
// and one line says how many, and of what.
// Its cost: idle, nothing (GNOME's signals it listens to fire only when
// something moves; no stage signal, no timer); while a stretch is open, a
// handler on the stage's after-paint doing a few sums per frame (no array,
// no record), a 50 ms timer from a stretch's end until the stage is still.
const NOSLOW = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'a13-phone-noslow']);
const SLOW_SHARE = 0.1;
const SLOW_FRAME_MS = 50;
const SLOW_FIRST_MS = 120;
const LINE_EVERY_MS = 1000;

class Watch {
    constructor() {
        this._open = new Map();     // label -> stretch
        this._list = [];            // the same stretches (iterated per frame)
        this._refresh = 1000 / 60;
        this._view = null;
        this._painted = false;      // the stage's after-paint connected
        this._checkId = 0;
        this._lineAt = -LINE_EVERY_MS;
        this._dropped = 0;
        this._droppedLabels = new Set();
        this._flushId = 0;
        hook(this);
    }

    destroy() {
        unhook(this);
        this._open.clear();
        this._list = [];
        this._paint(false);
        for (const id of [this._checkId, this._flushId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._checkId = this._flushId = 0;
    }

    monitorsChanged() {
        this._view = null;
    }

    begin(label, touch = false) {
        const stretch = this._open.get(label);
        if (stretch) {
            stretch.ended = null;
            return;
        }
        const t = now();
        const fresh = {label, touch, start: t, ended: null, frames: 0, missed: 0, worst: 0, worstAt: 0, prev: 0,
            first: -1, last: t};
        this._open.set(label, fresh);
        this._list.push(fresh);
        this._paint(true);
    }

    end(label) {
        const stretch = this._open.get(label);
        if (!stretch)
            return;
        stretch.ended = Math.max(stretch.ended ?? 0, now());
        this._watch();
    }

    pulse(label, duration = 0, touch = false) {
        this.begin(label, touch);
        this._open.get(label).ended = now() + duration;
        this._watch();
    }

    relabel(from, to) {
        const stretch = this._open.get(from);
        if (!stretch || this._open.has(to))
            return;
        this._open.delete(from);
        stretch.label = to;
        this._open.set(to, stretch);
    }

    discard(label) {
        const stretch = this._open.get(label);
        if (!stretch)
            return;
        this._drop(stretch);
    }

    isOpen(prefix) {
        for (const label of this._open.keys()) {
            if (label.startsWith(prefix))
                return true;
        }
        return false;
    }

    _paint(on) {
        if (on === this._painted)
            return;
        this._painted = on;
        if (on)
            global.stage.connectObject('after-paint', (stage, view) => this._frame(view), this);
        else
            global.stage.disconnectObject(this);
    }

    _frame(view) {
        const t = now();
        if (view !== this._view) {
            this._view = view;
            const rate = view?.get_refresh_rate?.() ?? 0;
            if (rate > 1)
                this._refresh = 1000 / rate;
        }
        const late = 1.5 * this._refresh;
        const list = this._list;
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (s.prev) {
                const d = t - s.prev;
                if (d <= PAUSE_MS) {
                    if (d > s.worst) {
                        s.worst = d;
                        s.worstAt = t - s.start;
                    }
                    if (d > late)
                        s.missed++;
                }
            } else {
                s.first = t - s.start;
            }
            s.frames++;
            s.prev = s.last = t;
            // never ended (a lost end): closed by the watch's timer
            if (s.ended === null && t - s.start > OPEN_MAX_MS) {
                s.ended = t - AFTER_END_MS;
                this._watch();
            }
        }
    }

    _drop(stretch) {
        this._open.delete(stretch.label);
        const i = this._list.indexOf(stretch);
        if (i >= 0)
            this._list.splice(i, 1);
        if (!this._list.length)
            this._paint(false);
    }

    // ended stretches close once the stage is still (as the meter's)
    _watch() {
        if (this._checkId)
            return;
        this._checkId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            const t = now();
            let waiting = false;
            for (const s of [...this._list]) {
                if (s.ended === null)
                    continue;
                const since = t - s.ended;
                const still = t - Math.max(s.ended, s.last) > IDLE_MS &&
                    (s.frames > 0 || since > FIRST_WAIT_MS);
                if (still || since > AFTER_END_MS)
                    this._close(s);
                else
                    waiting = true;
            }
            if (waiting)
                return GLib.SOURCE_CONTINUE;
            this._checkId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    _close(s) {
        this._drop(s);
        if (!s.frames)
            return;
        const jank = (s.missed >= 2 && s.missed > SLOW_SHARE * s.frames) || s.worst > SLOW_FRAME_MS;
        const late = s.touch && s.first > SLOW_FIRST_MS;
        if (!jank && !late)
            return;
        this._line(s.label, `a13-phone: slow: ${s.label} ${Math.round(s.last - s.start)} ms, ` +
            `${s.missed}/${s.frames} missed, worst ${Math.round(s.worst)} ms at ${Math.round(s.worstAt)} ms` +
            `${s.touch ? `, first frame ${Math.round(s.first)} ms` : ''}`);
    }

    // at most a line a second
    _line(label, text) {
        const t = now();
        if (t - this._lineAt >= LINE_EVERY_MS && !this._flushId) {
            this._lineAt = t;
            console.log(text);
            return;
        }
        this._dropped++;
        this._droppedLabels.add(label);
        if (this._flushId)
            return;
        const wait = Math.max(1, Math.ceil(this._lineAt + LINE_EVERY_MS - t));
        this._flushId = GLib.timeout_add(GLib.PRIORITY_LOW, wait, () => {
            this._flushId = 0;
            this._lineAt = now();
            console.log(`a13-phone: slow: ${this._dropped} more in 1 s: ${[...this._droppedLabels].join(', ')}`);
            this._dropped = 0;
            this._droppedLabels.clear();
            return GLib.SOURCE_REMOVE;
        });
    }
}

// the flag file's watch (extension.js: one for the session)
export class Frames {
    constructor() {
        if (!GLib.file_test(NOSLOW, GLib.FileTest.EXISTS))
            watch = new Watch();
        this._file = Gio.File.new_for_path(FLAG);
        try {
            this._monitor = this._file.monitor_file(Gio.FileMonitorFlags.NONE, null);
            this._monitor.connect('changed', () => this._sync());
        } catch (e) {
            console.warn(`a13-phone: frames: no watch on ${FLAG}: ${e.message}`);
        }
        this._sync();
    }

    destroy() {
        this._monitor?.cancel();
        this._monitor = null;
        meter?.destroy();
        meter = null;
        watch?.destroy();
        watch = null;
    }

    _sync() {
        const on = GLib.file_test(FLAG, GLib.FileTest.EXISTS);
        if (on && !meter) {
            meter = new Meter();
        } else if (!on && meter) {
            meter.destroy();
            meter = null;
        }
    }
}

// for the tests: the watch's state (is a stage handler or a timer there)
export function watchState() {
    if (!watch)
        return null;
    return {open: [...watch._open.keys()], painted: watch._painted,
        timers: (watch._checkId ? 1 : 0) + (watch._flushId ? 1 : 0)};
}
