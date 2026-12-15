// SPDX-License-Identifier: GPL-2.0-or-later
// Is the phone lying still? (smartStay.js): the accelerometer's samples
// in, "still" out. No imports, so that tools/test-smart-stay.js runs it
// with gjs on a PC.
//
// Lying still means, over the last windowMs:
// - flat: face up or face down, gravity within flatDeg of the screen's
//   normal (a table may slope a little; a phone read in the hand is held
//   at 30-60 degrees);
// - |a| within gTol of 1 g (nothing pushes it);
// - each axis's standard deviation at most sigma (g): a hand's tremor and
//   breathing move a held phone by several mg, the chip's own noise on a
//   table is ~0.4 mg (three reads on the phone 11-30: x -72/-64/-72,
//   y 192/192/180, z 16424/16412/16428 counts of 61 ug), so sigma sits
//   between them (the journal logs the measured value to tune it);
// - no single sample further than jump (g) on any axis from the mean of
//   the ones before it: a nudge starts the window anew at once (after the
//   nudge's own sample), without waiting for the deviation to grow.
// A gap in the samples longer than gapMs (the sampler paused) starts the
// window anew too.
// Face down (the smart timeout lets a held screen go and skips the look):
// the screen within faceDownDeg of facing straight down, |a| above half a
// g, for faceDownN samples in a row. The chip's z axis is the screen's
// normal, + face up (the phone's reads on a table 11-30: z +1.0016 g).
export const DEFAULTS = {
    windowMs: 10000,
    sigma: 0.005,
    flatDeg: 25,
    gTol: 0.12,
    jump: 0.03,
    gapMs: 3500,
    faceDownDeg: 40,
    faceDownN: 2,
};

export class StillDetector {
    constructor(opts = {}) {
        this.opts = {...DEFAULTS, ...opts};
        this._cosFlat = Math.cos(this.opts.flatDeg * Math.PI / 180);
        this._cosDown = Math.cos(this.opts.faceDownDeg * Math.PI / 180);
        this.reset();
    }

    reset() {
        this._samples = [];         // [t, x, y, z] (ms, g), all flat
        this.sigma = null;          // the window's largest axis deviation (g), once full
        this.axes = [0, 0, 0];
        this.still = false;
        this.flat = false;
        this.magnitude = null;
        this.tiltDeg = null;
        this.reason = 'no samples';
        this.faceDown = false;
        this._downRun = 0;
    }

    // the time the window covers now (ms)
    get span() {
        const s = this._samples;
        return s.length ? s[s.length - 1][0] - s[0][0] : 0;
    }

    // a sample at t (ms, monotonic) in g; returns this.still
    push(t, x, y, z) {
        const o = this.opts;
        const last = this._samples[this._samples.length - 1];
        if (last && (t - last[0] > o.gapMs || t < last[0]))
            this._restart('gap');
        const g = Math.hypot(x, y, z);
        this.magnitude = g;
        this._downRun = g > 0.5 && -z / g >= this._cosDown ? this._downRun + 1 : 0;
        this.faceDown = this._downRun >= this.opts.faceDownN;
        this.tiltDeg = g > 0 ? Math.acos(Math.min(Math.abs(z) / g, 1)) * 180 / Math.PI : 90;
        const oneG = Math.abs(g - 1) <= o.gTol;
        this.flat = oneG && g > 0 && Math.abs(z) / g >= this._cosFlat;
        if (!this.flat) {
            this._restart(oneG ? 'not flat' : 'not 1 g');
            return false;
        }
        // a nudge: one sample off the mean of the window so far
        if (this._samples.length >= 2) {
            const m = mean(this._samples);
            if (Math.abs(x - m[0]) > o.jump || Math.abs(y - m[1]) > o.jump ||
                Math.abs(z - m[2]) > o.jump) {
                // (this sample is the move itself: the window starts after it)
                this._restart('moved');
                return false;
            }
        }
        this._samples.push([t, x, y, z]);
        // windowMs of samples: the oldest one kept is at or before the window's start
        while (this._samples.length > 2 && this._samples[1][0] <= t - o.windowMs)
            this._samples.shift();
        const sd = deviation(this._samples);
        this.axes = sd;
        const sigma = Math.max(sd[0], sd[1], sd[2]);
        if (this.span < o.windowMs) {
            this.still = false;
            this.reason = 'too short';
            return false;
        }
        this.sigma = sigma;
        this.still = sigma <= o.sigma;
        this.reason = this.still ? 'still' : 'shaking';
        return this.still;
    }

    _restart(why) {
        this._samples = [];
        this.still = false;
        this.reason = why;
    }
}

function mean(samples) {
    const m = [0, 0, 0];
    for (const s of samples) {
        m[0] += s[1];
        m[1] += s[2];
        m[2] += s[3];
    }
    return m.map(v => v / samples.length);
}

function deviation(samples) {
    const m = mean(samples);
    const v = [0, 0, 0];
    for (const s of samples) {
        for (let i = 0; i < 3; i++)
            v[i] += (s[i + 1] - m[i]) ** 2;
    }
    return v.map(a => Math.sqrt(a / samples.length));
}
