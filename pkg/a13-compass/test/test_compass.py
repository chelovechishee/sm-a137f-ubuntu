#!/usr/bin/python3
# SPDX-License-Identifier: GPL-2.0-or-later
# «Компас»'s logic on the PC: synthetic poses, the phone's real logs
# (out/agents/batch6/SENS2: tumble-1.txt, mag-turn.txt; skipped when absent)
# and a fake sysfs tree. Run: python3 -m unittest -v pkg/a13-compass/test/test_compass.py
# The tests pass in English (no a13-compass.mo found: the default on the PC)
# and in Russian; Languages.test_russian runs both files again with
# LANGUAGE=ru and image/locale/ru/a13-compass.po compiled into a temporary
# A13_LOCALEDIR.
import ast
import math
import os
import random
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.realpath(os.path.join(HERE, '..', '..', '..'))
# a worktree in .claude/worktrees/<name>: the main checkout's out/ holds the logs
MAIN = os.path.realpath(os.path.join(ROOT, '..', '..', '..'))
sys.dont_write_bytecode = True     # no __pycache__ in the overlay
sys.path.insert(0, os.path.join(ROOT, 'image/overlay/usr/lib/a13-compass'))
import compasslib as C  # noqa: E402

# the logs live in the main checkout's out/ (not in git)
LOGS = os.environ.get('A13_COMPASS_LOGS') or next(
    (p for p in (os.path.join(ROOT, 'out/agents/batch6/SENS2'),
                 os.path.join(MAIN, 'out/agents/batch6/SENS2')) if os.path.isdir(p)), '')
TUMBLE = os.path.join(LOGS, 'tumble-1.txt')
PO = os.path.join(ROOT, 'image/locale/ru/a13-compass.po')
APP_DIR = os.path.join(ROOT, 'image/overlay/usr/lib/a13-compass')
# the language the strings come in: 'ru' when a13-compass.mo was found for it
LANG = C._translation.info().get('language', 'en')
TURN = os.path.join(LOGS, 'mag-turn.txt')

SOFT = ((1.06, 0.03, 0.0), (0.03, 0.95, 0.02), (0.0, 0.02, 1.0))


def tumble(n=480, rate=12.0, seed=3, soft=C.IDENTITY, hard=(22.0, -42.0, -240.0), noise=0.3,
           mag_m=C.DEFAULT_MAG_MATRIX, accel_m=C.DEFAULT_ACCEL_MATRIX):
    """a figure 8 by hand: turning, tilting, over and back"""
    rnd = random.Random(seed)
    out = []
    for i in range(n):
        k = i / rate
        a, m = C.synth_reading(math.radians(37 * k), math.radians(80 * math.sin(k / 2.9)),
                               math.radians(120 * math.sin(k / 4.3)), soft=soft, hard=hard,
                               mag_m=mag_m, accel_m=accel_m)
        out.append(C.Sample(k, tuple(x + rnd.gauss(0, 0.05) for x in a),
                            tuple(x + rnd.gauss(0, noise) for x in m)))
    return out


class MemStore(C.CalibrationStore):
    def __init__(self):
        self.d = tempfile.mkdtemp()
        super().__init__(os.path.join(self.d, 'calibration.ini'))


def engine(src=None):
    src = src or C.MockSource()
    d = tempfile.mkdtemp()
    return C.Engine(src, C.Settings(os.path.join(d, 'settings.ini')), MemStore())


def calibrate(eng, samples):
    eng.start_calibration()
    for s in samples:
        eng.feed(s)
        eng.calibrator.update(s.t)
    return eng.finish_calibration()


class Geometry(unittest.TestCase):
    def test_heading_any_tilt(self):
        """flat with any roll: the top's heading; pitched (top raised) up to
        upright and beyond: the same (top and back agree). Pitched and rolled
        together the top and the back point apart; not tested."""
        fit = C.Fit((0, 0, 0))
        poses = [(0, r) for r in (0, 25, -40, 70)] + [(p, 0) for p in (20, 45, 70, 89, 110)]
        for pitch, roll in poses:
            for yaw in range(0, 360, 15):
                a, m = C.synth_reading(math.radians(yaw), math.radians(pitch),
                                       math.radians(roll), hard=(0, 0, 0))
                up = C.unit(C.mat_vec(C.DEFAULT_ACCEL_MATRIX, a))
                h = C.heading(up, C.mat_vec(C.DEFAULT_MAG_MATRIX, fit.apply(m)))
                self.assertAlmostEqual(C.wrap180(h - yaw), 0, delta=0.5,
                                       msg='yaw %d pitch %d roll %d -> %.1f'
                                       % (yaw, pitch, roll, h))

    def test_face_down(self):
        """lying on its face the top still gives the heading"""
        for yaw in range(0, 360, 30):
            a, m = C.synth_reading(math.radians(yaw), 0, math.radians(180), hard=(0, 0, 0))
            h = C.heading(C.unit(C.mat_vec(C.DEFAULT_ACCEL_MATRIX, a)),
                          C.mat_vec(C.DEFAULT_MAG_MATRIX, m))
            self.assertAlmostEqual(C.wrap180(h - yaw), 0, delta=0.5)

    def test_turn_right_increases(self):
        """turning clockwise (seen from above) raises the heading: east is
        to the right of north (the check of a mirrored frame)"""
        hs = []
        for yaw in (0, 10, 20):
            a, m = C.synth_reading(math.radians(yaw), 0, 0, hard=(0, 0, 0))
            hs.append(C.heading(C.unit(C.mat_vec(C.DEFAULT_ACCEL_MATRIX, a)),
                                C.mat_vec(C.DEFAULT_MAG_MATRIX, m)))
        self.assertLess(hs[0], hs[1])
        self.assertLess(hs[1], hs[2])

    def test_matrices_proper(self):
        self.assertEqual(round(C.det3(C.DEFAULT_MAG_MATRIX)), 1)
        # the accelerometer reads as a mirror image (the poses): det -1
        self.assertEqual(round(C.det3(C.DEFAULT_ACCEL_MATRIX)), -1)

    def test_directions(self):
        n, ne, sw = {'en': ('N', 'NE', 'SW'), 'ru': ('С', 'СВ', 'ЮЗ')}[LANG]
        self.assertEqual(C.direction(0)[0], n)
        self.assertEqual(C.direction(22.4)[0], n)
        self.assertEqual(C.direction(22.6)[0], ne)
        self.assertEqual(C.direction(247)[0], sw)
        self.assertEqual(C.direction(359)[0], n)
        self.assertEqual(C.direction(315)[1], {'en': 'northwest', 'ru': 'северо-запад'}[LANG])
        self.assertEqual(C.direction(90), {'en': ('E', 'east'), 'ru': ('В', 'восток')}[LANG])


class Fits(unittest.TestCase):
    def test_sphere(self):
        pts = [s.mag for s in tumble()]
        f = C.fit_sphere(pts)
        for a, b in zip(f.c, (22, -42, -240)):
            self.assertAlmostEqual(a, b, delta=0.3)
        self.assertAlmostEqual(f.f, 50, delta=0.5)
        self.assertLess(f.rms, 0.01)

    def test_ellipsoid(self):
        pts = [s.mag for s in tumble(soft=SOFT)]
        sp, el = C.fit_sphere(pts), C.fit_ellipsoid(pts)
        self.assertLess(el.rms, 0.5 * sp.rms)
        for a, b in zip(el.c, (22, -42, -240)):
            self.assertAlmostEqual(a, b, delta=0.5)
        # W undoes the distortion up to a rotation: W SOFT is orthogonal * k
        m = C.mat_mul(el.w, SOFT)
        mtm = C.mat_mul(C.transpose(m), m)
        k = mtm[0][0]
        for i in range(3):
            for j in range(3):
                self.assertAlmostEqual(mtm[i][j] / k, 1.0 if i == j else 0.0, delta=0.02)

    def test_outliers(self):
        """readings taken while moving (one axis from another moment) are
        dropped"""
        ss = tumble()
        pts = [s.mag for s in ss]
        rnd = random.Random(5)
        for i in rnd.sample(range(len(pts)), 25):
            p = list(pts[i])
            p[rnd.randrange(3)] += rnd.choice((-1, 1)) * rnd.uniform(15, 30)
            pts[i] = tuple(p)
        f = C.fit_sphere(pts)
        for a, b in zip(f.c, (22, -42, -240)):
            self.assertAlmostEqual(a, b, delta=1.0)


class Axes(unittest.TestCase):
    def pairs(self, mag_m=C.DEFAULT_MAG_MATRIX, accel_m=C.DEFAULT_ACCEL_MATRIX, flat=False):
        ss = tumble(mag_m=mag_m, accel_m=accel_m)
        if flat:
            ss = [C.Sample(i / 12, *C.synth_reading(math.radians(5 * i), 0, 0, mag_m=mag_m))
                  for i in range(200)]
        fit = C.fit_sphere([s.mag for s in ss])
        pairs = [(C.unit(C.mat_vec(C.DEFAULT_ACCEL_MATRIX, s.accel)), s.mag) for s in ss]
        return fit, pairs

    def test_finds_default(self):
        r, ok, info = C.find_axes(*self.pairs())
        self.assertTrue(ok, info)
        self.assertEqual(r, C.DEFAULT_MAG_MATRIX)

    def test_finds_other(self):
        other = ((0, -1, 0), (1, 0, 0), (0, 0, 1))      # turned the other way
        r, ok, info = C.find_axes(*self.pairs(mag_m=other))
        self.assertTrue(ok, info)
        self.assertEqual(r, other)

    def test_flat_turn_not_sure(self):
        fit, _ = self.pairs()
        r, ok, info = C.find_axes(fit, self.pairs(flat=True)[1])
        self.assertFalse(ok, info)

    def test_mirrored_accel_flagged(self):
        # the phone's accelerometer really read with x the other way round
        mirrored = ((0, 1, 0), (-1, 0, 0), (0, 0, 1))
        r, ok, info = C.find_axes(*self.pairs(accel_m=mirrored))
        self.assertFalse(ok)
        self.assertIn('mirrored', info)


class Calibration(unittest.TestCase):
    def test_figure8_unguided(self):
        """the background calibrator (no poses asked): a figure 8 by hand"""
        cal = C.Calibrator(guided=False)
        t_done = None
        for s in tumble(soft=SOFT):
            cal.add(s.mag, C.unit(C.mat_vec(C.DEFAULT_ACCEL_MATRIX, s.accel)), True, s.t)
            cal.update(s.t)
            if cal.done() and t_done is None:
                t_done = s.t
        self.assertIsNotNone(t_done)
        self.assertLess(t_done, 30)
        self.assertEqual(cal.result().kind, 'ellipsoid')

    def test_flat_turn_never_completes(self):
        cal = C.Calibrator()
        for i in range(400):
            a, m = C.synth_reading(math.radians(3 * i), 0, 0)
            cal.add(m, (0, 0, 1))
            cal.update(i / 12)
        self.assertLess(cal.best, 0.5)

    def test_engine_end_to_end(self):
        eng = engine()
        note = calibrate(eng, tumble(soft=SOFT))
        self.assertIsNotNone(note)
        self.assertIn('(taken)', note)
        self.assertAlmostEqual(eng.cal['dip'], 70, delta=1.5)
        # stored and loaded again
        again = eng.store.load(eng.src.device_id)
        self.assertAlmostEqual(again['fit'].f, eng.cal['fit'].f, delta=0.01)
        # then lying flat, turned to 130°: the heading
        for i in range(30):
            a, m = C.synth_reading(math.radians(130), 0, 0, soft=SOFT)
            eng.feed(C.Sample(100 + i / 12, a, m))
        self.assertAlmostEqual(C.wrap180(eng.heading - 130), 0, delta=1.5)
        self.assertEqual(eng.accuracy.level, 3)

    def test_wrong_axes_found_and_fixed(self):
        """the phone's magnetometer turned otherwise than the default: the
        calibration finds it and the heading comes out right"""
        other = ((0, -1, 0), (1, 0, 0), (0, 0, 1))
        eng = engine()
        note = calibrate(eng, tumble(mag_m=other))
        self.assertIn('(taken)', note)
        self.assertEqual(eng.mag_matrix(), other)
        for i in range(30):
            a, m = C.synth_reading(math.radians(250), math.radians(30), 0, mag_m=other)
            eng.feed(C.Sample(100 + i / 12, a, m))
        self.assertAlmostEqual(C.wrap180(eng.heading - 250), 0, delta=1.5)

    def test_magnet_nearby(self):
        eng = engine()
        calibrate(eng, tumble())
        t = 100.0
        for i in range(36):
            a, m = C.synth_reading(0, 0, 0)
            eng.feed(C.Sample(t, a, m))
            t += 1 / 12
        self.assertEqual(eng.accuracy.level, 3)
        for i in range(120):      # 10 s with 10 µT more across north: fair
            a, m = C.synth_reading(0, 0, 0)
            eng.feed(C.Sample(t, a, (m[0], m[1] + 10, m[2])))
            t += 1 / 12
        self.assertEqual(eng.accuracy.level, 2)
        self.assertIsNone(eng.accuracy.poor_since)
        for i in range(120):      # 10 s with 40 µT more along it: poor
            a, m = C.synth_reading(0, 0, 0)
            eng.feed(C.Sample(t, a, (m[0] + 40, m[1], m[2])))
            t += 1 / 12
        self.assertEqual(eng.accuracy.level, 1)
        self.assertIsNotNone(eng.accuracy.poor_since)

    def test_true_north(self):
        """no declination known: the heading stays magnetic; the person's
        own, or the one found from the location, turns it"""
        eng = engine()
        calibrate(eng, tumble())
        eng.settings.true_north = True
        self.assertIsNone(eng.settings.declination)
        t = 100.0
        for want, key, value in ((100, None, None), (93.5, 'auto_declination', '-6.5'),
                                 (107.5, 'declination', '7.5')):
            if key:
                eng.settings.set('compass', key, value)
            for i in range(30):
                a, m = C.synth_reading(math.radians(100), 0, 0)
                eng.feed(C.Sample(t, a, m))
                t += 1 / 12
            self.assertAlmostEqual(C.wrap180(eng.heading - want), 0, delta=1.5)

    def test_refine_after_change(self):
        """the hard iron moved (a magnetic case): with the compass in use and
        turned about, the background readings replace the calibration"""
        eng = engine()
        calibrate(eng, tumble())
        moved = (30.0, -30.0, -250.0)
        refined = False
        for s in tumble(hard=moved, seed=9):
            eng.feed(C.Sample(s.t + 200, s.accel, s.mag))
            if eng.maybe_refine(s.t + 200):
                refined = True
                break
        self.assertTrue(refined)
        for a, b in zip(eng.cal['fit'].c, moved):
            self.assertAlmostEqual(a, b, delta=1.0)


def follow(rate=6.0, seed=1, move=1.5, turns=(), soft=C.IDENTITY, limit=90.0,
           obey=False, extra=None, cal=None, then=None):
    """a person in front of the guide: the six poses in its order (each
    held 1.5 s, `move` s between them), then (obey) whatever the hint
    asks: the tumble it names, slowly (10 s round), until it asks for
    something else; or (then) the pose then(t) gives. The samples as
    IIOSource gives them: ~6 a second, 'still' when the accelerometer
    before and after agree within 12 % of g.
    Returns (calibrator, the hints in order with their times, the time)."""
    rnd = random.Random(seed)
    cal = cal or C.Calibrator()
    hints = []
    t = 0.0
    base = 6 * (1.5 + move)
    yaw = math.radians(225)
    doing = None         # (t0, the tumble asked)
    prev = None
    while t < limit:
        key = cal.hint()[0]
        if t >= base and obey and key.startswith('turn-'):
            if doing is None or doing[1] != key[5:]:
                doing = (t, key[5:])
        if doing:
            pose = C.motion_pose(doing[1], (t - doing[0]) / 10.0, yaw)
        elif t >= base and then:
            pose = then(t - base)
        else:
            pose = C.guided_pose(t, move=move, turns=turns)
        a, m = C.synth_reading(*pose, soft=soft)
        if extra:
            m = extra(pose, m)
        still = prev is None or C.norm(C.sub(a, prev)) < 0.12 * 9.8
        prev = a
        m = tuple(x + rnd.gauss(0, 0.3) for x in m)
        cal.add(m, C.unit(C.mat_vec(C.DEFAULT_ACCEL_MATRIX, a)), still, t)
        cal.update(t)
        h = cal.hint()[0]
        if not hints or hints[-1][1] != h:
            hints.append((round(t, 1), h))
        if cal.done():
            break
        t += 1 / rate
    return cal, hints, t


def up_of(pitch, roll, spin=0.0):
    a, m = C.synth_reading(0.4, math.radians(pitch), math.radians(roll), math.radians(spin))
    return C.unit(C.mat_vec(C.DEFAULT_ACCEL_MATRIX, a)), m


class Guide(unittest.TestCase):
    """one test per thing the line under the ring can say"""

    def test_pose_of(self):
        for i, (pitch, roll) in enumerate(C.POSE_ANGLES):
            self.assertEqual(C.pose_of(up_of(pitch, roll)[0]), i)
        self.assertIsNone(C.pose_of(up_of(45, 0)[0]))

    def test_spin_is_a_wheel(self):
        """the synthetic phone: standing, a spin keeps the screen to the
        person (z level) and turns it in its plane"""
        r0 = C.rot_world_to_device(0.3, math.pi / 2, 0.0)
        r1 = C.rot_world_to_device(0.3, math.pi / 2, 0.0, math.pi / 2)
        for a, b in zip(r0[2], r1[2]):
            self.assertAlmostEqual(a, b)
        self.assertAlmostEqual(r1[0][2], 1.0)      # a quarter turn: the right side up
        self.assertEqual(C.pose_of(up_of(90, 0, 90)[0]), 5)

    def test_pose_asked_first(self):
        """between poses at the start: the first pose (screen up) is asked
        for, in words, and its dot"""
        cal = C.Calibrator()
        up, m = up_of(45, 0)
        cal.add(m, up, True, 0.0)
        self.assertEqual(cal.hint(), ('pose-up', C._(C.POSES[0][3])))

    def test_hold_in_the_pose_asked(self):
        """in the pose asked for: «Держите так…» at once, moving or not;
        held still 0.6 s it counts (new_held for the tick), and the next
        pose is asked"""
        cal = C.Calibrator()
        up, m = up_of(0, 0)
        cal.add(m, up, False, 0.0)
        self.assertEqual(cal.hint(), ('hold', C._(C.HINT_HOLD)))
        for k in range(1, 6):
            cal.add(m, up, True, k * 0.17)
        self.assertTrue(cal.held[0])
        self.assertEqual(cal.new_held, 0)
        self.assertEqual(cal.hint()[0], 'pose-down')

    def test_no_hold_passing_through(self):
        """screen down asked; the phone rolls over its side (left side up, a
        pose not yet held) on the way: the line keeps asking for screen
        down. Left resting on its side a moment, it says «Держите так…»
        (that pose will count too)."""
        cal = C.Calibrator()
        cal.held[0] = True
        up, m = up_of(0, 90)
        cal.add(m, up, False, 1.0)
        self.assertEqual(cal.hint()[0], 'pose-down')
        cal.add(m, up, True, 1.17)      # one still sample: still on the way
        self.assertEqual(cal.hint()[0], 'pose-down')
        cal.add(m, up, True, 1.34)
        cal.add(m, up, True, 1.51)
        self.assertEqual(cal.hint(), ('hold', C._(C.HINT_HOLD)))

    def test_six_poses_complete(self):
        """following the guide: done in well under half a minute, the
        poses asked in order, enough still pairs from all six poses for the
        axes check, which is sure"""
        cal, hints, t = follow(soft=SOFT)
        print('\n  guided: done after %.1f s; hints %s' % (t, ' '.join(h for _, h in hints)))
        self.assertTrue(cal.done())
        self.assertLess(t, 25)
        asked = [h for _, h in hints if h.startswith('pose-')]
        self.assertEqual(asked, ['pose-down', 'pose-top', 'pose-bottom', 'pose-left',
                                 'pose-right'])
        self.assertTrue(all(cal.held))
        poses = set(C.pose_of(u) for u, m in cal.pairs) - {None}
        self.assertEqual(poses, set(range(6)))
        fit = cal.result()
        r, ok, info = C.find_axes(fit, cal.pairs)
        self.assertTrue(ok, info)
        self.assertEqual(r, C.DEFAULT_MAG_MATRIX)

    def test_hint_steady_between_poses(self):
        """moving from one pose to the next the line keeps asking for the
        same pose: each request shows once, with only «Держите так…» in
        between, never another request"""
        for move in (0.6, 1.5, 3.0):
            cal, hints, t = follow(move=move)
            keys = [h for _, h in hints]
            for k in set(keys):
                if k.startswith('pose-'):
                    self.assertEqual(keys.count(k), 1, (move, keys))

    def test_poses_done_coverage_short(self):
        """all six poses held, but jumped between (no readings on the way):
        the field has seen too few directions. The line asks for a slow
        tumble (one of the three, in words), and doing what it asks
        finishes the calibration."""
        cal, hints, t = follow(move=0.15, limit=11.0)
        self.assertTrue(all(cal.held))
        self.assertFalse(cal.done())
        self.assertLess(cal.coverage_part(), 1.0)
        key, text = cal.hint()
        self.assertTrue(key.startswith('turn-'), key)
        self.assertIn(text, [C._(m[2]) for m in C.MOTIONS])
        self.assertIn({'en': 'slowly', 'ru': 'медленно'}[LANG], text.lower())
        cal, hints, t = follow(move=0.15, obey=True)
        print('\n  poses, then tumbles: done after %.1f s; %s' % (
            t, ' '.join(h for _, h in hints)))
        self.assertTrue(cal.done())
        self.assertLess(t, 45)

    def test_turn_lying_flat_is_not_enough(self):
        """why the tumbles: with the field dipping 70°, turning round
        lying screen up (the old hint) adds no directions that count"""
        def flat(k):
            return math.radians(225 + 36 * k), 0.0, 0.0, 0.0
        cal, hints, t = follow(move=0.15, then=flat, limit=40.0)
        self.assertFalse(cal.done())
        self.assertLess(cal.coverage_part(), 1.0)

    def test_each_tumble_finishes(self):
        """whichever tumble the person does (the first asked or not), the
        line moves on to the others and the calibration finishes"""
        for first in ('roll', 'pitch', 'wheel'):
            cal, hints, t = follow(move=0.15, limit=11.0)
            cal._motion = None
            done = False
            t0 = t
            seq = [first] + [m for m, *_ in C.MOTIONS if m != first]
            for key in seq:
                for i in range(60):
                    t += 1 / 6
                    a, m = C.synth_reading(*C.motion_pose(key, (t - t0) / 10.0, 1.1))
                    cal.add(m, C.unit(C.mat_vec(C.DEFAULT_ACCEL_MATRIX, a)), False, t)
                    cal.update(t)
                    if cal.done():
                        done = True
                        break
                if done:
                    break
            self.assertTrue(done, first)

    def test_tumble_asked_is_least_seen(self):
        """the tumble asked for is the one whose circle the field has seen
        least of; it stays asked while it gains; one asked 15 s with
        nothing new gives way to another"""
        cal = C.Calibrator()
        cal.held = [True] * 6
        roll, pitch, wheel = cal.rings
        self.assertEqual([len(r) for r in cal.rings], [8, 8, 8])
        # rolled round: its circle (8 bins) seen; pitch and wheel share 2
        # of them (screen up / down, the sides)
        cal.seen = set(roll)
        cal.bins, cal.spread = len(cal.seen), 0.1
        self.assertEqual(cal.hint(), ('turn-pitch', C._(C.MOTIONS[1][2])))
        # pitch gains a bin: still asked; then nothing new for 16 s: wheel
        cal.seen |= set(sorted(pitch - roll)[:1])
        cal._t = 5.0
        self.assertEqual(cal.hint()[0], 'turn-pitch')
        cal._t = 21.5
        self.assertEqual(cal.hint()[0], 'turn-wheel')

    def test_metal(self):
        """the field bent by steel nearby (more than an ellipsoid can take
        out): all poses held, the directions covered, but the ring stops
        short of full and the line says to move away"""
        def bend(pose, m):
            yaw, pitch, roll = pose[:3]
            k = 1 + 0.25 * math.sin(2 * yaw + pitch) * math.cos(roll)
            return tuple(x * k if i < 2 else x for i, x in enumerate(m))
        cal, hints, t = follow(extra=bend, limit=40.0, obey=True)
        self.assertFalse(cal.done())
        self.assertTrue(all(cal.held))
        self.assertGreaterEqual(cal.coverage_part(), 1.0)
        self.assertLessEqual(cal.best, 0.95)
        self.assertEqual(cal.hint(), ('metal', C._(C.HINT_METAL)))
        # away from it, tumbling as the picture shows: the ring closes
        t0 = t
        while not cal.done() and t - t0 < 30:
            t += 1 / 6
            a, m = C.synth_reading(*C.motion_pose('roll', (t - t0) / 10.0, 1.0))
            cal.add(m, C.unit(C.mat_vec(C.DEFAULT_ACCEL_MATRIX, a)), False, t)
            cal.update(t)
        self.assertTrue(cal.done())
        self.assertLess(t - t0, 20)

    def test_almost_and_done(self):
        """all asked for and clean, the ring not yet at full (the fit runs
        twice a second): "Almost there…"; then "Done"."""
        cal, hints, t = follow(soft=SOFT)
        self.assertEqual(cal.hint(), ('done', {'en': 'Done', 'ru': 'Готово'}[LANG]))
        cal.best = 0.97
        self.assertEqual(cal.hint(), ('almost', {'en': 'Almost there…',
                                                 'ru': 'Ещё чуть-чуть…'}[LANG]))

    def test_rms_gate_uses_ellipsoid(self):
        """this phone's axes read ~13 % apart (tumble-1): a sphere's rms is
        over the line, the ellipsoid's is not, so the ring can finish"""
        unequal = ((1.07, 0, 0), (0, 0.96, 0), (0, 0, 0.95))
        cal, hints, t = follow(soft=unequal)
        self.assertGreater(C.fit_sphere(cal.points).rms, 0.02)
        self.assertTrue(cal.done())
        self.assertEqual(cal.result().kind, 'ellipsoid')


class Spring(unittest.TestCase):
    def test_soft_arrival(self):
        s = C.Spring()
        s.set_target(0)
        s.set_target(90)
        peak, t, settled_at = 0, 0, None
        while t < 3:
            s.step(1 / 60)
            t += 1 / 60
            peak = max(peak, s.x)
            if settled_at is None and abs(s.x - 90) < 1:
                settled_at = t
        self.assertGreater(peak, 90)          # a soft overshoot...
        self.assertLess(peak, 90 * 1.06)      # ...of a few percent
        self.assertLess(settled_at, 0.9)
        self.assertTrue(s.settled())

    def test_wraps_short_way(self):
        s = C.Spring()
        s.set_target(350)
        s.set_target(10)
        self.assertAlmostEqual(s.target, 370)


@unittest.skipUnless(os.path.exists(TUMBLE), 'no tumble-1.txt')
class PhoneLogs(unittest.TestCase):
    def test_tumble_calibrates(self):
        """the phone's own 60 s by hand (82 lines, ~0.6 s apart) is enough"""
        src = C.ReplaySource(TUMBLE)
        eng = engine(src)
        note = calibrate(eng, src.all())
        print('\n  tumble-1:', note)
        self.assertIsNotNone(note)
        f = eng.cal['fit']
        self.assertTrue(35 < f.f < 50, f.f)
        for a, b in zip(f.c, (144 * 0.15, -268 * 0.15, -1613 * 0.15)):
            self.assertAlmostEqual(a, b, delta=3)
        self.assertTrue(50 < eng.cal['dip'] < 75, eng.cal['dip'])

    def test_axes_from_tumble(self):
        """the default magnetometer matrix is the one the log supports"""
        src = C.ReplaySource(TUMBLE)
        fit = C.fit_sphere([m for a, m, s in src.samples])
        pairs = [(C.unit(C.mat_vec(C.DEFAULT_ACCEL_MATRIX, a)), m)
                 for a, m, s in src.samples if abs(C.norm(a) / 9.82 - 1) < 0.1]
        res = []
        for r in C.signed_permutations():
            if C.det3(r) < 0:
                continue
            s = [-C.dot(u, C.mat_vec(r, fit.apply(m))) / fit.f for u, m in pairs]
            mean = sum(s) / len(s)
            if mean <= 0:
                continue
            res.append((math.sqrt(sum((x - mean) ** 2 for x in s) / len(s)), r))
        res.sort()
        print('\n  tumble-1 axes: best %s sd %.3f, next %s sd %.3f' % (
            C.matrix_text(res[0][1]), res[0][0], C.matrix_text(res[1][1]), res[1][0]))
        self.assertEqual(res[0][1], C.DEFAULT_MAG_MATRIX)

    @unittest.skipUnless(os.path.exists(TURN), 'no mag-turn.txt')
    def test_flat_turn_heading(self):
        """calibrated with the tumble, the flat turn on the table sweeps the
        heading once round, in small steps"""
        src = C.ReplaySource(TUMBLE)
        eng = engine(src)
        calibrate(eng, src.all())
        turn = C.ReplaySource(TURN)
        hs = []
        for i, s in enumerate(turn.all(t0=500)):
            s.t = 500 + i * 2.0           # far apart: no smoothing between them
            eng.feed(s)
            hs.append(eng.heading)
        steps = [C.wrap180(b - a) for a, b in zip(hs, hs[1:])]
        print('\n  mag-turn headings: %s' % ' '.join('%.0f' % h for h in hs))
        # lines 0..17: one full turn (the raw circle closes there), one way
        self.assertAlmostEqual(abs(sum(steps[:17])), 360, delta=40)
        self.assertTrue(all(x < 0 for x in steps) or all(x > 0 for x in steps))
        self.assertLess(max(abs(x) for x in steps), 70)
        # flat on the table: the progress of a flat turn stays low
        cal = C.Calibrator()
        for i, s in enumerate(turn.all()):
            cal.add(s.mag, (0, 0, 1))
        self.assertLess(cal.update(0), 0.5)


class Sysfs(unittest.TestCase):
    def test_iio_source(self):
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
        self.assertTrue(src.ok)
        got = []
        ev = threading.Event()

        def cb(s):
            got.append(s)
            ev.set()
        src.start(cb)
        ev.wait(2)
        src.stop()
        s = got[0]
        self.assertAlmostEqual(s.mag[0], 101 * 0.15, places=6)
        self.assertAlmostEqual(s.mag[2], -1911 * 0.15, places=6)
        self.assertAlmostEqual(s.accel[2], 16420 * 0.000598, places=6)
        self.assertTrue(s.still)
        # stopped means stopped
        time.sleep(0.3)
        n = len(got)
        time.sleep(0.3)
        self.assertEqual(len(got), n)

    def test_no_sensor(self):
        self.assertFalse(C.IIOSource(tempfile.mkdtemp()).ok)


class Cost(unittest.TestCase):
    def test_fit_cost(self):
        """a full calibrator (600 readings): one update's cost on the PC;
        the phone's A75 cores are ~3-4x slower in Python"""
        cal = C.Calibrator()
        for s in tumble(n=1500):
            cal.add(s.mag, C.unit(C.mat_vec(C.DEFAULT_ACCEL_MATRIX, s.accel)))
        t0 = time.perf_counter()
        cal.update(0)
        dt = time.perf_counter() - t0
        t0 = time.perf_counter()
        cal.result()
        dr = time.perf_counter() - t0
        print('\n  %d readings: update %.1f ms, result %.1f ms (PC)' % (
            len(cal.points), dt * 1000, dr * 1000))
        self.assertLess(dt, 0.1)


class Languages(unittest.TestCase):
    def test_po_complete(self):
        """every string the code marks (xgettext) has its Russian in
        a13-compass.po, and the .po has no string the code lost"""
        if not shutil.which('xgettext'):
            self.skipTest('no xgettext')
        with tempfile.TemporaryDirectory() as d:
            pot = os.path.join(d, 'a13-compass.pot')
            subprocess.run(['xgettext', '-L', 'Python', '--from-code=UTF-8', '-k_', '-kN_',
                            '-kC_:1c,2', '-kNC_:1c,2', '-o', pot]
                           + [os.path.join(APP_DIR, f) for f in
                              ('compass-app.py', 'compasslib.py', 'metallib.py')], check=True)
            code, po = msgids(pot), msgids(PO)
        self.assertEqual(sorted(code - po, key=str), [], 'not translated')
        self.assertEqual(sorted(po - code, key=str), [], 'obsolete')

    def test_russian(self):
        """both test files again in Russian (LANGUAGE=ru, the .po compiled
        into a temporary A13_LOCALEDIR)"""
        if LANG == 'ru':
            self.skipTest('this is the Russian run')
        if not shutil.which('msgfmt'):
            self.skipTest('no msgfmt')
        with tempfile.TemporaryDirectory() as d:
            lc = os.path.join(d, 'ru', 'LC_MESSAGES')
            os.makedirs(lc)
            subprocess.run(['msgfmt', '-c', '-o', os.path.join(lc, 'a13-compass.mo'), PO],
                           check=True)
            env = dict(os.environ, LANGUAGE='ru', A13_LOCALEDIR=d)
            r = subprocess.run([sys.executable, '-m', 'unittest', 'test_compass', 'test_metal'],
                               cwd=HERE, env=env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        print('\n  Russian run: %s' % r.stderr.strip().splitlines()[-1])


class TestMagneticModel(unittest.TestCase):
    """the WMM evaluation against fields worked out another way (made-up
    coefficients), and NOAA's own file against NOAA's published test values"""

    # WMM2025_TEST_VALUES.txt (NOAA NCEI): year, height km, lat, lon, D degrees
    NOAA_POINTS = ((2025.0, 0.0, 80.0, 0.0, 1.28), (2025.0, 0.0, 0.0, 120.0, -0.16),
                   (2025.0, 0.0, -80.0, 240.0, 68.78), (2025.0, 100.0, 80.0, 0.0, 0.85),
                   (2025.0, 100.0, 0.0, 120.0, -0.15), (2025.0, 100.0, -80.0, 240.0, 68.21))

    def test_noaa_file(self):
        """the shipped WMM.COF gives NOAA's declinations to their rounding"""
        here = os.path.dirname(os.path.abspath(__file__))
        path = os.path.join(here, '..', '..', '..', 'image', 'overlay', 'usr', 'share',
                            'a13-compass', 'WMM.COF')
        model = C.MagneticModel.load(path)
        self.assertIsNotNone(model)
        for year, alt, lat, lon, dec in self.NOAA_POINTS:
            self.assertAlmostEqual(model.declination(lat, lon, alt, year), dec, delta=0.006)

    def model(self, coef, epoch=2025.0):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d)
        path = os.path.join(d, 'WMM.COF')
        with open(path, 'w') as f:
            f.write('    %.1f            TEST-MODEL     01/01/2025\n' % epoch)
            for (n, m), v in sorted(coef.items()):
                f.write('%3d%3d %9.1f %9.1f %9.1f %9.1f\n' % ((n, m) + v))
            f.write('9' * 48 + '\n')
        model = C.MagneticModel.load(path)
        self.assertIsNotNone(model)
        return model

    @staticmethod
    def frame(lat, lon, alt):
        """the point on WGS 84 (km) and its north and east unit vectors"""
        phi, lam = math.radians(lat), math.radians(lon)
        e2 = C.WGS84_F * (2 - C.WGS84_F)
        n = C.WGS84_A / math.sqrt(1 - e2 * math.sin(phi) ** 2)
        pos = ((n + alt) * math.cos(phi) * math.cos(lam), (n + alt) * math.cos(phi) * math.sin(lam),
               (n * (1 - e2) + alt) * math.sin(phi))
        north = (-math.sin(phi) * math.cos(lam), -math.sin(phi) * math.sin(lam), math.cos(phi))
        east = (-math.sin(lam), math.cos(lam), 0.0)
        return pos, north, east

    def places(self):
        rnd = random.Random(5)
        return [(rnd.uniform(-80, 80), rnd.uniform(-180, 180), rnd.uniform(0, 3)) for _i in range(40)]

    def test_tilted_dipole(self):
        """degree 1 is a dipole: B = Re^3 (3 (G.u) u - G) / r^3, G = (g11, h11, g10)"""
        g10, g11, h11 = -29350.0, -1410.0, 4545.0
        model = self.model({(1, 0): (g10, 0, 0, 0), (1, 1): (g11, h11, 0, 0)})
        G = (g11, h11, g10)
        for lat, lon, alt in self.places():
            pos, north, east = self.frame(lat, lon, alt)
            r = math.sqrt(C.dot(pos, pos))
            u = tuple(c / r for c in pos)
            k = C.WMM_RADIUS ** 3 / r ** 3
            b = tuple(k * (3 * C.dot(G, u) * u[i] - G[i]) for i in range(3))
            want = math.degrees(math.atan2(C.dot(b, east), C.dot(b, north)))
            got = model.declination(lat, lon, alt, 2026.0)
            self.assertAlmostEqual(C.wrap180(got - want), 0, delta=1e-6, msg=(lat, lon))

    def test_degree_two_and_years(self):
        """degree 2 and the yearly change: -grad V by finite differences of
        the potential written out by hand"""
        coef = {(1, 0): (-29000.0, 0, 10.0, 0), (1, 1): (-1500.0, 4600.0, 8.0, -20.0),
                (2, 0): (-2500.0, 0, -11.0, 0), (2, 1): (3000.0, -2900.0, -3.0, -25.0),
                (2, 2): (1650.0, -700.0, 2.0, -20.0)}
        model = self.model(coef)
        year = 2027.5
        g = {k: (v[0] + v[2] * 2.5, v[1] + v[3] * 2.5) for k, v in coef.items()}
        s3 = math.sqrt(3)

        def potential(x, y, z):
            r = math.sqrt(x * x + y * y + z * z)
            c, s, lam = z / r, math.hypot(x, y) / r, math.atan2(y, x)
            P = {(1, 0): c, (1, 1): s, (2, 0): (3 * c * c - 1) / 2, (2, 1): s3 * c * s,
                 (2, 2): s3 / 2 * s * s}
            return C.WMM_RADIUS * sum((C.WMM_RADIUS / r) ** (n + 1) * P[(n, m)] *
                                      (gg * math.cos(m * lam) + hh * math.sin(m * lam))
                                      for (n, m), (gg, hh) in g.items())
        for lat, lon, alt in self.places():
            pos, north, east = self.frame(lat, lon, alt)
            b = []
            for i in range(3):
                d = 1e-3
                hi, lo = list(pos), list(pos)
                hi[i] += d
                lo[i] -= d
                b.append(-(potential(*hi) - potential(*lo)) / (2 * d))
            want = math.degrees(math.atan2(C.dot(b, east), C.dot(b, north)))
            got = model.declination(lat, lon, alt, year)
            self.assertAlmostEqual(C.wrap180(got - want), 0, delta=1e-3, msg=(lat, lon))

    def test_unknown(self):
        """out of its five years, at a pole, or no file: no declination"""
        model = self.model({(1, 0): (-29000.0, 0, 0, 0), (1, 1): (-1500.0, 4600.0, 0, 0)})
        self.assertIsNone(model.declination(40.0, 20.0, 0, 2024.9))
        self.assertIsNone(model.declination(40.0, 20.0, 0, 2030.1))
        self.assertIsNone(model.declination(90.0, 20.0, 0, 2026.0))
        self.assertIsNone(C.MagneticModel.load('/nonexistent/WMM.COF'))
        self.assertAlmostEqual(C.decimal_year(1767225600), 2026.0)   # 2026-01-01 UTC


def msgids(path):
    """the (msgctxt, msgid) pairs of a .po or .pot file, without the header"""
    out, ctx, cur, key = set(), None, None, None
    lines = open(path, encoding='utf-8').read().split('\n') + ['']
    for line in lines:
        if line.startswith('msgctxt '):
            ctx, cur = ast.literal_eval(line[8:]), 'ctx'
        elif line.startswith('msgid '):
            key, cur = ast.literal_eval(line[6:]), 'id'
        elif line.startswith('"') and cur in ('ctx', 'id'):
            if cur == 'ctx':
                ctx += ast.literal_eval(line)
            else:
                key += ast.literal_eval(line)
        elif line.startswith('msgstr'):
            if key:
                out.add((ctx, key))
            ctx, key, cur = None, None, None
    return out


if __name__ == '__main__':
    unittest.main()
