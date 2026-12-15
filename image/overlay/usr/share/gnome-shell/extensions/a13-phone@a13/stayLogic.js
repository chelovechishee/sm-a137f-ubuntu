// SPDX-License-Identifier: GPL-2.0-or-later
// The smart screen timeout's decisions (smartStay.js does the Shell's
// side). No imports, so that tools/test-smart-stay.js runs it with gjs on
// a PC against a fake idle monitor and a fake clock.
//
// GNOME's own timeline, untouched: gsd-power dims the screen at half of
// idle-delay (measured in the twin, 12-08: idle-delay 60, SetDimming at
// 30 s), gnome-session turns the session idle at idle-delay, the Shell
// fades to black over 10 s and locks (lock-delay 0), the screen goes off.
//
// Two rules on top of it, only while the screen is on and unlocked, no
// call is on and nobody else holds an idle inhibitor (a video, a call,
// the lit lock screen):
//
// 1. Lying still (always on). From IDLE_START_MS of idleness the
//    accelerometer is sampled (smartStay.js, stillness.js). Once the phone
//    has lain still for its window, the screen dims at STILL_DIM_MS of
//    quiet and goes off (locked, as by the power key) at STILL_OFF_MS, and
//    never less than MIN_DIM_MS after it dimmed. "Quiet" counts from the
//    last touch or the last face seen. A touch, or the phone moved, brings
//    it back at once.
//
// 2. Looked at («Не гасить, пока смотрю», on by default).
//    LEAD_MS before GNOME would dim (and the phone not lying still), the
//    front camera looks once (a13-faced's Presence, ~0.1 s with a face,
//    ~0.7 s without): a face that looks at the screen and the screen
//    stays: an idle inhibitor is taken (the session's own way to say
//    "someone watches": gsd-power undims and does not dim, gnome-session
//    does not go idle). The camera looks again after the dim point's time
//    (28 s), then after BACKOFF_MS[0] (45 s), then every BACKOFF_MS[1]
//    (60 s) while each look finds a face (the screen is the big cost, the
//    camera the small one; a longer gap only costs screen time if the
//    person looks away with the phone in hand). No face (or the camera
//    busy, the switch off, CAP_MS since the last touch) while the
//    inhibitor is held: the screen dims now and goes off (locked, as by
//    the power key) after GNOME's own time from its dim to its idle, just
//    as it does without any of this. No face at the first look: GNOME dims
//    by itself LEAD_MS later. A touch lets the inhibitor go at once (the
//    touch itself is the activity then) and starts the gaps anew.
//    Put down while held (the still detector says lying still, or the
//    screen faces down for a few samples): let go at once, no waiting for
//    the next look; the screen dims now and goes off STILL_OFF_MS -
//    STILL_DIM_MS (15 s) later. Picked up again before that: undimmed, and
//    a look at GNOME's restarted dim point (LEAD_MS before it). The screen
//    facing down: no look at all (= no face). (No proximity sensor: the
//    touchscreen's ear detection is a call mode of its firmware,
//    proximity.js, not a sensor to poll.)
//    The inhibitor and not a reset of the idle time: mutter's
//    ResetIdletime is for its tests only (MUTTER_DEBUG_RESET_IDLETIME).
//    An inhibitor let go makes GNOME start its whole timeline anew (twin,
//    12-08: held 75 s, let go, SetDimming 30 s later), so after a held
//    look we turn the screen off ourselves instead of letting go.
export const DEFAULTS = {
    idleStartMs: 5000,
    stillDimMs: 15000,
    stillOffMs: 30000,
    minDimMs: 10000,
    leadMs: 2000,
    backoffMs: [45000, 60000],
    capMs: 5 * 60 * 1000,
    dimShare: 0.5,
};

// env: now(), timeout(ms, fn) -> id, cancel(id), idle (mutter's
// MetaIdleMonitor or a fake: add_idle_watch, add_user_active_watch,
// remove_watch, get_idletime), idleDelayMs() (0: never), sampling(on),
// dim(on), hold(on), screenOff(), presence() -> Promise of 'yes', 'no' or
// why not, log(text)
export class StayPolicy {
    constructor(env, opts = {}) {
        this.env = env;
        this.opts = {...DEFAULTS, ...opts};
        this.active = false;        // the screen on, unlocked, no call, no one else's inhibitor
        this.engaged = false;       // idle past idleStartMs: sampling, the rules at work
        this.still = false;
        this.faceDown = false;
        this.dimmed = null;         // why we dimmed: 'still', 'look', 'down'; null: not
        this.dimmedAt = 0;
        this.holding = false;
        this.checking = false;
        this.quietSince = 0;
        this.lastActivity = 0;
        this.gen = 0;               // bumped by every touch and stop: late answers are dropped
        this.lastLook = null;       // the last check: {result, ms}
        this.faceRun = 0;           // looks in a row that found a face (the gaps grow)
        this.putDownAt = 0;         // let go because put down (or face down): when
        this._watches = [];
        this._activeWatch = 0;
        this._timers = {};
    }

    // the screen on and unlocked, no call, no one else's idle inhibitor
    setActive(active) {
        if (active === this.active)
            return;
        this.active = active;
        if (active) {
            this._arm();
        } else {
            this._disarm();
            this._stop('inactive');
        }
    }

    // idle-delay changed (the dim point moves)
    reconfigure() {
        if (!this.active)
            return;
        this._disarm();
        this._arm();
    }

    destroy() {
        this.setActive(false);
    }

    get gnomeDimMs() {
        const d = this.env.idleDelayMs();
        return d > 0 ? d * this.opts.dimShare : 0;
    }

    get lookAtMs() {
        const dim = this.gnomeDimMs;
        return dim > 0 ? Math.max(dim - this.opts.leadMs, this.opts.idleStartMs) : 0;
    }

    _arm() {
        const idle = this.env.idle;
        this._watches.push(idle.add_idle_watch(this.opts.idleStartMs, () => this._quiet()));
        if (this.lookAtMs > 0)
            this._watches.push(idle.add_idle_watch(this.lookAtMs, () => this._look()));
        // (already idle that long: the watches fire at once)
    }

    _disarm() {
        for (const id of this._watches.splice(0))
            this.env.idle.remove_watch(id);
    }

    // idle reached idleStartMs: sample, and wait for a touch
    _quiet() {
        if (!this.active || this.engaged)
            return;
        this.engaged = true;
        const now = this.env.now();
        this.lastActivity = this.quietSince = now - this.env.idle.get_idletime();
        this.still = false;
        this._activeWatch = this.env.idle.add_user_active_watch(() => {
            this._activeWatch = 0;
            this._touched();
        });
        this.env.sampling(true);
    }

    _touched() {
        this.lastActivity = this.env.now();
        this._stop('touch');
    }

    // back to GNOME's plain timeline: nothing dimmed or held by us
    _stop(why) {
        this.gen++;
        for (const k of Object.keys(this._timers))
            this._cancel(k);
        if (this._activeWatch)
            this.env.idle.remove_watch(this._activeWatch);
        this._activeWatch = 0;
        if (this.engaged)
            this.env.sampling(false);
        this.engaged = false;
        this.still = false;
        this.faceDown = false;
        this.checking = false;
        this.faceRun = 0;
        this.putDownAt = 0;
        this._undim();
        if (this.holding) {
            this.holding = false;
            this.env.hold(false);
            this.env.log(`stay: let go (${why})`);
        }
    }

    _timer(key, ms, fn) {
        this._cancel(key);
        this._timers[key] = this.env.timeout(Math.max(0, ms), () => {
            delete this._timers[key];
            fn();
        });
    }

    _cancel(key) {
        if (this._timers[key] !== undefined)
            this.env.cancel(this._timers[key]);
        delete this._timers[key];
    }

    _dim(why) {
        if (this.dimmed)
            return;
        this.dimmed = why;
        this.dimmedAt = this.env.now();
        this.env.dim(true);
    }

    _undim() {
        if (!this.dimmed)
            return;
        this.dimmed = null;
        this.env.dim(false);
    }

    // ---- 1. lying still --------------------------------------------------

    // the still detector's verdict after every sample (info: for the log;
    // faceDown: the screen has faced down for a few samples)
    setStill(still, info = '', faceDown = false) {
        if (!this.engaged)
            return;
        this.faceDown = faceDown;
        const was = this.still;
        this.still = still;
        if (still && !was)
            this.env.log(`stay: lying still${info ? ` (${info})` : ''}`);
        if (this.holding && (still || faceDown))
            this._putDown(still ? 'put down' : 'face down', info);
        if (still) {
            this._stillStep();
            return;
        }
        this._cancel('still');
        if (faceDown && this.putDownAt) {
            // (still no longer, but face down: off as when put down)
            this._downStep();
            return;
        }
        if (this.dimmed === 'still' || this.dimmed === 'down') {
            this.env.log(`stay: moved${info ? ` (${info})` : ''}: the screen back`);
            this._cancel('down');
            this._undim();
            if (this.putDownAt)
                this._pickedUp();
        }
    }

    _stillStep() {
        if (!this.engaged || !this.still)
            return;
        const now = this.env.now();
        const o = this.opts;
        if (!this.dimmed) {
            const dimAt = this.quietSince + o.stillDimMs;
            if (now >= dimAt) {
                this.env.log(`stay: still: dim at ${((now - this.quietSince) / 1000).toFixed(1)} s quiet`);
                this._dim('still');
            } else {
                this._timer('still', dimAt - now, () => this._stillStep());
                return;
            }
        }
        const offAt = Math.max(this.quietSince + o.stillOffMs, this.dimmedAt + o.minDimMs);
        if (now >= offAt) {
            this.env.log(`stay: still: screen off at ${((now - this.quietSince) / 1000).toFixed(1)} s quiet`);
            this._stop('still: screen off');
            this.env.screenOff();
        } else {
            this._timer('still', offAt - now, () => this._stillStep());
        }
    }

    // ---- 2. looked at ------------------------------------------------------

    _look() {
        if (!this.active || this.checking)
            return;
        if (!this.engaged)
            this._quiet();
        if (this.still)
            return;            // the still rule has it
        if (this.faceDown) {
            this.env.log('stay: face down: no look');
            this._noFace();
            return;
        }
        const now = this.env.now();
        if (now - this.lastActivity >= this.opts.capMs) {
            this.env.log(`stay: ${Math.round((now - this.lastActivity) / 60000)} min without a touch: no more looks`);
            this._noFace();
            return;
        }
        const gen = this.gen;
        this.checking = true;
        const t0 = now;
        this.env.presence().then(result => {
            if (gen !== this.gen)
                return;         // a touch, the screen off, a lock meanwhile
            this.checking = false;
            const ms = this.env.now() - t0;
            this.lastLook = {result, ms};
            this.env.log(`stay: look: ${result} in ${Math.round(ms)} ms`);
            if (result === 'yes')
                this._face();
            else
                this._noFace();
        }, e => {
            if (gen !== this.gen)
                return;
            this.checking = false;
            this.env.log(`stay: look: ${e?.message ?? e}`);
            this._noFace();
        });
    }

    _face() {
        const now = this.env.now();
        this.quietSince = now;
        this._cancel('grace');
        if (this.dimmed === 'look')
            this._undim();
        if (!this.holding) {
            this.holding = true;
            this.env.hold(true);
        }
        // the still rule counts from now
        if (this.still)
            this._stillStep();
        // the next look: at the next dim point, then later and later
        // while a face keeps being there
        this.faceRun++;
        const gap = this.nextGapMs(this.faceRun);
        if (gap > 0)
            this._timer('look', gap, () => this._look());
    }

    // the time to the next look after `run` looks in a row found a face
    nextGapMs(run) {
        const first = this.lookAtMs;
        if (first <= 0)
            return 0;
        const b = this.opts.backoffMs ?? [];
        if (run <= 1 || !b.length)
            return first;
        return Math.max(first, b[Math.min(run - 2, b.length - 1)]);
    }

    // put down (or turned face down) while a look held the screen: let go
    // now, dim now, off STILL_OFF_MS - STILL_DIM_MS later
    _putDown(why, info) {
        const now = this.env.now();
        const o = this.opts;
        this.env.log(`stay: ${why} while looked at${info ? ` (${info})` : ''}: let go`);
        this.holding = false;
        this.env.hold(false);
        this._cancel('look');
        this._cancel('grace');
        this.faceRun = 0;
        this.putDownAt = now;
        // (the still rule counts as if quiet for STILL_DIM_MS: dim now, off
        // STILL_OFF_MS - STILL_DIM_MS later)
        this.quietSince = now - o.stillDimMs;
        if (!this.still)
            this._downStep();
    }

    _downStep() {
        const o = this.opts;
        this._dim('down');
        if (this._timers.down !== undefined)
            return;
        const offAt = Math.max(this.putDownAt + o.stillOffMs - o.stillDimMs, this.dimmedAt + o.minDimMs);
        this._timer('down', offAt - this.env.now(), () => {
            this.env.log('stay: put down: screen off');
            this._stop('put down: screen off');
            this.env.screenOff();
        });
    }

    // picked up again after a put-down: GNOME's timeline began anew when we
    // let go, so the look comes LEAD_MS before its new dim point
    _pickedUp() {
        const now = this.env.now();
        const at = this.putDownAt + this.lookAtMs;
        this.putDownAt = 0;
        this.quietSince = now;
        if (this.lookAtMs > 0)
            this._timer('look', at - now, () => this._look());
    }

    _noFace() {
        this.faceRun = 0;
        if (!this.holding)
            return;            // GNOME dims by itself, in LEAD_MS
        // as GNOME would: dim now, off after its time from dim to idle
        this._cancel('look');
        this._dim('look');
        const d = this.env.idleDelayMs();
        const grace = Math.max(d - this.gnomeDimMs, this.opts.minDimMs);
        this._timer('grace', grace, () => {
            this.env.log('stay: no face: screen off');
            this._stop('no face: screen off');
            this.env.screenOff();
        });
    }
}
