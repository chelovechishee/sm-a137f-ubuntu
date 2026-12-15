// SPDX-License-Identifier: GPL-2.0-or-later
// PC test of the top bar chip's readers and texts (the a13-phone
// extension's topBarStats.js), on a fake /proc and /sys:
//   LC_ALL=C.UTF-8 gjs -m tools/test-topbar-stats.js
// (C: the English texts and weekdays.)
import GLib from 'gi://GLib';
import system from 'system';

import {
    Sources, History, parseStat, loadBetween, parseMeminfo, parseFdinfo,
    heatBand, chipText, gpuCaption, coreGroups, nextAlarm, alarmText, playingText, dateText,
} from '../image/overlay/usr/share/gnome-shell/extensions/a13-phone@a13/topBarStats.js';
import {PHONE_HW, TABLET_HW} from '../image/overlay/usr/share/gnome-shell/extensions/a13-phone@a13/device.js';

let fails = 0;
function check(cond, what) {
    if (!cond) {
        fails++;
        print(`FAIL ${what}`);
    }
}
const near = (a, b, eps = 1e-9) => a !== null && Math.abs(a - b) < eps;

// ---- /proc/stat
const stat1 = `cpu  100 0 100 800 0 0 0 0 0 0
cpu0 10 0 10 80 0 0 0 0 0 0
cpu1 20 0 20 60 0 0 0 0 0 0
intr 1 2 3
`;
const stat2 = `cpu  200 0 100 900 100 0 0 0 50 0
cpu0 60 0 10 80 0 0 0 0 0 0
cpu1 20 0 20 160 0 0 0 0 0 0
cpu2 5 0 5 90 0 0 0 0 0 0
`;
const a = parseStat(stat1);
const b = parseStat(stat2);
check(a.all[0] === 200 && a.all[1] === 1000, 'stat: busy and total of all');
check(Object.keys(a.cpus).length === 2, 'stat: two cores');
const l = loadBetween(a, b);
// all: busy +100 (user), total +100 user +100 idle +100 iowait = 300 (guest not counted)
check(near(l.all, 100 / 300), `stat: all ${l.all}`);
check(near(l.cpus[0], 1), 'stat: core 0 fully busy');
check(near(l.cpus[1], 0), 'stat: core 1 idle');
check(!(2 in l.cpus), 'stat: a core that came online has no load yet');
check(loadBetween(b, b).all === null, 'stat: no time, no load');
check(loadBetween(null, b).all === null, 'stat: no first reading');

// ---- meminfo
const mem = parseMeminfo('MemTotal:        3800000 kB\nMemFree:  100000 kB\nMemAvailable:    1900000 kB\n');
check(mem.total === 3800000 * 1024 && mem.available === 1900000 * 1024, 'meminfo');
check(parseMeminfo('') === null, 'meminfo: empty');

// ---- fdinfo (panfrost on 7.3: drm_show_fdinfo + panfrost_gpu_show_fdinfo)
const fd = `pos:	0
flags:	02100002
drm-driver:	panfrost
drm-client-id:	17
drm-engine-fragment:	123456789 ns
drm-cycles-fragment:	1000
drm-maxfreq-fragment:	950000000 Hz
drm-curfreq-fragment:	299000000 Hz
drm-engine-vertex-tiler:	2000 ns
drm-total-memory:	20 MiB
drm-shared-memory:	4 MiB
drm-resident-memory:	12 MiB
drm-purgeable-memory:	0
`;
const f = parseFdinfo(fd);
check(f.driver === 'panfrost' && f.clientId === '17', 'fdinfo: driver, client');
check(f.engines.fragment === 123456789 && f.engines['vertex-tiler'] === 2000, 'fdinfo: engines');
check(f.memory === 12 * 1024 * 1024, 'fdinfo: resident memory first');
const f2 = parseFdinfo('drm-driver:\tpanfrost\ndrm-client-id:\t3\ndrm-total-memory:\t512 KiB\n');
check(f2.memory === 512 * 1024 && Object.keys(f2.engines).length === 0, 'fdinfo: total, no profiling');
check(parseFdinfo('drm-driver:\tmediatek-drm\n').driver === 'mediatek-drm', 'fdinfo: other driver');

// ---- the chip
check(heatBand(30) === 'ok' && heatBand(60) === 'ok' && heatBand(60.4) === 'warm' &&
    heatBand(65) === 'warm' && heatBand(75) === 'warm' && heatBand(80) === 'hot' &&
    heatBand(null) === 'ok', 'heat bands');
check(chipText(33.4, 0.123) === '33° · 12%', `chip text ${chipText(33.4, 0.123)}`);
check(chipText(33.6, null) === '34°', 'chip text without load');
check(chipText(null, null) === '', 'chip text without anything');
check(gpuCaption(null, 299000000, 'MHz') === '299 MHz', 'gpu caption: the phone (no zone)');
check(gpuCaption(undefined, null, 'MHz') === '', 'gpu caption: nothing');
check(gpuCaption(35.4, 343000000, 'MHz') === '35° · 343 MHz', `gpu caption: the tablet ${gpuCaption(35.4, 343000000, 'MHz')}`);
check(gpuCaption(35.6, null, 'MHz') === '36°', 'gpu caption: no devfreq');
const cores = {0: 0.1, 1: 0.2, 2: 0.3, 3: 0.4, 4: 0.5, 5: 0.6, 6: 0.7, 7: 0.8};
const clusters = [{cpus: [0, 1, 2, 3, 4, 5], big: false}, {cpus: [6, 7], big: true}];
const g = coreGroups(cores, clusters);
check(g[0].length === 6 && g[1].length === 2 && g[1][0] === 0.7, 'core groups from clusters');
const g2 = coreGroups(cores, []);
check(g2[0].length === 6 && g2[1][1] === 0.8, 'core groups: the last two big');
const g3 = coreGroups({0: 0.5}, clusters);
check(g3[0][0] === 0.5 && g3[0][1] === null && g3[1][0] === null, 'core groups: offline cores');

// ---- history
const h = new History(60000);
h.add(0, 1);
h.add(30000, 2);
h.add(61000, 3);
check(h.points.length === 2 && h.last() === 3, 'history keeps a minute');
h.add(62000, null);
check(h.points.length === 2, 'history skips no value');

// ---- the turned bar's texts
const plan = {alarms: [{at: 2000, until: 2300}, {at: 1500, until: 1800}, {at: 900, until: 1200}]};
check(nextAlarm(plan, 1000) === 1500, 'next alarm');
check(nextAlarm(plan, 3000) === null, 'no alarm left');
check(nextAlarm(null, 0) === null && nextAlarm({alarms: [{at: 'x'}]}, 0) === null, 'bad plans');
const now = GLib.DateTime.new_local(2026, 12, 13, 22, 0, 0).to_unix();
const at = GLib.DateTime.new_local(2026, 12, 14, 7, 0, 0).to_unix();
check(alarmText(at, now) === '07:00', `alarm text ${alarmText(at, now)}`);
check(alarmText(at, now, true) === '7:00 AM', `alarm 12h ${alarmText(at, now, true)}`);
const far = GLib.DateTime.new_local(2026, 12, 15, 7, 0, 0).to_unix();
check(alarmText(far, now) === 'Tue 07:00', `alarm another day ${alarmText(far, now)}`);
check(playingText('Song', ['A', 'B']) === 'Song — A, B', 'playing');
check(playingText('Song', []) === 'Song' && playingText('', ['A']) === 'A', 'playing parts');
check(dateText(GLib.DateTime.new_local(2026, 12, 13, 10, 0, 0)) === 'Sun, 13 Dec', 'date');

// ---- the sources on a fake tree
const root = GLib.dir_make_tmp('a13-topbar-XXXXXX');
function put(path, text) {
    const full = `${root}/${path}`;
    GLib.mkdir_with_parents(GLib.path_get_dirname(full), 0o755);
    GLib.file_set_contents(full, text);
}
put('sys/class/thermal/thermal_zone0/type', 'battery-thermal\n');
put('sys/class/thermal/thermal_zone0/temp', '31500\n');
put('sys/class/thermal/thermal_zone1/type', 'soc-thermal\n');
put('sys/class/thermal/thermal_zone1/temp', '41717\n');
put('sys/class/power_supply/sm5714-charger/type', 'USB\n');
put('sys/class/power_supply/sm5714-battery/type', 'Battery\n');
put('sys/class/power_supply/sm5714-battery/temp', '338\n');
put('sys/class/devfreq/13040000.gpu/cur_freq', '299000000\n');
put('sys/devices/system/cpu/cpufreq/policy0/related_cpus', '0 1 2 3 4 5\n');
put('sys/devices/system/cpu/cpufreq/policy0/cpuinfo_max_freq', '2000000\n');
put('sys/devices/system/cpu/cpufreq/policy0/scaling_cur_freq', '1500000\n');
put('sys/devices/system/cpu/cpufreq/policy6/related_cpus', '6 7\n');
put('sys/devices/system/cpu/cpufreq/policy6/cpuinfo_max_freq', '2200000\n');
put('sys/devices/system/cpu/cpufreq/policy6/scaling_cur_freq', '1800000\n');
put('proc/stat', stat2);
put('proc/meminfo', 'MemTotal: 4000000 kB\nMemAvailable: 1000000 kB\n');
const s = new Sources(root);
check(near(s.chipTemp(), 41.717), `soc zone by type ${s.chipTemp()}`);
check(near(s.batteryTempC(), 33.8), 'battery from the power supply (0.1 C)');
check(s.gpuHz() === 299000000, 'gpu devfreq');
check(s.clusters.length === 2 && !s.clusters[0].big && s.clusters[1].big, 'clusters: policy6 big');
check(s.clusterFreqs()[1].khz === 1800000, 'cluster frequency');
check(s.stat().cpus[2] !== undefined && s.memory().total === 4000000 * 1024, 'proc files');
GLib.unlink(`${root}/sys/class/power_supply/sm5714-battery/temp`);
check(near(new Sources(root).batteryTempC(), 31.5), 'battery from its zone without the power supply');
check(s.gpuTempC() === null, 'the phone: no GPU zone');
check(new Sources(root, PHONE_HW).gpuTempC() === null, 'the phone\'s names: no GPU zone');
const empty = new Sources(`${root}/nothing`);
check(empty.chipTemp() === null && empty.gpuHz() === null && empty.gpuTempC() === null &&
    empty.clusters.length === 0, 'no tree: nothing');

// the tablet's tree (kernel 7.3.0 #100, 12-14): the fuel gauge's zone
// first, cpu-thermal and gpu-thermal, no battery-thermal of the phone's
// meaning, the GPU at 11500000.gpu, policy0 (A53 x6) and policy6 (A73 x2)
const t = `${root}/tablet`;
const tput = (path, text) => put(`tablet/${path}`, text);
[['s2mu005-fuel-gauge', 28100], ['cpu-thermal', 37000], ['gpu-thermal', 35000],
    ['battery-thermal', 28183], ['ap-thermal', 31957]].forEach(([type, temp], i) => {
    tput(`sys/class/thermal/thermal_zone${i}/type`, `${type}\n`);
    tput(`sys/class/thermal/thermal_zone${i}/temp`, `${temp}\n`);
});
tput('sys/class/power_supply/s2mu005-charger/type', 'USB\n');
tput('sys/class/power_supply/s2mu005-fuel-gauge/type', 'Battery\n');
tput('sys/class/power_supply/s2mu005-fuel-gauge/temp', '279\n');
tput('sys/class/devfreq/11500000.gpu/cur_freq', '343000000\n');
tput('sys/devices/system/cpu/cpufreq/policy0/related_cpus', '0 1 2 3 4 5\n');
tput('sys/devices/system/cpu/cpufreq/policy0/cpuinfo_max_freq', '1690000\n');
tput('sys/devices/system/cpu/cpufreq/policy0/scaling_cur_freq', '1482000\n');
tput('sys/devices/system/cpu/cpufreq/policy6/related_cpus', '6 7\n');
tput('sys/devices/system/cpu/cpufreq/policy6/cpuinfo_max_freq', '1768000\n');
tput('sys/devices/system/cpu/cpufreq/policy6/scaling_cur_freq', '936000\n');
const ts = new Sources(t, TABLET_HW);
check(near(ts.chipTemp(), 37), `tablet: cpu-thermal ${ts.chipTemp()}`);
check(near(ts.gpuTempC(), 35), `tablet: gpu-thermal ${ts.gpuTempC()}`);
check(near(ts.batteryTempC(), 27.9), `tablet: the fuel gauge's temp ${ts.batteryTempC()}`);
check(ts.gpuHz() === 343000000, 'tablet: devfreq 11500000.gpu');
check(ts.clusters.length === 2 && !ts.clusters[0].big && ts.clusters[1].big, 'tablet: policy6 big');
// with the phone's names the tablet's tree has no chip temperature: the
// device's names matter
check(new Sources(t, PHONE_HW).chipTemp() === null, 'tablet tree, phone names: no soc-thermal');
GLib.spawn_command_line_sync(`rm -rf ${GLib.shell_quote(root)}`);

print(`test-topbar-stats: ${fails ? `${fails} failed` : 'ok'}`);
system.exit(fails ? 1 : 0);
