// SPDX-License-Identifier: GPL-2.0-or-later
// How long the phone takes to show what a touch asked for, in the journal
// (one line per measured action, "a13-phone: timing: ..."): the delay from
// the touch to the code that answers it, from there to the first frame
// painted, the frames painted while the animation runs and the longest gap
// between two of them (16.7 ms at 60 Hz: anything far longer is a stutter),
// and then every frame: when it was painted (ms from the start) and how
// long the Shell worked on it (from the frame's start to its paint: a long
// gap with little work is time spent waiting, for the GPU or the panel),
// split into the layout ("u", before-update to before-paint) and the
// paint ("p"). While a top-bar menu is open and still, its frames are
// counted too, and summed up in one line when it closes (what touching
// inside an open menu costs). For the bring-up of the phone; TIMINGS = false silences it.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

const TIMINGS = true;

const now = () => GLib.get_monotonic_time() / 1000;

// the current event's age (its time is the monotonic clock's, in ms, as a
// 32-bit number), or null without an event
function inputDelay() {
    const event = Clutter.get_current_event();
    if (!event)
        return null;
    const delay = (now() - event.get_time()) % 2 ** 32;
    return delay >= 0 && delay < 10000 ? delay : null;
}

// measures from now on, for `ms`; `extra` is added to the line
export function measure(tag, ms = 400, extra = () => '') {
    if (!TIMINGS)
        return;
    const input = inputDelay();
    const start = now();
    let last = start;
    let first = null;
    let frames = 0;
    let gap = 0;
    let begun = null;
    let painting = null;
    const list = [];
    const beginId = global.stage.connect('before-update', () => {
        begun ??= now();
    });
    const paintId = global.stage.connect('before-paint', () => {
        painting ??= now();
    });
    // (an update without a paint starts no frame)
    const updatedId = global.stage.connect('after-update', () => {
        begun = null;
        painting = null;
    });
    const id = global.stage.connect('after-paint', () => {
        const t = now();
        first ??= t - start;
        gap = Math.max(gap, t - last);
        last = t;
        frames++;
        if (list.length < 24) {
            const split = begun !== null && painting !== null
                ? ` u${(painting - begun).toFixed(0)}+p${(t - painting).toFixed(0)}` : '';
            list.push(`${(t - start).toFixed(0)}/${begun === null ? '?' : (t - begun).toFixed(0)}${split}`);
        }
        begun = null;
        painting = null;
    });
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        global.stage.disconnect(id);
        global.stage.disconnect(beginId);
        global.stage.disconnect(paintId);
        global.stage.disconnect(updatedId);
        const parts = [
            input === null ? null : `touch to code ${input.toFixed(0)} ms`,
            first === null ? 'no frame' : `first frame ${first.toFixed(0)} ms` +
                (input === null ? '' : ` (${(input + first).toFixed(0)} ms after the touch)`),
            `${frames} frames in ${Math.round(ms)} ms`,
            `longest gap ${gap.toFixed(0)} ms`,
            extra(),
            list.length ? `frames at/work ms ${list.join(' ')}` : null,
        ].filter(Boolean);
        console.log(`a13-phone: timing: ${tag}: ${parts.join(', ')}`);
        return GLib.SOURCE_REMOVE;
    });
}

// The frames painted while `menu` is open and `still()` (no animation):
// one line when it closes, with how many there were, their work (median
// and longest, ms) and the five longest as layout+paint.
export function watchOpen(tag, menu, still) {
    if (!TIMINGS)
        return () => {};
    let frames = [];
    let begun = null;
    let painting = null;
    let ids = [];
    const stop = () => {
        ids.forEach(id => global.stage.disconnect(id));
        ids = [];
    };
    const report = () => {
        if (!frames.length)
            return;
        const work = frames.map(f => f[0]).sort((a, b) => a - b);
        const worst = [...frames].sort((a, b) => b[0] - a[0]).slice(0, 5)
            .map(([, u, p]) => `${u.toFixed(0)}+${p.toFixed(0)}`);
        console.log(`a13-phone: timing: ${tag} while open: ${frames.length} frames, ` +
            `work median ${work[work.length >> 1].toFixed(0)} ms, longest ${work[work.length - 1].toFixed(0)} ms, ` +
            `longest five layout+paint ${worst.join(' ')}`);
    };
    const stateId = menu.connect('open-state-changed', (m, open) => {
        stop();
        if (!open) {
            report();
            return;
        }
        frames = [];
        ids = [
            global.stage.connect('before-update', () => {
                begun ??= now();
            }),
            global.stage.connect('before-paint', () => {
                painting ??= now();
            }),
            global.stage.connect('after-paint', () => {
                const t = now();
                if (begun !== null && painting !== null && still())
                    frames.push([t - begun, painting - begun, t - painting]);
                begun = null;
                painting = null;
            }),
            // an update that painted nothing (the menu at rest) starts no
            // frame: without this the next painted frame, many seconds
            // later, counted the whole wait as its layout (the phone's
            // "layout 18113 ms" with the quick settings open, 12-01)
            global.stage.connect('after-update', () => {
                begun = null;
                painting = null;
            }),
        ];
    });
    return () => {
        stop();
        menu.disconnect(stateId);
    };
}

// a synchronous step's duration
export function timed(tag, fn) {
    if (!TIMINGS)
        return fn();
    const start = now();
    try {
        return fn();
    } finally {
        console.log(`a13-phone: timing: ${tag}: ${(now() - start).toFixed(0)} ms`);
    }
}

export {now};
