// SPDX-License-Identifier: GPL-2.0-or-later
// The smart screen timeout (12-08, the person's wish): the screen goes off
// sooner while the phone lies still on a table, and stays on while
// someone looks at it. The decisions are stayLogic.js's (the rules and
// their times are described there); this file gives them the Shell:
// - the idle time: mutter's core idle monitor (the one gsd-power and
//   gnome-session watch);
// - "lying still": the accelerometer (LIS2DS12, IIO "lis2ds12") read from
//   sysfs, one sample (x, y, z: three one-shot reads, ~40 ms each on the
//   bit-banged bus at 200 Hz, in GIO's worker threads, never on the main
//   loop) every SAMPLE_MS, only from IDLE_START_MS of idleness on and only
//   while the screen is on and unlocked (stillness.js judges them). Not
//   through iio-sensor-proxy: it gives an orientation and a tilt, never
//   the readings, and a still phone needs their spread. The same samples
//   tell a screen facing down (FACE_DOWN_DEG, FACE_DOWN_N samples): no
//   look then, and a held screen is let go at once;
// - "looked at": a13-faced's Presence on the system bus (the front camera
//   at 320x240, ~0.1 s with a face, ~0.7 s without (1.2 s at most), any
//   face looking at the screen, no identity, nothing kept;
//   it yields to the lock screen's face unlock), not while «Камера»
//   (Snapshot) has a window, and only with the person's switch on: the
//   key stay-while-looking of org.a13.phone («Лицо и разблокировка» ›
//   «Не гасить, пока смотрю», on by default);
// - the screen kept on: an idle inhibitor of gnome-session; dimmed: the
//   Shell's own dimming (Main.brightnessManager.dimming, what gsd-power's
//   SetDimming sets); off: the lock and mutter's power saving, as the
//   power key does.
// Never on the lock screen, with the screen off, during a call or while
// it rings, or while anyone else inhibits idleness (a video, a call).
// The journal gets the decisions, the camera's yes/no with its time, and
// the measured spread of the accelerometer (to tune STILL_SIGMA), never a
// picture or anything about a face.
//
// Its numbers can be changed in /etc/a13-stay.conf (read at every start
// of an idle stretch):
//   STILL_SIGMA=0.005   largest per-axis standard deviation (g) that is still
//   STILL_WINDOW_S=10   still this long
//   STILL_DIM_S=15      quiet this long (and still): dim
//   STILL_OFF_S=30      quiet this long (and still): off
//   FLAT_DEG=25         face up/down within this angle
//   SAMPLE_MS=1000      one sample this often while sampling
//   FACE_DOWN_DEG=40    the screen this close to facing straight down
//   FACE_DOWN_N=2       for this many samples in a row: face down
//   LEAD_S=2            look this long before GNOME would dim
//   BACKOFF_S=45        the gap after the second look with a face (the
//   BACKOFF_MAX_S=60    first: the dim point's 28 s), then this one on
//   CAP_MIN=5           no looks after this long without a touch
//   DIM_SHARE=0.5       GNOME's dim point, a share of idle-delay
//   LOG=1               2: every sample's verdict to the journal
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Calls from './calls.js';
import {StayPolicy} from './stayLogic.js';
import {StillDetector} from './stillness.js';
import {has, HW} from './device.js';

const CONF = '/etc/a13-stay.conf';
const SCHEMA = 'org.a13.phone';
const KEY = 'stay-while-looking';
const IIO_DIR = '/sys/bus/iio/devices';
const IIO_NAME = HW.accel;
const STANDARD_G = 9.80665;
// (and the tablet's own camera app: device.js)
const CAMERA_APPS = [...new Set(['org.gnome.Snapshot', HW.cameraApp.replace(/\.desktop$/, '')])];
const INHIBIT_IDLE = 8;
const REASON = 'someone looks at the screen';
const POWER_SAVE_OFF = 3;
const PRESENCE_TIMEOUT_MS = 6000;
// the face feature (a13-faced, its own package in the release): without
// it nobody is "looking", and the system bus is not asked at all
const FACE_DAEMON = '/usr/lib/a13-face/a13faced.py';

const DEBUG_FILE = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'a13-phone-debug']);

function note(text) {
    console.log(`a13-phone: ${text}`);
}

function debug(text) {
    if (GLib.file_test(DEBUG_FILE, GLib.FileTest.EXISTS))
        console.log(`a13-phone: debug: ${text}`);
}

// /etc/a13-stay.conf: KEY=number lines
export function readConf(path = CONF) {
    const conf = {};
    try {
        const [, bytes] = GLib.file_get_contents(path);
        for (let line of new TextDecoder().decode(bytes).split('\n')) {
            line = line.trim();
            if (!line || line.startsWith('#') || !line.includes('='))
                continue;
            const [k, v] = line.split('=', 2).map(s => s.trim());
            const n = Number(v.replace(/^"|"$/g, ''));
            if (Number.isFinite(n))
                conf[k] = n;
            else
                console.warn(`a13-phone: stay: ${path}: ${k}=${v} is not a number`);
        }
    } catch (e) {
        if (!e.matches?.(GLib.FileError, GLib.FileError.NOENT))
            console.warn(`a13-phone: stay: ${path}: ${e.message}`);
    }
    return conf;
}

const now = () => GLib.get_monotonic_time() / 1000;

function readText(path, cancellable) {
    return new Promise((resolve, reject) => {
        Gio.File.new_for_path(path).load_contents_async(cancellable, (f, result) => {
            try {
                const [, bytes] = f.load_contents_finish(result);
                resolve(new TextDecoder().decode(bytes).trim());
            } catch (e) {
                reject(e);
            }
        });
    });
}

// The accelerometer's raw readings, one sample at a time (in g, chip axes:
// z is the screen's normal either way, all the still detector needs)
class Accel {
    constructor() {
        this.dir = null;
        try {
            const dir = Gio.File.new_for_path(IIO_DIR);
            const e = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = e.next_file(null))) {
                const d = GLib.build_filenamev([IIO_DIR, info.get_name()]);
                try {
                    const [, name] = GLib.file_get_contents(GLib.build_filenamev([d, 'name']));
                    if (new TextDecoder().decode(name).trim() === IIO_NAME) {
                        this.dir = d;
                        break;
                    }
                } catch {
                }
            }
            e.close(null);
        } catch (e) {
            console.warn(`a13-phone: stay: no accelerometer: ${e.message}`);
        }
        this.scale = null;
    }

    async read(cancellable) {
        const d = this.dir;
        if (this.scale === null) {
            const scale = GLib.build_filenamev([d, 'in_accel_scale']);
            const s = GLib.file_test(scale, GLib.FileTest.EXISTS)
                ? scale : GLib.build_filenamev([d, 'in_accel_x_scale']);
            this.scale = Number(await readText(s, cancellable)) / STANDARD_G;
        }
        const v = [];
        for (const axis of ['x', 'y', 'z'])
            v.push(Number(await readText(GLib.build_filenamev([d, `in_accel_${axis}_raw`]), cancellable)) * this.scale);
        return v;
    }
}

export class SmartStay {
    constructor() {
        this._cancel = new Gio.Cancellable();
        // (the tablet: no "lying still = off sooner", a tablet is read lying
        // on a table; its idle time is the image's idle-delay: device.js)
        this._accel = has('stillOff') ? new Accel() : {dir: null};
        this._sampling = false;
        this._sampleTimer = 0;
        this._stats = null;
        this._screenOn = true;
        this._others = false;           // someone else's idle inhibitor
        this._holdWanted = false;
        this._cookie = 0;
        this._inhibitPending = false;
        this._dimmedByUs = false;
        this._timers = new Set();
        this._loadConf();

        const schema = Gio.SettingsSchemaSource.get_default()?.lookup(SCHEMA, true);
        this._settings = schema ? new Gio.Settings({settings_schema: schema}) : null;
        if (!this._settings)
            console.warn(`a13-phone: stay: no schema ${SCHEMA}: looking stays on`);
        this._session = new Gio.Settings({schema_id: 'org.gnome.desktop.session'});
        this._session.connectObject('changed::idle-delay', () => this._policy.reconfigure(), this);

        this._idle = global.backend.get_core_idle_monitor();
        this._policy = new StayPolicy({
            now,
            timeout: (ms, fn) => this._timeout(ms, fn),
            cancel: id => this._clearTimeout(id),
            idle: this._idle,
            idleDelayMs: () => this._session.get_uint('idle-delay') * 1000,
            sampling: on => this._setSampling(on),
            dim: on => this._dim(on),
            hold: on => this._hold(on),
            screenOff: () => this._screenOff(),
            presence: () => this._presence(),
            log: text => note(text),
        }, this._policyOpts());

        this._calls = Calls.acquire();
        this._calls.connectObject('changed', () => this._sync(), this);
        Main.sessionMode.connectObject('updated', () => this._sync(), this);

        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_CONNECT_SIGNALS,
            null, 'org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig', this._cancel, (o, result) => {
                try {
                    this._displayConfig = Gio.DBusProxy.new_for_bus_finish(result);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.warn(`a13-phone: stay: no DisplayConfig: ${e.message}`);
                    return;
                }
                this._displayConfig.connectObject('g-properties-changed', () => this._sync(), this);
                this._sync();
            });

        // the session's inhibitors: someone else's idle inhibitor pauses it all
        this._inhibitorSubs = ['InhibitorAdded', 'InhibitorRemoved'].map(signal =>
            Gio.DBus.session.signal_subscribe('org.gnome.SessionManager', 'org.gnome.SessionManager',
                signal, '/org/gnome/SessionManager', null, Gio.DBusSignalFlags.NONE,
                () => this._checkInhibitors()));
        this._checkInhibitors();
        this._sync();
    }

    destroy() {
        this._destroyed = true;
        this._policy.destroy();
        this._cancel.cancel();
        for (const id of this._inhibitorSubs)
            Gio.DBus.session.signal_unsubscribe(id);
        this._hold(false);
        this._setSampling(false);
        for (const id of this._timers)
            GLib.source_remove(id);
        this._timers.clear();
        this._calls.disconnectObject(this);
        Calls.release();
        Main.sessionMode.disconnectObject(this);
        this._session.disconnectObject(this);
        this._displayConfig?.disconnectObject(this);
        this._displayConfig = null;
    }

    _loadConf() {
        const c = readConf();
        this._conf = c;
        this._sampleMs = c.SAMPLE_MS ?? 1000;
        this._logLevel = c.LOG ?? 1;
        const still = {};
        if (c.STILL_SIGMA !== undefined)
            still.sigma = c.STILL_SIGMA;
        if (c.STILL_WINDOW_S !== undefined)
            still.windowMs = c.STILL_WINDOW_S * 1000;
        if (c.FLAT_DEG !== undefined)
            still.flatDeg = c.FLAT_DEG;
        if (c.FACE_DOWN_DEG !== undefined)
            still.faceDownDeg = c.FACE_DOWN_DEG;
        if (c.FACE_DOWN_N !== undefined)
            still.faceDownN = c.FACE_DOWN_N;
        // (a gap of a few samples starts the window anew)
        still.gapMs = Math.max(3500, this._sampleMs * 3.5);
        this._still = new StillDetector(still);
    }

    _policyOpts() {
        const c = this._conf;
        const o = {};
        const map = {STILL_DIM_S: 'stillDimMs', STILL_OFF_S: 'stillOffMs', LEAD_S: 'leadMs'};
        for (const [k, name] of Object.entries(map)) {
            if (c[k] !== undefined)
                o[name] = c[k] * 1000;
        }
        if (c.CAP_MIN !== undefined)
            o.capMs = c.CAP_MIN * 60000;
        if (c.BACKOFF_S !== undefined || c.BACKOFF_MAX_S !== undefined)
            o.backoffMs = [(c.BACKOFF_S ?? 45) * 1000, (c.BACKOFF_MAX_S ?? c.BACKOFF_S ?? 60) * 1000];
        if (c.DIM_SHARE !== undefined)
            o.dimShare = c.DIM_SHARE;
        return o;
    }

    _timeout(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(0, Math.round(ms)), () => {
            this._timers.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(id, '[a13-phone] smart stay');
        this._timers.add(id);
        return id;
    }

    _clearTimeout(id) {
        if (this._timers.delete(id))
            GLib.source_remove(id);
    }

    // ---- when -------------------------------------------------------------

    get _inCall() {
        return !!(this._calls.inCall || this._calls.ringing);
    }

    _sync() {
        if (this._destroyed)
            return;
        const mode = this._displayConfig?.get_cached_property('PowerSaveMode')?.unpack() ?? 0;
        this._screenOn = !(mode >= 1 && mode <= POWER_SAVE_OFF);
        const why = Main.sessionMode.isLocked ? 'locked'
            : !this._screenOn ? 'screen off'
                : this._inCall ? 'call'
                    : this._others ? 'someone else keeps the screen on' : null;
        if (why !== this._why)
            debug(`stay: ${why ?? 'active'}`);
        this._why = why;
        // (a stop also undims and lets our inhibitor go)
        this._policy.setActive(why === null);
    }

    _checkInhibitors() {
        const bus = Gio.DBus.session;
        const call = (path, iface, method, type) => new Promise((resolve, reject) => {
            bus.call('org.gnome.SessionManager', path, iface, method, null,
                new GLib.VariantType(type), Gio.DBusCallFlags.NONE, 2000, this._cancel, (c, r) => {
                    try {
                        resolve(c.call_finish(r).deepUnpack()[0]);
                    } catch (e) {
                        reject(e);
                    }
                });
        });
        const serial = this._inhibitSerial = (this._inhibitSerial ?? 0) + 1;
        (async () => {
            const paths = await call('/org/gnome/SessionManager', 'org.gnome.SessionManager',
                'GetInhibitors', '(ao)');
            let others = false;
            for (const p of paths) {
                const iface = 'org.gnome.SessionManager.Inhibitor';
                try {
                    const flags = await call(p, iface, 'GetFlags', '(u)');
                    if (!(flags & INHIBIT_IDLE))
                        continue;
                    const reason = await call(p, iface, 'GetReason', '(s)');
                    if (reason !== REASON)
                        others = true;
                } catch {
                    // (gone meanwhile)
                }
            }
            if (serial !== this._inhibitSerial || this._destroyed)
                return;
            if (others !== this._others)
                debug(`stay: someone else's idle inhibitor: ${others}`);
            this._others = others;
            this._sync();
        })().catch(e => {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.warn(`a13-phone: stay: inhibitors: ${e.message}`);
        });
    }

    // ---- lying still --------------------------------------------------------

    _setSampling(on) {
        if (on === this._sampling)
            return;
        this._sampling = on;
        if (on) {
            // the numbers anew (a changed /etc/a13-stay.conf counts from the next stretch)
            this._loadConf();
            Object.assign(this._policy.opts, this._policyOpts());
            this._still.reset();
            this._stats = {n: 0, readMs: [], jsUs: 0, t0: now(), sigmaMin: null, sigmaMax: null};
            if (this._accel.dir)
                this._sample();
            return;
        }
        if (this._sampleTimer)
            GLib.source_remove(this._sampleTimer);
        this._sampleTimer = 0;
        this._logStats();
    }

    async _sample() {
        this._sampleTimer = 0;
        if (!this._sampling)
            return;
        const t0 = now();
        let v;
        try {
            v = await this._accel.read(this._cancel);
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.warn(`a13-phone: stay: accelerometer: ${e.message}`);
            v = null;
        }
        if (!this._sampling || this._destroyed)
            return;
        const t1 = now();
        if (v && v.every(Number.isFinite)) {
            const still = this._still.push(t1, ...v);
            const s = this._still;
            const st = this._stats;
            st.n++;
            st.readMs.push(t1 - t0);
            if (s.sigma !== null && s.span >= s.opts.windowMs) {
                st.sigmaMin = Math.min(st.sigmaMin ?? s.sigma, s.sigma);
                st.sigmaMax = Math.max(st.sigmaMax ?? s.sigma, s.sigma);
            }
            const info = this._stillInfo();
            if (this._logLevel >= 2)
                note(`stay: sample ${v.map(a => a.toFixed(4)).join(' ')} g: ${s.reason} (${info})`);
            this._policy.setStill(still, info, s.faceDown);
            st.jsUs += (now() - t1) * 1000;
        }
        // the next one SAMPLE_MS after this one began (reads that take
        // longer only make it slower)
        const wait = Math.max(this._sampleMs - (now() - t0), this._sampleMs / 4);
        this._sampleTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round(wait), () => {
            this._sample();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._sampleTimer, '[a13-phone] smart stay sample');
    }

    _stillInfo() {
        const s = this._still;
        const sd = s.axes.map(a => (a * 1000).toFixed(2)).join('/');
        return `spread ${sd} mg over ${(s.span / 1000).toFixed(0)} s, |a| ${s.magnitude?.toFixed(3)} g, ` +
            `tilt ${s.tiltDeg?.toFixed(0)} deg, limit ${(s.opts.sigma * 1000).toFixed(1)} mg`;
    }

    // the sampler's cost and the spreads seen, once a stretch was long enough
    _logStats() {
        const st = this._stats;
        this._stats = null;
        if (!st || st.n < 10)
            return;
        const r = st.readMs.sort((a, b) => a - b);
        const secs = (now() - st.t0) / 1000;
        note(`stay: accelerometer: ${st.n} samples in ${secs.toFixed(0)} s, a sample's reads ` +
            `${r[r.length >> 1].toFixed(0)} ms (median, longest ${r[r.length - 1].toFixed(0)}), ` +
            `JS ${(st.jsUs / st.n).toFixed(0)} us a sample` +
            (st.sigmaMin !== null ? `, spread ${(st.sigmaMin * 1000).toFixed(2)}-` +
                `${(st.sigmaMax * 1000).toFixed(2)} mg` : ''));
    }

    // ---- looked at ------------------------------------------------------------

    _cameraApp() {
        const tracker = Shell.WindowTracker.get_default();
        return global.display.list_all_windows().some(w => {
            const id = tracker.get_window_app(w)?.get_id()?.replace(/\.desktop$/, '');
            return CAMERA_APPS.includes(id) || CAMERA_APPS.includes(w.get_gtk_application_id());
        });
    }

    _presence() {
        if (this._settings && !this._settings.get_boolean(KEY))
            return Promise.resolve('switched off');
        if (this._cameraApp())
            return Promise.resolve('«Камера» open');
        if (!GLib.file_test(FACE_DAEMON, GLib.FileTest.EXISTS))
            return Promise.resolve('no face feature');
        return new Promise(resolve => {
            Gio.DBus.system.call('org.a13.Face', '/org/a13/Face', 'org.a13.Face1', 'Presence', null,
                new GLib.VariantType('(s)'), Gio.DBusCallFlags.NONE, PRESENCE_TIMEOUT_MS, this._cancel,
                (c, r) => {
                    try {
                        resolve(c.call_finish(r).deepUnpack()[0]);
                    } catch (e) {
                        resolve(`error: ${e.message}`);
                    }
                });
        });
    }

    // ---- the screen -------------------------------------------------------------

    _dim(on) {
        const manager = Main.brightnessManager;
        if (!manager)
            return;
        if (on) {
            this._dimmedByUs = !manager.dimming;
            manager.dimming = true;
            return;
        }
        // (GNOME's own dim, if it is past its dim point, stays)
        const gnomeDim = this._policy.gnomeDimMs;
        if (this._dimmedByUs && !(gnomeDim > 0 && this._idle.get_idletime() >= gnomeDim && !this._cookie))
            manager.dimming = false;
        this._dimmedByUs = false;
    }

    _screenOff() {
        const shield = Main.screenShield;
        if (shield && !Main.sessionMode.isLocked)
            shield.lock(false);
        Gio.DBus.session.call('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
            'org.freedesktop.DBus.Properties', 'Set',
            new GLib.Variant('(ssv)', ['org.gnome.Mutter.DisplayConfig', 'PowerSaveMode',
                new GLib.Variant('i', POWER_SAVE_OFF)]),
            null, Gio.DBusCallFlags.NONE, -1, null, (c, r) => {
                try {
                    c.call_finish(r);
                } catch (e) {
                    console.warn(`a13-phone: stay: screen off: ${e.message}`);
                }
            });
    }

    // the idle inhibitor (asynchronous; a release before the cookie came
    // lets it go as soon as it comes)
    _hold(on) {
        this._holdWanted = on;
        const bus = Gio.DBus.session;
        if (!on) {
            if (this._cookie) {
                bus.call('org.gnome.SessionManager', '/org/gnome/SessionManager',
                    'org.gnome.SessionManager', 'Uninhibit', new GLib.Variant('(u)', [this._cookie]),
                    null, Gio.DBusCallFlags.NONE, -1, null, (c, r) => {
                        try {
                            c.call_finish(r);
                        } catch (e) {
                            console.warn(`a13-phone: stay: uninhibit: ${e.message}`);
                        }
                    });
            }
            this._cookie = 0;
            return;
        }
        if (this._cookie || this._inhibitPending)
            return;
        this._inhibitPending = true;
        bus.call('org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.gnome.SessionManager', 'Inhibit',
            new GLib.Variant('(susu)', ['a13-phone', 0, REASON, INHIBIT_IDLE]),
            new GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, -1, null, (c, r) => {
                this._inhibitPending = false;
                let cookie = 0;
                try {
                    [cookie] = c.call_finish(r).deepUnpack();
                } catch (e) {
                    console.warn(`a13-phone: stay: inhibit: ${e.message}`);
                    return;
                }
                this._cookie = cookie;
                if (!this._holdWanted || this._destroyed)
                    this._hold(false);
            });
    }
}
