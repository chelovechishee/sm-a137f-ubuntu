// SPDX-License-Identifier: GPL-2.0-or-later
// PC test of the keyboard's side of a13-words (the a13-phone extension's
// keyboardWordsEngine.js) on a private session bus, with a stand-in service:
//   GIO_USE_VFS=local dbus-run-session -- gjs -m pkg/a13-words/tools/test-keyboard-engine.js
// - no program installed: no proxy, no D-Bus call; a look at most once a second
// - the program installed while the session runs: the next look finds it
// - the service not there yet: not ready; it appears later: used at once
// - it exits (idle) and comes back: still ready, words again
// - the layouts: Russian and English have words, the others none
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import system from 'system';

import {WordsEngine, langOf} from '../../../image/overlay/usr/share/gnome-shell/extensions/a13-phone@a13/keyboardWordsEngine.js';

let fails = 0;
let checks = 0;
function check(cond, what) {
    checks++;
    print(`${cond ? 'ok  ' : 'FAIL'} ${what}`);
    if (!cond)
        fails++;
}

const IFACE = `<node><interface name="org.a13.Words1">
 <method name="Suggest"><arg type="s" direction="in"/><arg type="s" direction="in"/>
  <arg type="u" direction="in"/><arg type="u" direction="in"/></method>
 <method name="Learn"><arg type="s" direction="in"/><arg type="u" direction="in"/></method>
 <method name="ForgetWord"><arg type="s" direction="in"/></method>
 <method name="Forget"/>
 <method name="GetInfo"><arg type="a{sv}" direction="out"/></method>
 <signal name="Suggestions"><arg type="u"/><arg type="as"/><arg type="i"/><arg type="s"/></signal>
</interface></node>`;

// a stand-in for the service, on its own connection to the bus
class Service {
    constructor() {
        this.infos = 0;
        this.suggests = 0;
    }

    async start() {
        const address = GLib.getenv('DBUS_SESSION_BUS_ADDRESS');
        this._conn = Gio.DBusConnection.new_for_address_sync(address,
            Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
            null, null);
        this._obj = Gio.DBusExportedObject.wrapJSObject(IFACE, this);
        this._obj.export(this._conn, '/org/a13/Words');
        this._conn.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'RequestName', new GLib.Variant('(su)', ['org.a13.Words', 4]), null, 0, -1, null);
    }

    stop() {
        this._obj.unexport();
        this._conn.close_sync(null);
        this._conn = null;
    }

    GetInfo() {
        this.infos++;
        return {version: new GLib.Variant('s', 'test'), words: new GLib.Variant('u', 3)};
    }

    Suggest(before, lang, flags, serial) {
        this.suggests++;
        this._obj.emit_signal('Suggestions',
            new GLib.Variant('(uasis)', [serial, [`${lang}:${before}`, 'b', 'c'], -1, before]));
    }

    Learn() {}
    ForgetWord() {}
    Forget() {}
}

const wait = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    r();
    return GLib.SOURCE_REMOVE;
}));
async function until(cond, ms = 2000) {
    for (let i = 0; i < ms / 20 && !cond(); i++)
        await wait(20);
    return cond();
}

async function main() {
    // the layouts
    check(langOf('ru') === 'ru' && langOf('ru(phonetic)') === 'ru', 'Russian layouts: ru');
    check(langOf('us') === 'en' && langOf('gb(extd)') === 'en' && langOf('us+intl') === 'en', 'English layouts: en');
    check(langOf('de') === null && langOf('ua') === null && langOf('fr(azerty)') === null, 'other layouts: no words, no calls');
    check(langOf(undefined) === 'ru' && langOf('') === 'ru', 'no group known: Russian, as before');

    const dir = GLib.dir_make_tmp('a13-words-test-XXXXXX');
    const engine = `${dir}/a13-words`;
    let t = 0;
    const got = [];
    let readies = 0;
    const lines = [];
    const words = new WordsEngine((serial, w) => got.push([serial, w]),
        {bus: Gio.DBus.session, engine, now: () => t, debug: l => lines.push(l)});
    words.onReady = () => readies++;

    // nothing installed: a stat, no proxy, no calls
    await wait(100);
    check(!words._proxy && !words.ready && words.stats.looks === 1, 'not installed: no proxy, one look');
    words.wake();
    t += 500;
    words.wake();
    check(words.stats.looks === 1, 'a second show within a second: no look');
    t += 600;
    words.wake();
    check(words.stats.looks === 2 && !words._proxy, 'a show a second later: one more look (a stat), still nothing');
    words.suggest('при', 'ru', 0, 1);
    check(words.stats.asked === 0 && words.stats.infos === 0, 'not installed: no D-Bus call at all');

    // installed while the session runs (the program, no service yet)
    GLib.file_set_contents(engine, '#!/bin/sh\n');
    GLib.chmod(engine, 0o755);
    t += 1100;
    words.wake();
    check(await until(() => words._proxy !== null), 'installed: the next show makes the proxy');
    check(await until(() => words.stats.infos === 1 && !words.ready && lines.some(l => l.includes('not answering'))),
        'no service on the bus: GetInfo fails, not ready');
    t += 1000;
    words.wake();
    check(words.stats.infos === 1, 'not ready: no GetInfo again within 5 s');

    // the service appears later (started by hand, or by D-Bus): used at once
    const service = new Service();
    await service.start();
    check(await until(() => words.ready), 'the service appears: ready without a keyboard show');
    check(service.infos === 1 && readies >= 1, 'it was asked GetInfo once, onReady told');
    words.suggest('при', 'ru', 0, 7);
    check(await until(() => got.some(([s]) => s === 7)), 'Suggest: the words come back in the signal');
    check(got.find(([s]) => s === 7)?.[1][0] === 'ru:при', 'the words of that call');

    // throttled while ready
    t += 10000;
    words.wake();
    await wait(100);
    check(service.infos === 1, 'ready: no GetInfo within a minute');
    t += 60000;
    words.wake();
    check(await until(() => service.infos === 2), 'ready: GetInfo again after a minute');

    // it exits when idle: still ready (the next call would start it); back again: words
    service.stop();
    await wait(200);
    check(words.ready, 'the service exits (idle): still ready');
    const again = new Service();
    await again.start();
    await wait(200);
    words.suggest('hel', 'en', 0, 9);
    check(await until(() => got.some(([s]) => s === 9)), 'back again: words again, same proxy');
    check(again.infos === 0, 'a ready engine is not asked GetInfo when it comes back');
    again.stop();

    words.destroy();
    GLib.unlink(engine);
    GLib.rmdir(dir);

    // the greeter's: nothing at all
    const off = new WordsEngine(() => {}, {off: true, engine: '/bin/sh'});
    off.wake(true);
    check(off.stats.looks === 0 && !off._proxy, 'off (the greeter): no look, no proxy');
    off.destroy();
}

const loop = new GLib.MainLoop(null, false);
main().catch(e => {
    print(`FAIL ${e}\n${e.stack}`);
    fails++;
}).finally(() => loop.quit());
loop.run();
print(`${checks - fails}/${checks} checks passed`);
system.exit(fails ? 1 : 0);
