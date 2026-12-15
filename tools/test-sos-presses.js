// SPDX-License-Identifier: GPL-2.0-or-later
// PC test of the SOS's press counter (the a13-phone extension's
// sosPresses.js):   gjs -m tools/test-sos-presses.js
import {PressCounter, PRESSES, GAP_MS} from '../image/overlay/usr/share/gnome-shell/extensions/a13-phone@a13/sosPresses.js';
import system from 'system';

let fails = 0;
function check(cond, what) {
    if (!cond) {
        fails++;
        print(`FAIL ${what}`);
    }
}

function presses(times) {
    const c = new PressCounter();
    return times.map(t => c.press(t));
}

check(PRESSES === 5 && GAP_MS === 800, 'five presses, 800 ms');
check(JSON.stringify(presses([0, 300, 600, 900, 1200])) === '[false,false,false,false,true]', 'five quick');
check(!presses([0, 300, 600, 900]).includes(true), 'four are not enough');
check(!presses([0, 300, 600, 900, 1800]).includes(true), 'a slow fifth');
check(presses([0, 2000, 2300, 2600, 2900, 3200])[5] === true, 'a slow first, then five quick');
check(presses([0, 800, 1600, 2400, 3200])[4] === true, 'exactly the gap');
check(!presses([0, 801, 1602, 2403, 3204]).includes(true), 'just over the gap');
// the count starts again after an SOS
const c = new PressCounter();
const r = [0, 100, 200, 300, 400, 500, 600, 700, 800, 900].map(t => c.press(t));
check(r[4] && !r[5] && r[9], 'again after five');
// a clock that went back (never: monotonic) starts again
check(!presses([1000, 1100, 500, 600, 700]).includes(true), 'time going back');
const d = new PressCounter();
[0, 100, 200, 300].forEach(t => d.press(t));
d.reset();
check(!d.press(400), 'reset');

print(`test-sos-presses: ${fails ? `${fails} failed` : 'ok'}`);
system.exit(fails ? 1 : 0);
