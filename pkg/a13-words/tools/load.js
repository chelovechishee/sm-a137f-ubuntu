// SPDX-License-Identifier: GPL-2.0-or-later
// a13-words load test (GJS): types held-out sentences letter by letter through
// D-Bus, one call at a time, and reports the call -> signal round trip.
//   gjs -m tools/load.js FILE [SENTENCES]
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

const [file, maxs = '500'] = ARGV;
const IFACE = `<node><interface name="org.a13.Words1">
 <method name="Suggest"><arg type="s" direction="in"/><arg type="s" direction="in"/>
  <arg type="u" direction="in"/><arg type="u" direction="in"/></method>
 <signal name="Suggestions"><arg type="u"/><arg type="as"/><arg type="i"/><arg type="s"/></signal>
</interface></node>`;
const Proxy = Gio.DBusProxy.makeProxyWrapper(IFACE);
const proxy = new Proxy(Gio.DBus.session, 'org.a13.Words', '/org/a13/Words');
const loop = new GLib.MainLoop(null, false);
let waiting = null;
proxy.connectSignal('Suggestions', (p, s, [serial]) => { if (waiting && waiting.serial === serial) waiting.done(); });

const text = new TextDecoder().decode(GLib.file_get_contents(file)[1]).split('\n').slice(0, +maxs);
const times = [];
let serial = 0;
function ask(before) {
    return new Promise(done => {
        serial++;
        waiting = {serial, done};
        proxy.SuggestAsync(before, 'ru', 0, serial).catch(() => {});
    });
}
async function main() {
    for (const line of text) {
        const words = line.split(' ').filter(Boolean);
        let before = '';
        for (const w of words) {
            for (let k = 0; k <= w.length; k++) {
                const t0 = GLib.get_monotonic_time();
                await ask(before + w.slice(0, k));
                times.push(GLib.get_monotonic_time() - t0);
            }
            before += w + ' ';
        }
    }
    times.sort((a, b) => a - b);
    const q = f => (times[Math.floor(times.length * f)] / 1000).toFixed(3);
    print(`${times.length} calls; round trip ms: p50 ${q(0.5)}, p90 ${q(0.9)}, p99 ${q(0.99)}, max ${(times[times.length - 1] / 1000).toFixed(3)}`);
    loop.quit();
}
main().catch(e => { print(e); loop.quit(); });
loop.run();
System.exit(0);
