// SPDX-License-Identifier: GPL-2.0-or-later
// a13-words D-Bus test client (GJS). Also a working example for the keyboard.
//   gjs -m tools/test-client.js
// Talks to org.a13.Words on the session bus; prints every Suggestions signal.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const IFACE = `<node><interface name="org.a13.Words1">
 <method name="Suggest"><arg type="s" direction="in"/><arg type="s" direction="in"/>
  <arg type="u" direction="in"/><arg type="u" direction="in"/></method>
 <method name="Learn"><arg type="s" direction="in"/><arg type="u" direction="in"/></method>
 <method name="ForgetWord"><arg type="s" direction="in"/></method>
 <method name="Forget"/>
 <method name="GetInfo"><arg type="a{sv}" direction="out"/></method>
 <signal name="Suggestions"><arg type="u"/><arg type="as"/><arg type="i"/><arg type="s"/></signal>
</interface></node>`;
const Proxy = Gio.DBusProxy.makeProxyWrapper(IFACE);
const F_NO_LEARN = 1, F_NO_SUGGEST = 2;

const loop = new GLib.MainLoop(null, false);
const proxy = new Proxy(Gio.DBus.session, 'org.a13.Words', '/org/a13/Words');
const got = new Map();
let fails = 0;
proxy.connectSignal('Suggestions', (p, sender, [serial, words, ac, typed]) => {
    got.set(serial, {words, ac, typed});
    print(`#${serial} typed='${typed}' -> ${words.map((w, i) => i === ac ? `[${w}]*` : `[${w}]`).join(' ')}`);
});

const wait = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { r(); return false; }));
const check = (cond, what) => { print(`${cond ? 'ok  ' : 'FAIL'} ${what}`); if (!cond) fails++; };

async function main() {
    const t0 = GLib.get_monotonic_time();
    const [info] = await proxy.GetInfoAsync();
    print(`GetInfo ${((GLib.get_monotonic_time() - t0) / 1000).toFixed(1)} ms: words ${info.words.unpack()}, learned ${info.learned.unpack()}`);
    let serial = 1;
    const ask = (text, flags = 0, lang = 'ru') => { proxy.SuggestAsync(text, lang, flags, serial).catch(e => print(e)); return serial++; };

    const a = ask('');
    await wait(100);
    const b = ask('Как у тебя де');
    await wait(100);
    const c = ask('прибет');
    await wait(150);
    check(got.has(a) && got.has(b) && got.has(c), 'three spaced requests, three answers');
    check(got.get(b)?.words.includes('дела'), "'Как у тебя де' offers 'дела'");

    // a burst: only the newest must be answered (older ones may be skipped)
    const burst = [];
    for (const t of ['з', 'зд', 'здр', 'здра', 'здрав', 'здравс', 'здравст'])
        burst.push(ask(t));
    await wait(150);
    const last = burst[burst.length - 1];
    check(got.has(last), `burst of ${burst.length}: the newest answered (${burst.filter(s => got.has(s)).length} answered)`);

    const p = ask('мой пароль', F_NO_SUGGEST);
    await wait(100);
    check(got.has(p) && got.get(p).words.length === 0, 'password field: no words');

    // learning: a new word twice, then it is suggested
    proxy.LearnAsync('Кузя', 0); proxy.LearnAsync('кузя', 0);
    proxy.LearnAsync('секретик', F_NO_LEARN); proxy.LearnAsync('секретик', F_NO_LEARN);
    await wait(50);
    const k = ask('куз');
    const s2 = ask('секре'); // asked later, so k may be skipped: ask again
    await wait(100);
    const k2 = ask('куз');
    await wait(100);
    check(got.get(k2)?.words.some(w => w.toLowerCase() === 'кузя'), "learned 'кузя' is offered for 'куз'");
    const s3 = ask('секрет');
    await wait(100);
    check(!got.get(s3)?.words.includes('секретик'), 'a word from a no-learn field is not learned');

    await proxy.ForgetWordAsync('кузя');
    const k3 = ask('куз');
    await wait(100);
    check(!got.get(k3)?.words.some(w => w.toLowerCase() === 'кузя'), 'ForgetWord removes it');

    await proxy.ForgetAsync();
    const [info2] = await proxy.GetInfoAsync();
    check(info2.learned.unpack() === 0, 'Forget wipes the list');

    // latency of the round trip: call -> signal
    const times = [];
    for (const t of ['Доброе ут', 'спасиб', 'пожалуйс', 'достопримечательн', 'приветствую']) {
        const t1 = GLib.get_monotonic_time();
        const s = ask(t);
        while (!got.has(s)) await wait(1);
        times.push((GLib.get_monotonic_time() - t1) / 1000);
    }
    print(`round trip ms: ${times.map(x => x.toFixed(2)).join(' ')}`);
    print(fails ? `${fails} FAILED` : 'all ok');
    loop.quit();
}
main().catch(e => { print(e); fails++; loop.quit(); });
loop.run();
imports.system.exit(fails ? 1 : 0);
