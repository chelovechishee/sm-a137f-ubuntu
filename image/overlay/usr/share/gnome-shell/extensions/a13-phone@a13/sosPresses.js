// SPDX-License-Identifier: GPL-2.0-or-later
// The SOS's presses of the power key (powerKey.js, sos.js): five presses,
// each within GAP_MS of the one before, start the SOS. No imports, so that
// tools/test-sos-presses.js runs it with gjs on a PC.
//
// The first press of a sleeping phone counts too (it only woke it), and a
// slow press starts the count again from one. The presses before the fifth
// do what a press does (the screen on, off, on ...); the fifth does only
// the SOS.
export const PRESSES = 5;
export const GAP_MS = 800;

export class PressCounter {
    constructor(presses = PRESSES, gapMs = GAP_MS) {
        this._presses = presses;
        this._gapMs = gapMs;
        this._times = [];
    }

    // a press at t (ms, monotonic): true for the press that completes the five
    press(t) {
        const last = this._times[this._times.length - 1];
        if (last !== undefined && (t - last > this._gapMs || t < last))
            this._times = [];
        this._times.push(t);
        if (this._times.length < this._presses)
            return false;
        this._times = [];
        return true;
    }

    reset() {
        this._times = [];
    }
}
