// SPDX-License-Identifier: GPL-2.0-or-later
// PC test of the smart screen timeout (the a13-phone extension's
// stillness.js and stayLogic.js):   gjs -m tools/test-smart-stay.js
// The still detector on synthetic noise and on the phone's recorded
// readings; the decisions against a fake idle monitor and a fake clock.
import {StillDetector, DEFAULTS as STILL} from '../image/overlay/usr/share/gnome-shell/extensions/a13-phone@a13/stillness.js';
import {StayPolicy} from '../image/overlay/usr/share/gnome-shell/extensions/a13-phone@a13/stayLogic.js';
import system from 'system';

let fails = 0;
let checks = 0;
function check(cond, what) {
    checks++;
    if (!cond) {
        fails++;
        print(`FAIL ${what}`);
    }
}

// a seeded generator (the tests repeat exactly)
let seed = 12345;
function rand() {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
}
function gauss() {
    const u = Math.max(rand(), 1e-9), v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// the phone's chip: 1 g = 16400 counts (scale 0.000598 m/s2 a count)
const COUNT = 0.000598 / 9.80665;

// ---- the still detector ------------------------------------------------------

// n samples every `every` ms from `pose` (g) with noise `sd` (g)
function feed(det, n, every, pose, sd, t0 = 0) {
    let r = false;
    for (let i = 0; i < n; i++)
        r = det.push(t0 + i * every, pose[0] + sd * gauss(), pose[1] + sd * gauss(), pose[2] + sd * gauss());
    return r;
}

const FACE_UP = [-0.0042, 0.0113, 1.0016];       // the phone's own three reads, averaged

{
    // the chip's noise on a table (recorded: x -72/-64/-72, y 192/192/180,
    // z 16424/16412/16428 counts): repeated with that spread
    const rec = [[-72, 192, 16424], [-64, 192, 16412], [-72, 180, 16428]];
    const det = new StillDetector();
    let r = false;
    for (let i = 0; i < 12; i++) {
        const s = rec[i % 3];
        r = det.push(i * 1000, s[0] * COUNT, s[1] * COUNT, s[2] * COUNT);
    }
    check(r && det.still, 'recorded table noise: still');
    check(det.sigma < 0.001, `recorded spread below 1 mg (${(det.sigma * 1000).toFixed(2)})`);
}
{
    const det = new StillDetector();
    check(!feed(det, 10, 1000, FACE_UP, 0.0004), 'still, but only 9 s');
    check(det.reason === 'too short', 'too short');
    check(det.push(10000, ...FACE_UP), 'still at 10 s');
}
{
    // the chip's noise, synthetic (0.4 mg), face up and face down, and on a
    // table sloping 10 degrees
    check(feed(new StillDetector(), 11, 1000, FACE_UP, 0.0004), 'face up, 0.4 mg');
    check(feed(new StillDetector(), 11, 1000, [0.01, -0.02, -0.999], 0.0004), 'face down');
    const s = Math.sin(10 * Math.PI / 180), c = Math.cos(10 * Math.PI / 180);
    check(feed(new StillDetector(), 11, 1000, [s, 0, c], 0.0004), 'sloping 10 deg');
    // four times the chip's noise (a washing machine next door): still
    check(feed(new StillDetector(), 11, 1000, FACE_UP, 0.0016), '1.6 mg: still');
}
{
    // held in the hand, flat: a few mg of tremor
    const det = new StillDetector();
    check(!feed(det, 20, 1000, FACE_UP, 0.008), 'held flat, 8 mg tremor: not still');
    check(det.reason === 'shaking' || det.reason === 'moved', `held: ${det.reason}`);
    check(!feed(new StillDetector(), 20, 1000, FACE_UP, 0.006), 'held flat, 6 mg: not still');
    // read in the hand at 45 degrees, however steady
    const a = 45 * Math.PI / 180;
    const d = new StillDetector();
    check(!feed(d, 20, 1000, [0, Math.sin(a), Math.cos(a)], 0.0004), 'at 45 deg: not still');
    check(d.reason === 'not flat', 'at 45 deg: not flat');
    // upright on a stand
    check(!feed(new StillDetector(), 20, 1000, [0, 1, 0.05], 0.0004), 'upright: not still');
    // in free fall or pushed: not 1 g
    const f = new StillDetector();
    check(!feed(f, 20, 1000, [0, 0, 0.7], 0.0004) && f.reason === 'not 1 g', 'not 1 g');
}
{
    // still, then nudged: at once not still, and 10 s more before still again
    const det = new StillDetector();
    check(feed(det, 12, 1000, FACE_UP, 0.0004), 'before the nudge');
    check(!det.push(12000, FACE_UP[0] + 0.06, FACE_UP[1], FACE_UP[2]), 'the nudge');
    check(det.reason === 'moved' || det.reason === 'too short', `nudged: ${det.reason}`);
    check(!feed(det, 9, 1000, FACE_UP, 0.0004, 13000), 'not yet still after 9 s');
    check(det.push(23000, ...FACE_UP), 'still again 10 s later');
}
{
    // a gap in the samples (the sampler paused) starts anew
    const det = new StillDetector();
    feed(det, 6, 1000, FACE_UP, 0.0004);
    check(!det.push(15000, ...FACE_UP), 'after a gap: not still');
    check(!feed(det, 9, 1000, FACE_UP, 0.0004, 16000), 'after the gap, 9 s');
    check(det.push(25000, ...FACE_UP), 'after the gap, 10 s');
}
{
    // a slow drift within the window (a phone sliding on a tilted tray) is
    // seen by the spread
    const det = new StillDetector();
    let r = false;
    for (let i = 0; i <= 12; i++)
        r = det.push(i * 1000, FACE_UP[0] + i * 0.0025, FACE_UP[1], FACE_UP[2]);
    check(!r, 'a drift of 2.5 mg a second: not still');
}
{
    // the threshold sits between the noise and the hand: over 500 windows
    // each, four times the chip's noise never fails it and an 8 mg tremor
    // never passes (11 samples a window: their spread wanders, so a tremor
    // near the limit passes now and then: the rates are printed)
    const rate = sd => {
        let n = 0;
        for (let k = 0; k < 500; k++)
            n += feed(new StillDetector(), 11, 1000, FACE_UP, sd) ? 1 : 0;
        return n / 500;
    };
    const rates = [0.0004, 0.0016, 0.003, 0.004, 0.005, 0.006, 0.008].map(sd => [sd, rate(sd)]);
    print(`still windows by noise (mg: share judged still): ${
        rates.map(([sd, r]) => `${sd * 1000}: ${r.toFixed(3)}`).join(', ')}`);
    check(rates[0][1] === 1 && rates[1][1] === 1, 'chip noise (x1, x4): always still');
    check(rates[6][1] === 0, 'an 8 mg tremor: never still');
    check(STILL.sigma === 0.005 && STILL.windowMs === 10000, 'defaults');
}
{
    // face down: two samples in a row within 40 deg of straight down
    const det = new StillDetector();
    det.push(0, 0.01, 0.02, -0.999);
    check(!det.faceDown, 'face down: not after one sample');
    det.push(1000, 0.3, 0.1, -0.9);
    check(det.faceDown, 'face down after two (18 deg off)');
    det.push(2000, 0, 0.7, -0.7);
    check(!det.faceDown, '45 deg off: not face down');
    det.push(3000, 0, 0, 1);
    det.push(4000, 0, 0, 1);
    check(!det.faceDown, 'face up: not face down');
    const f = new StillDetector();
    f.push(0, 0, 0, -0.3);
    f.push(1000, 0, 0, -0.3);
    check(!f.faceDown, 'falling (0.3 g): not face down');
}

// ---- the decisions ---------------------------------------------------------

// a fake clock with timers, and mutter's idle monitor on it
class World {
    constructor() {
        this.t = 0;
        this.lastInput = 0;
        this.timers = new Map();
        this.watches = new Map();
        this.nextId = 1;
        this.log = [];
        this.dimmed = false;
        this.held = false;
        this.sampling = false;
        this.offs = 0;
        this.looks = 0;
        this.idleDelay = 60000;
        this.answer = 'yes';
        this.answerMs = 1000;
        const w = this;
        this.idle = {
            add_idle_watch(ms, cb) {
                const id = w.nextId++;
                w.watches.set(id, {ms, cb, fired: w.idletime >= ms});
                if (w.idletime >= ms)
                    w.at(0, () => w.watches.has(id) && cb(w.idle, id));
                return id;
            },
            add_user_active_watch(cb) {
                const id = w.nextId++;
                w.watches.set(id, {ms: 0, cb});
                return id;
            },
            remove_watch(id) {
                w.watches.delete(id);
            },
            get_idletime() {
                return w.idletime;
            },
        };
        this.env = {
            now: () => this.t,
            timeout: (ms, fn) => this.at(ms, fn),
            cancel: id => this.timers.delete(id),
            idle: this.idle,
            idleDelayMs: () => this.idleDelay,
            sampling: on => (this.sampling = on),
            dim: on => (this.dimmed = on),
            hold: on => (this.held = on),
            screenOff: () => {
                this.offs++;
                this.policy.setActive(false);
            },
            presence: () => {
                this.looks++;
                const answer = this.answer;
                return new Promise(resolve => this.at(this.answerMs, () => resolve(answer)));
            },
            log: text => this.log.push(`${(this.t / 1000).toFixed(1)} ${text}`),
        };
        this.policy = new StayPolicy(this.env);
    }

    get idletime() {
        return this.t - this.lastInput;
    }

    at(ms, fn) {
        const id = this.nextId++;
        this.timers.set(id, {due: this.t + ms, fn});
        return id;
    }

    // time passes to `until` (ms), firing timers and idle watches in order
    run(until) {
        for (;;) {
            let next = null;
            for (const [id, tm] of this.timers) {
                if (tm.due <= until && (!next || tm.due < next[1].due))
                    next = [id, tm];
            }
            for (const [id, wa] of this.watches) {
                if (wa.ms > 0 && !wa.fired) {
                    const due = this.lastInput + wa.ms;
                    if (due <= until && (!next || due < next[1].due))
                        next = [id, {due, watch: wa}];
                }
            }
            if (!next)
                break;
            this.t = Math.max(this.t, next[1].due);
            if (next[1].watch) {
                next[1].watch.fired = true;
                next[1].watch.cb(this.idle, next[0]);
            } else {
                this.timers.delete(next[0]);
                next[1].fn();
            }
            drain();
        }
        this.t = until;
    }

    // a touch at the current time
    touch() {
        this.lastInput = this.t;
        for (const [id, wa] of [...this.watches]) {
            if (wa.ms === 0) {
                this.watches.delete(id);
                wa.cb(this.idle, id);
            } else {
                wa.fired = false;
            }
        }
        drain();
    }
}

// (the fake presence answers synchronously when its timer fires: no
// promise jobs to wait for between steps)
function drain() {
}

// a fake presence answer that settles synchronously when its timer fires
function syncPresence(w) {
    w.env.presence = () => {
        w.looks++;
        const answer = w.answer;
        const handlers = [];
        w.at(w.answerMs, () => handlers.forEach(([ok]) => ok(answer)));
        return {then: (ok, bad) => handlers.push([ok, bad])};
    };
}

function world() {
    const w = new World();
    syncPresence(w);
    w.policy.setActive(true);
    return w;
}

// the still detector's verdicts, as smartStay.js feeds them every second
function stillFrom(w, from, still) {
    for (let t = Math.ceil(from / 1000) * 1000; ; t += 1000) {
        w.run(t);
        if (t > 700000 || w.offs || !w.policy.active)
            break;
        if (w.policy.engaged)
            w.policy.setStill(typeof still === 'function' ? still(t) : still);
    }
}

{
    // lying still from the start: sampling at 5 s, dim at 15 s, off at 30 s
    const w = world();
    w.run(4999);
    check(!w.sampling, 'no sampling before 5 s');
    w.run(5000);
    check(w.sampling, 'sampling at 5 s');
    // still from 15 s on (the window of 10 s full)
    let dimAt = null;
    for (let t = 6000; t <= 40000 && !w.offs; t += 1000) {
        w.run(t);
        w.policy.setStill(t >= 15000);
        if (w.dimmed && dimAt === null)
            dimAt = t;
    }
    check(dimAt === 15000, `still: dim at 15 s (${dimAt})`);
    check(w.offs === 1 && w.t === 30000, `still: off at 30 s (${w.t})`);
    check(w.looks === 0, 'still: no camera');
    check(!w.sampling && !w.held, 'off: sampling stopped, nothing held');
}
{
    // still, dimmed, then moved: back at once; still again: dims again
    const w = world();
    w.answer = 'no';           // (nobody looks at 28 s, when it is moving)
    stillFrom(w, 5000, t => t >= 15000 && t < 20000 || t >= 30000);
    check(w.offs === 1, 'moved and still again: off in the end');
    const moved = w.log.find(l => l.includes('moved'));
    check(!!moved && moved.startsWith('20.0'), `moved at 20 s: ${moved}`);
    // after moving at 20 s and still again at 30 s: dim at once (quiet since 0),
    // off no sooner than 10 s after that dim
    check(w.t === 40000, `off 10 s after the second dim (${w.t})`);
}
{
    // a touch while dimmed: undimmed, sampling stops, and starts again 5 s later
    const w = world();
    for (let t = 5000; t <= 17000; t += 1000) {
        w.run(t);
        w.policy.setStill(t >= 15000);
    }
    check(w.dimmed, 'dimmed before the touch');
    w.touch();
    check(!w.dimmed && !w.sampling, 'touch: undimmed, not sampling');
    w.run(21999);
    check(!w.sampling, 'not sampling 4.9 s after the touch');
    w.run(22000);
    check(w.sampling, 'sampling 5 s after the touch');
}
{
    // in the hand, looked at: one look 2 s before GNOME's dim (28 s), held;
    // while a face keeps being there the gaps grow: 28 s, 45 s, then 60 s
    const w = world();
    stillFrom(w, 5000, false);
    // (stillFrom ran to its end: the cap after 5 min)
    const looks = w.log.filter(l => l.includes('look: yes')).map(l => Number(l.split(' ')[0]));
    check(looks[0] === 29, `first look answered at 29 s: ${looks[0]}`);
    // (each answer takes the fake camera 1 s: a look starts 1 s before it)
    const gaps = looks.slice(1).map((t, i) => t - looks[i] - 1);
    check(gaps.join(',') === '28,45,60,60,60', `gaps 28, 45, then 60 s: ${gaps}`);
    check(w.looks === 6, `6 looks in 5 min (was 11 at 28 s): ${w.looks}`);
    check(w.log.some(l => l.includes('without a touch')), 'the cap after 5 min');
    check(w.offs === 1, 'off after the cap');
    const capAt = Number(w.log.find(l => l.includes('without a touch')).split(' ')[0]);
    const offAt = w.t / 1000;
    check(capAt >= 300 && capAt < 361, `cap at ${capAt} s`);
    check(offAt - capAt >= 29.9 && offAt - capAt <= 30.1, `off 30 s after the cap (${offAt - capAt})`);
}
{
    // the back-off starts anew after a touch
    const w = world();
    w.run(29000);
    w.run(58000);
    w.run(104000);
    check(w.looks === 3 && w.policy.faceRun === 3, `three looks with a face (${w.looks}, run ${w.policy.faceRun})`);
    w.touch();
    check(w.policy.faceRun === 0 && !w.held, 'a touch: the run anew, let go');
    w.run(104000 + 28000);
    check(w.looks === 4, 'the look 28 s after the touch');
    w.run(104000 + 29000);
    check(w.held && w.policy.nextGapMs(w.policy.faceRun) === 28000, 'the next gap 28 s again');
    // the gaps never shorter than the dim point's (idle-delay 5 min: 148 s)
    w.idleDelay = 300000;
    check(w.policy.nextGapMs(1) === 148000 && w.policy.nextGapMs(3) === 148000,
        'idle-delay 5 min: every gap 148 s');
    w.idleDelay = 60000;
    // "no face" ends the run too
    w.answer = 'no';
    w.run(104000 + 29000 + 28000 + 1000);
    check(w.policy.faceRun === 0 && w.dimmed, `no face: run 0, dimmed (${w.policy.faceRun})`);
}
{
    // looked at once, then nobody: dimmed at the next look, off 30 s later
    const w = world();
    w.run(28000);
    check(w.looks === 1 && !w.held, 'the first look runs at 28 s');
    w.run(29000);
    check(w.held && !w.dimmed, 'a face: held, not dimmed');
    w.answer = 'no';
    w.run(57000);
    check(w.looks === 2, `the second look 28 s later (${w.looks})`);
    w.run(58000);
    check(w.dimmed && w.held, 'no face: dimmed, still held');
    w.run(87999);
    check(w.offs === 0, 'not off before 30 s');
    w.run(88000);
    check(w.offs === 1 && !w.held, 'off 30 s after the dim, let go');
}
{
    // no face at the first look: nothing held, nothing dimmed by us (GNOME
    // dims by itself at 30 s)
    const w = world();
    w.answer = 'no';
    w.run(40000);
    check(w.looks === 1 && !w.held && !w.dimmed && w.offs === 0, 'no face: GNOME as ever');
    // the camera busy or switched off: the same
    const b = world();
    b.answer = '«Камера» open';
    b.run(40000);
    check(!b.held && !b.dimmed, 'camera app: GNOME as ever');
}
{
    // a touch during a look: its answer is dropped
    const w = world();
    w.run(28500);
    check(w.policy.checking, 'looking');
    w.touch();
    w.run(29500);
    check(!w.held, 'a touch during the look: the answer dropped');
    w.run(28500 + 28000 + 1000);
    check(w.looks === 2 && w.held, 'the next look 28 s after the touch');
}
{
    // held, then the phone laid on the table: let go at once when the still
    // detector says so (40 s), dim then, off 15 s later; no more looks
    const w = world();
    w.run(29000);
    check(w.held, 'held at 29 s');
    let letGo = null;
    for (let t = 30000; t <= 80000 && !w.offs; t += 1000) {
        w.run(t);
        w.policy.setStill(t >= 40000);
        if (letGo === null && !w.held)
            letGo = t;
    }
    check(letGo === 40000, `put down: let go at 40 s (${letGo})`);
    check(w.log.some(l => l.startsWith('40.0 stay: put down while looked at')), 'put down: logged');
    const dim = w.log.find(l => l.includes('still: dim'));
    check(!!dim && dim.startsWith('40.0'), `put down: dim at once: ${dim}`);
    check(w.offs === 1 && w.t === 55000, `put down: off 15 s later (${w.t})`);
    check(w.looks === 1, `put down: no look after (${w.looks})`);
}
{
    // held, put down, picked up again 5 s later: undimmed, a look at GNOME's
    // restarted dim point (the let-go + 28 s), held again
    const w = world();
    w.run(29000);
    for (let t = 30000; t <= 45000; t += 1000) {
        w.run(t);
        w.policy.setStill(t >= 40000);
    }
    check(!w.held && w.dimmed, 'put down at 40 s: let go, dimmed');
    w.run(46000);
    w.policy.setStill(false);
    check(!w.dimmed, 'picked up at 46 s: undimmed');
    for (let t = 47000; t <= 70000; t += 1000) {
        w.run(t);
        w.policy.setStill(false);
    }
    check(w.looks === 2 && w.held, `picked up: a look at 68 s, held (${w.looks})`);
    check(w.log.some(l => l.startsWith('69.0 stay: look: yes')), 'the look answered at 69 s');
    check(w.offs === 0, 'not off');
}
{
    // held, turned face down (in the hand, not still): let go at once,
    // off 15 s later
    const w = world();
    w.run(29000);
    for (let t = 30000; t <= 60000 && !w.offs; t += 1000) {
        w.run(t);
        w.policy.setStill(false, '', t >= 35000);
    }
    check(w.log.some(l => l.startsWith('35.0 stay: face down while looked at')), 'face down: let go at 35 s');
    check(w.offs === 1 && w.t === 50000, `face down: off 15 s later (${w.t})`);
    // face down, then up again before the off: back, a look at 35 + 28 s
    const v = world();
    v.run(29000);
    for (let t = 30000; t <= 66000; t += 1000) {
        v.run(t);
        v.policy.setStill(false, '', t >= 35000 && t < 40000);
    }
    check(!v.dimmed && v.offs === 0, 'face up again at 40 s: undimmed');
    check(v.looks === 2 && v.held, `face up again: the look at 63 s, held (${v.looks})`);
}
{
    // the screen facing down at the look's time: no camera, no face
    const w = world();
    for (let t = 5000; t <= 40000; t += 1000) {
        w.run(t);
        w.policy.setStill(false, '', true);
    }
    check(w.looks === 0 && !w.held, 'face down: no look');
    check(w.log.some(l => l.startsWith('28.0 stay: face down: no look')), 'face down: logged at 28 s');
}
{
    // the lock, a call, the screen off: everything stops at once
    const w = world();
    w.run(29000);
    check(w.held && w.sampling, 'held and sampling');
    w.policy.setActive(false);
    check(!w.held && !w.sampling && !w.dimmed, 'inactive: all let go');
    w.run(120000);
    check(w.looks === 1, 'no looks while inactive');
    // back (unlocked again after 2 min idle): the watches fire at once and
    // the look comes with them
    w.touch();
    w.policy.setActive(true);
    w.run(120000 + 28000);
    check(w.looks === 2, 'a look again after the unlock');
}
{
    // idle-delay 0 (never): no looks, the still rule still works
    const w = new World();
    syncPresence(w);
    w.idleDelay = 0;
    w.policy.setActive(true);
    stillFrom(w, 5000, t => t >= 15000);
    check(w.looks === 0 && w.offs === 1 && w.t === 30000, 'idle-delay never: still rule only');
    // idle-delay 5 min: GNOME dims at 150 s, the look at 148 s
    const v = new World();
    syncPresence(v);
    v.idleDelay = 300000;
    v.policy.setActive(true);
    v.run(147999);
    check(v.looks === 0, 'no look before 148 s');
    v.run(148000);
    check(v.looks === 1, 'the look at 148 s with idle-delay 5 min');
}
{
    // idle-delay changed while active: the look moves
    const w = world();
    w.idleDelay = 120000;
    w.policy.reconfigure();
    w.run(57999);
    check(w.looks === 0, 'idle-delay 120: no look at 28 s');
    w.run(58000);
    check(w.looks === 1, 'idle-delay 120: the look at 58 s');
}

print(`test-smart-stay: ${checks} checks, ${fails ? `${fails} failed` : 'ok'}`);
system.exit(fails ? 1 : 0);
