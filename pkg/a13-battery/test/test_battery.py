#!/usr/bin/python3
# SPDX-License-Identifier: GPL-2.0-or-later
# «Батарея»'s logic on the PC: a fake /sys and /proc with the phone's file
# formats (counters as the phone gives them), the sampler's records, the
# report's split, the periods, the fit; the phone's own recorded sleep
# segments (out/agents/batch6/SLEEP/data/seg-1208/seg.txt: boottime,
# monotonic, charge_now; skipped when absent).
# Run: python3 -m unittest -v pkg/a13-battery/test/test_battery.py
import json
import os
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.realpath(os.path.join(HERE, '..', '..', '..'))
# a worktree in .claude/worktrees/<name>: the main checkout's out/ holds the logs
MAIN = os.path.realpath(os.path.join(ROOT, '..', '..', '..'))
sys.dont_write_bytecode = True     # no __pycache__ in the overlay
sys.path.insert(0, os.path.join(ROOT, 'image/overlay/usr/lib/a13-battery'))
import batterylib as B  # noqa: E402
import power_a13 as P  # noqa: E402

SEG = next((p for p in (os.path.join(ROOT, 'out/agents/batch6/SLEEP/data/seg-1208/seg.txt'),
                        os.path.join(MAIN, 'out/agents/batch6/SLEEP/data/seg-1208/seg.txt'))
            if os.path.exists(p)), '')

CHROME = 'user.slice/user-1000.slice/user@1000.service/app.slice/app-gnome-google\\x2dchrome-4242.scope'
CLOCKS = 'user.slice/user-1000.slice/user@1000.service/app.slice/app-gnome-org.gnome.clocks-5151.scope'
SHELL = 'user.slice/user-1000.slice/user@1000.service/session.slice/org.gnome.Shell@wayland.service'
CALLS = 'user.slice/user-1000.slice/user@1000.service/app.slice/calls-daemon.service'
RIL = 'system.slice/a13-ril.service'
NM = 'system.slice/NetworkManager.service'
WAYDROID = 'lxc.payload.waydroid'


class FakePhone:
    """the files the sampler reads, in the phone's formats"""

    def __init__(self, d):
        self.d = d
        self.boot_id = 'b1'
        self.wall, self.boot, self.mono = 1765270800.0, 1000.0, 900.0
        self.charge = 3000000        # uAh
        self.online = 0
        self.status = 'Discharging'
        self.cpu = {c: [0, 0] for c in range(8)}      # busy, idle ticks
        self.tis = {'policy0': {500000: 0, 1800000: 0}, 'policy6': {850000: 0, 2000000: 0}}
        self.cg = {CHROME: 0, CLOCKS: 0, SHELL: 0, CALLS: 0, RIL: 0, NM: 0, WAYDROID: 0}
        self.procs = {'101': ['com.whatsapp', 0, 50], '102': ['system_server', 0, 40],
                      '103': ['com.whatsapp:pushservice', 0, 60]}
        self.sleepd = dict(sleeps=0, refused=0, asleep_s=0.0, dark_awake_s=0.0, wakes={},
                           cap=60, wall=1765200000.0)
        self.suspends = 10
        self.bl = 700
        self.write()

    def put(self, rel, text):
        p = os.path.join(self.d, rel.lstrip('/'))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, 'w') as f:
            f.write(text)

    def write(self):
        self.put('/proc/sys/kernel/random/boot_id', self.boot_id + '\n')
        lines = ['cpu  0 0 0 0 0 0 0 0 0 0']
        for c, (busy, idle) in self.cpu.items():
            lines.append(f'cpu{c} {busy} 0 0 {idle} 0 0 0 0 0 0')
        self.put('/proc/stat', '\n'.join(lines) + '\nintr 1\n')
        bat = '/sys/class/power_supply/sm5714-battery/'
        self.put(bat + 'type', 'Battery\n')
        self.put(bat + 'charge_now', f'{self.charge}\n')
        self.put(bat + 'charge_full', '4800000\n')
        self.put(bat + 'capacity', f'{round(self.charge / 48000)}\n')
        self.put(bat + 'status', self.status + '\n')
        self.put(bat + 'voltage_now', '3900000\n')
        chg = '/sys/class/power_supply/sm5714-charger/'
        self.put(chg + 'type', 'USB\n')
        self.put(chg + 'online', f'{self.online}\n')
        for pol, cpus in (('policy0', '0 1 2 3 4 5'), ('policy6', '6 7')):
            base = f'/sys/devices/system/cpu/cpufreq/{pol}/'
            self.put(base + 'related_cpus', cpus + '\n')
            self.put(base + 'stats/time_in_state',
                     ''.join(f'{f} {v}\n' for f, v in self.tis[pol].items()))
            self.put(base + 'scaling_cur_freq', '500000\n')
        for path, use in self.cg.items():
            self.put(f'/sys/fs/cgroup/{path}/cpu.stat',
                     f'usage_usec {use}\nuser_usec {use}\nsystem_usec 0\n')
        self.put(f'/sys/fs/cgroup/{WAYDROID}/cgroup.procs', '\n'.join(self.procs) + '\n')
        for pid, (name, ticks, start) in self.procs.items():
            self.put(f'/proc/{pid}/stat', f'{pid} ({name[:15]}) S 1 1 1 0 -1 0 0 0 0 0 '
                     f'{ticks} 0 0 0 20 0 1 0 {start} 0 0\n')
            self.put(f'/proc/{pid}/cmdline', name + '\0')
        self.put('/run/a13-sleepd.stats', json.dumps(self.sleepd))
        self.put('/sys/power/suspend_stats/success', f'{self.suspends}\n')
        self.put('/sys/class/backlight/panel/brightness', f'{self.bl}\n')
        self.put('/sys/class/backlight/panel/max_brightness', '1555\n')

    def clock(self):
        return self.wall, self.boot, self.mono

    def run(self, awake, asleep=0.0, mah=0.0, busy=None, cg=None, android=None, wakes=None):
        """time passes: AWAKE and ASLEEP s, MAH used, CPU busy ticks per cpu,
        cgroup usec, Android ticks"""
        self.wall += awake + asleep
        self.boot += awake + asleep
        self.mono += awake
        self.charge -= int(mah * 1000)
        for c, t in (busy or {}).items():
            self.cpu[c][0] += t
        for c in self.cpu:
            self.cpu[c][1] += int(awake * 100) - (busy or {}).get(c, 0)
        # the clusters at their lowest and highest operating points, half each
        for pol in self.tis:
            for f in self.tis[pol]:
                self.tis[pol][f] += int(awake * 50)
        for k, v in (cg or {}).items():
            self.cg[k] += v
        for pid, t in (android or {}).items():
            self.procs[pid][1] += t
        if asleep:
            self.sleepd['sleeps'] += 1
            self.sleepd['asleep_s'] += asleep
            self.suspends += 1
        for k, v in (wakes or {}).items():
            self.sleepd['wakes'][k] = self.sleepd['wakes'].get(k, 0) + v
        self.write()


def desktop(d, did, name, name_ru=None, icon=None):
    with open(os.path.join(d, did + '.desktop'), 'w') as f:
        f.write('[Desktop Entry]\nType=Application\nName=%s\n%s%sExec=x\n'
                '[Desktop Action new]\nName=Other\n'
                % (name, f'Name[ru]={name_ru}\n' if name_ru else '',
                   f'Icon={icon}\n' if icon else ''))


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        t = self.tmp.name
        self.root, self.sdir, self.rdir = (os.path.join(t, x) for x in ('root', 'state', 'run'))
        self.adir = os.path.join(t, 'apps')
        os.makedirs(self.adir)
        desktop(self.adir, 'google-chrome', 'Google Chrome', icon='google-chrome')
        desktop(self.adir, 'org.gnome.clocks', 'Clocks', 'Часы', 'org.gnome.clocks')
        desktop(self.adir, 'org.gnome.Calls', 'Calls', 'Звонки')
        desktop(self.adir, 'waydroid.com.whatsapp', 'WhatsApp')
        self.apps = B.Apps([self.adir])
        self.phone = FakePhone(self.root)

    def tearDown(self):
        self.tmp.cleanup()

    def sample(self, reason='timer'):
        return B.sample(reason, root=self.root, clock=self.phone.clock, sdir=self.sdir,
                        rdir=self.rdir)


class TestNames(unittest.TestCase):
    def test_keys(self):
        self.assertEqual(B.short_key(CHROME), 'a:google-chrome')
        self.assertEqual(B.short_key(CLOCKS), 'a:org.gnome.clocks')
        self.assertEqual(B.short_key(SHELL), 'u:org.gnome.Shell')
        self.assertEqual(B.short_key(RIL), 's:a13-ril')
        self.assertEqual(B.short_key(WAYDROID + '/foo'), 'w')
        self.assertEqual(B.short_key('user.slice/user-1000.slice/session-2.scope'), 'u:session')
        self.assertEqual(B.app_id('app-dbus\\x2d:1.2\\x2dorg.gnome.Calls@0.service'),
                         'org.gnome.Calls')
        self.assertEqual(B.app_id('app-org.gnome.Clocks.service'), 'org.gnome.Clocks')
        self.assertEqual(B.app_id('app-gnome-chrome\\x2dabcdef\\x2dDefault-77.scope'),
                         'chrome-abcdef-Default')

    def test_words(self):
        self.assertEqual(B.times(1), '1 раз')
        self.assertEqual(B.times(3), '3 раза')
        self.assertEqual(B.times(12), '12 раз')
        self.assertEqual(B.times(22), '22 раза')
        self.assertEqual(B.duration(30), 'меньше минуты')
        self.assertEqual(B.duration(45 * 60), '45 мин')
        self.assertEqual(B.duration(7 * 3600 + 20 * 60), '7 ч 20 мин')
        self.assertEqual(B.duration(2 * 3600), '2 ч')

    def test_desktop(self):
        d = tempfile.mkdtemp()
        desktop(d, 'org.gnome.clocks', 'Clocks', 'Часы', 'org.gnome.clocks')
        a = B.Apps([d])
        self.assertEqual(a.apps['org.gnome.clocks'], ('Часы', 'org.gnome.clocks'))
        self.assertEqual(a.find('org.gnome.Clocks'), 'org.gnome.clocks')


class TestModel(unittest.TestCase):
    def test_cpu_power(self):
        m = B.Model(root='/nonexistent')
        # an A55 at 1.8 GHz and 1.006 V: 100 uW/MHz/V^2 -> 0.18 W
        self.assertAlmostEqual(m.core_watts('little', 1800000), 0.1822, places=3)
        # an A75 at 2.0 GHz and 1.087 V: 280 -> 0.66 W
        self.assertAlmostEqual(m.core_watts('big', 2000000), 0.6617, places=3)
        # between operating points: the voltage interpolated
        self.assertTrue(m.core_watts('big', 850000) < m.core_watts('big', 880000)
                        < m.core_watts('big', 909000))
        # 3600 s of one little core at 1.8 GHz, 3.85 V: 0.182/0.85/3.85 A = 55.7 mAh
        rec = dict(busy={'little': 3600.0}, tis={'little': {'1800000': 10.0}}, volt=3.85)
        self.assertAlmostEqual(m.cpu_mah(rec), 55.66, places=1)

    def test_device_tree(self):
        with tempfile.TemporaryDirectory() as d:
            base = d + '/sys/firmware/devicetree/base'
            os.makedirs(base + '/opp-table-cluster0/opp-1000')
            with open(base + '/opp-table-cluster0/phandle', 'wb') as f:
                f.write((7).to_bytes(4, 'big'))
            with open(base + '/opp-table-cluster0/opp-1000/opp-hz', 'wb') as f:
                f.write((1000000000).to_bytes(8, 'big'))
            with open(base + '/opp-table-cluster0/opp-1000/opp-microvolt', 'wb') as f:
                f.write((800000).to_bytes(4, 'big'))
            node = d + '/sys/devices/system/cpu/cpu0/of_node'
            os.makedirs(node)
            with open(node + '/dynamic-power-coefficient', 'wb') as f:
                f.write((120).to_bytes(4, 'big'))
            with open(node + '/operating-points-v2', 'wb') as f:
                f.write((7).to_bytes(4, 'big'))
            m = B.Model(root=d)
            self.assertEqual(m.clusters['little'], (120, [(1000.0, 0.8)]))
            self.assertAlmostEqual(m.core_watts('little', 1000000), 120 * 1000 * 0.64 / 1e6)
            self.assertEqual(m.clusters['big'][0], 280)       # from power_a13


class TestScreen(unittest.TestCase):
    def test_segments(self):
        ev = [dict(t=0, start=1, on=True, app='', bri=0.5),
              dict(t=10, app='google-chrome'),
              dict(t=20, bri=1.0),
              dict(t=25, bri=1.0),               # nothing new: no cut
              dict(t=30, on=False),
              dict(t=40, on=True),
              dict(t=50, end=1),
              dict(t=60, app='x')]               # the screen state unknown: off
        segs = B.screen_segments(ev, 0, 100)
        self.assertEqual(segs, [(0, 10, '', 0.5), (10, 20, 'google-chrome', 0.5),
                                (20, 30, 'google-chrome', 1.0), (40, 50, 'google-chrome', 1.0)])
        sc = B.Screen(ev, 0, 100)
        self.assertEqual(sc.clip(15, 45), [(15, 20, 'google-chrome', 0.5),
                                           (20, 30, 'google-chrome', 1.0),
                                           (40, 45, 'google-chrome', 1.0)])
        self.assertEqual(B.screen_segments(ev, 5, 12), [(5, 10, '', 0.5),
                                                        (10, 12, 'google-chrome', 0.5)])


class TestSampler(Base):
    def test_first_and_window(self):
        self.assertIsNone(self.sample())            # the first of a boot: seeds only
        ph = self.phone
        ph.run(600, asleep=1800, mah=30, busy={0: 3000, 6: 1000},
               cg={CHROME: 25_000_000, SHELL: 5_000_000, RIL: 1_000_000, WAYDROID: 6_000_000},
               android={'101': 300, '102': 200}, wakes={'modem': 3, 'key': 1})
        rec = self.sample()
        self.assertAlmostEqual(rec['dt'], 2400)
        self.assertAlmostEqual(rec['asleep'], 1800)
        self.assertAlmostEqual(rec['q'], 30.0)
        self.assertEqual(rec['busy'], {'little': 30.0, 'big': 10.0})
        self.assertEqual(rec['tis']['little'], {'500000': 300.0, '1800000': 300.0})
        self.assertEqual(rec['groups'], {'a:google-chrome': 25.0, 'u:org.gnome.Shell': 5.0,
                                         's:a13-ril': 1.0, 'w': 6.0})
        self.assertEqual(rec['android'], {'com.whatsapp': 3.0, 'system_server': 2.0})
        self.assertAlmostEqual(rec['kernel'], 3.0)
        self.assertEqual(rec['wakes'], {'modem': 3, 'key': 1})
        self.assertEqual(rec['sleeps'], 1)
        self.assertEqual(rec['suspends'], 1)
        self.assertFalse(rec['ac0'] or rec['ac1'])
        self.assertAlmostEqual(rec['bl'], 700 / 1555)
        # stored, one line a record
        recs = B.load('samples', ph.wall - 10, ph.wall + 10, self.sdir)
        self.assertEqual(len(recs), 1)

    def test_rate_limit_and_reboot(self):
        self.sample()
        self.phone.run(5)
        self.assertIsNone(self.sample('screen'))     # too soon after the last
        self.phone.run(5)
        self.assertIsNotNone(self.sample('charger'))  # the charger always
        self.phone.boot_id = 'b2'
        self.phone.boot, self.phone.mono = 30.0, 30.0
        self.phone.run(100)
        self.assertIsNone(self.sample())             # a new boot: seeds again
        self.phone.run(100, mah=3)
        self.assertAlmostEqual(self.sample()['q'], 3.0)

    def test_gone_and_new(self):
        self.sample()
        ph = self.phone
        ph.run(60, cg={CHROME: 2_000_000})
        self.sample()
        # Chrome closed (its scope gone), Clocks' scope new: all of its time counts
        del ph.cg[CHROME]
        os.system(f"rm -rf '{self.root}/sys/fs/cgroup/{CHROME}'")
        ph.cg[CLOCKS] = 4_000_000
        # a new Android process, an old one gone
        del ph.procs['102']
        ph.procs['104'] = ['com.whatsapp', 70, 900]
        ph.run(60)
        rec = self.sample()
        self.assertEqual(rec['groups'], {'a:org.gnome.clocks': 4.0})
        self.assertEqual(rec['android'], {'com.whatsapp': 0.7})

    def test_sleepd_restart(self):
        self.sample()
        ph = self.phone
        ph.run(60, asleep=600, wakes={'wifi': 2})
        self.sample()
        # a13-sleepd restarted after that sample: its counters from 0
        ph.sleepd = dict(sleeps=0, asleep_s=0.0, wakes={'modem': 1}, wall=ph.wall + 1)
        ph.run(60, asleep=300)
        rec = self.sample()
        self.assertEqual(rec['wakes'], {'modem': 1})
        self.assertEqual(rec['sleeps'], 1)

    def test_charger(self):
        self.sample()
        ph = self.phone
        ph.online, ph.status = 1, 'Charging'
        ph.run(600, mah=-100)
        rec = self.sample('charger')
        self.assertTrue(rec['ac1'])
        self.assertAlmostEqual(rec['q'], -100)

    def test_charger_rules(self):
        ph = self.phone
        ph.put('/sys/class/power_supply/usb/type', 'USB\n')
        ph.put('/sys/class/power_supply/usb/online', '1\n')     # not the charger: ignored
        self.assertFalse(B.read_supplies(self.root)[1])
        ph.online, ph.status = 1, 'Not charging'               # the charge limit: no drain
        ph.write()
        self.assertTrue(B.read_supplies(self.root)[1])
        ph.status = 'Discharging'                              # on its own all the same
        ph.write()
        self.assertFalse(B.read_supplies(self.root)[1])

    def test_prune(self):
        os.makedirs(self.sdir)
        old = os.path.join(self.sdir, 'samples-2001-01-01.jsonl')
        open(old, 'w').close()
        self.sample()
        self.assertFalse(os.path.exists(old))


class TestReport(Base):
    def day(self):
        """an afternoon on the battery: Chrome 20 min on screen at full
        brightness, the home screen 10 min, 2 h asleep, WhatsApp syncing"""
        ph = self.phone
        self.sample()
        t = ph.wall
        ev = [dict(t=t, start=1, on=True, app='', bri=0.2)]
        ph.run(600, busy={0: 6000}, cg={SHELL: 60_000_000}, mah=40)
        self.sample('screen')
        ev.append(dict(t=ph.wall, app='google-chrome', bri=1.0))
        ph.run(1200, busy={6: 60000}, cg={CHROME: 500_000_000, SHELL: 100_000_000}, mah=150)
        self.sample('app')
        ev.append(dict(t=ph.wall, on=False))
        ph.run(300, busy={0: 1500}, cg={WAYDROID: 10_000_000, RIL: 2_000_000},
               android={'101': 600, '103': 200, '102': 200}, mah=10)
        ph.run(0, asleep=7200, mah=34, wakes={'modem': 5, 'sync': 4, 'key': 1})
        self.sample('screen')
        events = ev
        for e in events:
            B.append('events', e, e['t'], self.sdir)
        recs = B.load('samples', t - 100, ph.wall + 100, self.sdir)
        return t, ph.wall, recs, B.load('events', t - 100, ph.wall + 100, self.sdir)

    def test_split(self):
        t0, t1, recs, events = self.day()
        self.assertEqual(len(recs), 3)
        m = B.Model(root='/nonexistent')
        r = B.report(t0, t1, recs, events, m, self.apps)
        by = {i.key: i for i in r.items}
        self.assertAlmostEqual(r.measured, 234.0, places=3)
        self.assertAlmostEqual(sum(i.mah for i in r.items), 234.0, places=3)
        self.assertAlmostEqual(sum(i.share for i in r.items), 100.0, places=3)
        self.assertAlmostEqual(r.screen, 1800, places=3)
        self.assertAlmostEqual(r.asleep_pct, 100 * 7200 / 9300, places=3)
        self.assertEqual(r.sleep_line(), 'Телефон спал 77 % времени')
        self.assertEqual(r.wake_line().replace('\u00a0', ' '),
                         'Будили: мобильная сеть — 5 раз, проверка сообщений — 4 раза, '
                         'кнопка питания — 1 раз')
        self.assertIn('мобильная\u00a0сеть\u00a0—\u00a05\u00a0раз,', r.wake_line())
        chrome = by['app:google-chrome']
        self.assertEqual(chrome.name, 'Google Chrome')
        self.assertAlmostEqual(chrome.screen_s, 1200, places=3)
        self.assertAlmostEqual(by['screen'].screen_s, 600, places=3)
        self.assertEqual(r.items[0].key, 'app:google-chrome')
        self.assertIn('app:waydroid.com.whatsapp', by)
        self.assertEqual(by['app:waydroid.com.whatsapp'].name, 'WhatsApp')
        self.assertAlmostEqual(by['app:waydroid.com.whatsapp'].cpu_s, 8.0, places=3)
        self.assertAlmostEqual(by['android'].cpu_s, 2.0, places=3)
        self.assertIn('phone', by)
        self.assertEqual(by['phone'].name, 'Телефон и связь')
        self.assertIn('Сон 2 ч', by['system'].detail())
        self.assertEqual(chrome.detail(), 'На экране 20 мин')
        # the model versus the gauge: one of the two adjusts
        self.assertTrue(r.scale < 1.0 or r.rest >= 0)
        # Chrome: its screen at full brightness and the big cores' time
        exp = 1200 * (P.AWAKE_DARK_MA + P.SCREEN_BASE_MA + P.BACKLIGHT_FULL_MA) / 3600
        self.assertGreater(chrome.mah / r.scale if r.scale < 1 else chrome.mah, exp * 0.99)

    def test_partial_and_charging(self):
        t0, t1, recs, events = self.day()
        m = B.Model(root='/nonexistent')
        r = B.report(t0 + 300, t1, recs, events, m, self.apps)
        self.assertAlmostEqual(r.screen, 1500, places=3)
        self.assertAlmostEqual(r.span, 9000, places=3)
        for rec in recs[:1]:
            rec['ac1'] = True
        r = B.report(t0, t1, recs, events, m, self.apps)
        self.assertAlmostEqual(r.charging, 600, places=3)
        self.assertAlmostEqual(r.screen, 1200, places=3)

    def test_small_drain_is_model(self):
        ph = self.phone
        self.sample()
        t = ph.wall
        ph.run(600, mah=2.3)
        self.sample()
        r = B.report(t, ph.wall, B.load('samples', t - 9, ph.wall + 9, self.sdir), [],
                     B.Model(root='/nonexistent'), self.apps)
        self.assertIsNone(r.measured)
        self.assertAlmostEqual(r.modelled, 600 * P.AWAKE_DARK_MA / 3600, places=3)

    def test_panel_view(self):
        """what «Параметры › Батарея» gets (a13-battery-report --panel)"""
        t0, t1, recs, events = self.day()
        os.environ['A13_BATTERY_APPS'] = self.adir
        try:
            v = B.panel_view(root=self.root, t=t1, sdir=self.sdir)
        finally:
            del os.environ['A13_BATTERY_APPS']
        json.loads(json.dumps(v, ensure_ascii=False))
        self.assertEqual(v['level'], f'{round(self.phone.charge / 48000)} %')
        self.assertEqual(v['state'], 'От батареи')
        for kind in ('today', 'charge'):
            p = v[kind]
            self.assertEqual(p['lines'][1], 'Телефон спал 77 % времени')
            self.assertTrue(p['lines'][0].startswith('Израсходовано '))
            rows = p['rows']
            self.assertEqual(rows[0]['key'], 'app:google-chrome')
            self.assertEqual(rows[0]['bar'], 1.0)
            self.assertEqual(rows[0]['icon'], 'google-chrome')
            self.assertEqual(rows[0]['detail'], 'На экране 20 мин')
            self.assertTrue(all(0 < r['bar'] <= 1 for r in rows))
            self.assertTrue(all(r['share'].endswith(' %') for r in rows))
            self.assertEqual({r['key']: r['icon'] for r in rows}['screen'], 'video-display-symbolic')

    def test_periods(self):
        mk = lambda t0, t1, ac0=False, ac1=False: dict(t0=t0, t1=t1, ac0=ac0, ac1=ac1)
        recs = [mk(0, 10), mk(10, 20, False, True), mk(20, 30, True, True),
                mk(30, 40, True, False), mk(40, 50), mk(50, 60)]
        self.assertEqual(B.charge_period(recs, 65), (40, 65, False))
        recs.append(mk(60, 70, False, True))
        self.assertEqual(B.charge_period(recs, 75), (40, 60, True))
        self.assertEqual(B.charge_period([mk(0, 10), mk(10, 20)], 25), (0, 25, False))
        self.assertEqual(B.charge_period([], 25), (None, 25, False))


class TestFit(Base):
    def test_synthetic(self):
        """windows made with known currents: the fit finds them"""
        ph = self.phone
        self.sample()
        true = dict(asleep=20.0, dark=100.0, base=60.0, bl=250.0)
        events, t = [], ph.wall
        events.append(dict(t=t, start=1, on=False, app='', bri=0.0))
        import random
        rnd = random.Random(5)
        for i in range(400):
            on = rnd.random() < 0.4
            bri = rnd.choice((0.1, 0.5, 1.0))
            awake = rnd.uniform(300, 900)
            asleep = 0 if on else rnd.uniform(0, 3600)
            events.append(dict(t=ph.wall + 0.001, on=on, bri=bri))
            mah = (asleep * true['asleep'] + awake * true['dark']
                   + (awake * (true['base'] + true['bl'] * bri) if on else 0)) / 3600
            ph.run(awake, asleep=asleep, mah=mah)
            self.sample()
        recs = B.load('samples', t - 9, ph.wall + 9, self.sdir)
        fitted, n = B.fit(recs, events, B.Model(root='/nonexistent'), noise=1.0)
        self.assertEqual(n, 400)
        for k, v in true.items():
            self.assertAlmostEqual(fitted[k][0], v, delta=max(3.0, 3 * fitted[k][1]), msg=k)

    @unittest.skipUnless(SEG, 'no recorded segments')
    def test_recorded_sleep(self):
        """the phone's own segments (12-08): the window's sleep from the
        clocks, the charge from the gauge; M1 and M2 fitted as seg-fit.py"""
        recs = []
        with open(SEG) as fh:
            lines = fh.readlines()
        for line in lines:
            if line.startswith('#'):
                continue
            f = line.split()
            if f[0] not in ('M1', 'M2'):
                continue
            b0, m0, q0, c0, s0, b1, m1, q1, c1, s1 = f[2:12]
            prev = dict(boot_id='x', wall=float(b0), boot=float(b0), mono=float(m0),
                        bat=dict(charge_now=int(q0)), ac=c0 == '1', suspends=int(s0))
            cur = dict(boot_id='x', wall=float(b1), boot=float(b1), mono=float(m1),
                       bat=dict(charge_now=int(q1)), ac=c1 == '1', suspends=int(s1))
            rec = B.window(prev, cur)
            if f[1] == 'sleep':
                self.assertGreater(rec['asleep'] / rec['dt'], 0.99)
            recs.append(rec)
        wide = (('asleep', 0, 1e4), ('dark', 0, 1e4), ('base', 0, 1e-3), ('bl', 0, 1e-3))
        fitted, n = B.fit(recs, [], B.Model(root='/nonexistent'), prior=wide)
        self.assertEqual(n, 12)
        # seg-fit.py: M1 17.4 / 144.6 mA, M2 17.4 / 148.4 mA
        self.assertAlmostEqual(fitted['asleep'][0], 17.4, delta=1.0)
        self.assertAlmostEqual(fitted['dark'][0], 146.5, delta=4.0)


if __name__ == '__main__':
    unittest.main()
