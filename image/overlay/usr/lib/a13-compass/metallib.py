# SPDX-License-Identifier: GPL-2.0-or-later
# «Компас», the page «Металл»: a metal detector from the magnetometer.
# Pure Python (no GTK), so the tests run on the PC.
#
# What it measures. Iron near the phone is magnetised by the Earth's field
# and adds its own small field to it; a magnet adds a strong one. From the
# calibrated field b = M_mag W (m - c) (compasslib: the hard iron c taken
# out; device frame, µT) two changes against baselines taken at «Ноль» and
# as the page opens, the larger one counts (Detector):
#   scalar  |b| - F0. No turn of the phone moves it (only the calibration's
#           leftover error), no accelerometer needed. But it is only the
#           change's part along the Earth's field: where iron makes the
#           field's vertical part grow and its horizontal part shrink it is
#           nearly blind (iron 6 cm aside and 2 cm below, on its worst
#           side: 0.8 µT).
#   split   the vertical part Z = b.up and the horizontal size H, each
#           against its own baseline: hypot(dZ, dH). A turn about the
#           vertical changes neither (exactly), a tilt neither (the
#           accelerometer, 4 readings a second, gives up), and it is never
#           smaller than the scalar: over iron 2-6 cm aside and 2-5 cm
#           below 1.8x it on average, 4.2 µT at the spot above (tests).
#           Counted while the phone holds its tilt (STEADY_DEG; a stale up
#           vector mixes Z and H) and a second through a wobble.
#   The full vector change |b - B0| is about 1.5x bigger again, but a turn
#   about the vertical moves it as much as iron does: 1° moves the Earth's
#   horizontal 20 µT by 0.35 µT, a hand's slow 10° drift by 3.5 µT, and near
#   iron no sensor here can tell such a turn from the iron (the field is the
#   thing disturbed; no gyroscope). So it is not a signal; the arrow uses it.
# The baselines follow while no metal is seen (the room, the phone's
# warmth, the calibration's leftover error over a slow turn) and creep at
# most HOLD_RATE while it is (a field that stays: a fridge, a magnetised
# phone), so a strong signal never leaves them off.
#
# The noise (a recording on the phone, tumble-stuck.txt, `compasslib.py
# log` at ~15 lines a second, 620 lines): |b| between consecutive readings
# the phone turned under 2° between (87 pairs) differs by 1.22 µT rms, so
# one reading's |b| has sd 0.86 µT (all 619 pairs, the hand moving: 0.97;
# held in a hand, three runs of 7-11 lines: 0.65-0.77). THRESHOLD = 3 x 0.86
# = 2.5 µT. The signals are smoothed (0.2-0.25 s), so at rest they stay
# under 1.3 µT (a minute, synthetic noise of the same size): no ticking at
# rest. The calibration's leftover error moves |b| by ~2 µT sd over all
# turns (the same log); a slow turn is followed by the baseline.
#
# The arrow: which way the iron is. Its magnetisation m is parallel to the
# Earth's field (the baseline B0), so its field at the phone is a dipole's,
# dB = s (3 (m.r) r - m) with r the unit vector from it to the phone and
# s > 0. Knowing dB and m that solves exactly: s from
# 2 s^2 + (m.dB) s - |dB|^2 = 0 and r parallel to dB/s + m. A dipole's field
# is the same at r and -r, so the side is taken as behind the screen (the
# phone held screen up over the place searched). Shown in the screen's
# plane. Synthetic iron 2-5 cm below and 2-5 cm aside, noise as the
# phone's: median error 0.7°, 90 % within 6°; an elongated piece (a nail:
# m pulled along it) median 17°, 90 % within 45°; the plain horizontal part
# of dB, the simpler idea, is off by 14° median noise-free. A magnet's m
# points its own way: the arrow can point anywhere (tests; the help says
# iron). Not shown: under ARROW_K x the threshold, straight below
# («Железо прямо под телефоном»), level with the phone (either side), and
# while the phone tilts.
# B0 is the Earth's field in the phone's frame of now: its size from the
# baselines Z0, H0, its heading from the field as it was PRE_RISE_S before
# the signal rose, turned with every tilt since (the accelerometer). A turn
# about the vertical since then is invisible and turns the arrow by a third
# to two thirds of it (tests: 10° -> under 12°); the arrow is hidden when
# |dB| > RATIO_MAX x the signal (big turns, or a geometry where it is
# unreliable anyway: genuine ratios are under 2.9 for 95 % of positions),
# and moving away from the metal re-arms it.
import math
import os
import threading
import time
from collections import deque

import compasslib as C

# ------------------------------------------------------------ the numbers ---
NOISE_SD = 0.86         # µT, one reading's |b| (tumble-stuck.txt, above)
THRESHOLD = 2.5         # µT: 3 x NOISE_SD; nothing below it
LEAVE = 0.75            # below LEAVE x THRESHOLD the metal is gone (hysteresis)
STRONG = 25.0           # µT: «Очень близко» (left below 0.8 of it)
FULL = 150.0            # µT: the picture and the ticks at their most
ARROW_K = 2.0           # the arrow from ARROW_K x THRESHOLD (5 µT)
ARROW_MIN_CONF = 0.15    # a fainter arrow is not shown
RATIO_MAX = 3.0         # |dB| / the change counted above that: no arrow (a turn)
SMOOTH_TAU = 0.2        # s, the signal (|b|)
VEC_TAU = 0.25          # s, the vector (the arrow)
TRACK_TAU = 4.0         # s, the baseline follows while no metal
HOLD_RATE = 0.05        # µT/s the baselines may creep while metal (a field that stays)
ZERO_S = 0.6            # s averaged for the baseline at «Ноль»
STEADY_DEG = 1.5        # the tilt held within that: the vector counts
STEADY_AGE = 0.6        # s, the newest accelerometer reading at most that old
HOLD_V_S = 1.0          # s the vector change is kept through a wobble
ACCEL_EVERY = 0.25      # s between accelerometer readings on the page
PRE_RISE_S = 1.0        # the arrow's baseline: the field's heading that long before the rise
MAX_GAP = 0.25          # s: a blanked reading is used anyway after this long
RATE_MIN, RATE_MAX = 1.5, 12.0      # ticks a second: at the threshold, at FULL
# this phone's hard iron (tumble-stuck.txt's sphere: 24, -38, -243 µT, F 45):
# used before the compass is calibrated
DEFAULT_HARD_IRON = (23.8, -37.9, -242.6)
DEFAULT_FIELD = 45.2

# the words, English msgids (compasslib's text domain): C._() where shown
WORDS = (C.N_('No metal'), C.N_('Metal nearby'), C.N_('Very close'))
HELP = C.N_('Finds iron and magnets near the phone. Does not find copper, aluminium '
            'or gold.')
# the line under the orb: what to do now
GUIDE_IDLE = C.N_('Hold the phone screen up and slowly sweep it over the place you search')
GUIDE_ARROW = C.N_('The arrow points to the iron. Do not turn the phone')
GUIDE_BELOW = C.N_('The iron is right under the phone')
HINT_LOST = C.N_('To get the arrow back, move the phone away from the metal and bring '
                 'it near again')


# ------------------------------------------------------------------ maps ---
def tick_rate(level, threshold=THRESHOLD):
    """ticks a second for a change of `level` µT: none below the threshold,
    RATE_MIN at it, rising with the logarithm (each doubling of the field
    the same step up, as the ear hears it) to RATE_MAX at FULL"""
    if level < threshold:
        return 0.0
    x = math.log(level / threshold) / math.log(FULL / threshold)
    return RATE_MIN + (RATE_MAX - RATE_MIN) * min(1.0, x)


def visual_level(level, threshold=THRESHOLD):
    """0..1 for the picture: 0 up to where the metal is gone, logarithmic"""
    lo = LEAVE * threshold
    if level <= lo:
        return 0.0
    return min(1.0, math.log(level / lo) / math.log(FULL / lo))


def number_text(level, zone):
    """the big number: 0 while no metal, one decimal under 10 (the
    language's decimal mark: ru a comma), whole µT above"""
    if zone == 0:
        return '0'
    if level < 9.95:
        # Translators: the decimal mark of a number such as 3.1
        return ('%.1f' % level).replace('.', C.C_('decimal mark', '.'))
    return '%d' % round(level)


def rotation_between(a, b):
    """the smallest rotation taking unit vector a to b (Rodrigues); None if
    they are opposite"""
    v = C.cross(a, b)
    c = C.dot(a, b)
    if c < -0.999:
        return None
    k = 1.0 / (1.0 + c)
    vx = ((0, -v[2], v[1]), (v[2], 0, -v[0]), (-v[1], v[0], 0))
    vx2 = C.mat_mul(vx, vx)
    return tuple(tuple((1.0 if i == j else 0.0) + vx[i][j] + vx2[i][j] * k for j in range(3))
                 for i in range(3))


def object_direction(db, m_hat, behind=(0.0, 0.0, -1.0)):
    """the unit vector from the phone towards a piece of iron magnetised
    along m_hat whose field here is db (an induced dipole; of the two sides
    a dipole cannot tell apart, the one behind the screen). None if db is
    0."""
    n2 = C.dot(db, db)
    if n2 <= 1e-12:
        return None
    k = C.dot(m_hat, db)
    s = (-k + math.sqrt(k * k + 8 * n2)) / 4
    if s <= 0:
        return None
    u = C.unit(tuple(x / s + y for x, y in zip(db, m_hat)))
    return u if C.dot(u, behind) >= 0 else C.scale(u, -1)


def dipole_field(m, r):
    """the field (µT) at r (cm, from the dipole) of a dipole m (µT cm^3)"""
    d = C.norm(r)
    u = C.scale(r, 1 / d)
    mu = C.dot(m, u)
    return tuple((3 * mu * ui - mi) / d ** 3 for mi, ui in zip(m, u))


def vadd(a, b):
    return (a[0] + b[0], a[1] + b[1], a[2] + b[2])


# -------------------------------------------------------------- blanking ---
class Blanker:
    """the phone's own pulses (a tick of the speaker, the vibrator) and
    whether a reading's time overlaps one. Written from the sound thread,
    read in the main one."""

    def __init__(self):
        self.pulses = deque(maxlen=64)       # (start, end), monotonic s

    def mark(self, start, length):
        self.pulses.append((start, start + length))

    def dirty(self, t0, t1):
        return any(a < t1 and b > t0 for a, b in list(self.pulses))


# -------------------------------------------------------------- detector ---
class Detector:
    """magnetometer samples in; the change, its zone, the tick rate and the
    arrow out. Runs in the main thread. The two measures (scalar, split),
    the baselines and the arrow: the top of this file."""

    def __init__(self, fit=None, mag_m=C.DEFAULT_MAG_MATRIX, accel_m=C.DEFAULT_ACCEL_MATRIX,
                 threshold=THRESHOLD):
        self.threshold = threshold
        self.set_calibration(fit, mag_m, accel_m)
        self.dropped = 0          # blanked readings
        self.used = 0
        self.zero()

    def set_calibration(self, fit, mag_m, accel_m):
        self.fit = fit or C.Fit(DEFAULT_HARD_IRON, C.IDENTITY, DEFAULT_FIELD)
        self.calibrated = fit is not None
        self.mag_m, self.accel_m = mag_m, accel_m

    def zero(self):
        """«Ноль» (and the page's opening): the next ZERO_S of readings
        make the baseline"""
        self._zero = []           # (f, b) while zeroing; None when done
        self._zero_t = None
        self.t = None
        self.t_ok = None
        self.up = None            # the latest up vector (device frame)
        self.ups = deque(maxlen=3)    # (t, up): the last accelerometer readings
        self.f = None             # the last reading's |b|
        self.f_s = None
        self.F0 = None
        self.Z0 = self.H0 = None
        self.bv = None
        self.B0 = None            # the Earth's field, the phone's frame of now (metal)
        self.hist = deque()       # (t, bv, up) while no metal: the pre-rise field
        self.scalar = 0.0         # signed, µT
        self.split = 0.0          # µT
        self.t_split = None       # when it was last measured (steady)
        self.level = 0.0
        self.zone = 0
        self.arrow = None         # degrees clockwise from the screen's top
        self.arrow_conf = 0.0     # 0..1
        self.arrow_state = 'none'     # none, arrow, below, unsure, lost
        self.lost_since = None
        self.ratio = 0.0

    def zeroing(self):
        return self._zero is not None

    def rate(self):
        return tick_rate(self.level, self.threshold) if self.zone else 0.0

    def visual(self):
        return visual_level(self.level, self.threshold) if self.zone else 0.0

    def word(self):
        return C._(WORDS[self.zone])

    def number(self):
        return number_text(self.level, self.zone)

    def field(self, mag):
        return C.mat_vec(self.mag_m, self.fit.apply(mag))

    def steady(self, t):
        """the phone holds its tilt: the last accelerometer readings agree,
        the newest is fresh"""
        if len(self.ups) < 2 or t - self.ups[-1][0] > STEADY_AGE:
            return False
        c = math.cos(math.radians(STEADY_DEG))
        u = [x[1] for x in self.ups]
        return all(C.dot(u[i], u[j]) >= c for i in range(len(u)) for j in range(i))

    def _new_up(self, up, t):
        if self.up is not None and self.B0 is not None:
            r = rotation_between(self.up, up)
            if r is not None:
                self.B0 = C.mat_vec(r, self.B0)
        self.up = up
        self.ups.append((t, up))

    def feed(self, s, dirty=False):
        """one sample; False if it was blanked (read during the phone's own
        tick or vibration, and a clean one came less than MAX_GAP ago)"""
        t = s.t
        if s.accel is not None:
            a = C.mat_vec(self.accel_m, s.accel)
            n = C.norm(a)
            if n > 0:
                self._new_up(C.scale(a, 1 / n), t)
        if dirty and self.t_ok is not None and t - self.t_ok < MAX_GAP:
            self.dropped += 1
            return False
        self.t_ok = t
        self.used += 1
        b = self.field(s.mag)
        f = C.norm(b)
        self.f = f
        dt = 0.0 if self.t is None else min(1.0, max(0.0, t - self.t))
        self.t = t
        if self._zero is not None:
            if self._zero_t is None:
                self._zero_t = t
            self._zero.append((f, b))
            if t - self._zero_t >= ZERO_S:
                n = len(self._zero)
                self.F0 = self.f_s = sum(x[0] for x in self._zero) / n
                self.bv = tuple(sum(x[1][i] for x in self._zero) / n for i in range(3))
                if self.up is not None:
                    self.Z0, self.H0 = split(self.bv, self.up)
                self._zero = None
            return True
        self.f_s += (f - self.f_s) * (1 - math.exp(-dt / SMOOTH_TAU))
        self.bv = _lerp(self.bv, b, 1 - math.exp(-dt / VEC_TAU))
        self.scalar = d = self.f_s - self.F0
        steady = self.steady(t)
        zh = split(self.bv, self.up) if steady else None
        if zh and self.Z0 is None:
            self.Z0, self.H0 = zh
        if zh:
            self.split = math.hypot(zh[0] - self.Z0, zh[1] - self.H0)
            self.t_split = t
        elif self.t_split is None or t - self.t_split > HOLD_V_S:
            self.split = 0.0
        self.level = lvl = max(abs(d), self.split)
        th = self.threshold
        was = self.zone
        if self.zone == 0:
            self.zone = 2 if lvl >= STRONG else 1 if lvl >= th else 0
        elif self.zone == 1:
            self.zone = 0 if lvl < LEAVE * th else 2 if lvl >= STRONG else 1
        else:
            self.zone = 0 if lvl < LEAVE * th else 1 if lvl < 0.8 * STRONG else 2
        # the baselines follow while no metal; with metal they creep at
        # most HOLD_RATE (proportional following would soak up part of a
        # strong signal and leave the page ticking once the metal is gone)
        k = 1 - math.exp(-dt / TRACK_TAU)
        lim = HOLD_RATE * dt
        self.F0 += _follow(self.f_s - self.F0, k, lim, self.zone)
        if zh:
            self.Z0 += _follow(zh[0] - self.Z0, k, lim, self.zone)
            self.H0 += _follow(zh[1] - self.H0, k, lim, self.zone)
        if self.zone == 0:
            self.B0 = None
            self.hist.append((t, self.bv, self.up))
            while self.hist and t - self.hist[0][0] > PRE_RISE_S:
                self.hist.popleft()
        elif was == 0:
            self._freeze()
        self._arrow(t, steady)
        return True

    def _freeze(self):
        """the metal begins: the Earth's field in the phone's frame, for
        the arrow. Its size from the baselines, its heading from the field
        as it was just before the rise, turned with the tilt since"""
        _, bh, uh = self.hist[0] if self.hist else (None, self.bv, self.up)
        self.hist.clear()
        if uh is None or self.up is None or self.Z0 is None:
            self.B0 = bh
            return
        r = rotation_between(uh, self.up)
        if r is not None:
            bh = C.mat_vec(r, bh)
        z = C.dot(bh, self.up)
        h = C.sub(bh, C.scale(self.up, z))
        hn = C.norm(h)
        if hn < 1e-6:
            self.B0 = bh
            return
        self.B0 = vadd(C.scale(self.up, self.Z0), C.scale(h, self.H0 / hn))

    def _arrow(self, t, steady):
        state, conf = 'none', 0.0
        if self.zone and self.B0 is not None and self.level >= ARROW_K * self.threshold \
                and steady:
            db = C.sub(self.bv, self.B0)
            self.ratio = C.norm(db) / self.level
            if self.ratio > RATIO_MAX:
                state = 'lost'
            else:
                u = object_direction(db, C.unit(self.B0))
                q = math.hypot(u[0], u[1]) if u else 0.0
                if u is None:
                    state = 'none'
                elif q < 0.35:
                    state = 'below'         # straight under the phone
                elif -u[2] < 0.2:
                    state = 'unsure'        # level with the phone: either side
                else:
                    state = 'arrow'
                    self.arrow = math.degrees(math.atan2(u[0], u[1])) % 360
                    k = self.level / self.threshold
                    conf = (min(1.0, (k - ARROW_K) / 3 + 0.4)
                            * min(1.0, (RATIO_MAX - self.ratio) / 1.0)
                            * min(1.0, (q - 0.35) / 0.25)
                            * min(1.0, (-u[2] - 0.2) / 0.2))
                    conf = max(0.0, conf)
                    if conf < ARROW_MIN_CONF:
                        state, conf = 'unsure', 0.0
        elif self.zone and self.arrow_state in ('arrow', 'below', 'unsure') and not steady:
            # a wobble: keep what was shown a moment
            state, conf = self.arrow_state, self.arrow_conf
        self.arrow_state, self.arrow_conf = state, conf
        if state == 'lost':
            self.lost_since = self.lost_since if self.lost_since is not None else t
        else:
            self.lost_since = None

    def hint_lost(self, t, after=1.5):
        return self.lost_since is not None and t - self.lost_since >= after


def _follow(err, k, lim, zone):
    return err * k if zone == 0 else max(-lim, min(lim, err))


def split(b, up):
    """(the vertical part b.up, the horizontal part's size)"""
    z = C.dot(b, up)
    return z, C.norm(C.sub(b, C.scale(up, z)))


# --------------------------------------------------------------- sources ---
EARTH_DIP = 64.0          # this phone's logs: 63.5-64.9°
EARTH_F = 45.2


def earth_world(f=EARTH_F, dip=EARTH_DIP):
    d = math.radians(dip)
    return (0.0, f * math.cos(d), -f * math.sin(d))


def induced(strength, f=EARTH_F, dip=EARTH_DIP):
    """the moment (µT cm^3) of iron magnetised by the Earth's field"""
    return C.scale(C.unit(earth_world(f, dip)), strength)


def synth_metal(pos, yaw=0.0, pitch=0.0, roll=0.0, objects=(), hard=(22.0, -42.0, -240.0),
                accel_m=C.DEFAULT_ACCEL_MATRIX, mag_m=C.DEFAULT_MAG_MATRIX, earth=None):
    """raw accel (m/s^2) and raw mag (µT, with the hard iron) of a phone at
    pos (cm; world east, north, up), turned (radians, as compasslib's
    rot_world_to_device), near objects [(position cm, moment µT cm^3)]"""
    b = earth or earth_world()
    for p, m in objects:
        b = vadd(b, dipole_field(m, C.sub(pos, p)))
    r = C.rot_world_to_device(yaw, pitch, roll)
    b_dev = C.mat_vec(r, b)
    up_dev = C.mat_vec(r, (0.0, 0.0, 1.0))
    a_chip = C.scale(C.mat_vec(C.transpose(accel_m), up_dev), 9.8)
    m_chip = C.mat_vec(C.transpose(mag_m), b_dev)
    return a_chip, tuple(m_chip[i] + hard[i] for i in range(3))


NAIL = 1500.0             # µT cm^3: a big piece of steel, a hammer's head (24 µT 5 cm above);
#                           a 5 cm nail is ~50 (estimate: ~1 µT at 5 cm, 4 at 3)


def _smooth(f):
    f = max(0.0, min(1.0, f))
    return f * f * (3 - 2 * f)


def _lerp(a, b, f):
    return tuple(x + (y - x) * f for x, y in zip(a, b))


class MetalMockSource(C._Thread):
    """the page's stand-in on the PC (A13_METAL_MOCK): the phone held 3 cm
    above a table with a piece of iron at (0, 0, 0), heading north, the
    magnetometer at 14 readings a second (noise 0.85 µT an axis), the
    accelerometer 4 times a second. mode '1' (a 30 s loop): far, slides in
    to the iron's south-west (the arrow up and right), hovers, moves to its
    south (the arrow up), over it, away, turns round in place far from it,
    rests; 'near': hovering south-west of it; 'strong': 1.5 cm south of
    it; 'below': 4.5 cm over it; 'quiet': far (the fixed ones come in from far
    after 1.5 s)."""
    SPAN = 30.0
    H = 3.0

    def __init__(self, mode='1', rate=14.0, seed=2):
        import random
        super().__init__()
        self.rnd = random.Random(seed)
        self.rate, self.mode = rate, mode
        self.ok = True
        self.device_id = 'mock'
        self.mag_only = True
        self.accel_every = ACCEL_EVERY
        self.t0 = None

    def pose(self, k):
        """(position, yaw) at k s"""
        h = self.H
        far, west, south = (-30.0, -30.0, h), (-3.0, -3.0, h), (0.0, -4.0, h)
        fixed = {'near': west, 'strong': (0.0, -1.5, 2.0), 'below': (0.3, -0.3, 4.5),
                 'quiet': far}.get(self.mode)
        if fixed:
            # far a moment (the page zeroes as it opens), then in
            return _lerp(far, fixed, _smooth((k - 1.5) / 1.0)), 0.0
        k %= self.SPAN
        if k < 4:
            return far, 0.0
        if k < 8:
            return _lerp(far, west, _smooth((k - 4) / 4)), 0.0
        if k < 12:
            j = 0.3 * math.sin(k * 2.1)
            return (west[0] + j, west[1] + 0.5 * j, h), 0.0
        if k < 15:
            return _lerp(west, south, _smooth((k - 12) / 3)), 0.0
        if k < 17:
            return _lerp(south, (0.0, 0.0, h), _smooth((k - 15) / 2)), 0.0
        if k < 21:
            return _lerp((0.0, 0.0, h), far, _smooth((k - 17) / 4)), 0.0
        if k < 26:
            return far, math.radians(90) * _smooth((k - 21) / 5)
        return far, math.radians(90)

    def _run(self, stop):
        t_acc = -1e9
        while not stop.is_set():
            t = time.monotonic()
            if self.t0 is None:
                self.t0 = t
            pos, yaw = self.pose(t - self.t0)
            a, m = synth_metal(pos, yaw, objects=[((0.0, 0.0, 0.0), induced(NAIL))])
            m = tuple(x + self.rnd.gauss(0, 0.85) for x in m)
            acc = None
            if t - t_acc >= self.accel_every:
                t_acc = t
                acc = tuple(x + self.rnd.gauss(0, 0.05) for x in a)
            if self.callback:
                self.callback(C.Sample(t + 0.07, acc, m, True, t))
            stop.wait(1.0 / self.rate)


# ------------------------------------------------------- for the builders ---
USAGE = '''usage: metallib.py noise [SECONDS [CONFIG_DIR]]
  the magnetometer alone, as the page reads it, for SECONDS (default 10)
  with the phone lying still away from metal: readings a second, each
  axis' sd, |b|'s sd (the stored calibration of CONFIG_DIR, the user's
  ~/.config/a13-compass when run as root) and the threshold it suggests
  (3 sd; settings.ini [metal] threshold)'''


def _sd(v):
    mu = sum(v) / len(v)
    return math.sqrt(sum((x - mu) ** 2 for x in v) / len(v))


def _main(argv):
    import sys
    if len(argv) < 2 or argv[1] != 'noise':
        print(USAGE)
        return 2
    secs = float(argv[2]) if len(argv) > 2 else 10.0
    if len(argv) > 3:
        os.environ['XDG_CONFIG_HOME'] = os.path.dirname(argv[3].rstrip('/'))
    src = C.IIOSource(os.environ.get('A13_COMPASS_IIO') or C.IIO_ROOT)
    if not src.ok:
        print('sensors not found', file=sys.stderr)
        return 1
    cal = C.CalibrationStore().load(src.device_id)
    det = Detector(cal['fit'] if cal else None, (cal or {}).get('axes') or C.DEFAULT_MAG_MATRIX)
    src.mag_only, src.rate, src.accel_every = True, 25.0, 1e9
    out = []
    done = threading.Event()

    def cb(s):
        out.append((s.t, s.mag, det.field(s.mag)))
        if s.t - out[0][0] >= secs:
            done.set()
    src.start(cb)
    done.wait(secs + 5)
    src.stop()
    if len(out) < 5:
        print('too few readings (%d)' % len(out))
        return 1
    n = len(out)
    span = out[-1][0] - out[0][0]
    fs = [C.norm(b) for _, _, b in out]
    diff = [fs[i + 1] - fs[i] for i in range(n - 1)]
    print('%d readings in %.1f s (%.1f a second); calibration: %s' % (
        n, span, (n - 1) / span, 'stored' if cal else 'none (the built-in offset)'))
    print('sd per axis (µT): %s' % ' '.join('%.2f' % _sd([m[i] for _, m, _ in out])
                                             for i in range(3)))
    print('|b| %.1f µT, sd %.2f µT; from consecutive differences %.2f µT' % (
        sum(fs) / n, _sd(fs), _sd(diff) / math.sqrt(2)))
    print('threshold now %.1f µT; 3 sd = %.1f µT' % (THRESHOLD, 3 * _sd(fs)))
    return 0


if __name__ == '__main__':
    import sys
    sys.exit(_main(sys.argv))
