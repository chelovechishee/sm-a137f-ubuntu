// SPDX-License-Identifier: GPL-2.0-or-later
// The numbers of the top bar's chip and its panel (topBar.js), read from
// the kernel's files; no Shell imports here, so the PC's tests run it
// (tools/test-topbar-stats.js) on a fake tree:
// - the chip's temperature: the thermal zone of type "soc-thermal" (the
//   one sensor of the SoC: CPU and GPU together; the DT's thermal-zones,
//   mainline/patches/0080), its "temp" in m°C;
// - the battery's temperature: the power supply of type "Battery" (the
//   fuel gauge, sm5714-battery), its "temp" in 0.1 °C; else the zone
//   "battery-thermal" (the same thermistor, m°C);
// - the GPU's own temperature, where the device has a zone for it (the
//   tablet's "gpu-thermal"; the phone has none: soc-thermal is both);
// - the CPU's load: /proc/stat, the "cpu" line and one per core, between
//   two readings (busy = all but idle and iowait; guest time is already in
//   user);
// - which cores are big: cpufreq's policies (related_cpus,
//   cpuinfo_max_freq: the policy with the higher top is the big one; on
//   this SoC policy0 = cpus 0-5, policy6 = cpus 6-7), their current
//   frequency (scaling_cur_freq, kHz);
// - the RAM: /proc/meminfo, MemTotal - MemAvailable;
// - the GPU's frequency: devfreq of the GPU (13040000.gpu on the phone,
//   11500000.gpu on the tablet), cur_freq in Hz;
// - a DRM client's fdinfo (the root helper a13-gpu-top reads them; the
//   parser is the same there, in Python): drm-driver, drm-client-id,
//   drm-engine-<engine> (ns busy, only with panfrost's profiling on),
//   drm-resident-memory / drm-total-memory (with KiB/MiB).
// Every path is under a root ('' on the phone): the PC's tests and the
// twin point it at a fake tree ($XDG_RUNTIME_DIR/a13-topbar-root, a link
// to it, which only the user can make there).
import GLib from 'gi://GLib';

import {pgettext} from './i18n.js';
import {HW} from './device.js';

const decoder = new TextDecoder();

// the device's names (device.js HW: the phone's soc-thermal,
// battery-thermal and 13040000.gpu, no GPU zone; the tablet's cpu-thermal,
// gpu-thermal, no battery zone, 11500000.gpu)
export const SOC_ZONE = HW.socZone;
export const GPU_ZONE = HW.gpuZone;
export const BATTERY_ZONE = HW.batteryZone;
export const GPU_DEVFREQ = HW.gpuDevfreq;

// the fake tree of the tests, or '' (the real one)
export function testRoot() {
    const runtime = GLib.get_user_runtime_dir();
    const link = GLib.build_filenamev([runtime, 'a13-topbar-root']);
    try {
        return GLib.file_read_link(link);
    } catch {
        return '';
    }
}

export function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? decoder.decode(bytes) : null;
    } catch {
        return null;
    }
}

function readNumber(path) {
    const text = readText(path);
    if (text === null)
        return null;
    const n = Number(text.trim());
    return Number.isFinite(n) ? n : null;
}

function listDir(path) {
    const names = [];
    try {
        const dir = GLib.Dir.open(path, 0);
        for (let name = dir.read_name(); name !== null; name = dir.read_name())
            names.push(name);
        dir.close();
    } catch {
        return [];
    }
    return names.sort();
}

// ---- /proc/stat

// {all: [busy, total], cpus: {N: [busy, total]}} in jiffies
export function parseStat(text) {
    const out = {all: null, cpus: {}};
    for (const line of (text ?? '').split('\n')) {
        if (!line.startsWith('cpu'))
            continue;
        const f = line.trim().split(/\s+/);
        // user nice system idle iowait irq softirq steal (guest, guest_nice:
        // already counted in user and nice)
        const v = f.slice(1, 9).map(Number);
        if (v.length < 4 || v.some(n => !Number.isFinite(n)))
            continue;
        const total = v.reduce((a, b) => a + b, 0);
        const idle = v[3] + (v[4] ?? 0);
        const pair = [total - idle, total];
        if (f[0] === 'cpu')
            out.all = pair;
        else
            out.cpus[Number(f[0].slice(3))] = pair;
    }
    return out;
}

// the share busy between two [busy, total] (0..1), or null
export function busyShare(before, after) {
    if (!before || !after)
        return null;
    const total = after[1] - before[1];
    const busy = after[0] - before[0];
    if (total <= 0 || busy < 0)
        return null;
    return Math.min(1, busy / total);
}

// {all: share, cpus: {N: share}} between two parseStat()s; a core that
// went offline (or came back) between them has none
export function loadBetween(before, after) {
    const cpus = {};
    for (const n of Object.keys(after?.cpus ?? {})) {
        const share = busyShare(before?.cpus?.[n], after.cpus[n]);
        if (share !== null)
            cpus[n] = share;
    }
    return {all: busyShare(before?.all, after?.all), cpus};
}

// ---- /proc/meminfo

// {total, available} in bytes
export function parseMeminfo(text) {
    const kb = {};
    for (const line of (text ?? '').split('\n')) {
        const m = /^(\w+):\s+(\d+)\s*kB/.exec(line);
        if (m)
            kb[m[1]] = Number(m[2]);
    }
    if (!kb.MemTotal)
        return null;
    const available = kb.MemAvailable ?? (kb.MemFree ?? 0) + (kb.Cached ?? 0);
    return {total: kb.MemTotal * 1024, available: available * 1024};
}

// ---- DRM fdinfo

const UNITS = {'': 1, KiB: 1024, MiB: 1024 * 1024, GiB: 1024 * 1024 * 1024};

// {driver, clientId, engines: {name: ns}, memory: bytes | null}
export function parseFdinfo(text) {
    const out = {driver: null, clientId: null, engines: {}, memory: null};
    let resident = null;
    let total = null;
    for (const line of (text ?? '').split('\n')) {
        const i = line.indexOf(':');
        if (i < 0 || !line.startsWith('drm-'))
            continue;
        const key = line.slice(0, i);
        const value = line.slice(i + 1).trim();
        if (key === 'drm-driver') {
            out.driver = value;
        } else if (key === 'drm-client-id') {
            out.clientId = value;
        } else if (key.startsWith('drm-engine-')) {
            const m = /^(\d+)\s*ns$/.exec(value);
            if (m)
                out.engines[key.slice(11)] = Number(m[1]);
        } else {
            const m = /^drm-(resident|total)-(\w+)$/.exec(key);
            const v = /^(\d+)\s*(KiB|MiB|GiB)?$/.exec(value);
            if (m && v) {
                const bytes = Number(v[1]) * UNITS[v[2] ?? ''];
                if (m[1] === 'resident')
                    resident = (resident ?? 0) + bytes;
                else
                    total = (total ?? 0) + bytes;
            }
        }
    }
    out.memory = resident ?? total;
    return out;
}

// ---- the sources on this device

export class Sources {
    // hw: the names to look for (device.js HW; the tests give either
    // device's)
    constructor(root = '', hw = HW) {
        this.root = root;
        this.hw = hw;
        this._find();
    }

    _p(...parts) {
        return this.root + GLib.build_filenamev(['/', ...parts]);
    }

    _find() {
        const zones = this._p('sys/class/thermal');
        this.socTemp = null;
        this.gpuZoneTemp = null;
        this.batteryZoneTemp = null;
        for (const name of listDir(zones)) {
            if (!name.startsWith('thermal_zone'))
                continue;
            const type = readText(`${zones}/${name}/type`)?.trim();
            if (type && type === this.hw.socZone)
                this.socTemp = `${zones}/${name}/temp`;
            else if (type && type === this.hw.gpuZone)
                this.gpuZoneTemp = `${zones}/${name}/temp`;
            else if (type && type === this.hw.batteryZone)
                this.batteryZoneTemp = `${zones}/${name}/temp`;
        }
        this.batteryTemp = null;
        const supplies = this._p('sys/class/power_supply');
        for (const name of listDir(supplies)) {
            if (readText(`${supplies}/${name}/type`)?.trim() === 'Battery' &&
                readText(`${supplies}/${name}/temp`) !== null) {
                this.batteryTemp = `${supplies}/${name}/temp`;
                break;
            }
        }
        const devfreq = this._p('sys/class/devfreq');
        this.gpuFreq = null;
        const gpu = listDir(devfreq).find(n => n === this.hw.gpuDevfreq) ??
            listDir(devfreq).find(n => n.includes('gpu'));
        if (gpu)
            this.gpuFreq = `${devfreq}/${gpu}/cur_freq`;
        // the clusters: [{cpus: [N...], freq: path, max: kHz, big}]
        const cpufreq = this._p('sys/devices/system/cpu/cpufreq');
        this.clusters = [];
        for (const name of listDir(cpufreq)) {
            if (!name.startsWith('policy'))
                continue;
            const cpus = (readText(`${cpufreq}/${name}/related_cpus`) ?? '')
                .trim().split(/\s+/).filter(Boolean).map(Number);
            if (!cpus.length)
                continue;
            this.clusters.push({
                cpus,
                freq: `${cpufreq}/${name}/scaling_cur_freq`,
                max: readNumber(`${cpufreq}/${name}/cpuinfo_max_freq`) ?? 0,
                big: false,
            });
        }
        if (this.clusters.length > 1) {
            const top = Math.max(...this.clusters.map(c => c.max));
            const low = Math.min(...this.clusters.map(c => c.max));
            if (top > low)
                this.clusters.forEach(c => (c.big = c.max === top));
        }
    }

    // °C, or null
    chipTemp() {
        const v = this.socTemp ? readNumber(this.socTemp) : null;
        return v === null ? null : v / 1000;
    }

    // the GPU's own zone, °C, or null (none on the phone)
    gpuTempC() {
        const v = this.gpuZoneTemp ? readNumber(this.gpuZoneTemp) : null;
        return v === null ? null : v / 1000;
    }

    batteryTempC() {
        if (this.batteryTemp) {
            const v = readNumber(this.batteryTemp);
            if (v !== null)
                return v / 10;
        }
        const z = this.batteryZoneTemp ? readNumber(this.batteryZoneTemp) : null;
        return z === null ? null : z / 1000;
    }

    stat() {
        return parseStat(readText(this._p('proc/stat')));
    }

    memory() {
        return parseMeminfo(readText(this._p('proc/meminfo')));
    }

    // Hz, or null
    gpuHz() {
        return this.gpuFreq ? readNumber(this.gpuFreq) : null;
    }

    // [{cpus, big, khz}]
    clusterFreqs() {
        return this.clusters.map(c => ({cpus: c.cpus, big: c.big, khz: readNumber(c.freq)}));
    }
}

// ---- a minute of samples

// [t (ms, monotonic), value] pairs, the last `span` ms of them
export class History {
    constructor(span = 60000) {
        this.span = span;
        this.points = [];
    }

    add(t, value) {
        if (value === null || value === undefined || !Number.isFinite(value))
            return;
        this.points.push([t, value]);
        this.trim(t);
    }

    trim(now) {
        while (this.points.length && now - this.points[0][0] > this.span)
            this.points.shift();
    }

    last() {
        return this.points.length ? this.points[this.points.length - 1][1] : null;
    }
}

// the chip's colour band: 'ok' (grey), 'warm' (amber, over 60°), 'hot'
// (red, over 75°)
export const WARM_C = 60;
export const HOT_C = 75;
export function heatBand(celsius) {
    if (celsius === null || celsius === undefined)
        return 'ok';
    if (celsius > HOT_C)
        return 'hot';
    if (celsius > WARM_C)
        return 'warm';
    return 'ok';
}

// ---- the chip's text

// "33° · 12%"
export function chipText(celsius, share) {
    if (celsius === null)
        return share === null ? '' : `${Math.round(share * 100)}%`;
    const t = `${Math.round(celsius)}°`;
    return share === null ? t : `${t} · ${Math.round(share * 100)}%`;
}

// the panel's GPU head, its right side: "35° · 343 MHz" where the GPU has
// a zone of its own (the tablet), else the frequency alone (the phone);
// mhz: the unit's word
export function gpuCaption(celsius, hz, mhz) {
    const freq = hz ? `${Math.round(hz / 1e6)} ${mhz}` : '';
    if (celsius === null || celsius === undefined)
        return freq;
    const t = `${Math.round(celsius)}°`;
    return freq ? `${t} · ${freq}` : t;
}

// the cores' loads in two groups, little then big, from cpufreq's clusters
// (without clusters: the last two are the big ones, as on this SoC)
export function coreGroups(cpus, clusters) {
    const ids = Object.keys(cpus).map(Number).sort((a, b) => a - b);
    let big = new Set(clusters.filter(c => c.big).flatMap(c => c.cpus));
    if (!big.size && ids.length === 8)
        big = new Set(ids.slice(6));
    const share = n => (n in cpus ? cpus[n] : null);
    const all = clusters.length ? [...new Set(clusters.flatMap(c => c.cpus))].sort((a, b) => a - b) : ids;
    return [all.filter(n => !big.has(n)).map(share), all.filter(n => big.has(n)).map(share)];
}

// ---- the turned bar's texts (topBarLand.js)

const MONTHS = [
    pgettext('month', 'Jan'), pgettext('month', 'Feb'), pgettext('month', 'Mar'),
    pgettext('month', 'Apr'), pgettext('month', 'May'), pgettext('month', 'Jun'),
    pgettext('month', 'Jul'), pgettext('month', 'Aug'), pgettext('month', 'Sep'),
    pgettext('month', 'Oct'), pgettext('month', 'Nov'), pgettext('month', 'Dec'),
];

// "Sun, 13 Dec"
export function dateText(dt) {
    return `${dt.format('%a')}, ${dt.get_day_of_month()} ${MONTHS[dt.get_month() - 1]}`;
}

// the next ring (UNIX s) of a13-alarm-wake's plan, or null
export function nextAlarm(plan, now) {
    let next = null;
    for (const a of plan?.alarms ?? []) {
        const at = Number(a?.at);
        if (Number.isFinite(at) && at > now && (next === null || at < next))
            next = at;
    }
    return next;
}

// "7:00", or "Mon 7:00" when it is not within the next day
export function alarmText(at, now, twelve = false) {
    const dt = GLib.DateTime.new_from_unix_local(Math.floor(at));
    const time = dt.format(twelve ? '%-l:%M %p' : '%H:%M').trim();
    return at - now >= 24 * 3600 - 60 ? `${dt.format('%a')} ${time}` : time;
}

// "Title — Artist, Artist"
export function playingText(title, artists) {
    const who = (artists ?? []).filter(a => a && a.trim()).join(', ');
    const what = (title ?? '').trim();
    if (!what)
        return who;
    return who ? `${what} — ${who}` : what;
}
