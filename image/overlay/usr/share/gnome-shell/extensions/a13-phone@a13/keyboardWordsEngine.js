// SPDX-License-Identifier: GPL-2.0-or-later
// The keyboard's word engine behind one small interface (keyboardWords.js):
// the a13-words service on the session bus (org.a13.Words, D-Bus activated,
// pkg/a13-words/INTEGRATION.md). No Shell imports: the PC test
// (pkg/a13-words/tools/test-keyboard-engine.js) runs it on a private bus.
//
// The engine comes with a package (a13-words-ru, Settings › Extras), which
// may be installed while the session runs and is absent on a plain install:
// - absent (no /usr/libexec/a13-words): no proxy and no D-Bus call at all,
//   only a stat of that file when the keyboard shows (at most once a second);
// - the proxy does not start the service when made, so making it never
//   fails for want of the service; it is made once the program is there;
// - GetInfo (which starts the service) when the keyboard shows: every
//   minute at most while the engine answers, every few seconds while not;
// - the name's owner is watched: a service that appears later (installed,
//   or started by hand) is asked at once; one that exits (idle, after 15
//   minutes) stays "ready", the next call starts it again.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const ENGINE = '/usr/libexec/a13-words';
const NAME = 'org.a13.Words';
const PATH = '/org/a13/Words';

const NO_LEARN = 1;

const WAKE_EVERY = 60000;     // ms: GetInfo at most this often while it answers
const RETRY_EVERY = 5000;     // ms: GetInfo at most this often while it does not
const LOOK_EVERY = 1000;      // ms: a look for the program (a stat) while there is none

const IFACE = `<node><interface name="org.a13.Words1">
 <method name="Suggest"><arg type="s" direction="in"/><arg type="s" direction="in"/>
  <arg type="u" direction="in"/><arg type="u" direction="in"/></method>
 <method name="Learn"><arg type="s" direction="in"/><arg type="u" direction="in"/></method>
 <method name="ForgetWord"><arg type="s" direction="in"/></method>
 <method name="Forget"/>
 <method name="GetInfo"><arg type="a{sv}" direction="out"/></method>
 <signal name="Suggestions"><arg type="u"/><arg type="as"/><arg type="i"/><arg type="s"/></signal>
</interface></node>`;
const WordsProxy = Gio.DBusProxy.makeProxyWrapper(IFACE);

function monotonic() {
    return GLib.get_monotonic_time() / 1000;
}

// The keyboard's layout (its xkb group: 'us', 'gb(extd)', 'ru', ...) as the
// engine's language, or null: the word list has no words for it, so no
// strip and no calls ('' when the keyboard does not say: Russian, as before)
export function langOf(group) {
    const base = (group ?? '').replace(/[+(].*/, '');
    if (base === '' || base === 'ru')
        return 'ru';
    if (base === 'us' || base === 'gb' || base === 'en')
        return 'en';
    return null;
}

// suggest(before, lang, flags, serial), learn(word, flags), forgetWord(word),
// wake() (start it before the first letter), ready, onReady().
// onWords(serial, words, autocorrect, typed) gets its answers.
// opts: off (no engine at all), debug(line); the PC test's: bus, engine
// (the program's path), now() in ms.
export class WordsEngine {
    constructor(onWords, opts = {}) {
        this._onWords = onWords;
        this._bus = opts.bus ?? null;
        this._engine = opts.engine ?? ENGINE;
        this._now = opts.now ?? monotonic;
        this._debug = opts.debug ?? (() => {});
        this._proxy = null;
        this._making = false;
        this._signalId = 0;
        this._ownerId = 0;
        this._cancel = new Gio.Cancellable();
        this.ready = false;
        this.onReady = null;
        this._wokeAt = -Infinity;
        this._lookedAt = -Infinity;
        this._said = '';
        this.stats = {asked: 0, answered: 0, times: [], looks: 0, infos: 0};
        this._sent = new Map();   // serial -> when sent (the round trip, for the stats)
        // off: gdm's greeter has no strip to fill; its Shell never asks
        // (or D-Bus-starts) the engine, only the person's session does
        if (opts.off)
            this._cancel = null;
        else
            this.wake(true);
    }

    destroy() {
        this._cancel?.cancel();
        this._cancel = null;
        if (this._proxy && this._signalId)
            this._proxy.disconnectSignal(this._signalId);
        if (this._proxy && this._ownerId)
            this._proxy.disconnect(this._ownerId);
        this._signalId = this._ownerId = 0;
        this._proxy = null;
        this._onWords = null;
        this.onReady = null;
        this._sent.clear();
    }

    // (a debug line once per state, not at every look)
    _say(what) {
        if (this._said !== what)
            this._debug(`keyboard words: ${what}`);
        this._said = what;
    }

    // the proxy, once the program is there (it does not start the service)
    _make() {
        if (this._making || !this._cancel)
            return;
        this.stats.looks++;
        if (!GLib.file_test(this._engine, GLib.FileTest.IS_EXECUTABLE)) {
            this._say('no engine installed');
            return;
        }
        this._making = true;
        const flags = Gio.DBusProxyFlags.DO_NOT_LOAD_PROPERTIES |
            Gio.DBusProxyFlags.DO_NOT_AUTO_START_AT_CONSTRUCTION;
        const made = (proxy, error) => {
            this._making = false;
            if (!this._cancel || this._cancel.is_cancelled())
                return;
            if (error) {
                this._say(`no engine: ${error.message}`);
                return;
            }
            this._proxy = proxy;
            this._signalId = proxy.connectSignal('Suggestions', (_p, _sender, [serial, words, ac, typed]) => {
                const sent = this._sent.get(serial);
                if (sent !== undefined) {
                    this._sent.delete(serial);
                    this.stats.answered++;
                    this.stats.times.push(this._now() - sent);
                    if (this.stats.times.length > 500)
                        this.stats.times.shift();
                }
                this._onWords?.(serial, words, ac, typed);
            });
            // a service that appears later (installed, started by hand):
            // asked at once; one that exits when idle stays ready
            this._ownerId = proxy.connect('notify::g-name-owner', () => {
                if (proxy.g_name_owner && !this.ready)
                    this._info();
            });
            this._info();
        };
        new WordsProxy(this._bus ?? Gio.DBus.session, NAME, PATH, made, this._cancel, flags);
    }

    // GetInfo: starts the service (it exits by itself when idle) and tells
    // whether it is there
    _info() {
        if (!this._proxy)
            return;
        this._wokeAt = this._now();
        this.stats.infos++;
        const proxy = this._proxy;
        proxy.GetInfoAsync().then(([info]) => {
            if (this._proxy !== proxy)
                return;
            if (!this.ready)
                this._say(`engine ${info?.version?.deepUnpack?.() ?? '?'}, ${info?.words?.deepUnpack?.() ?? '?'} words`);
            this.ready = true;
            this.onReady?.();
        }).catch(e => {
            if (this._proxy !== proxy)
                return;
            this._say(`engine not answering: ${e.message}`);
            const was = this.ready;
            this.ready = false;
            if (was)
                this.onReady?.();
        });
    }

    // the keyboard shows (or force: at the start): a look for the engine,
    // throttled; cheap (a stat) while none is installed
    wake(force = false) {
        if (!this._cancel)
            return;
        const t = this._now();
        if (!this._proxy) {
            if (!force && t - this._lookedAt < LOOK_EVERY)
                return;
            this._lookedAt = t;
            this._make();
            return;
        }
        if (!force && t - this._wokeAt < (this.ready ? WAKE_EVERY : RETRY_EVERY))
            return;
        this._info();
    }

    suggest(before, lang, flags, serial) {
        if (!this._proxy || !this.ready || !lang)
            return;
        this.stats.asked++;
        this._sent.set(serial, this._now());
        if (this._sent.size > 50)
            this._sent.delete(this._sent.keys().next().value);
        this._proxy.SuggestAsync(before, lang, flags, serial).catch(() => {});
    }

    learn(word, flags) {
        if (this._proxy && this.ready && word && !(flags & NO_LEARN))
            this._proxy.LearnAsync(word, flags).catch(() => {});
    }

    forgetWord(word) {
        if (this._proxy && this.ready && word)
            this._proxy.ForgetWordAsync(word).catch(() => {});
    }
}
