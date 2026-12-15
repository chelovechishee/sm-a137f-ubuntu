#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
"""PC test of a13-lift (image/overlay/usr/sbin/a13-lift): its judge
on synthetic accelerometer traces (a lift from a table, out of a pocket,
walking with it in a pocket, sitting, lying in bed, a car ride), its
pause policy, and the daemon's loop against a fake sysfs and Shell file.

    python3 -IB tools/test-a13-lift.py
"""
import importlib.machinery
import importlib.util
import json
import math
import os
import random
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, '../image/overlay/usr/sbin/a13-lift')
loader = importlib.machinery.SourceFileLoader('lift', SRC)
spec = importlib.util.spec_from_loader('lift', loader)
m = importlib.util.module_from_spec(spec)
loader.exec_module(m)
said = []
m.say = said.append

RATE = 25.0
fails = 0


def check(cond, what):
    global fails
    print(('ok    ' if cond else 'FAIL  ') + what)
    if not cond:
        fails += 1


def g(p, r=0.0):
    """Gravity's reaction in the mounted frame at pitch p, roll r (deg)."""
    p, r = math.radians(p), math.radians(r)
    return (math.sin(r), -math.sin(p) * math.cos(r), math.cos(p) * math.cos(r))


def trace(f, t0, t1, noise=0.004, seed=1):
    """Samples of f(t) -> (x, y, z) from t0 to t1 at 25 Hz, t from t0,
    with the chip's noise."""
    rnd = random.Random(seed)
    out, t = [], t0
    while t <= t1 + 1e-9:
        v = f(t)
        out.append((t - t0,) + tuple(c + rnd.gauss(0, noise) for c in v))
        t += 1 / RATE
    return out


def run(f, rest, start, seed=1, noise=0.004):
    """What the daemon decides reading from `start` s after the event."""
    t = [start]

    def clock():
        return t[0]

    def sleep(s):
        t[0] += max(s, 1 / RATE)

    rnd = random.Random(seed)

    def sample():
        v = f(t[0])
        return tuple(c + rnd.gauss(0, noise) for c in v)

    return m.collect(sample, rest, clock=clock, sleep=sleep)[0]


def ease(t, a, b, t0, t1):
    if t <= t0:
        return a
    if t >= t1:
        return b
    s = (t - t0) / (t1 - t0)
    return a + (b - a) * s * s * (3 - 2 * s)


def lift_from_table(t, to=45, dur=0.6):
    """Flat on a table, picked up and turned to `to` degrees in dur s,
    with the hand's push up and its stop (0.25 g), then held with a hand's
    tremor."""
    p = ease(t, 0, to, 0, dur)
    v = g(p)
    push = 0.25 * math.sin(2 * math.pi * t / dur) if t < dur else 0.0
    tremor = 0.006 * math.sin(2 * math.pi * 7 * t) if t > dur else 0.0
    return (v[0], v[1] + push * 0.5, v[2] + push + tremor)


def walking_pocket(t, base=95):
    """Upright in a trouser pocket, walking: steps at 1.9 Hz, +-0.35 g up
    and down, the leg swinging +-20 degrees."""
    p = base + 20 * math.sin(2 * math.pi * 0.95 * t)
    v = g(p, 8)
    bounce = 0.35 * math.sin(2 * math.pi * 1.9 * t)
    return (v[0], v[1] - bounce, v[2] + 0.1 * bounce)


def car(t, base=70, roll_deg=0):
    """In a holder in a car: the road's vibration and bumps."""
    v = g(base, roll_deg)
    vib = 0.05 * math.sin(2 * math.pi * 11 * t) + 0.04 * math.sin(2 * math.pi * 7.3 * t)
    bump = 0.3 * math.exp(-((t % 0.9) - 0.1) ** 2 / 0.002)
    return (v[0] + 0.5 * vib, v[1] + vib, v[2] + vib + bump)


def bed(t):
    """Flat on a mattress, someone turning over: a slow rock and a jolt."""
    p = 4 * math.sin(2 * math.pi * 0.7 * t)
    v = g(p, 3 * math.sin(2 * math.pi * 0.5 * t))
    jolt = 0.12 * math.exp(-(t - 0.2) ** 2 / 0.003)
    return (v[0], v[1], v[2] + jolt)


print('== the geometry')
check(abs(m.pitch(g(45)) - 45) < 1e-6 and abs(m.roll(g(45, 10)) - 10) < 1e-6, 'pitch and roll')
check(m.reading_pose(g(45)) and m.reading_pose(g(25, -20)) and not m.reading_pose(g(5))
      and not m.reading_pose(g(88)) and not m.reading_pose(g(45, 65)) and m.reading_pose(g(55, -46)) and not m.reading_pose(g(-45)),
      'a reading pose: 20-86 up, roll within 50, face up')
check(abs(m.angle(g(0), g(45)) - 45) < 1e-6, 'angle')

print('== lifts')
v = run(lift_from_table, m.mean([(0,) + g(0)]), start=0.3)
check(v.lit and v.turn > 40, f'from a table, read from 0.3 s: {v.words("motion")}')
v = run(lift_from_table, g(0), start=0.9)
check(v.lit and v.took <= 0.45, f'from a table, the resume took 0.9 s: {v.words("motion")}')
v = run(lambda t: lift_from_table(t, to=30), g(0), start=0.3)
check(v.lit, f'a low lift (30 deg): {v.words("motion")}')
v = run(lambda t: lift_from_table(t, to=70, dur=1.2), g(0), start=0.2)
check(v.lit and v.took < 1.6, f'a slow lift to 70 deg in 1.2 s: {v.words("motion")}')
v = run(lift_from_table, None, start=0.3)
check(v.lit, f'from a table, no pose known before: {v.words("motion")}')
v = run(lift_from_table, None, start=1.0)
check(not v.lit, f'... and read only after it settled: not lit (nothing shows a turn): {v.why}')


def out_of_pocket(t):
    p = ease(t, 100, 40, 0, 0.8)
    return g(p, ease(t, 15, 0, 0, 0.8))


v = run(out_of_pocket, g(100, 15), start=0.4)
check(v.lit and v.turn > 50, f'out of a pocket into the hand: {v.words("motion")}')
v = run(lambda t: g(45 + 1.5 * math.sin(9 * t)), g(48), start=0.2)
check(not v.lit and v.why == 'not turned into it',
      f'held on after the screen went off, a small move: {v.why}')

print('== pockets, beds, rides')
for seed in range(5):
    v = run(walking_pocket, g(95), start=0.3, seed=seed)
    check(not v.lit, f'walking with it in a pocket (seed {seed}): {v.why}')
v = run(lambda t: g(20 + 2 * math.sin(t), 5), g(21, 5), start=0.3)
check(not v.lit, f'sitting, in a pocket on the thigh, face up 20 deg: {v.why}')
v = run(lambda t: g(22, 4), None, start=0.3)
check(not v.lit, f'... no pose known before, still from the start: {v.why}')
for seed in range(3):
    v = run(bed, g(0), start=0.2, seed=seed)
    check(not v.lit, f'on a bed, someone turning over (seed {seed}): {v.why}')
v = run(lambda t: g(ease(t, 0, 180 - 30, 0, 0.6)), g(0), start=0.3)
check(not v.lit, f'lying on the back, held up over the face (screen down): {v.why}')
v = run(lambda t: g(ease(t, 0, 90, 0, 0.6), ease(t, 0, 5, 0, 0.6)), g(0), start=0.3)
check(not v.lit, f'lying on a side, held upright: {v.why}')
for seed in range(3):
    v = run(car, g(70), start=0.3, seed=seed)
    check(not v.lit, f'a car ride, in a holder at 70 deg (seed {seed}): {v.why}')
v = run(lambda t: car(t, base=8), g(8), start=0.3)
check(not v.lit, f'a car ride, on the seat: {v.why}')
v = run(lambda t: g(50, 0) if t > 0.05 else g(0), g(50), start=0.3)
check(not v.lit, f'turned before the screen went off (the pose then is the rest): {v.why}')

print('== the policy')
m.ENABLED = True
p = m.Policy()
check(p.armed(0) == set(), 'no Shell: nothing armed')
p.enabled = True
p.screen_state('off', 'key', 100.0)
check(p.armed(100) == set() and p.armed(102.9) == set(),
      'the power key turned the screen off: nothing armed for KEY_GUARD s')
check(abs(p.timeout(100.5) - 2.5) < 1e-6, f'... the loop looks again when it ends ({p.timeout(100.5)})')
check(p.armed(103.1) == {'motion', 'tilt'} and p.timeout(103.1) is None,
      'screen off 3 s after the key: motion and tilt')
p.screen_state('on', 'other', 200.0)
check(p.armed(200) == set(), 'screen on: nothing')
p.screen_state('off', 'other', 205.0)
check(p.armed(205) == {'motion', 'tilt'}, 'screen off by the timeout: armed at once')
p.screen_state('on', 'other', 210.0)
p.screen_state('off', 'lift', 300.0)
p.seq = 3
for i, s in enumerate((1, 2, 3)):
    p.outcome(s, False, 300.0 + 60 * i)
check(p.level == 1 and p.armed(500) == {'tilt'}, 'three lifts unused in 10 min: tilt only')
p.outcome(3, False, 600)
check(p.level == 1, 'an outcome counts once')
check(p.timeout(500) == 30.0, 'a pause: the loop looks again every 30 s')
check(p.armed(300 + 15 * 60 + 121) == {'motion', 'tilt'} and p.level == 0, 'the pause ends after 15 min')
for i in range(5):
    p.no_lift(2000.0 + 10 * i)
check(p.level == 0, '5 events judged no lift in a minute: no pause')
p.no_lift(2050.0)
check(p.level == 1 and p.pause_fast, f'a 6th within 3 min: tilt only ({said[-1]})')
for i in range(6):
    p.no_lift(2060.0 + 10 * i)
check(p.level == 1, '... 6 more in the fast pause: still tilt only (the fast rule only stops motion)')
p.screen_state('on', 'lift', 2130.0)
check(p.level == 1, 'a lift lighting the screen does not end the pause (its use does)')
p.screen_state('off', 'lift', 2136.0)
for i in range(6):
    p.no_lift(2200.0 + 10 * i)
check(p.level == 2 and p.armed(2300) == set(),
      'PAUSE_REJECT (12) within 30 min during the pause: nothing armed')
p.screen_state('on', 'key', 2500.0)
check(p.level == 0, 'the person turning the screen on ends the pause')
check(p.timeout(2500) is None, '... and the loop waits for events again')
p.screen_state('off', 'other', 2600.0)
for i in range(11):
    p.no_lift(2600.0 + 40 * i)
check(p.level == 0, '11 rejections spread over 7 min (5 in any 3 min): no pause')
p.screen_state('on', 'key', 2900.0)
p.screen_state('off', 'other', 2910.0)
for i in range(11):
    p.no_lift(3000.0 + 150 * i)
check(p.level == 0, '11 rejections spread over 25 min: no pause')
p.no_lift(3000.0 + 150 * 11)
check(p.level == 1 and not p.pause_fast, '... a 12th within 30 min: tilt only (the slow rule)')
p.level = 1
p.pause_until = 100.0
p.screen_state('on', 'other', 4000.0)
check(p.timeout(4000) == 1.0, 'a pause run out with the screen on: no busy loop (1 s)')
p.enabled = False
check(p.armed(5000) == set(), 'the switch off: nothing armed')

print('== pockets: tilt alone')
p = m.Policy()
p.enabled = True
p.screen_state('off', 'other', 100.0)
for pose, pocket in ((g(-60), True), (g(-170), True), (g(180), True), (g(120), True), (g(95), False),
                     (g(10, 70), True), (g(10, -65), True), (g(0), False), (g(45), False),
                     (g(-20, 30), False), (g(70, 40), False)):
    p.rest = pose
    a = p.armed(100)
    check(a == ({'tilt'} if pocket else {'motion', 'tilt'}),
          f'rest at pitch {m.pitch(pose):.0f}, roll {m.roll(pose):.0f}: {sorted(a)}')
p.rest = g(-60)
p.armed(100)
check(said[-1].startswith("lift: a pocket's pose"), f'... said once: {said[-1]}')
n = len(said)
p.armed(101)
check(len(said) == n, '... not again while it stays')
p.rest = g(0)
check(p.armed(102) == {'motion', 'tilt'} and 'out of the pocket' in said[-1], f'put down flat: {said[-1]}')
p.rest = None
check(p.armed(103) == {'motion', 'tilt'}, 'no pose known: motion and tilt')
m.TILT = False
p.rest = g(-60)
check(p.armed(104) == {'motion'}, 'tilt off (A13_LIFT_TILT=off): no pocket rule, motion stays')
m.TILT = True
# out of a pocket: tilt fires, a steady reading pose turned from the pocket's
v = run(out_of_pocket, g(100, 15), start=0.2)
check(v.lit and v.took <= 1.0, f'a pick-up from a pocket, by tilt: {v.words("tilt")}')
v = run(lambda t: g(ease(t, -70, 40, 0, 0.7), ease(t, 20, 0, 0, 0.7)), g(-70, 20), start=0.2)
check(v.lit and v.took <= 1.0, f'... from upside down in a bag: {v.words("tilt")}')

print('== resting: a phone still on a table')
p = m.Policy()
p.enabled = True
p.screen_state('off', 'other', 100.0)
flat = g(3, -2)
knock = m.Verdict(False, 'not a reading pose', pose=g(4, -2), took=0.2, held=0.2)
check(p.ths == m.WAKE_THS == 1, 'the screen off: the threshold is WAKE_THS')
p.resting(knock, flat)
check(p.ths == m.REST_THS == 3, f'a knock, the same steady pose: REST_THS at once ({said[-1]})')
n = len(said)
p.resting(knock, g(4, -2))
check(p.ths == 3 and len(said) == n, 'more knocks: no further, nothing said')
p.resting(m.Verdict(False, 'not turned into it', pose=g(12, 3), turn=9), g(4, -2))
check(p.ths == 3, 'turned less than TURN (9 deg), steady: still resting')
p.resting(m.Verdict(False, 'no steady pose in 1.6 s', took=1.6), g(4, -2))
check(p.ths == 1 and 'no steady pose' in said[-1], f'no steady pose: back to WAKE_THS ({said[-1]})')
p.resting(knock, flat)
p.resting(m.Verdict(False, 'not a reading pose', pose=g(-40)), flat)
check(p.ths == 1 and 'a new pose' in said[-1], 'steady but turned 40 deg: back to WAKE_THS')
# 12-11 14:38:29: a tilt event of the same pose put the threshold back
before = g(-9, -26)
p.resting(m.Verdict(False, 'not a reading pose', pose=before), g(-40))
p.ths = 1
p.resting(m.Verdict(False, 'not a reading pose', pose=g(-8, -27)), before)
check(p.ths == 3, 'a tilt event of the same pose (-8/-27 after -9/-26): resting, REST_THS')
p.resting(m.Verdict(False, 'not a reading pose', pose=g(-8, -27)), None)
check(p.ths == 3, 'no rest pose known: the threshold stays')
p.screen_state('on', 'other', 200.0)
check(p.ths == 1, 'the screen on: back to WAKE_THS')
p.screen_state('off', 'other', 210.0)
check(p.ths == 1, '... and off again: from WAKE_THS')
v = run(lift_from_table, flat, start=0.3)
check(v.lit, f'a pick-up while resting is judged as ever: {v.words("motion")}')

print('== the fast pause ends for a phone put down')
p = m.Policy()
p.enabled = True
p.screen_state('off', 'other', 100.0)
for i in range(6):
    p.no_lift(200.0 + i)
check(p.level == 1 and p.pause_fast, 'a restless spell: tilt only')
p.resting(m.Verdict(False, 'not a reading pose', pose=g(-50, 30)), g(-100, 40))
check(p.level == 1, 'another pocket pose: the pause stays')
p.resting(m.Verdict(False, 'not a reading pose', pose=g(-95, 35)), g(-100, 40))
check(p.level == 1, 'the same pose: the pause stays')
p.resting(m.Verdict(False, 'no steady pose in 1.6 s', took=1.6), g(-100, 40))
check(p.level == 1, 'no steady pose: the pause stays')
p.resting(m.Verdict(False, 'not a reading pose', pose=g(2, 1)), g(-100, 40))
check(p.level == 0 and 'new pose' in said[-1], f'put down flat on a table: over ({said[-1]})')
p.screen_state('on', 'other', 300.0)
p.screen_state('off', 'other', 310.0)
p.seq = 3
for i in (1, 2, 3):
    p.outcome(i, False, 320.0 + i)
p.resting(m.Verdict(False, 'not a reading pose', pose=g(2, 1)), g(-100, 40))
check(p.level == 1, 'a pause for unused lifts: a new pose does not end it')

print('== the daemon, against a fake sysfs and Shell file')
root = tempfile.mkdtemp()
dev = root + '/iio:device1'
os.makedirs(dev + '/events')
for name, val in (('name', 'lis2ds12'), ('in_accel_scale', '0.000598'),
                  ('in_accel_mount_matrix', '0, 1, 0; 1, 0, 0; 0, 0, 1'),
                  ('in_accel_x_raw', '-72'), ('in_accel_y_raw', '192'), ('in_accel_z_raw', '16424'),
                  ('events/in_accel_roc_either_en', '0'), ('events/in_accel_roc_either_value', '2'),
                  ('events/in_accel_mag_referenced_rising_en', '0')):
    open(f'{dev}/{name}', 'w').write(val + '\n')
d = m.Device.find(root)
check(d is not None, 'finds lis2ds12 with events')
evr, evw = os.pipe()                  # the event fd: a pipe here
os.set_blocking(evr, False)
d.fd = evr
os.write(evw, m.EVENT.pack((2 << 56) | (1 << 32), 1) + m.EVENT.pack(6 << 56, 2))
check(d.read_events() == ['motion', 'tilt'] and d.read_events() == [], 'events decoded: ROC, MAG_REFERENCED')
v = d.sample()
check(abs(v[2] - 1.0) < 0.01 and abs(v[0]) < 0.02, f'a sample, mounted, in g: {tuple(round(c, 3) for c in v)}')
users = root + '/user'
os.makedirs(users + '/1000')
run_dir = root + '/run'
m.screen_lit = lambda: None
m.time.sleep = lambda s: None
dm = m.Daemon(d, users=users, run=run_dir)


def shell(**kw):
    st = dict(enabled=True, screen='on', by='other')
    st.update(kw)
    with open(users + '/1000/a13-lift.json', 'w') as f:
        json.dump(st, f)
    dm.sync()


def ev(name):
    return open(f'{dev}/events/{name}').read().strip()


bt = [1000.0]                         # CLOCK_BOOTTIME, faked
m.boottime = lambda: bt[0]
dm.sync()
check(ev('in_accel_roc_either_en') == '0', 'no Shell file: disarmed')
shell(screen='off', by='key')
check(ev('in_accel_roc_either_en') == '0' and ev('in_accel_mag_referenced_rising_en') == '0',
      'the power key turned the screen off: nothing armed yet')
check(abs(dm.policy.timeout(bt[0]) - 3) < 1e-6, '... the loop looks again in KEY_GUARD s')


def verdict():
    return json.load(open(run_dir + '/verdict'))


n = len(said)
dm.event(['motion'])
check(len(said) == n and not os.path.exists(run_dir + '/verdict'),
      'an event left over in the key guard: no judgement, no line, no verdict')
bt[0] += 3.1
dm.step({}, None)                     # the poll's timeout
check(ev('in_accel_roc_either_en') == '1' and ev('in_accel_mag_referenced_rising_en') == '1'
      and ev('in_accel_roc_either_value') == str(m.WAKE_THS), 'KEY_GUARD s later: both armed, the threshold set')
check(dm.policy.rest is not None and m.pitch(dm.policy.rest) < 5, 'the rest pose read at arming: flat')
check(dm.policy.timeout(bt[0]) is None, '... and the loop waits for events again')

# a lift: the fake sysfs follows a trace in the fake clock
clock = [0.0]
m.time.monotonic = lambda: clock[0]


scene = [lift_from_table]


def advance(s):
    clock[0] += max(s, 1 / RATE)
    a = scene[0](clock[0] - 10.0)
    # mounted y = chip x, mounted x = chip y (the matrix is its own inverse)
    raw = [a[1], a[0], a[2]]
    for axis, val in zip('xyz', raw):
        open(f'{dev}/in_accel_{axis}_raw', 'w').write(str(round(val * 9.80665 / 0.000598)))


m.time.sleep = advance
m.collect.__defaults__ = (m.time.monotonic, advance)
clock[0] = 10.3
advance(0)
dm.event(['motion'])
check(said[-1].startswith('lift: lit (motion)'), f'a lift: {said[-1]}')
v = verdict()
check(v['lit'] is True and abs(v['at'] - m.boottime()) < 5, f'... its verdict: lit, at boottime ({v})')
check(oct(os.stat(run_dir + '/verdict').st_mode & 0o777) == '0o644'
      and not os.path.exists(run_dir + '/verdict.tmp'), '... written whole (renamed), 0644')
w = json.load(open(run_dir + '/wake'))
check(w['seq'] == 1 and w['trigger'] == 'motion', f'the wake file: {w}')
shell(screen='on', by='lift')
check(ev('in_accel_roc_either_en') == '0' and ev('in_accel_mag_referenced_rising_en') == '0',
      'lit: disarmed')
shell(screen='off', by='lift', lift={'seq': 1, 'used': False})
check(ev('in_accel_roc_either_en') == '1' and dm.policy.unused, 'off again unused: counted, armed')
shell(screen='off', by='lift', lift={'seq': 1, 'used': False}, enabled=False)
check(ev('in_accel_roc_either_en') == '0', 'the switch off: disarmed')
scene[0] = lambda t: g(0.5, 0.3)      # put down on the table; then a knock
clock[0] = 30.0
advance(0)
shell(screen='off', by='lift', lift={'seq': 1, 'used': False})
check(ev('in_accel_roc_either_value') == '1', 'armed again: the threshold WAKE_THS')
# the verdict comes after the chip is armed again: a13-sleepd may sleep at once
armed_then = []
_write_json = m.write_json
m.write_json = lambda path, d: (armed_then.append((ev('in_accel_roc_either_value'), d.get('lit'))),
                                _write_json(path, d))
dm.event(['motion'])
m.write_json = _write_json
check(ev('in_accel_roc_either_value') == str(m.REST_THS) and ev('in_accel_roc_either_en') == '1',
      f'a knock on the table: the threshold raised to REST_THS in sysfs ({said[-2]}; {said[-1]})')
check(armed_then == [(str(m.REST_THS), False)], f'... its verdict "no lift" written after the threshold ({armed_then})')
dm.event(['motion'])
dm.event(['motion'])
check(ev('in_accel_roc_either_value') == str(m.REST_THS), f'more knocks: {m.REST_THS}')
scene[0] = lambda t: lift_from_table(t - 30.0)
clock[0] = 40.3
advance(0)
dm.event(['motion'])
check(said[-1].startswith('lift: lit (motion)'), f'then a pick-up: {said[-1]}')
check(verdict()['lit'] is True, 'its verdict: lit')
shell(screen='on', by='lift', lift={'seq': 2, 'used': True})
shell(screen='off', by='key', lift={'seq': 2, 'used': True})
bt[0] += 3.1
dm.step({}, None)
check(ev('in_accel_roc_either_value') == '1', 'the screen on and off: WAKE_THS again')
# in a pocket: the screen off by the timeout with the phone upside down
shell(screen='on', by='key', lift={'seq': 2, 'used': True})
scene[0] = lambda t: g(-70, 20)
clock[0] = 60.0
advance(0)
shell(screen='off', by='other', lift={'seq': 2, 'used': True})
check(ev('in_accel_roc_either_en') == '0' and ev('in_accel_mag_referenced_rising_en') == '1',
      f'screen off in a pocket\'s pose: tilt alone ({said[-1]})')
# walking: tilt sees the leg swing, the pose stays a pocket's
scene[0] = lambda t: walking_pocket(t, base=-80)
clock[0] = 70.0
advance(0)
dm.event(['tilt'])
check(ev('in_accel_roc_either_en') == '0', f'a walk, judged no lift: still tilt alone ({said[-1]})')
# taken out of the pocket: tilt fires, lit
scene[0] = lambda t: g(ease(t - 70.0, -75, 40, 0, 0.7), ease(t - 70.0, 20, 0, 0, 0.7))
clock[0] = 80.2
advance(0)
dm.event(['tilt'])
check(said[-1].startswith('lift: lit (tilt)'), f'taken out of the pocket: {said[-1]}')
shell(screen='on', by='lift', lift={'seq': 3, 'used': True})
# put on the table from a pocket's pose: motion again
scene[0] = lambda t: g(-70, 20)
clock[0] = 100.0
advance(0)
shell(screen='off', by='other', lift={'seq': 3, 'used': True})
scene[0] = lambda t: g(1, 1)
clock[0] = 110.0
advance(0)
dm.event(['tilt'])
check(ev('in_accel_roc_either_en') == '1' and ev('in_accel_roc_either_value') == '1',
      f'then put down flat on a table: motion again at WAKE_THS ({said[-1]})')
d2 = m.Daemon(d, users=users, run=run_dir)
check(d2.policy.seq == 3, 'a restart keeps the lift count (no outcome counted twice)')

print('== the log lines carry nothing personal')
check(all(s.startswith(('lift: ', 'iio:')) for s in said), f'{len(said)} lines, all "lift: ..."')
for s in said[-10:]:
    print('      ' + s)

print('PASS' if not fails else f'{fails} FAILED')
raise SystemExit(1 if fails else 0)
