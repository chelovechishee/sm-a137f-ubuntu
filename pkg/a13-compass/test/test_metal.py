#!/usr/bin/python3
# SPDX-License-Identifier: GPL-2.0-or-later
# «Компас», the page «Металл»: the detector on the PC with synthetic fields
# (the Earth's, dipoles), the phone's real log (tumble-stuck.txt, skipped when
# absent) and a fake sysfs tree.
# Run: python3 -m unittest -v pkg/a13-compass/test/test_metal.py
import math
import os
import random
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.realpath(os.path.join(HERE, '..', '..', '..'))
# a worktree in .claude/worktrees/<name>: the main checkout's out/ holds the logs
MAIN = os.path.realpath(os.path.join(ROOT, '..', '..', '..'))
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(ROOT, 'image/overlay/usr/lib/a13-compass'))
import compasslib as C  # noqa: E402
import metallib as M  # noqa: E402

# 'ru' when a13-compass.mo was found (test_compass.Languages.test_russian)
LANG = C._translation.info().get('language', 'en')

LOGS = os.environ.get('A13_COMPASS_LOGS_METAL') or next(
    (p for p in (os.path.join(ROOT, 'out/agents/batch6/COMPASS/phone'),
                 os.path.join(MAIN, 'out/agents/batch6/COMPASS/phone')) if os.path.isdir(p)), '')
STUCK = os.path.join(LOGS, 'tumble-stuck.txt')

HARD = (22.0, -42.0, -240.0)
EXACT = C.Fit(HARD, C.IDENTITY, M.EARTH_F)
RATE = 14.0                 # readings a second, the magnetometer alone


def detector(fit=EXACT):
    return M.Detector(fit)


def run(det, path, rnd=None, noise=0.86, objects=(), t0=0.0, dirty=None, extra=None):
    """feed the detector a path: a function k (s) -> (pos, yaw, pitch,
    roll) or None (the end); the accelerometer twice a second as the page
    reads it. dirty(t0, t1) -> bool; extra(t) -> µT added to the raw field
    (the phone's own pulses). Returns the samples' (t, state) list."""
    rnd = rnd or random.Random(1)
    out = []
    i = 0
    t_acc = -1e9
    while True:
        k = i / RATE
        p = path(k)
        if p is None:
            return out
        pos, yaw, pitch, roll = p
        a, m = M.synth_metal(pos, yaw, pitch, roll, objects=objects, hard=HARD)
        t = t0 + k
        if extra:
            e = extra(t - 0.07, t)
            m = (m[0] + e, m[1] + e, m[2] + e)
        m = tuple(x + rnd.gauss(0, noise) for x in m)
        acc = None
        if t - t_acc >= M.ACCEL_EVERY - 1e-9:
            t_acc = t
            acc = a
        s = C.Sample(t, acc, m, True, t - 0.07)
        det.feed(s, dirty(t - 0.07, t) if dirty else False)
        out.append((t, det.zone, det.level))
        i += 1


def still(pos=(-40.0, 0.0, 3.0), secs=5.0, yaw=0.0, pitch=0.0, roll=0.0):
    return lambda k: (pos, yaw, pitch, roll) if k < secs else None


def screen_angle(pos, obj, yaw, pitch=0.0, roll=0.0):
    """where the object is, degrees clockwise from the screen's top"""
    r = C.rot_world_to_device(yaw, pitch, roll)
    d = C.mat_vec(r, C.sub(obj, pos))
    return math.degrees(math.atan2(d[0], d[1])) % 360


def approach(target, start=(-40.0, 0.0, 3.0), yaw=0.0, secs=3.0, hold=1.5, pitch=0.0,
             roll=0.0):
    """zeroed far away, slides to target in secs, holds"""
    def path(k):
        if k < 1.0:
            return start, yaw, pitch, roll
        k -= 1.0
        if k < secs:
            f = M._smooth(k / secs)
            return M._lerp(start, target, f), yaw, pitch, roll
        if k < secs + hold:
            return target, yaw, pitch, roll
        return None
    return path


class Maps(unittest.TestCase):
    def test_tick_rate(self):
        T = M.THRESHOLD
        self.assertEqual(M.tick_rate(0.0), 0.0)
        self.assertEqual(M.tick_rate(0.99 * T), 0.0)
        self.assertAlmostEqual(M.tick_rate(T), M.RATE_MIN)
        self.assertAlmostEqual(M.tick_rate(M.FULL), M.RATE_MAX)
        self.assertAlmostEqual(M.tick_rate(10 * M.FULL), M.RATE_MAX)
        rates = [M.tick_rate(T * 1.1 ** i) for i in range(60)]
        self.assertTrue(all(b >= a for a, b in zip(rates, rates[1:])))
        # each doubling the same step (logarithmic, as the ear hears)
        s1 = M.tick_rate(4 * T) - M.tick_rate(2 * T)
        s2 = M.tick_rate(8 * T) - M.tick_rate(4 * T)
        self.assertAlmostEqual(s1, s2)
        # a gentle start: under 2 a second just past the threshold
        self.assertLess(M.tick_rate(1.2 * T), 2.0)

    def test_words_and_number(self):
        self.assertEqual(M.number_text(1.9, 0), '0')
        self.assertEqual(M.number_text(3.14, 1), {'en': '3.1', 'ru': '3,1'}[LANG])
        self.assertEqual(M.number_text(42.4, 2), '42')
        self.assertEqual(M.WORDS, ('No metal', 'Metal nearby', 'Very close'))
        self.assertEqual(tuple(C._(w) for w in M.WORDS), {
            'en': ('No metal', 'Metal nearby', 'Very close'),
            'ru': ('Нет металла', 'Рядом металл', 'Очень близко')}[LANG])

    def test_visual_level(self):
        self.assertEqual(M.visual_level(0.5 * M.THRESHOLD), 0.0)
        self.assertGreater(M.visual_level(M.THRESHOLD), 0.0)
        self.assertEqual(M.visual_level(2 * M.FULL), 1.0)

    def test_rotation_between(self):
        a = C.unit((0.2, -0.3, 0.9))
        b = C.unit((-0.5, 0.4, 0.7))
        r = M.rotation_between(a, b)
        v = C.mat_vec(r, a)
        for x, y in zip(v, b):
            self.assertAlmostEqual(x, y, places=9)
        self.assertAlmostEqual(C.det3(r), 1.0, places=9)


class Baseline(unittest.TestCase):
    def test_zero_at_rest(self):
        """zeroed and left lying for a minute: the change stays near 0,
        never the threshold (no ticking at rest)"""
        det = detector()
        out = run(det, still(secs=60.0), rnd=random.Random(5))
        self.assertFalse(det.zeroing())
        late = [s for s in out if s[0] > 1.0]
        self.assertTrue(all(z == 0 for _, z, _ in late))
        lv = sorted(abs(x) for _, _, x in late)
        print('\n  at rest: |change| median %.2f, max %.2f µT (threshold %.1f)'
              % (lv[len(lv) // 2], lv[-1], M.THRESHOLD))
        self.assertLess(lv[-1], 0.6 * M.THRESHOLD)

    def test_zero_button(self):
        """«Ноль» near iron: the change counts from there"""
        det = detector()
        obj = [((0.0, 0.0, 0.0), M.induced(M.NAIL))]
        run(det, approach((-3.0, -3.0, 3.0)), objects=obj)
        self.assertGreater(det.zone, 0)
        t1 = det.t
        det.zero()
        run(det, still((-3.0, -3.0, 3.0), secs=3.0), objects=obj, t0=t1 + 0.1)
        self.assertEqual(det.zone, 0)
        self.assertLess(det.level, 0.5 * M.THRESHOLD)

    def test_threshold(self):
        """a change of 0.8 x the threshold: nothing; 1.5 x: «Рядом
        металл» within a second; gone again below the hysteresis"""
        for k, want in ((0.8, 0), (1.5, 1)):
            det = detector()
            b_dir = C.unit(M.earth_world())

            def extra_world(t, k=k):
                return C.scale(b_dir, k * M.THRESHOLD) if t > 2.0 else (0.0, 0.0, 0.0)
            rnd = random.Random(7)
            zones = []
            for i in range(int(6 * RATE)):
                t = i / RATE
                b = M.vadd(M.earth_world(), extra_world(t))
                r = C.rot_world_to_device(0.0, 0.0, 0.0)
                m = C.mat_vec(C.transpose(C.DEFAULT_MAG_MATRIX), C.mat_vec(r, b))
                m = tuple(x + h + rnd.gauss(0, 0.5) for x, h in zip(m, HARD))
                det.feed(C.Sample(t, None, m, True, t - 0.07))
                zones.append((t, det.zone))
            self.assertEqual(max(z for t, z in zones if t > 3.2), want, k)
            if want:
                self.assertTrue(any(z for t, z in zones if 2.0 < t < 3.0))

    def test_strong(self):
        det = detector()
        run(det, approach((0.0, -1.5, 2.0)), objects=[((0.0, 0.0, 0.0), M.induced(M.NAIL))])
        self.assertEqual(det.zone, 2)
        self.assertEqual(det.word(), {'en': 'Very close', 'ru': 'Очень близко'}[LANG])

    def test_baseline_follows_slow_drift(self):
        """the field drifting 2 µT over a minute (the room, the warmth): no
        ticks; the baseline follows"""
        det = detector()
        rnd = random.Random(3)
        zones = []
        for i in range(int(60 * RATE)):
            t = i / RATE
            m = C.mat_vec(C.transpose(C.DEFAULT_MAG_MATRIX), M.earth_world())
            m = tuple(x + h + rnd.gauss(0, 0.5) + 2.0 * t / 60 for x, h in zip(m, HARD))
            det.feed(C.Sample(t, None, m, True, t - 0.07))
            zones.append(det.zone)
        self.assertEqual(max(zones), 0)


class Signals(unittest.TestCase):
    def test_split_sees_what_the_scalar_misses(self):
        """noise-free, iron 2-6 cm aside and 2-5 cm below, eight ways round:
        the split change (vertical part and horizontal size) is never
        smaller than the scalar |b| change, larger on average, and where
        the scalar is nearly blind it is not; a turn about the vertical
        changes it by nothing"""
        e = M.earth_world()
        up = (0.0, 0.0, 1.0)
        z0, h0 = M.split(e, up)
        ratios, worst = [], (99.0, 0.0)
        for h in (2.0, 3.0, 5.0):
            for d in (2.0, 4.0, 6.0):
                for a in range(0, 360, 45):
                    p = (d * math.sin(math.radians(a)), d * math.cos(math.radians(a)), h)
                    b = M.vadd(e, M.dipole_field(M.induced(M.NAIL), p))
                    sc = abs(C.norm(b) - C.norm(e))
                    z, hh = M.split(b, up)
                    sp = math.hypot(z - z0, hh - h0)
                    self.assertGreaterEqual(sp, sc - 1e-9)
                    ratios.append(sp / sc)
                    worst = min(worst, (sc, sp))
        mean = sum(ratios) / len(ratios)
        print('\n  split / scalar: mean %.2f; where the scalar is weakest %.1f -> %.1f µT'
              % (mean, worst[0], worst[1]))
        self.assertGreater(mean, 1.2)
        self.assertGreater(worst[1], 4 * worst[0])
        for yaw in (0.3, 1.5, 3.0):
            r = C.rot_world_to_device(yaw, 0.0, 0.0)
            z, hh = M.split(C.mat_vec(r, e), C.mat_vec(r, up))
            self.assertAlmostEqual(z, z0, places=9)
            self.assertAlmostEqual(hh, h0, places=9)


class Rotation(unittest.TestCase):
    def turn(self, fit, secs=4.0, seed=4):
        """the phone turned round in place, every way, away from metal:
        (max |change of |b||, max |change of the vector b - B0 frozen at
        the start|)"""
        det = detector(fit)

        def path(k):
            if k > secs + 1:
                return None
            f = max(0.0, k - 1) / secs
            return ((-40.0, 0.0, 3.0), 2 * math.pi * f, math.radians(70 * math.sin(3 * f)),
                    math.radians(120 * math.sin(2 * f)))
        b0 = []
        worst = [0.0, 0.0]

        def watch(k):
            p = path(k)
            if p is not None and det.F0 is not None:
                worst[0] = max(worst[0], det.level)
                if not b0:
                    b0.append(det.bv)
                worst[1] = max(worst[1], C.norm(C.sub(det.bv, b0[0])))
            return p
        out = run(det, watch, rnd=random.Random(seed), noise=0.3)
        return worst, max(z for _, z, _ in out)

    def test_turning_in_place(self):
        """the calibrated |b| does not move when the phone turns: a full
        tumble in 4 s moves the change by under 0.5 µT; the vector b moves
        by twice the Earth's field (why |b| is the signal)"""
        (dmag, dvec), zone = self.turn(EXACT)
        print('\n  turned every way: |b| change max %.2f µT, vector change max %.1f µT'
              % (dmag, dvec))
        self.assertLess(dmag, 0.8)
        self.assertGreater(dvec, 60)
        self.assertEqual(zone, 0)

    def test_turning_with_calibration_error(self):
        """the hard iron known 1 µT off on each axis (a fair calibration):
        a slow full tumble in 8 s stays under the threshold"""
        fit = C.Fit(tuple(h + 1.0 for h in HARD), C.IDENTITY, M.EARTH_F)
        (dmag, _), zone = self.turn(fit, secs=8.0)
        print('\n  1 µT offset error, 8 s tumble: |b| change max %.2f µT' % dmag)
        self.assertLess(dmag, M.THRESHOLD)
        self.assertEqual(zone, 0)


def arrow_at(target, obj_m, yaw=0.0, seed=1, pitch=0.0, roll=0.0, noise=0.86):
    det = detector()
    run(det, approach(target, yaw=yaw, pitch=pitch, roll=roll), rnd=random.Random(seed),
        objects=[((0.0, 0.0, 0.0), obj_m)], noise=noise)
    return det


def arrow_errors(obj_m, positions, yaws=(0.0, 0.7, 2.3)):
    errs, hidden = [], 0
    for i, (x, y, h) in enumerate(positions):
        for yaw in yaws:
            det = arrow_at((x, y, h), obj_m, yaw=yaw, seed=i)
            if det.arrow_state != 'arrow':
                hidden += 1
                continue
            want = screen_angle((x, y, h), (0.0, 0.0, 0.0), yaw)
            errs.append(abs(C.wrap180(det.arrow - want)))
    errs.sort()
    return errs, hidden


RING = [(d * math.sin(math.radians(a)), d * math.cos(math.radians(a)), h)
        for h in (2.0, 3.0, 5.0) for d in (2.0, 3.5, 5.0) for a in range(0, 360, 45)]


class Arrow(unittest.TestCase):
    def test_object_direction_exact(self):
        """the dipole inversion, no noise: exact wherever the iron is
        behind the screen"""
        m_hat = C.unit(M.earth_world())
        for x, y, h in RING:
            pos = (x, y, h)
            db = M.dipole_field(C.scale(m_hat, 1000.0), pos)
            u = M.object_direction(db, m_hat)
            want = C.unit(C.scale(pos, -1))
            self.assertGreater(C.dot(u, want), 0.9999, pos)

    def test_iron_around_and_below(self):
        """iron 2-5 cm below the phone, 2-5 cm to the side, eight ways
        round, three headings, noise 0.86 µT: the arrow's angle error"""
        errs, hidden = arrow_errors(M.induced(M.NAIL), RING)
        med, p90 = errs[len(errs) // 2], errs[int(0.9 * len(errs))]
        print('\n  iron: %d arrows, %d hidden; error median %.1f°, p90 %.1f°, max %.1f°'
              % (len(errs), hidden, med, p90, errs[-1]))
        self.assertGreater(len(errs), 0.6 * (len(errs) + hidden))   # the rest: weak,
        # straight below or level with the phone
        self.assertLess(med, 6.0)
        self.assertLess(p90, 20.0)

    def test_elongated_nail(self):
        """a nail: its magnetisation pulled along its length (here east-
        west, flat on the table), so not quite along the Earth's field: the
        arrow is rougher, still the right way"""
        m = C.unit(M.earth_world())
        e = (1.0, 0.0, 0.0)
        m = M.vadd(m, C.scale(e, 1.5 * C.dot(m, e) + 0.6))      # tilted toward the nail
        errs, hidden = arrow_errors(C.scale(C.unit(m), M.NAIL), RING)
        med, p90 = errs[len(errs) // 2], errs[int(0.9 * len(errs))]
        print('\n  elongated: %d arrows, %d hidden; error median %.1f°, p90 %.1f°'
              % (len(errs), hidden, med, p90))
        self.assertLess(med, 25.0)
        self.assertLess(p90, 70.0)

    def test_plain_horizontal_part_is_worse(self):
        """the simpler idea (the horizontal part of dB points at the iron)
        against the inversion, noise-free, the same positions"""
        m_hat = C.unit(M.earth_world())
        e_plain, e_inv = [], []
        for x, y, h in RING:
            db = M.dipole_field(C.scale(m_hat, 1000.0), (x, y, h))
            want = math.degrees(math.atan2(-x, -y))
            e_plain.append(abs(C.wrap180(math.degrees(math.atan2(db[0], db[1])) - want)))
            u = M.object_direction(db, m_hat)
            e_inv.append(abs(C.wrap180(math.degrees(math.atan2(u[0], u[1])) - want)))
        e_plain.sort()
        e_inv.sort()
        print('\n  plain horizontal dB: median %.0f°, max %.0f°; inversion max %.1f°'
              % (e_plain[len(e_plain) // 2], e_plain[-1], e_inv[-1]))
        self.assertGreater(e_plain[len(e_plain) // 2], 5.0)
        self.assertLess(e_inv[-1], 0.01)

    def test_straight_below(self):
        det = arrow_at((0.0, 0.0, 4.0), M.induced(M.NAIL))
        self.assertEqual(det.arrow_state, 'below')

    def test_tilted_phone(self):
        """the phone tilted 20° (top raised) after zeroing: the baseline is
        turned with the tilt (the accelerometer), the arrow stays right"""
        target = (-3.0, -3.0, 3.0)
        det = arrow_at(target, M.induced(M.NAIL), pitch=math.radians(20))
        want = screen_angle(target, (0.0, 0.0, 0.0), 0.0, math.radians(20))
        self.assertEqual(det.arrow_state, 'arrow')
        self.assertLess(abs(C.wrap180(det.arrow - want)), 12.0)

    def test_tilt_after_freeze(self):
        """near the iron, then tilted 15°: without the tilt turned into the
        baseline the arrow would be lost or off; with it, right"""
        target = (-3.0, -3.0, 3.0)
        obj = [((0.0, 0.0, 0.0), M.induced(M.NAIL))]
        det = detector()
        run(det, approach(target), objects=obj)
        self.assertEqual(det.arrow_state, 'arrow')
        t1 = det.t
        run(det, lambda k: (target, 0.0, math.radians(15 * min(1.0, k)), 0.0) if k < 2.5
            else None, objects=obj, t0=t1 + 0.1)
        want = screen_angle(target, (0.0, 0.0, 0.0), 0.0, math.radians(15))
        self.assertEqual(det.arrow_state, 'arrow')
        self.assertLess(abs(C.wrap180(det.arrow - want)), 12.0)

    def test_turned_near_metal(self):
        """near the iron, turned about the vertical (no sensor here sees
        that near iron): 10° costs the arrow under 12°; 90° at a weak
        signal hides it (lost, the hint after a while); away from the iron
        and back it returns, right. (Measured: the arrow's error is a third
        to two thirds of such a turn; big turns at strong signals are not
        always caught: the help asks not to turn.)"""
        obj = [((0.0, 0.0, 0.0), M.induced(M.NAIL))]
        for target, turn, want_state in (((0.0, -5.0, 3.0), 10, 'arrow'),
                                         ((0.0, -6.0, 3.0), 90, 'lost')):
            det = detector()
            run(det, approach(target), objects=obj)
            t1 = det.t
            run(det, lambda k: (target, math.radians(turn) * min(1.0, k), 0.0, 0.0)
                if k < 2.5 else None, objects=obj, t0=t1 + 0.1)
            self.assertEqual(det.arrow_state, want_state, turn)
            if want_state == 'arrow':
                want = screen_angle(target, (0.0, 0.0, 0.0), math.radians(turn))
                self.assertLess(abs(C.wrap180(det.arrow - want)), 12.0)
                continue
            self.assertTrue(det.hint_lost(det.t, after=0.5))
            far = (-40.0, -40.0, 3.0)
            run(det, lambda k: (far, math.radians(turn), 0.0, 0.0) if k < 2 else None,
                objects=obj, t0=det.t + 0.1)
            self.assertEqual(det.zone, 0)
            back = approach(target, yaw=math.radians(turn), start=far)
            run(det, lambda k: back(k + 1.0), objects=obj, t0=det.t + 0.1)
            self.assertEqual(det.arrow_state, 'arrow')
            want = screen_angle(target, (0.0, 0.0, 0.0), math.radians(turn))
            self.assertLess(abs(C.wrap180(det.arrow - want)), 12.0)

    def test_magnet_can_mislead(self):
        """a permanent magnet's moment points its own way (here flat, to
        the east, 5x the nail's): the inversion assumes the Earth's
        direction, so the arrow can point well away from it. Documented,
        not fixed: no single magnetometer can tell (the help says the
        arrow shows iron)"""
        errs, hidden = arrow_errors((5 * M.NAIL, 0.0, 0.0), RING, yaws=(0.0,))
        print('\n  magnet: %d arrows, %d hidden; error median %.0f°, max %.0f°'
              % (len(errs), hidden, errs[len(errs) // 2] if errs else -1,
                 errs[-1] if errs else -1))
        self.assertTrue(hidden > 0.2 * len(RING) or (errs and errs[-1] > 90))


class Blanking(unittest.TestCase):
    def test_dirty_dropped_but_never_frozen(self):
        det = detector()
        run(det, still(secs=1.0))
        t = det.t
        m = C.mat_vec(C.transpose(C.DEFAULT_MAG_MATRIX), M.earth_world())
        m = tuple(x + h for x, h in zip(m, HARD))
        fed = [det.feed(C.Sample(t + 0.07 * (i + 1), None, m, True), True) for i in range(12)]
        # dropped, but one taken at least every MAX_GAP
        self.assertIn(False, fed)
        self.assertIn(True, fed)
        self.assertTrue(all(any(fed[i:i + 4]) for i in range(0, 9)))

    def test_own_ticks(self):
        """the phone's own tick disturbing the field by 10 µT an axis for
        80 ms (a pessimistic guess; the self-test measures it on the
        phone), the ticks scheduled from the detector's rate as the page
        does. Near the iron: blanked, the reading is what it would be
        without the ticks; not blanked, it is pushed off. The iron taken
        away: silent within a second either way (the smoothing and the
        hysteresis: the ticks come only above the threshold)"""
        def trial(blank, amp):
            det = detector()
            bl = M.Blanker()
            ticks = []
            nxt = [0.0]
            levels = []

            def extra(t0, t1):
                return amp if any(a < t1 and a + 0.08 > t0 for a in ticks) else 0.0

            def dirty(t0, t1):
                r = det.rate()
                if r > 0 and t1 >= nxt[0]:
                    ticks.append(t1)
                    bl.mark(t1, 0.08)
                    nxt[0] = t1 + 1.0 / r
                if 2.0 < t1 < 4.0:
                    levels.append(det.level)
                return blank and bl.dirty(t0, t1)
            obj = [((0.0, 0.0, 0.0), M.induced(M.NAIL))]

            def path(k):
                if k < 1:
                    return (-40.0, -40.0, 3.0), 0.0, 0.0, 0.0
                if k < 4:
                    return (0.0, -6.0, 3.0), 0.0, 0.0, 0.0      # ~8 µT: ticking
                return ((-40.0, -40.0, 3.0), 0.0, 0.0, 0.0) if k < 12 else None
            run(det, path, objects=obj, dirty=dirty, extra=extra)
            return (sum(levels) / len(levels), len([t for t in ticks if 1.5 < t < 4.0]),
                    len([t for t in ticks if t > 5.0]))
        clean = trial(False, 0.0)
        blanked = trial(True, 10.0)
        raw = trial(False, 10.0)
        print('\n  own ticks +10 µT: level near %.1f µT clean, %.1f blanked, %.1f not blanked;'
              ' ticks after the iron left: %d, %d, %d' % (clean[0], blanked[0], raw[0],
                                                          clean[2], blanked[2], raw[2]))
        self.assertGreater(blanked[1], 4)
        self.assertLess(abs(blanked[0] - clean[0]), 0.1 * clean[0])
        self.assertGreater(abs(raw[0] - clean[0]), 0.15 * clean[0])
        self.assertEqual(blanked[2], 0)


class PhoneLog(unittest.TestCase):
    @unittest.skipUnless(os.path.exists(STUCK), 'no tumble-stuck.txt')
    def test_noise_from_the_log(self):
        """one reading's |b| noise from the phone's log (consecutive
        differences, whatever the turn between them): the threshold is 3x
        it"""
        with open(STUCK) as f:
            rows = [[float(x) for x in ln.split()] for ln in f if len(ln.split()) == 6]
        mags = [tuple(x * 0.15 for x in r[3:]) for r in rows]
        fit = C.fit_ellipsoid(mags)
        fs = [C.norm(fit.apply(m)) for m in mags]
        ups = [C.unit(r[:3]) for r in rows]
        # pairs the phone turned under 2° between (the accelerometer): as
        # near rest as this log gets
        d = [fs[i + 1] - fs[i] for i in range(len(fs) - 1)
             if C.dot(ups[i], ups[i + 1]) > math.cos(math.radians(2))]
        sd = math.sqrt(sum(x * x for x in d) / len(d)) / math.sqrt(2)
        dall = [b - a for a, b in zip(fs, fs[1:])]
        sd_all = math.sqrt(sum(x * x for x in dall) / len(dall)) / math.sqrt(2)
        print('\n  tumble-stuck: %d pairs turned < 2°: |b| sd per reading %.2f µT -> 3 sd %.1f'
              ' µT (all %d pairs, the hand moving: %.2f)' % (len(d), sd, 3 * sd, len(dall), sd_all))
        self.assertLess(abs(sd - M.NOISE_SD), 0.05)
        self.assertLess(abs(3 * sd - M.THRESHOLD), 0.3)

    @unittest.skipUnless(os.path.exists(STUCK), 'no tumble-stuck.txt')
    def test_log_through_detector(self):
        """the whole log (a minute of tumbling by hand, no metal near)
        through the detector with its own calibration: how often it would
        tick. Tumbling is far rougher than searching; logged, loosely
        bounded"""
        with open(STUCK) as f:
            rows = [[float(x) for x in ln.split()] for ln in f if len(ln.split()) == 6]
        mags = [tuple(x * 0.15 for x in r[3:]) for r in rows]
        det = M.Detector(C.fit_sphere(mags))
        zones = []
        for i, mm in enumerate(mags):
            det.feed(C.Sample(i / 15.0, None, mm, True))
            zones.append(det.zone)
        frac = sum(1 for z in zones if z) / len(zones)
        print('\n  tumble-stuck through the detector: metal seen %.0f %% of the time' %
              (100 * frac))
        self.assertLess(frac, 0.5)


class Sources(unittest.TestCase):
    def test_mock_near_points_right(self):
        """A13_METAL_MOCK=near: 3 cm south-west of the iron and 3 cm above
        it, heading north: the arrow up and right (45°)"""
        src = M.MetalMockSource('near')
        det = detector()
        rnd = random.Random(1)
        for i in range(int(5 * RATE)):
            pos, yaw = src.pose(i / RATE)
            a, m = M.synth_metal(pos, yaw, objects=[((0.0, 0.0, 0.0), M.induced(M.NAIL))])
            m = tuple(x + rnd.gauss(0, 0.85) for x in m)
            det.feed(C.Sample(i / RATE, a if i % 4 == 0 else None, m))
        self.assertEqual(det.arrow_state, 'arrow')
        self.assertLess(abs(C.wrap180(det.arrow - 45)), 15)

    def test_mock_scene(self):
        """A13_METAL_MOCK=1, the 30 s loop: quiet far away; from the
        south-west the arrow up-right, from the south up; over the iron
        «Очень близко»; once it is left behind, quiet again within a
        second and through the turn in place far from it (the baselines
        only creep while metal is seen, so a strong signal does not leave
        them off)"""
        src = M.MetalMockSource('1')
        det = detector()
        rnd = random.Random(3)
        log = []
        for i in range(int(30 * RATE)):
            k = i / RATE
            pos, yaw = src.pose(k)
            a, m = M.synth_metal(pos, yaw, objects=[((0.0, 0.0, 0.0), M.induced(M.NAIL))])
            m = tuple(x + rnd.gauss(0, 0.85) for x in m)
            det.feed(C.Sample(k, a if i % 4 == 0 else None, m))
            log.append((k, det.zone, det.arrow_state, det.arrow))
        self.assertTrue(all(z == 0 for k, z, _, _ in log if k < 4.5))
        hover = [a for k, z, st, a in log if 9 < k < 12 and st == 'arrow']
        self.assertGreater(len(hover), 20)
        self.assertTrue(all(abs(C.wrap180(a - 45)) < 15 for a in hover))
        south = [a for k, z, st, a in log if 14.3 < k < 15 and st == 'arrow']
        self.assertTrue(south and all(abs(C.wrap180(a)) < 15 for a in south))
        self.assertEqual(max(z for k, z, _, _ in log if 15.5 < k < 17), 2)
        self.assertTrue(all(z == 0 for k, z, _, _ in log if k > 19.5))

    def test_iio_mag_only(self):
        """the page's way of reading: the magnetometer alone, each sample at
        once with when its read began, the accelerometer only every
        accel_every"""
        d = tempfile.mkdtemp()
        acc = os.path.join(d, 'iio:device1')
        mag = os.path.join(d, 'iio:device4')
        for p, name in ((acc, 'lis2ds12'), (mag, '7-000c')):
            os.makedirs(p)
            with open(os.path.join(p, 'name'), 'w') as f:
                f.write(name + '\n')
        vals = {'in_accel_x_raw': '-36', 'in_accel_y_raw': '20', 'in_accel_z_raw': '16420',
                'in_accel_scale': '0.000598', 'in_magn_x_raw': '101', 'in_magn_y_raw': '-404',
                'in_magn_z_raw': '-1911', 'in_magn_x_scale': '0.001500',
                'in_magn_y_scale': '0.001500', 'in_magn_z_scale': '0.001500'}
        for k, v in vals.items():
            with open(os.path.join(acc if 'accel' in k else mag, k), 'w') as f:
                f.write(v + '\n')
        src = C.IIOSource(d)
        src.mag_only, src.rate, src.accel_every = True, 40.0, 0.2
        got = []
        ev = threading.Event()

        def cb(s):
            got.append(s)
            if len(got) >= 20:
                ev.set()
        src.start(cb)
        ev.wait(3)
        src.stop()
        self.assertGreaterEqual(len(got), 20)
        self.assertAlmostEqual(got[0].mag[0], 101 * 0.15, places=6)
        self.assertIsNotNone(got[0].accel)
        with_acc = sum(1 for s in got if s.accel is not None)
        self.assertLess(with_acc, len(got) / 3)
        self.assertTrue(all(s.t0 is not None and s.t0 <= s.t for s in got))


class Cost(unittest.TestCase):
    def test_feed_cost(self):
        det = detector()
        run(det, still(secs=1.0))
        rnd = random.Random(2)
        m = C.mat_vec(C.transpose(C.DEFAULT_MAG_MATRIX), M.earth_world())
        t = det.t
        t0 = time.perf_counter()
        for i in range(1000):
            mm = tuple(x + h + rnd.gauss(0, 3.0) for x, h in zip(m, HARD))
            det.feed(C.Sample(t + 0.07 * (i + 1), None, mm))
        dt = (time.perf_counter() - t0) / 1000
        print('\n  feed: %.0f µs a reading (PC)' % (dt * 1e6))
        self.assertLess(dt, 0.001)


def load_app():
    """compass-app.py as a module (GTK imported, no window), or None"""
    import importlib.machinery
    try:
        return importlib.machinery.SourceFileLoader(
            'compass_app', os.path.join(ROOT, 'image/overlay/usr/lib/a13-compass/compass-app.py')
        ).load_module()
    except (ImportError, ValueError):
        return None


class Light(unittest.TestCase):
    """the page's cheap drawing and sound (12-09: the page took ~50 % of a
    core on the phone): the ticks' chunks, the ripples, the orb's colour
    matrix"""

    def test_chunks(self):
        import metalsound as Snd
        t = Snd.Ticker()
        t.ok = False                    # no stream: chunk() alone
        t.rate, t.pitch = 0.0, 3
        self.assertEqual(t.chunk(), bytes(2 * Snd.CHUNK))        # silence
        t.rate = 8.0
        chunks = [t.chunk(0.0) for _ in range(int(10 * Snd.RATE / Snd.CHUNK))]   # 10 s
        self.assertTrue(all(len(c) == 2 * Snd.CHUNK for c in chunks))
        self.assertTrue(70 <= t.count <= 90, t.count)            # 8 a second, ±8 %
        # every tick whole, the same bytes as the pre-made wave, then silence
        stream = b''.join(chunks)
        wave = t.waves[3]
        at = stream.find(wave)
        self.assertGreaterEqual(at, 0)
        self.assertEqual(stream.count(wave[:64]), t.count)

    def test_chunk_cost(self):
        import metalsound as Snd
        t = Snd.Ticker()
        t.ok = False
        t.rate = 12.0
        a = time.perf_counter()
        for _ in range(500):
            t.chunk(0.0)
        dt = (time.perf_counter() - a) / 500
        self.assertLess(dt, 0.0002)    # no per-sample Python work (~10 µs on the PC)

    @unittest.skipIf(load_app() is None, 'no GTK')
    def test_ripples(self):
        A = load_app()
        # a ring for each part of the way out, its radius and width about
        # right once scaled to the ripple (the orb's size: 0.24-0.44 R)
        for r0, tol in ((0.34, 0.16), (0.24, 0.45), (0.44, 0.45)):   # extremes: at birth
            for i in range(41):
                f = i / 40
                rr = A.ripple_radius(f, r0)
                j = A.ripple_bucket(f)
                k = rr / A.ripple_radius(A.RIPPLE_F[j])
                want = A.ripple_width(f)
                got = A.ripple_width(A.RIPPLE_F[j]) * k
                self.assertLess(abs(got - want) / want, tol, (r0, f, got, want))
        # at most RIPPLE_RATE a second, however fast the ticks
        v = A.MetalView()
        for i in range(100):                       # 12 ticks a second for 8 s
            v.ripple()
            v.step(1 / 12, 12.0, True)
        self.assertLessEqual(len(v.ripples), math.ceil(A.RIPPLE_S * A.RIPPLE_RATE))
        self.assertGreaterEqual(len(v.ripples), 2)
        # faint ones go; a lone ripple is gone before its full life
        v = A.MetalView()
        v.ripple()
        n = 0
        while v.ripples:
            v.step(1 / 30)
            n += 1
        self.assertLess(n / 30, A.RIPPLE_S)

    @unittest.skipIf(load_app() is None, 'no GTK')
    def test_orb_matrix(self):
        A = load_app()
        col = A.rgba('#e5a50a')
        rows, off = A.orb_rows(col)
        c = (col.red, col.green, col.blue)
        for (wh, bk), want in (((0.0, 0.0), c), ((0.45, 0.0), tuple(x + 0.45 * (1 - x) for x in c)),
                               ((0.0, 0.12), tuple(0.88 * x for x in c))):
            got = A.apply_rows(rows, off, (wh, bk, 0.0, 1.0))
            for g, w in zip(got[:3], want):
                self.assertAlmostEqual(g, w, places=6)
            self.assertAlmostEqual(got[3], 1.0)


if __name__ == '__main__':
    unittest.main()
