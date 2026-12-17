// SPDX-License-Identifier: GPL-2.0-or-later
// The screen's light for face unlock (faceUnlock.js drives it; a13-faced
// decides, light.py there has the reasons): in a dark room the screen
// lights the face.
// - The page: the PIN pad's whole page turns warm white under its keys
//   and words, and the pad's ink goes dark (a style class on the pad,
//   a13-pin-lit, and on the top bar, the curtain and the bottom bar's
//   handle and marks, a13-face-lit: plain
//   colours in stylesheet.css, nothing drawn per pixel, every part of the
//   pad on the same page). The ink changes under a veil of the page's own
//   colour that comes up over the pad and goes again, so the words never
//   flip from white to dark in sight: the pad melts into the light and
//   comes back out of it dark.
// - Ever brighter: from PAGE_FROM the page's white and the backlight rise
//   together, continuously, until a13-faced says the camera found a face
//   (Status 'seen', through seen()): then they hold, easing to a stop
//   rather than stopping dead. At the most (RISE_MS from the start, a
//   face never found) they reach PAGE_CAP and the backlight's `level`
//   share of its range (a13-faced's FILL_LEVEL: all of it) and stay there.
//   The rise starts soft and ends soft (EASE_MS each way); the backlight
//   moves in even steps of lightness (the cube root of the PWM duty), never
//   below the person's own level.
// - stop(): the pad melts into the page once more and comes back out of it
//   as the lock screen it was, and the backlight goes back to where it was,
//   evenly, both over OUT_MS. faceUnlock.js calls it on every end of an
//   attempt (a result, the pad closed, a cancel, the PIN typed, an error,
//   the extension off); the screen going off and a timer of its own end it
//   too, should all of those miss (MAX_ON_MS).
// The light and the lock screen's motion never share frames: the light
// comes (the veil, the rise) only once the curtain and the PIN pad are at
// rest, and it goes (the veil, the backlight's way back) only once the
// stage is still: after the pad's slide, GNOME's unlock and the session's
// first frames, after the curtain falling back over the pad
// (SETTLE_STILL_MS without a frame, SETTLE_MAX_MS at most). Until then it
// stays as it is. After a match the page slides away with the pad (it is
// part of the pad: no frame of its own), and the backlight follows once the
// session is open and still. While the light holds nothing is redrawn.
// The page is a plain actor with a background colour on the pad's scrim
// (above the curtain's picture, under the pad's words); the veil one more,
// over the pad. Both take the page's colour on each frame of the rise.
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const PAGE_TINT = [1.0, 0.97, 0.92]; // the page's warm white (shares of each channel)
const PAGE_FROM = 0.62;         // the page's lightness at the start: the dark ink reads
                                // there at 6:1, and a dark room gets no flash
const PAGE_CAP = 0.94;          // and at the brightest
const RISE_MS = 1400;           // the start to the brightest, a face never found
const EASE_MS = 250;            // the rise speeds up, slows down, and holds over this long
const WASH_IN_MS = 170;         // the veil up over the pad (the ink changes under it)
const REVEAL_IN_MS = 260;       // and away again, the dark pad on the page
const OUT_MS = 650;             // the light's way out: the veil and the backlight's way back,
                                // slow enough to be seen as a fade (220 ms read as a cut)
const WASH_OUT_MS = 260;        // its veil up (the rest of OUT_MS: away)
const BACKLIGHT_MS = 260;       // the backlight's ease (_ramp's default)
const MAX_ON_MS = 16000;        // whatever happens, off after this long
const SETTLE_STILL_MS = 120;    // the light goes once the stage drew nothing this long,
const SETTLE_MAX_MS = 1200;     // or after this long at most (something animating for good)
const SETTLE_CHECK_MS = 40;
const MOTION_MAX_MS = 1500;     // a start waits for the lock screen's motion this long at most

const clamp01 = x => Math.min(Math.max(x, 0), 1);
const easeInOut = t => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const nowUs = () => GLib.get_monotonic_time();
// the rise's top speed (share per ms) and its change (per ms²): RISE_MS
// from 0 to 1, EASE_MS of it speeding up and EASE_MS slowing down
const SPEED = 1 / (RISE_MS - EASE_MS);
const ACCEL = SPEED / EASE_MS;

function pageColor(p) {
    const l = PAGE_FROM + (PAGE_CAP - PAGE_FROM) * clamp01(p);
    const c = new Cogl.Color();
    c.init_from_4f(PAGE_TINT[0] * l, PAGE_TINT[1] * l, PAGE_TINT[2] * l, 1.0);
    return c;
}

export class FaceLight {
    constructor() {
        this._veil = null;          // over the pad, in the lock screen's group
        this._page = null;          // on the pad's scrim
        this._pad = null;           // the pad's screen the page lies on
        this._lit = false;          // the dark ink on (the style classes)
        this._shown = false;        // the light is on (or on its way out)
        this._fillOn = false;
        this._level = 1;
        this._seen = false;         // the camera found a face: hold
        this._p = 0;                // the rise: 0 (PAGE_FROM, the person's backlight) .. 1
        this._speed = 0;
        this._hold = false;
        this._timeline = null;
        this._backlights = null;    // [[backlight, level before]]
        this._rampBack = null;      // the way back under way: its targets
        this._rampId = 0;
        this._rampEnd = null;
        this._guardId = 0;
        this._powerId = 0;
        this._fillWait = null;      // the start, waiting for the motion's end
        this._settle = null;        // the light's end, waiting for a still stage
    }

    get active() {
        return !!(this._fillOn && (this._shown || this._fillWait));
    }

    // -- the actors ---------------------------------------------------------------
    _ensure() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return false;
        const group = Main.layoutManager.screenShieldGroup;
        const pad = this._padScreen(group);
        if (!this._veil) {
            this._veil = new Clutter.Actor({reactive: false, opacity: 0, visible: false});
            this._veil.connect('destroy', () => (this._veil = null));
        }
        if (!this._page) {
            this._page = new Clutter.Actor({reactive: false, visible: false});
            this._page.connect('destroy', () => (this._page = null));
        }
        // the veil over the pad (under the curtain)
        if (this._veil.get_parent() !== group || (pad && this._veil.get_previous_sibling() !== pad)) {
            this._veil.get_parent()?.remove_child(this._veil);
            if (pad)
                group.insert_child_above(this._veil, pad);
            else
                group.add_child(this._veil);
        }
        this._veil.set_position(0, 0);
        this._veil.set_size(monitor.width, monitor.height);
        // the page on the pad's scrim (above the curtain's picture, under
        // the pad's words; it slides with the pad)
        const scrim = pad?._scrim ?? null;
        if (this._page.get_parent() !== scrim) {
            this._page.get_parent()?.remove_child(this._page);
            scrim?.add_child(this._page);
        }
        this._page.set_position(0, 0);
        this._page.set_size(monitor.width, monitor.height);
        if (this._pad !== pad) {
            this._pad?.remove_style_class_name('a13-pin-lit');
            if (this._lit)
                pad?.add_style_class_name('a13-pin-lit');
            this._pad = pad;
        }
        this._paint();
        // the screen going off ends it all (the backlight back first)
        if (!this._powerId) {
            const mm = global.backend.get_monitor_manager();
            this._powerId = mm.connect('power-save-mode-changed', () => {
                if (mm.power_save_mode !== 0 && (this.active || this._settle || this._shown))
                    this.stop(true);
            });
        }
        return true;
    }

    _padScreen(group) {
        // the pad's own actor: the one holding its face slot
        const walk = actor => {
            if (actor instanceof St.Widget && actor.has_style_class_name?.('a13-pin-face'))
                return actor;
            for (const child of actor.get_children()) {
                const found = walk(child);
                if (found)
                    return found;
            }
            return null;
        };
        let a = group ? walk(group) : null;
        while (a && a.get_parent() !== group)
            a = a.get_parent();
        return a;
    }

    // the page's colour now (the page and the veil)
    _paint() {
        const c = pageColor(this._p);
        for (const actor of [this._page, this._veil]) {
            if (actor)
                actor.background_color = c;
        }
    }

    // what lies over the lock screen outside the pad (top chrome): the home
    // handle and the bottom bar's marks (gestures.js, bottomBar.js); `ink`
    // takes the dark ink, `fade` fades with the top bar while it changes
    // (the handle's bar itself, the marks' buttons: no one else sets their
    // opacity)
    _chrome() {
        const ink = [], fade = [];
        for (const top of Main.layoutManager.uiGroup.get_children()) {
            for (const actor of top.get_children?.() ?? []) {
                if (!(actor instanceof St.Widget))
                    continue;
                if (actor.has_style_class_name('a13-home-handle')) {
                    ink.push(actor);
                    fade.push(actor);
                } else if (actor.has_style_class_name('a13-bar-mark')) {
                    ink.push(actor);
                    fade.push(top);
                }
            }
        }
        return {ink, fade};
    }

    // the dark ink: on the pad, the top bar, the curtain (no shadow on the
    // page), the bottom bar's handle and marks
    _setLit(lit, soft = true) {
        const was = this._lit;
        this._lit = lit;
        const set = (actor, name) => {
            if (lit)
                actor?.add_style_class_name(name);
            else
                actor?.remove_style_class_name(name);
        };
        set(this._pad, 'a13-pin-lit');
        set(Main.panel, 'a13-face-lit');
        // (the curtain lies over the veil: its shadow crossfades, both ways;
        // a13-face-unlit carries the way back's transition, so it comes
        // first (St restyles at once), and goes once the veil has, the
        // paint then the same)
        const curtain = Main.screenShield?._lockDialogGroup;
        if (!lit && was && soft)
            curtain?.add_style_class_name('a13-face-unlit');
        else
            curtain?.remove_style_class_name('a13-face-unlit');
        set(curtain, 'a13-face-lit');
        for (const actor of this._chrome().ink)
            set(actor, 'a13-face-lit');
        if (this._page)
            this._page.visible = lit && !!this._page.get_parent();
    }

    // the veil up over the pad, the ink changed under it, the veil away;
    // the top bar and the bottom bar's marks fade out and back in with it.
    // done(): the veil gone
    _wash(lit, upMs, downMs, done = null) {
        const veil = this._veil;
        const faders = [Main.panel, ...this._chrome().fade].filter(Boolean);
        const down = () => {
            for (const actor of faders)
                actor.ease({opacity: 255, duration: downMs, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            veil.ease({
                opacity: 0, duration: downMs, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onStopped: finished => {
                    if (!finished)
                        return;
                    veil.hide();
                    done?.();
                },
            });
        };
        if (!veil || !veil.get_parent()?.mapped || !(upMs + downMs)) {
            // (the lock screen not on the stage, or at once: all now)
            veil?.remove_all_transitions();
            if (veil) {
                veil.opacity = 0;
                veil.hide();
            }
            for (const actor of faders) {
                actor.remove_transition('opacity');
                actor.opacity = 255;
            }
            this._setLit(lit, false);
            done?.();
            return;
        }
        veil.show();
        if (this._lit === lit) {
            // (the ink as wanted already: only the veil away)
            if (veil.opacity)
                down();
            else
                done?.();
            return;
        }
        const left = (255 - veil.opacity) / 255;
        for (const actor of faders)
            actor.ease({opacity: 0, duration: upMs * left, mode: Clutter.AnimationMode.EASE_IN_OUT_SINE});
        veil.ease({
            opacity: 255, duration: upMs * left, mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
            onStopped: finished => {
                if (!finished)
                    return;
                this._setLit(lit);
                down();
            },
        });
    }

    // -- the backlight -------------------------------------------------------------
    _backlightStart() {
        const manager = Main.brightnessManager;
        if (this._backlights)
            return;
        if (this._rampBack) {
            // (lit again on the way back: the person's levels are still
            // where the way back was going, not where it has got to)
            if (this._rampId) {
                GLib.source_remove(this._rampId);
                this._rampId = 0;
            }
            this._rampEnd = null;
            this._backlights = this._rampBack;
            this._rampBack = null;
            return;
        }
        this._backlights = global.backend.get_monitor_manager().get_monitors()
            .filter(m => m.is_active() && m.get_backlight())
            .map(m => [m.get_backlight(), m.get_backlight().brightness]);
        if (manager && this._backlights.length)
            manager._inhibitUpdates = true;
    }

    // a backlight's level at the rise's p: even in lightness from the
    // person's level l to the light's top (`level` of the range), never
    // below the person's; and the p of its level now
    _levelAt(b, l, p) {
        const lo = b.brightnessMin, hi = b.brightnessMax;
        const top = Math.max(l, Math.round(lo + clamp01(this._level) * (hi - lo)));
        if (!(hi > 0))
            return top;
        const a = Math.cbrt(Math.max(0, l) / hi), z = Math.cbrt(top / hi);
        return Math.max(l, Math.round(hi * (a + (z - a) * clamp01(p)) ** 3));
    }

    _pOfBacklight() {
        const first = this._backlights?.[0];
        if (!first)
            return 0;
        const [b, l] = first;
        const hi = b.brightnessMax;
        const top = this._levelAt(b, l, 1);
        if (!(hi > 0) || top <= l)
            return 0;
        const a = Math.cbrt(Math.max(0, l) / hi), z = Math.cbrt(top / hi);
        return clamp01((Math.cbrt(Math.max(0, b.brightness) / hi) - a) / (z - a));
    }

    _backlightBack() {
        const manager = Main.brightnessManager;
        if (!this._backlights)
            return;
        const back = this._backlights;
        this._backlights = null;
        this._rampBack = back;
        this._ramp(back.map(([b, l]) => [b, l]), () => {
            this._rampBack = null;
            if (manager && !this._backlights)
                manager._inhibitUpdates = false;
        }, OUT_MS, true);
    }

    // the backlight eased to its targets; even in lightness (`even`): the
    // ease runs over the cube root of the level (a share of the maximum)
    _ramp(targets, done = null, ms = BACKLIGHT_MS, even = false) {
        if (this._rampId)
            GLib.source_remove(this._rampId);
        const from = targets.map(([b]) => b.brightness);
        const t0 = nowUs();
        this._rampEnd = {targets, done};
        const step = () => {
            const t = clamp01((nowUs() - t0) / 1000 / ms);
            const e = easeInOut(t);
            targets.forEach(([b, to], i) => {
                let v;
                if (even && b.brightnessMax > 0) {
                    const max = b.brightnessMax;
                    const a = Math.cbrt(Math.max(0, from[i]) / max);
                    const z = Math.cbrt(Math.max(0, to) / max);
                    v = Math.round(max * (a + (z - a) * e) ** 3);
                } else {
                    v = Math.round(from[i] + (to - from[i]) * e);
                }
                if (t >= 1)
                    v = to;
                if (b.brightness !== v)
                    b.brightness = v;
            });
            if (t < 1)
                return GLib.SOURCE_CONTINUE;
            this._rampId = 0;
            this._rampEnd = null;
            done?.();
            return GLib.SOURCE_REMOVE;
        };
        this._rampId = GLib.timeout_add(GLib.PRIORITY_HIGH, 16, step);
        step();
    }

    // the running ramp's end at once (its levels set, its last step done)
    _rampNow() {
        if (this._rampId) {
            GLib.source_remove(this._rampId);
            this._rampId = 0;
        }
        const end = this._rampEnd;
        this._rampEnd = null;
        if (!end)
            return;
        for (const [b, to] of end.targets) {
            if (b.brightness !== to)
                b.brightness = to;
        }
        end.done?.();
    }

    // -- the rise ------------------------------------------------------------------
    // one frame (dt ms): the speed eases up to SPEED, eases down so that p
    // comes to rest at 1, or eases down to rest where it is (hold); the
    // page's colour and the backlight follow p. False: at rest
    _step(dt) {
        const brake = (this._speed * this._speed) / (2 * ACCEL);
        if (this._hold || 1 - this._p <= brake + 1e-6)
            this._speed = Math.max(0, this._speed - ACCEL * dt);
        else
            this._speed = Math.min(SPEED, this._speed + ACCEL * dt);
        this._p = clamp01(this._p + this._speed * dt);
        if (!this._hold && this._speed === 0 && 1 - this._p < 0.02)
            this._p = 1;
        this._paint();
        for (const [b, l] of this._backlights ?? []) {
            const v = this._levelAt(b, l, this._p);
            if (b.brightness !== v)
                b.brightness = v;
        }
        return this._speed > 0 || (!this._hold && this._p < 1);
    }

    _rise() {
        this._hold = this._seen;
        if (this._timeline)
            return;
        if (!this._step(0))
            return;
        // frame by frame on the stage's clock, until at rest
        const tl = new Clutter.Timeline({actor: global.stage, duration: 1000, repeat_count: -1});
        tl.connect('new-frame', () => {
            if (tl !== this._timeline)
                return;
            if (!this._step(Math.min(tl.get_delta(), 50)))
                this._stopRise();
        });
        this._timeline = tl;
        tl.start();
    }

    _stopRise() {
        const tl = this._timeline;
        this._timeline = null;
        tl?.stop();
    }

    _guard() {
        if (this._guardId)
            GLib.source_remove(this._guardId);
        this._guardId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, MAX_ON_MS, () => {
            this._guardId = 0;
            console.log('a13-phone: face light: still on after the longest time, off');
            this.stop();
            return GLib.SOURCE_REMOVE;
        });
    }

    // -- the light and the lock screen's motion ---------------------------------
    // what moves the lock screen now: the curtain, the PIN pad sliding, its
    // keys rising (their eases' transitions)
    _motion() {
        const pad = this._padScreen(Main.layoutManager.screenShieldGroup);
        return [Main.screenShield?._lockDialogGroup, pad, pad?._grid]
            .map(actor => actor?.get_transition?.('translation-y'))
            .filter(Boolean);
    }

    // fn() now, or once the lock screen is at rest (an idle turn after the
    // last of its eases; MOTION_MAX_MS at most); returns the wait (cancel())
    // or null when it ran
    _afterMotion(what, fn) {
        if (!this._motion().length) {
            fn();
            return null;
        }
        const t0 = nowUs();
        const wait = {transitions: [], idleId: 0, capId: 0};
        const disconnect = () => {
            for (const [t, id] of wait.transitions)
                t.disconnect(id);
            wait.transitions = [];
        };
        wait.cancel = () => {
            disconnect();
            for (const id of [wait.idleId, wait.capId]) {
                if (id)
                    GLib.source_remove(id);
            }
            wait.idleId = wait.capId = 0;
        };
        const go = why => {
            wait.cancel();
            console.log(`a13-phone: face light: ${what} ${(nowUs() - t0) / 1000 | 0} ms late, ${why}`);
            fn();
        };
        const watch = () => {
            disconnect();
            const moving = this._motion();
            if (moving.length) {
                wait.transitions = moving.map(t => [t, t.connect('stopped', () => watch())]);
                return;
            }
            if (!wait.idleId) {
                wait.idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    wait.idleId = 0;
                    go('after the lock screen\'s motion');
                    return GLib.SOURCE_REMOVE;
                });
            }
        };
        wait.capId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, MOTION_MAX_MS, () => {
            wait.capId = 0;
            go('the lock screen still moving');
            return GLib.SOURCE_REMOVE;
        });
        watch();
        return wait;
    }

    // -- the light -------------------------------------------------------------------
    // a13-faced's Status 'fill': the light comes and grows brighter (the
    // backlight up to `level` of its range at the most)
    fill(level) {
        if (!this._ensure())
            return;
        // (a light still going: it stays and comes back)
        this._cancelSettle();
        this._fillOn = true;
        this._level = level;
        this._guard();
        if (this._fillWait)
            return;
        if (this._shown) {
            // (lit again on its way out: on from where the backlight is)
            this._backlightStart();
            this._p = this._pOfBacklight();
            this._speed = 0;
            this._wash(true, WASH_IN_MS, REVEAL_IN_MS);
            this._rise();
            return;
        }
        this._fillWait = this._afterMotion('fill', () => {
            this._fillWait = null;
            if (!this._fillOn || !this._ensure())
                return;
            this._shown = true;
            this._p = 0;
            this._speed = 0;
            this._paint();
            this._backlightStart();
            this._wash(true, WASH_IN_MS, REVEAL_IN_MS);
            this._rise();
        });
    }

    // a13-faced's Status 'seen': a face found, the light holds (it may come
    // before 'fill': the light then holds where it starts)
    seen() {
        this._seen = true;
        this._hold = true;
    }

    // everything off: the page, the dark ink, the backlight back (softly).
    // The rise stops at once (and any start still waiting); the light stays
    // as it is until the stage is still, then goes; `now`: at once (the
    // screen off, the extension off)
    stop(now = false) {
        this._fillOn = false;
        this._seen = false;
        this._fillWait?.cancel();
        this._fillWait = null;
        this._stopRise();
        if (this._guardId) {
            GLib.source_remove(this._guardId);
            this._guardId = 0;
        }
        if (now) {
            this._cancelSettle();
            this._out(true);
            return;
        }
        if (this._settle)
            return;
        // nothing lit (an attempt in a lit room): nothing to wait for
        if (!this._backlights && !this._shown) {
            this._out(false);
            return;
        }
        const t0 = nowUs();
        const settle = {last: t0, paintId: 0, id: 0};
        settle.paintId = global.stage.connect('after-paint', () => {
            settle.last = nowUs();
        });
        settle.id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_CHECK_MS, () => {
            const t = nowUs();
            if ((t - settle.last) / 1000 < SETTLE_STILL_MS && (t - t0) / 1000 < SETTLE_MAX_MS)
                return GLib.SOURCE_CONTINUE;
            settle.id = 0;
            this._cancelSettle();
            const why = (t - settle.last) / 1000 >= SETTLE_STILL_MS
                ? 'the stage still' : 'the longest wait, the stage still drawing';
            console.log(`a13-phone: face light: out ${((t - t0) / 1000).toFixed(0)} ms after its end, ${why}`);
            this._out(false);
            return GLib.SOURCE_REMOVE;
        });
        this._settle = settle;
    }

    _cancelSettle() {
        const settle = this._settle;
        if (!settle)
            return;
        this._settle = null;
        global.stage.disconnect(settle.paintId);
        if (settle.id)
            GLib.source_remove(settle.id);
    }

    // the light goes: the pad melts into the page and comes back as it
    // was, the backlight goes back evenly (`now`: the page and the ink at
    // once)
    _out(now) {
        this._backlightBack();
        if (!this._shown && !this._lit)
            return;
        this._wash(false, now ? 0 : WASH_OUT_MS, now ? 0 : OUT_MS - WASH_OUT_MS, () => {
            if (this._fillOn)
                return;
            this._shown = false;
            Main.screenShield?._lockDialogGroup?.remove_style_class_name('a13-face-unlit');
            this._veil?.get_parent()?.remove_child(this._veil);
            this._page?.get_parent()?.remove_child(this._page);
        });
    }

    destroy() {
        this.stop(true);
        // the backlight goes back at once, and the brightness manager may
        // follow the light sensor and the person's slider again
        this._rampNow();
        if (this._powerId) {
            global.backend.get_monitor_manager().disconnect(this._powerId);
            this._powerId = 0;
        }
        this._setLit(false, false);
        this._veil?.destroy();
        this._page?.destroy();
        this._veil = this._page = this._pad = null;
    }
}
