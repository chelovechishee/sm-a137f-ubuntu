#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
# «Батарея»'s logic (no GTK here): what used the battery, app by app.
#
# The sampler (a13-battery-sample@REASON.service: every 15 min of awake
# time, and when the a13-phone extension asks: the screen on or off, an app
# closed, the charger in or out) reads the counters and appends one record
# for the window since the last sample:
#   - the clocks: CLOCK_BOOTTIME less CLOCK_MONOTONIC grows only in system
#     sleep, so the time asleep comes from the kernel itself;
#   - the battery gauge (charge_now, the measured mAh used) and the charger;
#   - the CPU: busy time per cluster (/proc/stat), the frequencies the
#     clusters ran at (cpufreq time_in_state), the CPU time of every leaf
#     cgroup (an app's scope, a service; cpu.stat) and of every process in
#     Waydroid's container (/proc/PID/stat; its name is the Android
#     package); the rest of the busy time is the kernel's;
#   - a13-sleepd's counters (/run/a13-sleepd.stats): the sleeps and what
#     woke the phone.
# The extension (battery.js) writes the screen's events: on or off, the
# app in front, the brightness.
# The report splits the measured charge of a period (today, since the
# charger) into «Экран», the apps, «Телефон и связь», «Android» and
# «Система» with the model of power_a13.py (our own figures).
#
# Files: ~/.local/state/a13-battery/samples-DAY.jsonl and events-DAY.jsonl
# (10 days kept), $XDG_RUNTIME_DIR/a13-battery/last.json (the counters of
# the last sample).
#
# CLI: batterylib.py sample [REASON] | report [--today|--charge|--hours N]
#      [--json] [--raw N] [--fit] [--panel]   (a13-battery-report is the
#      latter; --panel: what «Параметры › Батарея» shows, as JSON)
# For tests: A13_BATTERY_ROOT (a fake /sys and /proc), A13_BATTERY_STATE,
# A13_BATTERY_RUN, A13_BATTERY_APPS (directories of .desktop files, ':').
import bisect
import glob
import json
import math
import os
import re
import sys
import time
from datetime import datetime, timedelta

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import power_a13 as P  # noqa: E402

KEEP_DAYS = 10
TICK = os.sysconf('SC_CLK_TCK') if hasattr(os, 'sysconf') else 100
MIN_GAP = 20            # s: a sample asked for by an event no sooner after the last
SLEEPD_STATS = '/run/a13-sleepd.stats'


def log(*a):
    print('a13-battery:', *a, file=sys.stderr, flush=True)


# ------------------------------------------------------------- reading ---
def read(path, default=None):
    try:
        with open(path) as f:
            return f.read().strip()
    except (OSError, UnicodeDecodeError):
        return default


def read_int(path, default=None):
    v = read(path)
    try:
        return int(v)
    except (TypeError, ValueError):
        return default


def clocks():
    return (time.time(), time.clock_gettime(time.CLOCK_BOOTTIME),
            time.clock_gettime(time.CLOCK_MONOTONIC))


def cpu_list(text):
    """'0-5' or '0 1 2' or '6,7' -> [cpus]"""
    out = []
    for part in re.split(r'[\s,]+', (text or '').strip()):
        if not part:
            continue
        if '-' in part:
            a, b = part.split('-', 1)
            out.extend(range(int(a), int(b) + 1))
        else:
            out.append(int(part))
    return out


def read_supplies(root):
    """(battery dict, on the charger): the charger is a supply named
    *charger* (sm5714-charger) online, any other non-battery supply when
    none is so named; a battery that says Discharging is on its own all
    the same"""
    base = root + '/sys/class/power_supply'
    bat, chargers, others = {}, [], []
    for d in sorted(glob.glob(base + '/*')):
        kind = read(d + '/type', '')
        if kind == 'Battery':
            if not bat:
                bat = {k: read_int(f'{d}/{k}') for k in
                       ('charge_now', 'charge_full', 'charge_full_design', 'capacity',
                        'voltage_now', 'current_now')}
                bat['status'] = read(d + '/status', '')
            continue
        (chargers if 'charger' in os.path.basename(d) else others).append(
            read(d + '/online') == '1')
    ac = any(chargers or others) and bat.get('status') != 'Discharging'
    return bat, ac


def read_cpu(root):
    """{cpu: (busy ticks, all ticks)} from /proc/stat"""
    out = {}
    try:
        with open(root + '/proc/stat') as f:
            for line in f:
                m = re.match(r'cpu(\d+)\s+(.*)', line)
                if not m:
                    continue
                v = [int(x) for x in m.group(2).split()]
                v += [0] * (8 - len(v))
                idle = v[3] + v[4]
                out[int(m.group(1))] = (sum(v[:8]) - idle, sum(v[:8]))
    except OSError:
        pass
    return out


def cluster_name(cpus):
    for name, (cl, _c, _opp) in P.CPU_CLUSTERS.items():
        if set(cpus) == set(cl):
            return name
    return 'cpu' + '-'.join(str(c) for c in cpus)


def read_policies(root):
    """{cluster: {'cpus': [...], 'tis': {khz: 10 ms units}, 'cur': khz}}"""
    out = {}
    for d in sorted(glob.glob(root + '/sys/devices/system/cpu/cpufreq/policy*')):
        cpus = cpu_list(read(d + '/related_cpus') or read(d + '/affected_cpus'))
        if not cpus:
            continue
        tis = {}
        for line in (read(d + '/stats/time_in_state') or '').splitlines():
            f = line.split()
            if len(f) == 2 and f[0].isdigit():
                tis[f[0]] = int(f[1])
        out[cluster_name(cpus)] = dict(cpus=cpus, tis=tis, cur=read_int(d + '/scaling_cur_freq'))
    return out


def read_cgroups(root):
    """{path below /sys/fs/cgroup: usage_usec} for every leaf cgroup"""
    base = root + '/sys/fs/cgroup'
    out = {}
    for d, dirs, files in os.walk(base):
        if dirs or 'cpu.stat' not in files:
            continue
        for line in (read(d + '/cpu.stat') or '').splitlines():
            if line.startswith('usage_usec '):
                out[os.path.relpath(d, base)] = int(line.split()[1])
                break
    return out


def proc_stat(root, pid):
    """(starttime, utime+stime ticks, name) of a process, or None"""
    s = read(f'{root}/proc/{pid}/stat')
    if not s or ')' not in s:
        return None
    comm = s[s.find('(') + 1:s.rfind(')')]
    f = s[s.rfind(')') + 2:].split()
    try:
        ticks, start = int(f[11]) + int(f[12]), int(f[19])
    except (IndexError, ValueError):
        return None
    name = ''
    try:
        with open(f'{root}/proc/{pid}/cmdline', 'rb') as fh:
            name = fh.read().split(b'\0')[0].decode(errors='replace')
    except OSError:
        pass
    name = os.path.basename(name) if name.startswith('/') else name
    return start, ticks, name or comm


def read_android(root):
    """{'pid:start': (ticks, name)} for every process in Waydroid's container"""
    out = {}
    for d in glob.glob(root + '/sys/fs/cgroup/lxc.payload.waydroid*'):
        for sub, _dirs, files in os.walk(d):
            if 'cgroup.procs' not in files:
                continue
            for pid in (read(sub + '/cgroup.procs') or '').split():
                st = proc_stat(root, pid)
                if st:
                    out[f'{pid}:{st[0]}'] = (st[1], st[2])
    return out


def read_backlight(root):
    for d in sorted(glob.glob(root + '/sys/class/backlight/*')):
        b, m = read_int(d + '/brightness'), read_int(d + '/max_brightness')
        if b is not None and m:
            return b / m
    return None


def read_sleepd(root):
    try:
        with open(root + SLEEPD_STATS) as f:
            s = json.load(f)
        return s if isinstance(s, dict) else None
    except (OSError, ValueError):
        return None


def read_counters(root='', clock=None):
    wall, boot, mono = (clock or clocks)()
    bat, ac = read_supplies(root)
    return dict(
        boot_id=read(root + '/proc/sys/kernel/random/boot_id'),
        wall=wall, boot=boot, mono=mono, bat=bat, ac=ac,
        cpu={str(k): v for k, v in read_cpu(root).items()},
        pol=read_policies(root), cg=read_cgroups(root), android=read_android(root),
        sleepd=read_sleepd(root), suspends=read_int(root + '/sys/power/suspend_stats/success'),
        bl=read_backlight(root))


# -------------------------------------------------------------- window ---
def unescape(name):
    return re.sub(r'\\x([0-9a-fA-F]{2})', lambda m: chr(int(m.group(1), 16)), name)


def unit_base(unit):
    """'a13-ril.service' -> 'a13-ril', 'org.gnome.Shell@wayland.service' ->
    'org.gnome.Shell'"""
    u = unescape(unit)
    u = re.sub(r'\.(service|scope|slice)$', '', u)
    return u.split('@', 1)[0]


def app_id(unit):
    """an app's unit -> its application id: app-gnome-org.gnome.Calls-4242.scope,
    app-dbus-:1.2-org.gnome.Calls@0.service, app-org.gnome.Clocks.service"""
    u = unescape(unit)
    u = re.sub(r'^app-', '', u)
    u = re.sub(r'(-\d+)?\.scope$', '', u)
    u = re.sub(r'(@[^.]*)?\.service$', '', u)
    u = re.sub(r'^(gnome|glib|flatpak|kde|systemd|dbus-:[\d.]+)-', '', u)
    return u


def short_key(path):
    """a leaf cgroup's path -> its key in the record"""
    parts = path.split('/')
    if parts[0].startswith('lxc.payload.waydroid'):
        return 'w'
    last = parts[-1]
    if parts[0] == 'user.slice':
        if any(p.startswith('user@') for p in parts):
            if last.startswith('app-'):
                return 'a:' + app_id(last)
            return 'u:' + unit_base(last)
        if last.startswith('session-'):
            return 'u:session'
        return 'u:' + unit_base(last)
    if parts[0] == 'system.slice':
        return 's:' + unit_base(last)
    if path == '.':
        return 'k'
    return 'o:' + unit_base(last)


def window(prev, cur, reason=''):
    """the record of the window between two counter sets, or None"""
    if not prev or not cur or prev.get('boot_id') != cur.get('boot_id'):
        return None
    dt = cur['boot'] - prev['boot']
    if dt <= 0:
        return None
    asleep = (cur['boot'] - cur['mono']) - (prev['boot'] - prev['mono'])
    asleep = min(max(asleep, 0.0), dt)
    b0, b1 = prev.get('bat') or {}, cur.get('bat') or {}
    full = b1.get('charge_full') or b0.get('charge_full')
    q = None
    if b0.get('charge_now') is not None and b1.get('charge_now') is not None:
        q = (b0['charge_now'] - b1['charge_now']) / 1000.0
    elif b0.get('capacity') is not None and b1.get('capacity') is not None:
        q = (b0['capacity'] - b1['capacity']) / 100.0 * ((full or P.DESIGN_MAH * 1000) / 1000.0)
    charging = ('Charging', 'Full')
    ac0 = bool(prev.get('ac')) or b0.get('status') in charging
    ac1 = bool(cur.get('ac')) or b1.get('status') in charging
    volts = [b['voltage_now'] / 1e6 for b in (b0, b1) if b.get('voltage_now')]

    # CPU busy per cluster, the frequencies
    c0, c1 = prev.get('cpu') or {}, cur.get('cpu') or {}
    per_cpu = {}
    for k, (busy, _all) in c1.items():
        if k in c0:
            per_cpu[int(k)] = max(0, busy - c0[k][0]) / TICK
    total_busy = sum(per_cpu.values())
    busy, tis, freq = {}, {}, {}
    pol0, pol1 = prev.get('pol') or {}, cur.get('pol') or {}
    seen = set()
    for name, p in pol1.items():
        busy[name] = round(sum(per_cpu.get(c, 0.0) for c in p['cpus']), 3)
        seen.update(p['cpus'])
        t0 = (pol0.get(name) or {}).get('tis') or {}
        d = {f: (v - t0.get(f, 0)) / 100.0 for f, v in (p.get('tis') or {}).items()}
        d = {f: round(v, 2) for f, v in d.items() if v > 0}
        if d:
            tis[name] = d
        if p.get('cur'):
            freq[name] = p['cur']
    rest = sum(v for c, v in per_cpu.items() if c not in seen)
    if rest > 0:
        busy['other'] = round(rest, 3)

    # CPU per cgroup and per Android process
    g0, g1 = prev.get('cg') or {}, cur.get('cg') or {}
    groups, in_groups = {}, 0.0
    for path, use in g1.items():
        old = g0.get(path)
        d = (use - old if old is not None and use >= old else use) / 1e6
        if d <= 0:
            continue
        in_groups += d
        k = short_key(path)
        groups[k] = groups.get(k, 0.0) + d
    groups = {k: round(v, 3) for k, v in groups.items() if v >= 0.001}
    a0, a1 = prev.get('android') or {}, cur.get('android') or {}
    android = {}
    for key, (ticks, name) in a1.items():
        old = a0.get(key)
        d = (ticks - old[0] if old else ticks) / TICK
        if d > 0:
            android[name] = android.get(name, 0.0) + d
    android = {k: round(v, 3) for k, v in android.items() if v >= 0.001}

    # a13-sleepd: the sleeps and the wakes (its counters start with it)
    s0, s1 = prev.get('sleepd'), cur.get('sleepd')
    sleeps, wakes = 0, {}
    if s1:
        same = s0 and s0.get('wall') == s1.get('wall')
        if same or (s1.get('wall') or 0) >= prev['wall'] - 1:
            base = s0 if same else {}
            sleeps = max(0, (s1.get('sleeps') or 0) - (base.get('sleeps') or 0))
            w0 = base.get('wakes') or {}
            for k, v in (s1.get('wakes') or {}).items():
                if v - w0.get(k, 0) > 0:
                    wakes[k] = v - w0.get(k, 0)
    susp = None
    if cur.get('suspends') is not None and prev.get('suspends') is not None:
        susp = max(0, cur['suspends'] - prev['suspends'])

    return dict(
        v=1, t0=round(prev['wall'], 3), t1=round(cur['wall'], 3), dt=round(dt, 3),
        asleep=round(asleep, 3), q=None if q is None else round(q, 3),
        ac0=ac0, ac1=ac1, full=None if not full else round(full / 1000.0, 1),
        cap0=b0.get('capacity'), cap1=b1.get('capacity'),
        volt=round(sum(volts) / len(volts), 3) if volts else None,
        busy=busy, tis=tis, freq=freq, groups=groups, android=android,
        kernel=round(max(0.0, total_busy - in_groups), 3),
        sleeps=sleeps, wakes=wakes, suspends=susp, bl=cur.get('bl'), reason=reason)


# ------------------------------------------------------------- storage ---
def state_dir():
    return os.environ.get('A13_BATTERY_STATE') or os.path.join(
        os.environ.get('XDG_STATE_HOME') or os.path.expanduser('~/.local/state'), 'a13-battery')


def run_dir():
    return os.environ.get('A13_BATTERY_RUN') or os.path.join(
        os.environ.get('XDG_RUNTIME_DIR') or f'/run/user/{os.getuid()}', 'a13-battery')


def day_of(t):
    return datetime.fromtimestamp(t).strftime('%Y-%m-%d')


def append(kind, rec, t, sdir=None):
    sdir = sdir or state_dir()
    os.makedirs(sdir, exist_ok=True)
    with open(os.path.join(sdir, f'{kind}-{day_of(t)}.jsonl'), 'a') as f:
        f.write(json.dumps(rec, separators=(',', ':'), ensure_ascii=False) + '\n')


def prune(now, sdir=None):
    sdir = sdir or state_dir()
    oldest = day_of(now - KEEP_DAYS * 86400)
    for p in glob.glob(os.path.join(sdir, '*-????-??-??.jsonl')):
        if p[-16:-6] < oldest:
            try:
                os.unlink(p)
            except OSError:
                pass


def load(kind, t0, t1, sdir=None):
    """the records of KIND whose day may touch [t0, t1], in time order"""
    sdir = sdir or state_dir()
    lo, hi = day_of(t0 - 86400), day_of(t1 + 86400)
    out = []
    for p in sorted(glob.glob(os.path.join(sdir, f'{kind}-????-??-??.jsonl'))):
        if not lo <= p[-16:-6] <= hi:
            continue
        try:
            with open(p) as f:
                for line in f:
                    try:
                        out.append(json.loads(line))
                    except ValueError:
                        pass        # a line cut by a power loss
        except OSError:
            pass
    out.sort(key=lambda r: r.get('t1', r.get('t', 0)))
    return out


def sample(reason='timer', root='', clock=None, sdir=None, rdir=None):
    """one sample: the record of the window since the last one; returns it
    (None for the first sample of a boot, or one skipped)"""
    rdir = rdir or run_dir()
    last_p = os.path.join(rdir, 'last.json')
    prev = None
    try:
        with open(last_p) as f:
            prev = json.load(f)
    except (OSError, ValueError):
        pass
    cur = read_counters(root, clock)
    if (prev and prev.get('boot_id') == cur['boot_id'] and reason not in ('timer', 'charger')
            and 0 <= cur['boot'] - prev['boot'] < MIN_GAP):
        return None
    rec = window(prev, cur, reason)
    if rec:
        append('samples', rec, cur['wall'], sdir)
    os.makedirs(rdir, exist_ok=True)
    with open(last_p + '.tmp', 'w') as f:
        json.dump(cur, f, separators=(',', ':'))
    os.replace(last_p + '.tmp', last_p)
    prune(cur['wall'], sdir)
    return rec


# --------------------------------------------------------------- names ---
def app_dirs():
    env = os.environ.get('A13_BATTERY_APPS')
    if env:
        return env.split(':')
    data = os.environ.get('XDG_DATA_HOME') or os.path.expanduser('~/.local/share')
    dirs = (os.environ.get('XDG_DATA_DIRS') or '/usr/local/share:/usr/share').split(':')
    return [os.path.join(d, 'applications') for d in [data] + dirs]


class Apps:
    """the .desktop files: id -> (name in Russian, icon)"""

    def __init__(self, dirs=None):
        self.apps = {}
        for d in dirs or app_dirs():
            for p in glob.glob(os.path.join(d, '*.desktop')):
                key = os.path.basename(p)[:-8]
                if key not in self.apps:
                    entry = self._parse(p)
                    if entry:
                        self.apps[key] = entry

    @staticmethod
    def _parse(path):
        name = name_ru = icon = None
        main = False
        try:
            with open(path, encoding='utf-8', errors='replace') as f:
                for line in f:
                    line = line.strip()
                    if line.startswith('['):
                        main = line == '[Desktop Entry]'
                        continue
                    if not main or '=' not in line:
                        continue
                    k, v = line.split('=', 1)
                    k = k.strip()
                    if k == 'Name':
                        name = v.strip()
                    elif k == 'Name[ru]':
                        name_ru = v.strip()
                    elif k == 'Icon':
                        icon = v.strip()
        except OSError:
            return None
        if not (name_ru or name):
            return None
        return name_ru or name, icon

    def find(self, appid):
        """the desktop id for an application id (as is, or by its case)"""
        if not appid:
            return None
        if appid in self.apps:
            return appid
        low = appid.lower()
        for k in self.apps:
            if k.lower() == low:
                return k
        return None


# --------------------------------------------------------------- model ---
def be_int(data):
    return int.from_bytes(data, 'big')


def dt_clusters(root=''):
    """the energy model from the live device tree: {cluster: (C, [(MHz, V)])}"""
    out = {}
    base = root + '/sys/firmware/devicetree/base'
    tables = {}
    for d in glob.glob(base + '/opp-table*') + glob.glob(base + '/cpus/opp-table*'):
        try:
            with open(d + '/phandle', 'rb') as f:
                tables[be_int(f.read())] = d
        except OSError:
            pass
    for name, (cpus, _c, _o) in P.CPU_CLUSTERS.items():
        node = f'{root}/sys/devices/system/cpu/cpu{cpus[0]}/of_node'
        try:
            with open(node + '/dynamic-power-coefficient', 'rb') as f:
                coef = be_int(f.read())
            with open(node + '/operating-points-v2', 'rb') as f:
                table = tables[be_int(f.read())]
            opps = []
            for o in glob.glob(table + '/opp*'):
                with open(o + '/opp-hz', 'rb') as f:
                    hz = be_int(f.read()[:8])
                with open(o + '/opp-microvolt', 'rb') as f:
                    uv = be_int(f.read()[:4])
                opps.append((hz / 1e6, uv / 1e6))
            if coef and opps:
                out[name] = (coef, sorted(opps))
        except (OSError, KeyError, ValueError):
            pass
    return out


class Model:
    """power_a13's figures; the CPU's from the device tree when it has them"""

    def __init__(self, root='', figures=None):
        f = figures or {}
        self.asleep = f.get('asleep', P.ASLEEP_MA)
        self.dark = f.get('dark', P.AWAKE_DARK_MA)
        self.base = f.get('base', P.SCREEN_BASE_MA)
        self.bl = f.get('bl', P.BACKLIGHT_FULL_MA)
        self.clusters = {n: (c, [(mhz, mv / 1000.0) for mhz, mv in opp])
                         for n, (_cpus, c, opp) in P.CPU_CLUSTERS.items()}
        self.clusters.update(dt_clusters(root))

    def core_watts(self, cluster, khz):
        """one busy core of CLUSTER at KHZ: W"""
        c, opps = self.clusters.get(cluster) or self.clusters['little']
        mhz = float(khz) / 1000.0
        if mhz <= opps[0][0]:
            v = opps[0][1]
        elif mhz >= opps[-1][0]:
            v = opps[-1][1]
        else:
            for (f0, v0), (f1, v1) in zip(opps, opps[1:]):
                if f0 <= mhz <= f1:
                    v = v0 + (v1 - v0) * (mhz - f0) / (f1 - f0)
                    break
        return c * mhz * v * v / 1e6

    def cpu_mah(self, rec):
        """the CPU's charge in a window, mAh at the battery"""
        volts = rec.get('volt') or P.NOMINAL_V
        joules = 0.0
        for cl, sec in (rec.get('busy') or {}).items():
            if sec <= 0:
                continue
            dist = (rec.get('tis') or {}).get(cl)
            if dist:
                tot = sum(dist.values())
                w = sum(self.core_watts(cl, f) * t for f, t in dist.items()) / tot
            elif (rec.get('freq') or {}).get(cl):
                w = self.core_watts(cl, rec['freq'][cl])
            else:
                c, opps = self.clusters.get(cl) or self.clusters['little']
                mid = opps[len(opps) // 2][0] * 1000
                w = self.core_watts(cl, mid)
            joules += w * sec
        return joules / (P.BUCK_EFFICIENCY * volts) / 3.6


def screen_segments(events, t0, t1):
    """[(start, end, app, brightness)] with the screen on within [t0, t1].
    An event sets what it names (on, app, bri); "start" (the extension
    came up) begins from nothing known, "end" (it went) turns all off."""
    on, app, bri, since = False, '', None, None
    out = []

    def close(at):
        if on and since is not None:
            a, b = max(since, t0), min(at, t1)
            if b > a:
                out.append((a, b, app, bri))

    for e in events:
        t = e.get('t', 0)
        if t > t1:
            break
        if e.get('end'):
            close(t)
            on, since = False, t
            continue
        if e.get('start'):
            close(t)
            on, app, bri = False, '', None
        new = (bool(e.get('on', on)), e.get('app', app) or '', e.get('bri', bri))
        if new != (on, app, bri) or e.get('start'):
            close(t)
            on, app, bri = new
            since = t
    close(t1)
    return out


class Screen:
    """the screen's segments of a period, cut into windows quickly"""

    def __init__(self, events, t0, t1):
        self.segs = screen_segments(events, t0, t1)
        self.ends = [s[1] for s in self.segs]

    def clip(self, lo, hi):
        out = []
        for s, e, app, bri in self.segs[bisect.bisect_right(self.ends, lo):]:
            if s >= hi:
                break
            a, b = max(s, lo), min(e, hi)
            if b > a:
                out.append((a, b, app, bri))
        return out


# ---------------------------------------------------------------- items ---
PHONE_UNITS = {'a13-ril', 'a13-mm', 'a13-modem', 'ModemManager', 'a13-callaudio',
               'calls-daemon', 'org.gnome.Calls'}
SCREEN_UNITS = {'org.gnome.Shell', 'gnome-shell-wayland'}
PHONE_APPS = {'org.gnome.Calls'}

CATEGORIES = {
    'screen': ('Экран', 'video-display-symbolic'),
    'phone': ('Телефон и связь', 'call-start-symbolic'),
    'android': ('Android', 'phone-symbolic'),
    'system': ('Система', 'emblem-system-symbolic'),
}

WAKE_WORDS = {
    'modem': 'мобильная сеть', 'wifi': 'Wi\u2011Fi', 'key': 'кнопка питания',
    'cable': 'зарядный кабель', 'alarm': 'будильник', 'timer': 'таймер',
    'sync': 'проверка сообщений', 'rtc': 'системный таймер', 'lift': 'телефон взяли в руку',
    'irq': 'другое устройство', 'other': 'неизвестно что',
}


def plural(n, one, few, many):
    n = abs(int(n))
    if n % 10 == 1 and n % 100 != 11:
        return one
    if 2 <= n % 10 <= 4 and not 12 <= n % 100 <= 14:
        return few
    return many


def times(n):
    return f'{n} {plural(n, "раз", "раза", "раз")}'


def duration(sec):
    m = int(round(sec / 60.0))
    if m < 1:
        return 'меньше минуты'
    h, m = divmod(m, 60)
    if not h:
        return f'{m} мин'
    return f'{h} ч {m} мин' if m else f'{h} ч'


class Item:
    def __init__(self, key, name, icon):
        self.key, self.name, self.icon = key, name, icon
        self.mah = 0.0          # modelled, then scaled to the measured total
        self.screen_s = 0.0
        self.cpu_s = 0.0
        self.share = 0.0

    def detail(self):
        if self.key == 'system':
            return getattr(self, 'note', '')
        if self.key == 'screen':
            return 'Главный экран и блокировка' + (
                ': ' + duration(self.screen_s) if self.screen_s >= 60 else '')
        if self.screen_s >= 60:
            return 'На экране ' + duration(self.screen_s)
        return 'Работало в фоне'


class Report:
    def __init__(self):
        self.t0 = self.t1 = None
        self.items = []
        self.measured = None    # mAh by the gauge, None when too little
        self.modelled = 0.0
        self.used_pct = None
        self.span = 0.0         # s of battery time with data
        self.charging = 0.0     # s on the charger (left out)
        self.asleep = 0.0
        self.screen = 0.0
        self.sleeps = 0
        self.wakes = {}
        self.windows = 0
        self.rest = 0.0         # mAh measured but not modelled
        self.scale = 1.0

    @property
    def asleep_pct(self):
        return 100.0 * self.asleep / self.span if self.span else None

    def top_wakes(self, n=3):
        return sorted(self.wakes.items(), key=lambda kv: -kv[1])[:n]

    def sleep_line(self):
        if not self.span:
            return ''
        return f'Телефон спал {self.asleep_pct:.0f} % времени'

    def wake_line(self, n=3):
        top = [(k, v) for k, v in self.top_wakes(n) if round(v) > 0]
        if not top:
            return 'Телефон не просыпался сам' if self.asleep > 0 else ''
        # each "name — N раз" kept on one line
        return 'Будили: ' + ', '.join(f'{WAKE_WORDS.get(k, k)} — {times(round(v))}'
                                      .replace(' ', '\u00a0') for k, v in top)


def item_for(key, items, apps, cache):
    """the Item a record key (or a screen app id) goes to"""
    if key in cache:
        return items[cache[key]]
    target, name, icon = 'system', None, None
    if key.startswith('a:') or key.startswith('app:'):
        appid = key.split(':', 1)[1]
        if appid in PHONE_APPS:
            target = 'phone'
        else:
            found = apps.find(appid)
            if found and found in PHONE_APPS:
                target = 'phone'
            elif found:
                target = 'app:' + found
                name, icon = apps.apps[found]
            elif key.startswith('app:'):
                target = 'screen'          # a window without an app
    elif key.startswith(('u:', 's:', 'o:')):
        unit = key[2:]
        if unit in PHONE_UNITS:
            target = 'phone'
        elif key.startswith('u:') and unit in SCREEN_UNITS:
            target = 'screen'
        elif key.startswith('u:') and apps.find(unit):
            found = apps.find(unit)
            target = 'phone' if found in PHONE_APPS else 'app:' + found
            if target != 'phone':
                name, icon = apps.apps[found]
    elif key == 'screen':
        target = 'screen'
    cache[key] = target
    if target not in items:
        if target in CATEGORIES:
            name, icon = CATEGORIES[target]
        items[target] = Item(target, name or target, icon)
    return items[target]


def android_target(pkg, apps):
    """an Android process name -> 'a:waydroid.PKG' (an app with a launcher)
    or None (Android's own)"""
    base = pkg.split(':', 1)[0]
    if '.' in base and '/' not in base and apps.find('waydroid.' + base):
        return 'a:waydroid.' + base
    return None


def report(t0, t1, records, events, model=None, apps=None):
    """split the battery's charge used within [t0, t1]"""
    model = model or Model()
    apps = apps or Apps()
    r = Report()
    r.t0, r.t1 = t0, t1
    items, cache = {}, {}
    system = item_for('system', items, apps, cache)
    measured, full = 0.0, None
    sleep_s = dark_s = 0.0
    screen = Screen(events, t0, t1)
    for rec in records:
        a, b = rec['t0'], rec['t1']
        lo, hi = max(a, t0), min(b, t1)
        if hi <= lo or b <= a:
            continue
        frac = (hi - lo) / (b - a)
        if rec.get('ac0') or rec.get('ac1'):
            r.charging += hi - lo
            continue
        r.windows += 1
        dt = rec['dt'] * frac
        asleep = rec['asleep'] * frac
        awake = dt - asleep
        r.span += dt
        r.asleep += asleep
        r.sleeps += rec.get('sleeps', 0) * frac
        for k, v in (rec.get('wakes') or {}).items():
            r.wakes[k] = r.wakes.get(k, 0) + v * frac
        if rec.get('q') is not None:
            measured += rec['q'] * frac
        full = rec.get('full') or full

        # the screen, by the app in front
        segs = screen.clip(lo, hi)
        on = sum(e - s for s, e, _a, _b in segs)
        squeeze = awake / on if on > awake and on > 0 else 1.0
        for s, e, app, bri in segs:
            sec = (e - s) * squeeze
            it = item_for('app:' + app if app else 'screen', items, apps, cache)
            frac_b = bri if bri is not None else (rec.get('bl') or 0.5)
            it.mah += sec * (model.dark + model.base + model.bl * frac_b) / 3600.0
            it.screen_s += sec
            r.screen += sec
        dark = max(0.0, awake - on * squeeze)
        system.mah += (asleep * model.asleep + dark * model.dark) / 3600.0
        sleep_s += asleep
        dark_s += dark

        # the CPU, by its users
        cpu = model.cpu_mah(rec) * frac
        groups = dict(rec.get('groups') or {})
        total = sum(groups.values()) + rec.get('kernel', 0.0)
        if cpu <= 0 or total <= 0:
            continue
        per_s = cpu / total
        system.mah += rec.get('kernel', 0.0) * per_s
        system.cpu_s += rec.get('kernel', 0.0) * frac
        wd = groups.pop('w', 0.0)
        if wd:
            andr = rec.get('android') or {}
            in_apps = 0.0
            for pkg, sec in andr.items():
                key = android_target(pkg, apps)
                if key:
                    sec = min(sec, wd - in_apps)
                    if sec <= 0:
                        continue
                    in_apps += sec
                    it = item_for(key, items, apps, cache)
                    it.mah += sec * per_s
                    it.cpu_s += sec * frac
            if wd - in_apps > 0:
                if 'android' not in items:
                    items['android'] = Item('android', *CATEGORIES['android'])
                items['android'].mah += (wd - in_apps) * per_s
                items['android'].cpu_s += (wd - in_apps) * frac
        for key, sec in groups.items():
            it = item_for(key, items, apps, cache)
            it.mah += sec * per_s
            it.cpu_s += sec * frac

    r.modelled = sum(it.mah for it in items.values())
    # the gauge's charge is the total; under 2 steps of it is noise
    if r.span and measured >= 5.0:
        r.measured = measured
        if measured < r.modelled:
            r.scale = measured / r.modelled
            for it in items.values():
                it.mah *= r.scale
        else:
            r.rest = measured - r.modelled
            system.mah += r.rest
        if full:
            r.used_pct = 100.0 * measured / full
    total = sum(it.mah for it in items.values())
    for it in items.values():
        it.share = 100.0 * it.mah / total if total else 0.0
    parts = []
    if sleep_s >= 60:
        parts.append('Сон ' + duration(sleep_s))
    if dark_s >= 60:
        parts.append('не спал при выключенном экране ' + duration(dark_s))
    system.note = '; '.join(parts) if parts else 'Ядро и службы'
    r.items = sorted((it for it in items.values() if it.mah > 0 or it.screen_s > 0),
                     key=lambda it: -it.mah)
    return r


# --------------------------------------------------------------- periods ---
def midnight(now):
    d = datetime.fromtimestamp(now)
    return datetime(d.year, d.month, d.day).timestamp()


def charge_period(records, now):
    """(t0, t1, charging now): since the charger went out; while on the
    charger, the last time on the battery before it"""
    if not records:
        return None, now, False
    last = records[-1]
    charging = bool(last.get('ac1'))
    end = now
    rs = records
    if charging:
        plug = None
        for i in range(len(records) - 1, -1, -1):
            r = records[i]
            if not r.get('ac0') and not r.get('ac1'):
                plug = i
                break
        if plug is None:
            return None, now, True
        end = records[plug]['t1']
        rs = records[:plug + 1]
    start = rs[0]['t0']
    for r in reversed(rs):
        if r.get('ac0') or r.get('ac1'):
            start = r['t1']
            break
    return start, end, charging


# ----------------------------------------------------------------- fit ---
PRIOR = (('asleep', P.ASLEEP_MA, 10.0), ('dark', P.AWAKE_DARK_MA, 40.0),
         ('base', P.SCREEN_BASE_MA, 40.0), ('bl', P.BACKLIGHT_FULL_MA, 150.0))


def solve(a, b):
    """a x = b (small, Gaussian elimination with pivoting)"""
    n = len(b)
    m = [row[:] + [b[i]] for i, row in enumerate(a)]
    for c in range(n):
        p = max(range(c, n), key=lambda r: abs(m[r][c]))
        m[c], m[p] = m[p], m[c]
        if abs(m[c][c]) < 1e-12:
            raise ValueError('singular')
        for r in range(n):
            if r != c:
                f = m[r][c] / m[c][c]
                for k in range(c, n + 1):
                    m[r][k] -= f * m[c][k]
    return [m[i][n] / m[i][i] for i in range(n)]


def invert(a):
    n = len(a)
    cols = [solve(a, [1.0 if i == j else 0.0 for i in range(n)]) for j in range(n)]
    return [[cols[j][i] for j in range(n)] for i in range(n)]


def fit(records, events, model=None, noise=2.5, prior=PRIOR):
    """the four figures fitted to whole windows on the battery (least
    squares, pulled to power_a13's values by their spreads); the gauge's
    step is the noise of a window. -> {name: (value, +-)}, windows used"""
    model = model or Model()
    xs, ys = [], []
    if records:
        screen = Screen(events, records[0]['t0'], records[-1]['t1'])
    for rec in records:
        if rec.get('ac0') or rec.get('ac1') or rec.get('q') is None:
            continue
        segs = screen.clip(rec['t0'], rec['t1'])
        on = sum(e - s for s, e, _a, _b in segs) / 3600.0
        onb = sum((e - s) * (b if b is not None else 0.5) for s, e, _a, b in segs) / 3600.0
        asleep = rec['asleep'] / 3600.0
        awake = rec['dt'] / 3600.0 - asleep
        if on > awake:
            onb *= awake / on
            on = awake
        xs.append((asleep, awake, on, onb))
        ys.append(rec['q'] - model.cpu_mah(rec))
    n = len(prior)
    ata = [[0.0] * n for _ in range(n)]
    atb = [0.0] * n
    w = 1.0 / noise ** 2
    for x, y in zip(xs, ys):
        for i in range(n):
            atb[i] += w * x[i] * y
            for j in range(n):
                ata[i][j] += w * x[i] * x[j]
    for i, (_name, mu, sd) in enumerate(prior):
        ata[i][i] += 1.0 / sd ** 2
        atb[i] += mu / sd ** 2
    theta = solve(ata, atb)
    cov = invert(ata)
    return {name: (theta[i], math.sqrt(max(cov[i][i], 0.0)))
            for i, (name, _mu, _sd) in enumerate(prior)}, len(xs)


# --------------------------------------------------------- the panel ---
EMPTY_TEXT = ('Пока мало данных.\nРасход появится, когда телефон поработает от батареи '
              'хотя бы четверть часа.')
NOTE_TEXT = ('Сколько ушло всего, меряет батарея. Как это делится между экраном и '
             'приложениями — оценка.')


def level_view(bat, ac, records, t):
    """the charge and the line under it"""
    cap = bat.get('capacity')
    level = f'{cap} %' if cap is not None else '—'
    if ac:
        return level, ('Заряжается' if bat.get('status') == 'Charging' else 'Подключена зарядка')
    start, _end, _c = charge_period(records, t)
    if start and any(r.get('ac0') or r.get('ac1') for r in records):
        return level, 'От батареи ' + duration(t - start)
    return level, 'От батареи'


def period_view(r, kind, charging):
    """one period («Сегодня» or «С зарядки») as the panel shows it: the
    summary's lines and the rows (shown: 0.5 % or more, or a minute on the
    screen), each with its bar's length against the largest share"""
    lines = []
    if r.span:
        used = (f'Израсходовано {r.used_pct:.0f} % за ' if r.used_pct is not None
                else 'От батареи ')
        lines.append(used + duration(r.span))
        lines.append(r.sleep_line())
        if r.wake_line():
            lines.append(r.wake_line())
        lines.append('Экран был включён ' + duration(r.screen)
                     if r.screen >= 60 else 'Экран почти не включали')
    if kind == 'charge' and charging:
        lines.insert(0, 'Сейчас заряжается. Последний раз от батареи:')
    shown = [it for it in r.items if it.share >= 0.5 or it.screen_s >= 60]
    top = max((it.share for it in shown), default=0.0) or 1.0
    fallback = {'screen': 'video-display-symbolic', 'phone': 'call-start-symbolic',
                'android': 'phone-symbolic', 'system': 'emblem-system-symbolic'}
    rows = [dict(key=it.key, name=it.name,
                 icon=it.icon or fallback.get(it.key, 'application-x-executable'),
                 fallback=fallback.get(it.key, 'application-x-executable'),
                 detail=it.detail() or '',
                 share=f'{it.share:.0f} %' if it.share >= 1 else 'меньше 1 %',
                 bar=round(it.share / top, 4))
            for it in shown]
    return dict(lines=lines, rows=rows)


def panel_view(root='', t=None, sdir=None):
    """everything «Параметры › Батарея» shows, both periods at once (the
    panel switches between them without a new run)"""
    t = t or time.time()
    bat, ac = read_supplies(root)
    records = load('samples', t - KEEP_DAYS * 86400, t, sdir)
    model, apps = Model(root), Apps()
    level, state = level_view(bat, ac, records, t)
    out = dict(level=level, state=state, empty=EMPTY_TEXT, note=NOTE_TEXT)
    t0, t1 = midnight(t), t
    out['today'] = period_view(report(t0, t1, records, load('events', t0, t1, sdir), model, apps),
                               'today', ac)
    t0, t1, charging = charge_period(records, t)
    t0 = t0 or t
    out['charge'] = period_view(report(t0, t1, records, load('events', t0, t1, sdir), model, apps),
                                'charge', charging)
    return out


# ----------------------------------------------------------------- CLI ---
def period(args, records, now):
    if '--hours' in args:
        h = float(args[args.index('--hours') + 1])
        return now - h * 3600, now, 'за ' + duration(h * 3600)
    if '--charge' in args:
        t0, t1, charging = charge_period(records, now)
        return (t0 or now), t1, 'с зарядки' + (' (сейчас заряжается)' if charging else '')
    return midnight(now), now, 'сегодня'


def cli_report(args):
    now = time.time()
    records = load('samples', now - KEEP_DAYS * 86400, now)
    if '--raw' in args:
        n = int(args[args.index('--raw') + 1])
        for rec in records[-n:]:
            print(json.dumps(rec, ensure_ascii=False))
        return 0
    model = Model()
    if '--fit' in args:
        events = load('events', now - KEEP_DAYS * 86400, now)
        fitted, n = fit(records, events, model)
        print(f'fitted on {n} windows on the battery (power_a13 value -> fit +- 1 sigma):')
        for name, mu, _sd in PRIOR:
            v, e = fitted[name]
            print(f'  {name:7s} {mu:7.1f} mA -> {v:7.1f} +- {e:5.1f} mA')
        return 0
    t0, t1, label = period(args, records, now)
    events = load('events', t0, t1)
    r = report(t0, t1, records, events, model)
    if '--json' in args:
        print(json.dumps(dict(
            t0=t0, t1=t1, label=label, measured=r.measured, modelled=r.modelled,
            scale=r.scale, rest=r.rest, used_pct=r.used_pct, span=r.span,
            charging=r.charging, asleep_pct=r.asleep_pct, screen=r.screen,
            sleeps=r.sleeps, wakes=r.wakes,
            items=[dict(key=i.key, name=i.name, mah=round(i.mah, 2), share=round(i.share, 1),
                        screen_s=round(i.screen_s), cpu_s=round(i.cpu_s, 1))
                   for i in r.items]), ensure_ascii=False, indent=1))
        return 0
    print(f'Батарея, {label}: {datetime.fromtimestamp(t0):%d.%m %H:%M} - '
          f'{datetime.fromtimestamp(t1):%d.%m %H:%M}')
    if not r.windows:
        print('  нет данных')
        return 0
    meas = f'{r.measured:.0f} мА·ч' if r.measured is not None else 'меньше 5 мА·ч (по модели)'
    print(f'  на батарее {duration(r.span)}, израсходовано {meas}'
          + (f' ({r.used_pct:.0f} %)' if r.used_pct is not None else '')
          + f'; модель {r.modelled:.0f} мА·ч (масштаб {r.scale:.2f}, неучтено {r.rest:.0f})')
    if r.charging:
        print(f'  на зарядке {duration(r.charging)} (не в счёт)')
    print(f'  {r.sleep_line()}; экран включён {duration(r.screen)}; снов {r.sleeps:.0f}')
    if r.wake_line():
        print('  ' + r.wake_line(6))
    for it in r.items:
        print(f'  {it.share:5.1f} %  {it.mah:7.1f} мА·ч  {it.name:28s} '
              f'экран {duration(it.screen_s):>12s}  ЦП {it.cpu_s:7.1f} с  [{it.key}]')
    return 0


def main(argv):
    if len(argv) > 1 and argv[1] == 'sample':
        reason = argv[2] if len(argv) > 2 else 'timer'
        try:
            rec = sample(reason, root=os.environ.get('A13_BATTERY_ROOT', ''))
        except OSError as e:
            log('sample:', e)
            return 1
        if rec and os.environ.get('A13_BATTERY_VERBOSE'):
            log(json.dumps(rec))
        return 0
    if len(argv) > 1 and argv[1] == 'report' and '--panel' in argv:
        # «Параметры › Батарея» (gnome-control-center +a13): JSON, one line
        print(json.dumps(panel_view(root=os.environ.get('A13_BATTERY_ROOT', ''),
                                    t=float(os.environ.get('A13_BATTERY_NOW') or 0) or None),
                         ensure_ascii=False, separators=(',', ':')))
        return 0
    if len(argv) > 1 and argv[1] == 'report':
        return cli_report(argv[2:])
    print(__doc__ or 'batterylib.py sample [REASON] | report [--today|--charge|--hours N]'
          ' [--json] [--raw N] [--fit]')
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv))
