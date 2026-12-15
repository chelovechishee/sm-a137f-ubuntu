#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
"""PC test of a13-sleepd (image/overlay/usr/sbin/a13-sleepd): its loop
with a fake sysfs, logind, session and clock, and its parsers.

    python3 -IB tools/test-a13-sleepd.py
"""
import importlib.machinery
import importlib.util
import json
import os
import tempfile
import threading
import time
import types
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, '../image/overlay/usr/sbin/a13-sleepd')
os.environ.update(A13_SLEEP_OFF_DELAY='0.3', A13_SLEEP_RESUME_GRACE='0.3',
                  A13_SLEEP_WIFI_GRACE='0.3', A13_SLEEP_SYNC_MIN='0',
                  A13_SLEEP_MODEM_GRACE='1.0', A13_SLEEP_MODEM_FS_GRACE='0.5',
                  A13_SLEEP_WIFI_SETTLE='0.1',
                  A13_SLEEP_WIFI_BUSY='0.5', A13_SLEEP_WIFI_MAX='2.5',
                  A13_SLEEP_WIFI_RECONNECT='1.5', A13_SLEEP_SSH_IDLE='60')
loader = importlib.machinery.SourceFileLoader('sleepd', SRC)
spec = importlib.util.spec_from_loader('sleepd', loader)
m = importlib.util.module_from_spec(spec)
loader.exec_module(m)

# ---- a13-alarm-wake's plan ----
pd = tempfile.mkdtemp()
m.ALARM_PLAN = pd + '/{uid}.json'
m.say = lambda text: None
assert m.clocks_alarms([(1000, 'u')]) == []              # no plan: nothing
open(pd + '/1000.json', 'w').write(
    '{"lead": 45, "written": 1, "alarms": [{"at": 1000.0, "until": 1300.0, "name": "A"}]}')
got = m.clocks_alarms([(1000, 'u')])
assert got == [(1000.0, 300.0, 'alarm', 60.0)], got     # max(ALARM_EARLY 60, 45 + 15)
open(pd + '/1000.json', 'w').write('{"lead": 90, "alarms": [{"at": 1000, "until": 1300}]}')
assert m.clocks_alarms([(1000, 'u')])[0][3] == 105.0
open(pd + '/1000.json', 'w').write('{"lead": ')            # half written: skipped
assert m.clocks_alarms([(1000, 'u')]) == []
assert m.plan_stamp([(1000, 'u')]) > 0 and m.plan_stamp([(1001, 'v')]) == 0

d = tempfile.mkdtemp()
m.WAKEUP_IRQ = d + '/irq'
open(d + '/interrupts', 'w').write(
    '           CPU0       CPU1\n'
    ' 22:          6          0  mt-eint       7 Level     3-0071, 3-0049\n'
    '229:          0          0  mt6358-irq   64 Edge      mt6397-rtc\n'
    '230:          0         59  mt6358-irq   48 Edge      mtk-pmic-keys\n'
    '257:      26567          0  MT_SYSIRQ   285 Level     mt7615e\n')
_open = open


def fake_open(p, *a, **k):
    return _open(d + '/interrupts' if p == '/proc/interrupts' else p, *a, **k)


m.open = fake_open
assert m.irq_name('22') == '3-0071, 3-0049', m.irq_name('22')
assert m.irq_name('229') == 'mt6397-rtc'
w = m.wake_reason({}, {}, True, 'alarm', irq='229')
assert w[0] == 'alarm', w
assert m.wake_reason({}, {}, False, 'alarm', irq='229')[0] == 'rtc'
assert m.wake_reason({}, {}, False, None, irq='230')[0] == 'key'
assert m.wake_reason({}, {}, False, None, irq='22')[0] == 'cable'
assert m.wake_reason({'modem': 3, 'wifi': 1}, {'modem': 4, 'wifi': 2}, False, None, irq='0')[0] == 'modem'
assert m.wake_reason({'modem': 3, 'wifi': 1}, {'modem': 3, 'wifi': 2}, False, None, irq='0')[0] == 'wifi'
assert m.wake_reason({'modem': None, 'modem_ev': 1}, {'modem': None, 'modem_ev': 2},
                     False, None, irq='')[0] == 'modem'
assert m.wake_reason({}, {}, False, None, irq='')[0] == 'other'
open(d + '/interrupts', 'a').write(' 159:        123          0  mt-eint     144 Level     mt6358-irq\n')
assert m.wake_reason({'irqs': {'rtc': 0, 'key': 5}}, {'irqs': {'rtc': 1, 'key': 5}}, True, 'sync',
                     irq='159')[0] == 'sync'
assert m.wake_reason({'irqs': {'rtc': 0, 'key': 5}}, {'irqs': {'rtc': 0, 'key': 7}}, False, None,
                     irq='159')[0] == 'key'
assert m.irq_counts() == {'rtc': 0, 'key': 59}, m.irq_counts()
# the accelerometer's events (st_accel on EINT 2): a lift, its own grace
open(d + '/interrupts', 'a').write(' 160:          3          0  mt-eint       2 Edge      lis2ds12-events\n')
assert m.wake_reason({}, {}, False, None, irq='160') == \
    ('lift', 'the accelerometer (a lift? a13-lift judges it)'), m.wake_reason({}, {}, False, None, irq='160')
assert m.irq_counts() == {'rtc': 0, 'key': 59}, m.irq_counts()
del m.open

# ---- the grace per kind ----
assert m.grace_for('wifi') == 0.3 and m.grace_for('modem') == 1.0
assert m.grace_for('wifi-rm') == 0 and m.grace_for('modem-fs') == 0.5

# ---- the drivers' lines at the resume (as in the phone's log of 12-11) ----
RM = ('mt6768-wmac 18000000.connsys:wifi: woken by a frame of 68 bytes from 00:00:5e:00:53:01:'
      ' 802.11 action frame, category 5')
FS = ('mtk-ccci-mt6768 10209000.modem: woken by the modem: a packet on q4 ch 14 (ccci_fs), IPC 0000'
      ' type 0; 6 quiet packets and 8 interrupts asleep so far')
IPC = ('mtk-ccci-mt6768 10209000.modem: woken by the modem: a packet on q0 ch 20 (umts_ipc0), IPC 0201'
       ' type 3; 2 quiet packets and 4 interrupts asleep so far')
TCP = ('mt6768-wmac 18000000.connsys:wifi: woken by a frame of 74 bytes from 00:00:5e:00:53:02: IPv4 TCP'
       ' 192.0.2.10:52125 > 192.0.2.20:22, 60 bytes, flags S')
BA = ('mt6768-wmac 18000000.connsys:wifi: woken by a frame of 50 bytes from 00:00:5e:00:53:01:'
      ' 802.11 action frame, category 3')
assert m.wake_detail([RM]) == {'frame': 5}, m.wake_detail([RM])
assert m.wake_detail(['PM: suspend exit', FS]) == {'port': 'ccci_fs'}
assert m.wake_detail([IPC, RM]) == {'port': 'umts_ipc0', 'frame': 5}
assert m.wake_detail([TCP]) == {} and m.wake_detail([]) == {}
W, M = ('wifi', 'Wi-Fi (mt7615e: a frame or event for us)'), ('modem', 'the modem (...)')
assert m.refine(*W, m.wake_detail([RM]))[0] == 'wifi-rm'
assert m.refine(*W, m.wake_detail([BA])) == W                  # a block ack: as ever
assert m.refine(*W, m.wake_detail([TCP])) == W
assert m.refine(*M, m.wake_detail([FS])) == ('modem-fs', 'the modem (its file system: ccci_fs)')
assert m.refine(*M, m.wake_detail([IPC])) == M                 # a call, an SMS: 30 s
assert m.refine(*M, m.wake_detail([RM])) == M                  # the modem woke it, not the frame
assert m.refine('lift', 'x', m.wake_detail([RM, FS])) == ('lift', 'x')
assert m.refine(*W, m.wake_detail([FS])) == W
# /dev/kmsg: one record per read, "prio,seq,usec,flags;text\n KEY=value..."
km = m.Kmsg(tempfile.mkdtemp() + '/none')                      # none there: nothing
assert km.fd is None and km.lines() == []
r, w = os.pipe()
os.set_blocking(r, False)
km.fd = r
os.write(w, ('6,4711,1234567,-;' + RM + '\n SUBSYSTEM=platform\n').encode())
assert km.lines() == [RM] and km.lines() == []

# ---- a13-mdinit: answering a request (not in its poll) or waiting ----
pr = tempfile.mkdtemp()
for pid, comm, sc in (('1', 'systemd', '73 0x1'), ('689', 'ccci_mdinit', '73 0xffffd0a0 0x3 0xffffffff')):
    os.mkdir(f'{pr}/{pid}')
    open(f'{pr}/{pid}/comm', 'w').write(comm + '\n')
    open(f'{pr}/{pid}/syscall', 'w').write(sc + ' 0x0 0x0 0x0 0xffffd000 0xaaaa\n')
md = m.Mdinit(pr)
assert md.busy() is False and md.pid == '689'                  # in ppoll: waiting
open(f'{pr}/689/syscall', 'w').write('82 0x5 0x0 0x0 0x0 0xffffd000 0xaaaa\n')
assert md.busy() is True                                       # fsync: a request in hand
open(f'{pr}/689/syscall', 'w').write('running\n')
assert md.busy() is True
open(f'{pr}/689/syscall', 'w').write('')
assert md.busy() is False                                      # cannot be read: no hold
os.rename(f'{pr}/689', f'{pr}/690')                            # started again
open(f'{pr}/690/syscall', 'w').write('64 0x5\n')
assert md.busy() is True and md.pid == '690'
os.rename(f'{pr}/690', f'{pr}/x')
assert md.busy() is False                                      # not running: nothing to wait for
assert m.grace_for('lift') == 4 and m.grace_for('rtc') == 0.3 and m.grace_for(None) == 0.3

# ---- a13-lift's verdict: only "lit": false written after the sleep began ----
m.LIFT_VERDICT = tempfile.mkdtemp() + '/verdict'
assert not m.lift_judged_no(0.0)                         # no file: no verdict
open(m.LIFT_VERDICT, 'w').write('{"at": 100.5, "lit": false}')
assert m.lift_judged_no(100.0) and not m.lift_judged_no(101.0)
open(m.LIFT_VERDICT, 'w').write('{"at": 100.5, "lit": true}')
assert not m.lift_judged_no(100.0)                       # a lift: the screen holds it
for bad in ('{"at": ', '{"lit": false}', '[1]', '{"at": "x", "lit": false}', '{"at": 1, "lit": 0}'):
    open(m.LIFT_VERDICT, 'w').write(bad)
    assert not m.lift_judged_no(0.0), bad
os.remove(m.LIFT_VERDICT)

# ---- traffic after a wake: the first WIFI_SETTLE s do not count, then
# WIFI_BUSY_PKTS (3) packets within a second do ----
tr = m.Traffic()
assert not tr.busy(5.0, 100)                    # never started: no
tr.start(10.0)
assert not tr.busy(10.02, 100)                  # the waking frame's answer, NTP:
assert not tr.busy(10.08, 140)                  # in the settle time, any number
assert not tr.busy(10.15, 141)                  # one packet: an ARP for another host
assert not tr.busy(10.65, 142)                  # the router's ARP and our answer
assert not tr.busy(11.30, 142)
assert tr.busy(11.80, 146)                      # an app at work
assert not tr.busy(12.10, 146)                  # nothing new since the last look
assert not tr.busy(13.50, 146)                  # it stopped
assert not tr.busy(14.0, None)

# ---- ssh connections in use (ss -Htni state established '( sport = :22 )') ----
SS = ('0      0         192.0.2.20:22    192.0.2.5:52475\n'
      '\t cubic wscale:9,10 rto:231 bytes_sent:1442 lastsnd:90000 lastrcv:75000 lastack:5\n'
      '0      36   [fe80::1%wlan0]:22    [fe80::2%wlan0]:40000\n'
      '\t cubic rto:201 lastsnd:1200 lastrcv:30834 lastack:117\n')
assert m.ssh_in_use(SS) == '[fe80::2%wlan0]', m.ssh_in_use(SS)
assert m.ssh_in_use(SS.split('0      36')[0]) is None             # idle 75 s
assert m.ssh_in_use('') is None
c = m.cpu_busy()
assert c is None or c > 0, c

# ---- the loop ----
m.STATE, m.WAKEUP_COUNT, m.STATS, m.WAKE_STAMP = (d + '/state', d + '/wakeup_count',
                                                  d + '/stats', d + '/wake')
open(m.WAKEUP_COUNT, 'w').write('5')
open(m.WAKEUP_IRQ, 'w').write('0')
m.IPC_QUIET = d + '/ipc_quiet'
open(m.IPC_QUIET, 'w').write('0701\n')
m.HOOK_DIRS = (d + '/hooks',)
os.mkdir(d + '/hooks')
open(d + '/hooks/h', 'w').write(f'#!/bin/sh\necho "$1 $2 $A13_SLEEPD" >> {d}/hooklog\n')
os.chmod(d + '/hooks/h', 0o755)
m.POLL = 0.05
m.POLL_FINE = 0.02
m.signal = types.SimpleNamespace(signal=lambda *a: None, SIGTERM=15, SIGINT=2, pause=lambda: None)

world = dict(lift=False, verdict=None, screen=True, ac=False, sound=False, bt=False, block=[], targets=[], inhibited=None,
             stamp=1.0, reads=0, modem=0, wev=0, wev_step=0,
             modem_step=0, pk=0, up=True, down_at_wake=False, ssh=None, sleeps=[])
m.screen_on = lambda: world['screen']
m.on_ac = lambda: world['ac']
m.alsa_playing = lambda: world['sound']
m.bluetooth_playing = lambda users: world['bt']
m.logind_blockers = lambda: world['block']
m.session_users = lambda: [(1000, 'u')]
m.battery_capacity = lambda: 80


def targets(users):
    world['reads'] += 1
    return world['targets']


m.wake_targets = targets
m.plan_stamp = lambda users: world['stamp']
m.gnome_inhibited = lambda users: world['inhibited']
m.AlarmTimer = lambda: types.SimpleNamespace(
    arm=lambda at: world.setdefault('armed', []).append(at), drain=lambda: False)
m.iw = lambda args: ''
m.Wifi.phy = lambda self: 'phy0'
m.wifi_packets = lambda: world['pk']
m.wifi_connected = lambda: world['up']
m.ssh_in_use = lambda: world['ssh']
m.Wifi.wake_events = staticmethod(lambda: world['wev'])
m.modem_wakes = lambda: world['modem']
m.wakeup_events = lambda dev: None
m.irq_counts = lambda: {}
world.update(kmsg=[], mdinit=False)


class FakeKmsg:
    def __init__(self):
        self.new = []

    def skip(self):
        self.new = []

    def lines(self):
        out, self.new = self.new, []
        return out


fake_kmsg = FakeKmsg()
m.Kmsg = lambda: fake_kmsg
m.Mdinit = lambda: types.SimpleNamespace(busy=lambda: world['mdinit'])
_suspend = m.suspend


def suspend(count):
    r = _suspend(count)
    world['sleeps'].append(time.monotonic())
    if world['down_at_wake']:
        world['up'] = False
    world['wev'] += world['wev_step']
    world['modem'] += world['modem_step']
    fake_kmsg.new = list(world['kmsg'])
    if world.get('mdinit_for'):
        world['mdinit'] = True
        threading.Timer(world['mdinit_for'], lambda: world.update(mdinit=False)).start()
    v = world['verdict']
    if not world['lift']:
        pass
    elif v == 'stale':
        # a verdict on an event before this sleep
        open(m.LIFT_VERDICT, 'w').write(json.dumps({'at': m.boottime() - 5, 'lit': False}))
    elif v:
        # a13-lift judging the event that woke the phone: 0.1 s
        threading.Timer(0.1, lambda: open(m.LIFT_VERDICT, 'w').write(
            json.dumps({'at': m.boottime(), 'lit': v == 'lit'}))).start()
    return r


_reason = m.wake_reason


def wake_reason(*a):
    if world['lift']:
        return 'lift', 'the accelerometer (a lift? a13-lift judges it)'
    return _reason(*a)


m.wake_reason = wake_reason


m.suspend = suspend
log = []
m.say = log.append

th = threading.Thread(target=m.main, daemon=True)
th.start()


def step(sec, **kw):
    world.update(kw)
    time.sleep(sec)


def states():
    return open(m.STATE).read() if os.path.exists(m.STATE) else ''


step(0.5)
assert not os.path.exists(m.STATE), 'slept with the screen on'
step(0.15, screen=False)
assert not os.path.exists(m.STATE), 'slept before OFF_DELAY'
step(0.6)
assert states() == 'freeze', states()
assert open(m.WAKEUP_COUNT).read() == '5'
os.remove(m.STATE)
step(0.15, block=['a13-ril (a call)'])
step(0.6)
assert not os.path.exists(m.STATE), 'slept with a block inhibitor'
step(0.6, block=[], sound=True)
assert not os.path.exists(m.STATE), 'slept with sound'
step(0.6, sound=False, bt=True)
assert not os.path.exists(m.STATE), 'slept with Bluetooth audio'
step(0.6, bt=False, inhibited='u')
assert not os.path.exists(m.STATE), 'slept with a session inhibitor (a Clocks timer)'
step(0.2, inhibited=None, ac=True)
step(0.5)
assert not os.path.exists(m.STATE), 'slept on AC'
# an alarm in 100 s, a13-alarm-wake's lead 90 (RTC 105 s before): no sleep
t = time.time()
reads = world['reads']
step(0.6, ac=False, targets=[(t + 100, 300, 'alarm', 105.0)], stamp=2.0)
assert world['reads'] > reads, 'the alarms were not read again after a plan change'
assert not os.path.exists(m.STATE), 'slept before an alarm'
# a timer of the assistant in 60 s: no sleep either
step(0.5, targets=[(t + 60, 60, 'timer', 60.0)], stamp=3.0)
assert not os.path.exists(m.STATE), 'slept before a timer'
# an alarm in an hour: sleep with the RTC armed its early s before it
step(0.2, screen=True, targets=[(t + 3600, 300, 'alarm', 75.0)], stamp=4.0)
step(0.8, screen=False)
assert states() == 'freeze'
assert abs(world['armed'][-1] - (t + 3600 - 75)) < 1, world['armed']
# a wake by the Wi-Fi driver: no wake interrupt, its wakeup source counted
os.remove(m.STATE)
step(0.1, wev_step=1)
step(1.0)
assert any('woken by Wi-Fi (mt7615e' in x for x in log), log[-3:]
# a wake by the modem: its counter in the CCCI state grew
step(0.1, wev_step=0, modem_step=1)
step(1.0)
assert any('woken by the modem' in x for x in log), log[-3:]


def gaps(sec, **kw):
    """the times between the sleeps within sec s"""
    world.update(kw)
    time.sleep(0.05)
    n = len(world['sleeps'])
    time.sleep(sec)
    t = world['sleeps'][n:]
    return [b - a for a, b in zip(t, t[1:])]


# the modem: awake MODEM_GRACE (1.0) after each wake, not RESUME_GRACE
g = gaps(3.5)
assert g and all(0.95 < x < 1.4 for x in g), g
# Wi-Fi, nothing going on: back to sleep after WIFI_GRACE (0.3)
g = gaps(2.0, modem_step=0, wev_step=1)
assert len(g) >= 3 and all(0.28 < x < 0.6 for x in g), g
assert any('awake 0 s, Wi-Fi kept; before it awake 0.' in x for x in log), log[-2:]
# packets going on (5 every 50 ms, 1.2 s): awake while they do, + WIFI_BUSY
stop_pk = threading.Event()


def packets():
    while not stop_pk.is_set():
        world['pk'] += 5
        time.sleep(0.05)


n = len(world['sleeps'])
pt = threading.Thread(target=packets, daemon=True)
pt.start()
time.sleep(1.2)
stop_pk.set()
pt.join()
t_end = time.monotonic()
assert len(world['sleeps']) - n <= 1, world['sleeps'][n:]
time.sleep(1.2)
after = [t for t in world['sleeps'] if t > t_end]
assert after and 0.35 < after[0] - t_end < 0.9, (after[:1], t_end)
assert any('(traffic)' in x for x in log), log[-3:]
# traffic past WIFI_MAX (2.5 s after the wake) does not hold it
n = len(world['sleeps'])
stop_pk.clear()
pt = threading.Thread(target=packets, daemon=True)
pt.start()
time.sleep(3.5)
stop_pk.set()
pt.join()
assert len(world['sleeps']) - n >= 1, 'traffic held it past WIFI_MAX'
time.sleep(0.8)
# Wi-Fi lost at a wake: awake while it connects again (up to 1.5 s), then
# WIFI_BUSY (0.5 s) for the address and the apps
n = len(world['sleeps'])
world.update(down_at_wake=True)
time.sleep(0.5)
world.update(down_at_wake=False)
t_lost = world['sleeps'][n]
time.sleep(0.6)
assert len(world['sleeps']) == n + 1, 'slept while Wi-Fi was reconnecting'
t_up = time.monotonic()
world.update(up=True)
time.sleep(0.9)
assert len(world['sleeps']) > n + 1, 'no sleep after Wi-Fi was back'
assert world['sleeps'][n + 1] - t_up > 0.4, world['sleeps'][n + 1] - t_up
assert any('awake: Wi-Fi connects again' in x for x in log)
# Wi-Fi gone for good: not held past WIFI_RECONNECT (1.5 s)
n = len(world['sleeps'])
world.update(down_at_wake=True)
time.sleep(0.3)
world.update(down_at_wake=False)
time.sleep(2.0)
assert len(world['sleeps']) > n + 1, 'held past WIFI_RECONNECT'
world.update(up=True)
time.sleep(0.5)
# an ssh connection in use: no sleep
n = len(world['sleeps'])
world.update(ssh='192.0.2.5')
time.sleep(0.6)
n2 = len(world['sleeps'])
time.sleep(0.8)
assert len(world['sleeps']) == n2, 'slept with ssh in use'
assert any('an ssh connection from 192.0.2.5 in use' in x for x in log)
world.update(ssh=None)
time.sleep(0.8)
assert len(world['sleeps']) > n2
# Wi-Fi woken by an 802.11k radio measurement request: no stay, the first
# look sleeps again (POLL_FINE here 0.02 s, the checks)
g = gaps(1.5, wev_step=1, kmsg=[RM])
assert len(g) >= 4 and all(x < 0.2 for x in g), g
assert any('woken by Wi-Fi (a radio measurement request' in x and 'awake 0 s' in x for x in log), log[-2:]
# ... a frame of another kind: WIFI_GRACE as ever
g = gaps(1.5, kmsg=[TCP])
assert g and all(0.28 < x < 0.6 for x in g), g
# the modem for its file system: MODEM_FS_GRACE (0.5), not MODEM_GRACE (1.0)
g = gaps(2.5, wev_step=0, modem_step=1, kmsg=[FS])
assert len(g) >= 3 and all(0.45 < x < 0.8 for x in g), g
assert any('woken by the modem (its file system: ccci_fs)' in x for x in log), log[-2:]
# ... a13-mdinit busy with a request: held, at most MODEM_GRACE (1.0) after the wake
n = len(world['sleeps'])
world.update(mdinit=True)
time.sleep(2.5)
g = [b - a for a, b in zip(world['sleeps'][n:], world['sleeps'][n + 1:])]
assert g and all(0.95 < x < 1.4 for x in g), g
assert any("awake: a13-mdinit answers the modem's file request" in x for x in log)
# ... a request answered 0.7 s after each wake: the sleep comes then
world.update(mdinit=False, mdinit_for=0.7)
time.sleep(1.2)
g = gaps(3.0)
assert len(g) >= 2 and all(0.68 < x < 0.95 for x in g), g
world.update(mdinit_for=0)
# the modem for a call or an SMS (another port): MODEM_GRACE as ever
g = gaps(3.0, kmsg=[IPC])
assert g and all(0.95 < x < 1.4 for x in g), g
world.update(modem_step=0, kmsg=[])
# a wake by the accelerometer: awake LIFT_GRACE (1.2 here) when a13-lift says
# nothing, a lift (the screen then holds it) or a verdict from before the sleep
m.LIFT_GRACE = 1.2
for v in (None, 'lit', 'stale'):
    g = gaps(3.0, lift=True, verdict=v)
    assert g and all(1.15 < x < 1.6 for x in g), (v, g)
# ... and back to sleep at once on its "no lift" (judged 0.1 s after the wake)
g = gaps(2.0, verdict='no')
assert len(g) >= 4 and all(0.08 < x < 0.45 for x in g), g
assert any('woken by the accelerometer' in x and '(judged no lift)' in x for x in log), log[-2:]
world.update(lift=False, verdict=None)
time.sleep(0.8)
m.running = False
time.sleep(0.3)
stats = open(m.STATS).read()
assert open(m.IPC_QUIET).read().split()[4] == '0805', open(m.IPC_QUIET).read()
assert '"modem"' in stats and '"wifi"' in stats, stats
print('\n'.join(log))
print(open(d + '/hooklog').read().strip().replace('\n', ' | ')[:200])
print('PASS')
