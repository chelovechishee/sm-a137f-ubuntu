# SPDX-License-Identifier: GPL-2.0-or-later
# «Компас»: everything but the window. Pure Python (no numpy, no GTK), so the
# tests run on the PC with replayed data.
#
# Frames. The device frame is Android's: x to the right of the screen, y to
# its top, z out of the screen. Inside the app:
#   up  what the accelerometer reads at rest (the table's push, opposite to
#       gravity), unit, device frame: flat on its back (0, 0, 1), upright
#       (0, 1, 0);
#   b   the magnetic field, µT, device frame.
# The chips read in their own axes; two 3x3 matrices (rows, v' = M v) take
# their raw values to the device frame. The app reads raw IIO values and
# applies its own matrices: the kernel's mount matrices are not final, so
# in_*_mount_matrix is not used. Where a matrix comes from, first match wins:
# settings.ini, the axes the calibration found (magnetometer only), the
# defaults below.
#
# Calibration: the field the AK09918 reads is the Earth's plus the phone's own
# (hard iron: magnets in the speaker and the motor, a fixed offset) and a
# little distortion by nearby steel (soft iron: an ellipsoid instead of a
# sphere). Turning the phone every way puts the readings on that ellipsoid;
# fitting it gives the offset c and a matrix W with |W (m - c)| = F for all
# readings, F the local field strength.
import calendar
import configparser
import gettext
import hashlib
import itertools
import math
import os
import threading
import time

# ------------------------------------------------------------ defaults ---
# The accelerometer, raw -> up. From poses measured on the phone:
# upright raw x = -1 g, left edge up raw y = +1 g, screen up raw z = +1 g. As
# read, the chip's axes are a mirror image (det -1); the tumble (below) says
# the same independently, so the poses are taken as right.
DEFAULT_ACCEL_MATRIX = ((0, -1, 0), (-1, 0, 0), (0, 0, 1))
# The magnetometer, raw -> field. From tumble-1.txt (sens-tumble.sh, 82
# samples, the accelerometer averaged over the reads before and after each
# magnetometer read): relative to the accelerometer's chip axes the
# AK09918 reads (x, -y, z) (rms 24 counts, the next candidate 40; dip 60°,
# 43 µT, the joint hard iron equal to the sphere fit's). Through the matrix
# above that is (y, -x, z) in the device frame: a proper rotation (det +1),
# as a real chip must be. The calibration checks it again on every run.
DEFAULT_MAG_MATRIX = ((0, 1, 0), (-1, 0, 0), (0, 0, 1))
# the declination (true north = magnetic + declination) comes from where the
# phone is (GeoClue) and the World Magnetic Model's coefficients (below);
# unknown: none, the heading stays magnetic and the app says why
WMM_FILES = ('/usr/share/a13-compass/WMM.COF',)


# ------------------------------------------------------- translations ---
# English in the code, the other languages in
# /usr/share/locale/LANG/LC_MESSAGES/a13-compass.mo (image/locale/LANG/
# a13-compass.po, compiled by the image build). A13_LOCALEDIR points
# elsewhere (the tests). The language is the session's: LANGUAGE, LC_ALL,
# LC_MESSAGES, LANG. _() translates; N_() and NC_() only mark a constant
# for xgettext, its translation is looked up where it is shown.
DOMAIN = 'a13-compass'
LOCALEDIR = os.environ.get('A13_LOCALEDIR') or '/usr/share/locale'
_translation = gettext.translation(DOMAIN, LOCALEDIR, fallback=True)


def _(msg):
    return _translation.gettext(msg)


def C_(context, msg):
    return _translation.pgettext(context, msg)


def N_(msg):
    return msg


def NC_(context, msg):
    return msg


# the eight points; the letters in the context "compass point"
DIRECTIONS = (NC_('compass point', 'N'), NC_('compass point', 'NE'),
              NC_('compass point', 'E'), NC_('compass point', 'SE'),
              NC_('compass point', 'S'), NC_('compass point', 'SW'),
              NC_('compass point', 'W'), NC_('compass point', 'NW'))
DIRECTION_WORDS = (N_('north'), N_('northeast'), N_('east'), N_('southeast'), N_('south'),
                   N_('southwest'), N_('west'), N_('northwest'))

# what the Earth's field can be: 25..65 µT anywhere, less or more indoors
FIELD_MIN, FIELD_MAX = 20.0, 80.0
# its dip below the horizon: 0 at the magnetic equator, about 70° at 55° N;
# 25..88° accepts all of Russia and Europe
DIP_MIN, DIP_MAX = 25.0, 88.0


# ------------------------------------------------------------- vectors ---
def dot(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def cross(a, b):
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def norm(a):
    return math.sqrt(dot(a, a))


def unit(a):
    n = norm(a)
    return (a[0] / n, a[1] / n, a[2] / n) if n > 0 else (0.0, 0.0, 0.0)


def sub(a, b):
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def scale(a, k):
    return (a[0] * k, a[1] * k, a[2] * k)


def mat_vec(m, v):
    return tuple(m[i][0] * v[0] + m[i][1] * v[1] + m[i][2] * v[2] for i in range(3))


def mat_mul(a, b):
    return tuple(tuple(sum(a[i][k] * b[k][j] for k in range(3)) for j in range(3))
                 for i in range(3))


def transpose(m):
    return tuple(tuple(m[j][i] for j in range(3)) for i in range(3))


def det3(m):
    return (m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
            - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
            + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]))


IDENTITY = ((1, 0, 0), (0, 1, 0), (0, 0, 1))


def parse_matrix(text):
    """'0 1 0  1 0 0  0 0 -1' or the sysfs '0, 1, 0; 1, 0, 0; 0, 0, -1'"""
    vals = [float(v) for v in text.replace(',', ' ').replace(';', ' ').split()]
    if len(vals) != 9:
        raise ValueError('a matrix needs 9 numbers: %r' % text)
    return tuple(tuple(vals[3 * i:3 * i + 3]) for i in range(3))


def matrix_text(m):
    return '; '.join(', '.join('%g' % v for v in row) for row in m)


def dip_of(up, b):
    """the field's angle below the horizon, degrees"""
    s = -dot(up, unit(b))
    return math.degrees(math.asin(max(-1.0, min(1.0, s))))


# ------------------------------------------------------- linear algebra ---
def solve(a, y):
    """a x = y, Gaussian elimination with partial pivoting; None if singular"""
    n = len(y)
    m = [list(a[i]) + [y[i]] for i in range(n)]
    for c in range(n):
        p = max(range(c, n), key=lambda r: abs(m[r][c]))
        if abs(m[p][c]) < 1e-12:
            return None
        m[c], m[p] = m[p], m[c]
        for r in range(c + 1, n):
            f = m[r][c] / m[c][c]
            if f:
                row_r, row_c = m[r], m[c]
                for k in range(c, n + 1):
                    row_r[k] -= f * row_c[k]
    x = [0.0] * n
    for r in range(n - 1, -1, -1):
        x[r] = (m[r][n] - sum(m[r][k] * x[k] for k in range(r + 1, n))) / m[r][r]
    return x


def lstsq(rows, ys):
    """least squares by the normal equations (the callers centre and scale)"""
    n = len(rows[0])
    ata = [[0.0] * n for _ in range(n)]
    aty = [0.0] * n
    for r, y in zip(rows, ys):
        for i in range(n):
            ri = r[i]
            aty[i] += ri * y
            row = ata[i]
            for j in range(i, n):
                row[j] += ri * r[j]
    for i in range(n):
        for j in range(i):
            ata[i][j] = ata[j][i]
    return solve(ata, aty)


def eig_sym3(m):
    """eigenvalues and eigenvectors (columns of v) of a symmetric 3x3, Jacobi"""
    a = [list(map(float, r)) for r in m]
    v = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
    for _ in range(50):
        off = a[0][1] ** 2 + a[0][2] ** 2 + a[1][2] ** 2
        if off < 1e-22 * (1 + sum(a[i][i] ** 2 for i in range(3))):
            break
        for p, q in ((0, 1), (0, 2), (1, 2)):
            if a[p][q] == 0:
                continue
            th = (a[q][q] - a[p][p]) / (2 * a[p][q])
            t = (1 if th >= 0 else -1) / (abs(th) + math.sqrt(th * th + 1))
            c = 1 / math.sqrt(t * t + 1)
            s = t * c
            for k in range(3):
                akp, akq = a[k][p], a[k][q]
                a[k][p], a[k][q] = c * akp - s * akq, s * akp + c * akq
            for k in range(3):
                apk, aqk = a[p][k], a[q][k]
                a[p][k], a[q][k] = c * apk - s * aqk, s * apk + c * aqk
            for k in range(3):
                vkp, vkq = v[k][p], v[k][q]
                v[k][p], v[k][q] = c * vkp - s * vkq, s * vkp + c * vkq
    return [a[0][0], a[1][1], a[2][2]], v


def sym_func(m, f):
    """f applied to a symmetric matrix's eigenvalues (sqrt: A^1/2)"""
    w, v = eig_sym3(m)
    fw = [f(x) for x in w]
    return tuple(tuple(sum(v[i][k] * fw[k] * v[j][k] for k in range(3)) for j in range(3))
                 for i in range(3))


# ----------------------------------------------------------------- fits ---
def _centred(points):
    n = len(points)
    mu = tuple(sum(p[i] for p in points) / n for i in range(3))
    q = [sub(p, mu) for p in points]
    s = math.sqrt(sum(dot(p, p) for p in q) / n) or 1.0
    return mu, s, [scale(p, 1 / s) for p in q]


class Fit:
    """a calibration: centre c (hard iron, µT, chip axes), W (soft iron),
    F (the field strength, µT), rms (relative residual)"""

    def __init__(self, c, w=IDENTITY, f=50.0, rms=0.0, kind='sphere'):
        self.c, self.w, self.f, self.rms, self.kind = tuple(c), w, f, rms, kind

    def apply(self, m):
        return mat_vec(self.w, sub(m, self.c))

    def errors(self, points):
        return [(norm(self.apply(p)) - self.f) / self.f for p in points]

    def residual(self, points):
        e = self.errors(points)
        return math.sqrt(sum(x * x for x in e) / len(e)) if e else 1.0


def _sphere(points):
    if len(points) < 8:
        return None
    mu, s, q = _centred(points)
    # |p|^2 = 2 c.p + k
    sol = lstsq([(2 * p[0], 2 * p[1], 2 * p[2], 1.0) for p in q], [dot(p, p) for p in q])
    if sol is None:
        return None
    c = sol[:3]
    r2 = sol[3] + dot(c, c)
    if r2 <= 0:
        return None
    fit = Fit(tuple(mu[i] + c[i] * s for i in range(3)), IDENTITY, math.sqrt(r2) * s)
    fit.rms = fit.residual(points)
    return fit


def _ellipsoid(points):
    """(p - c)^T A (p - c) = 1; W = A^1/2 * F, F = det(A)^-1/6 (the
    sphere of the same volume), so W keeps the scale"""
    if len(points) < 20:
        return None
    mu, s, q = _centred(points)
    rows = [(x * x, y * y, z * z, 2 * x * y, 2 * x * z, 2 * y * z, 2 * x, 2 * y, 2 * z)
            for x, y, z in q]
    v = lstsq(rows, [1.0] * len(rows))
    if v is None:
        return None
    a0 = ((v[0], v[3], v[4]), (v[3], v[1], v[5]), (v[4], v[5], v[2]))
    w0, _ = eig_sym3(a0)
    if min(w0) <= 0:
        return None
    ainv = sym_func(a0, lambda x: 1 / x)
    c = scale(mat_vec(ainv, (v[6], v[7], v[8])), -1)
    k = 1 + dot(c, mat_vec(a0, c))
    if k <= 0:
        return None
    a = tuple(tuple(x / k for x in r) for r in a0)
    w, _ = eig_sym3(a)
    # in the scaled frame; back to µT: lengths times s
    f = (w[0] * w[1] * w[2]) ** (-1 / 6) * s
    root = sym_func(a, math.sqrt)
    wm = tuple(tuple(x * f / s for x in r) for r in root)
    fit = Fit(tuple(mu[i] + c[i] * s for i in range(3)), wm, f, kind='ellipsoid')
    fit.rms = fit.residual(points)
    return fit


def _robust(fitter, points):
    """fit, drop the readings far off (taken while the phone moved: the
    three axes are read one after another), fit again"""
    fit = fitter(points)
    if fit is None or fit.rms == 0:
        return fit, points
    lim = max(3 * fit.rms, 0.02)
    keep = [p for p, e in zip(points, fit.errors(points)) if abs(e) <= lim]
    if len(keep) < len(points) and len(keep) >= 0.7 * len(points):
        again = fitter(keep)
        if again is not None:
            return again, keep
    return fit, points


def fit_sphere(points):
    return _robust(_sphere, points)[0]


def fit_ellipsoid(points):
    return _robust(_ellipsoid, points)[0]


def axis_ratio(fit):
    w, _ = eig_sym3(fit.w)
    return max(w) / min(w) if min(w) > 0 else 99.0


# 26 directions: the faces, edges and corners of a cube
BINS = [unit(v) for v in itertools.product((-1, 0, 1), repeat=3) if v != (0, 0, 0)]


def coverage(points, c):
    """(bins hit of 26, the smallest eigenvalue of the directions' spread:
    1/3 for the whole sphere, 0 for a flat turn)"""
    hit, spread = seen_bins(points, c)
    return len(hit), spread


def seen_bins(points, c):
    """(the set of BINS' indices the field has pointed into, the spread as
    in coverage)"""
    if len(points) < 3:
        return set(), 0.0
    hit = set()
    us = []
    for p in points:
        u = unit(sub(p, c))
        us.append(u)
        hit.add(max(range(26), key=lambda i: dot(BINS[i], u)))
    n = len(us)
    mu = tuple(sum(u[i] for u in us) / n for i in range(3))
    cov = tuple(tuple(sum(u[i] * u[j] for u in us) / n - mu[i] * mu[j] for j in range(3))
                for i in range(3))
    w, _ = eig_sym3(cov)
    return hit, max(0.0, min(w))


# --------------------------------------------------------------- axes ---
def signed_permutations():
    for perm in itertools.permutations(range(3)):
        for sg in itertools.product((1, -1), repeat=3):
            yield tuple(tuple(sg[i] if j == perm[i] else 0 for j in range(3)) for i in range(3))


def find_axes(fit, pairs):
    """the magnetometer's axes in the device frame from (up, raw mag) pairs
    taken while the phone was turned every way. Whatever the heading,
    up . b = -F sin(dip) is the same, so the right matrix R makes
    up . R W (m - c) constant; the sign with the field pointing down (north
    of the equator) wins. Only proper rotations (det +1): a real chip in a
    right-handed device frame. Returns (R, confident, info). Confident: well
    below the next best, and a sensible dip. If a mirrored R (det -1) fits
    much better, the accelerometer's matrix is the one mirrored: said in
    info (left and right of the screen swapped)."""
    poses = set(pose_of(u) for u, m in pairs) - {None}
    if len(pairs) < 12 or len(poses) < 3:
        return None, False, 'few still samples (%d, in %d poses)' % (len(pairs), len(poses))
    bs = [(u, fit.apply(m)) for u, m in pairs]
    res = []
    for r in signed_permutations():
        s = [-dot(u, mat_vec(r, b)) / fit.f for u, b in bs]
        mean = sum(s) / len(s)
        sd = math.sqrt(sum((x - mean) ** 2 for x in s) / len(s))
        res.append((sd, mean, r))
    res.sort(key=lambda t: t[0])
    proper = [t for t in res if t[1] > 0 and det3(t[2]) > 0]
    best, nxt = proper[0], proper[1]
    mirror = [t for t in res if t[1] > 0 and det3(t[2]) < 0][0]
    dip = math.degrees(math.asin(max(-1.0, min(1.0, best[1]))))
    ok = best[0] < 0.08 and nxt[0] > 2.0 * best[0] and DIP_MIN < dip < DIP_MAX
    info = 'sd %.3f next %.3f dip %.1f %s' % (best[0], nxt[0], dip, matrix_text(best[2]))
    if mirror[0] < 0.5 * best[0]:
        info += '; a mirrored matrix fits better (sd %.3f): accel_matrix wrong?' % mirror[0]
        ok = False
    return best[2], ok, info


# -------------------------------------------------------- calibration ---
# the six poses the guide asks for: (key, the up vector in the device frame,
# where the phone is, the request)
POSES = (
    ('up', (0, 0, 1), N_('screen up'),
     N_('Lay the phone screen up and hold it for a second')),
    ('down', (0, 0, -1), N_('screen down'),
     N_('Turn the phone screen down and hold it for a second')),
    ('top', (0, 1, 0), N_('upright, top up'),
     N_('Stand the phone upright, top up, and hold it for a second')),
    ('bottom', (0, -1, 0), N_('upside down'),
     N_('Turn the phone upside down, bottom up, and hold it for a second')),
    ('left', (-1, 0, 0), N_('left side up'),
     N_('Stand the phone on its edge, left side up, and hold it for a second')),
    ('right', (1, 0, 0), N_('right side up'),
     N_('Stand the phone on its edge, right side up, and hold it for a second')),
)
POSE_COS = 0.9          # within ~25° of a pose
HOLD_S = 0.6            # held still that long: the pose counts
HOLD_SHOW_S = 0.2       # still that long in a pose not asked for: 'hold' shown

# the slow tumbles the guide asks for when the poses left the field's
# directions short: each turns the phone about one of its own axes, so the
# field (in the phone's frame) sweeps the circle across that axis. A turn
# lying in one pose cannot do it here: the field dips ~70° (at 55° N), so
# turning round the vertical keeps it within 20° of one axis, one face of
# the bins. The tumbles' axes are level, the field is within 20° of their
# circles whatever the heading. (key, axis in the device frame, request)
MOTIONS = (
    ('roll', (0, 1, 0),
     N_('Slowly roll the phone over its side: screen up, on its side, screen down, '
        'on the other side')),
    ('pitch', (1, 0, 0),
     N_('Slowly turn the phone over its top: screen up, upright, screen down, '
        'upside down')),
    ('wheel', (0, 0, 1),
     N_('Holding the phone upright, slowly turn it like a steering wheel, a full circle')),
)
MOTION_STALL_S = 15.0   # a tumble asked that long with nothing new: another one
HINT_HOLD = N_('Hold it there…')
HINT_METAL = N_('Move farther away from metal and magnets')
HINT_ALMOST = N_('Almost there…')
HINT_DONE = N_('Done')
RMS_GOOD = 0.05         # the fit's relative residual that passes (see update)


def pose_of(up):
    """the index of the pose the up vector is in, or None between poses"""
    if up is None:
        return None
    i = max(range(6), key=lambda k: dot(up, POSES[k][1]))
    return i if dot(up, POSES[i][1]) > POSE_COS else None


class Calibrator:
    """collects readings while the phone is turned, fits, says how far and
    what is still missing.

    guided (the guide on screen): done when all six poses were held still a
    moment (each gives find_axes a clean reading: the up vector and the
    field at the same moment), the field has pointed in enough directions
    (bins, spread) and the fit is clean. Unguided (the background while the
    compass is used): the field's coverage and a clean fit only."""
    MAX = 600
    STEP = 2.0        # µT between two kept readings
    PAIR_STEP = 0.6   # µT, or 2° of tilt, between two kept still pairs

    def __init__(self, guided=True, mag_m=DEFAULT_MAG_MATRIX):
        self.guided = guided
        self.points = []
        self.pairs = []         # (up, raw) for find_axes, the still ones only
        self.fit = None
        self.rms = 1.0          # of the best fit so far (ellipsoid if it can)
        self.bins = 0
        self.spread = 0.0
        self.seen = set()       # BINS' indices the field has pointed into
        # each tumble's circle: the bins across its axis (chip frame)
        self.rings = [set(i for i in range(26) if abs(dot(mat_vec(mag_m, BINS[i]), ax)) < 0.1)
                      for _, ax, _ in MOTIONS]
        self.held = [False] * 6
        self.pose = None        # the pose now
        self.new_held = None    # a pose just held (the window ticks once)
        self.best = 0.0         # the progress shown never goes back
        self._last = None
        self._last_pair = None
        self._run = None        # (pose, t of the first still sample in it)
        self._t_fit = -1.0
        self._t = 0.0           # the last sample's time
        self._motion = None     # the tumble the hint asks for
        self._motion_seen = 0   # its circle's bins seen when it last gained one
        self._motion_t = 0.0    # and when
        self._target = None     # the pose the pose hint asks for

    def add(self, m, up=None, still=False, t=None):
        """m: raw field (µT, chip axes); up: the up unit vector (None
        without an accelerometer); still: the phone did not move while the
        sample was read (the up vector and the field are of one moment)"""
        t = time.monotonic() if t is None else t
        self._t = t
        pose = pose_of(up)
        self.pose = pose
        if pose is not None and still:
            if self._run is None or self._run[0] != pose:
                self._run = (pose, t)
            elif t - self._run[1] >= HOLD_S and not self.held[pose]:
                self.held[pose] = True
                self.new_held = pose
        elif not still or pose is None:
            self._run = None
        if still and up is not None:
            lp = self._last_pair
            if (lp is None or norm(sub(m, lp[1])) >= self.PAIR_STEP
                    or dot(up, lp[0]) < 0.9994):
                self.pairs.append((up, m))
                self._last_pair = (up, m)
        if self._last is None or norm(sub(m, self._last)) >= self.STEP:
            self._last = m
            self.points.append(m)
        if len(self.points) > self.MAX:
            self.points = self.points[::2]
        if len(self.pairs) > self.MAX:
            self.pairs = self.pairs[::2]

    def poses_held(self):
        return sum(self.held)

    def coverage_part(self):
        return min(1.0, self.bins / 12, self.spread / 0.06)

    def fit_ok(self):
        return (self.fit is not None and FIELD_MIN < self.fit.f < FIELD_MAX
                and self.rms < RMS_GOOD)

    def update(self, now=None):
        """fit again (at most twice a second); returns the progress 0..1.
        The quality gate takes the ellipsoid's residual once the readings
        are spread enough for it: this phone's magnetometer reads its axes
        ~13 % apart (tumble-1: radii 293/262/258 counts), which a sphere
        cannot follow (its rms 3.5-5 % on the phone, 0.048 at the first
        calibration on boot-day1, against the chip's noise of ~1 %); the
        ellipsoid takes that out and 5 % stays a fair line for 'clean'."""
        now = time.monotonic() if now is None else now
        if now - self._t_fit < 0.5 and self.fit is not None:
            return self.best
        self._t_fit = now
        fit = fit_sphere(self.points)
        if fit is None:
            return self.best
        self.fit, self.rms = fit, fit.rms
        self.seen, self.spread = seen_bins(self.points, fit.c)
        self.bins = len(self.seen)
        if self.spread >= 0.06 and len(self.points) >= 30:
            ell = fit_ellipsoid(self.points)
            if ell and FIELD_MIN < ell.f < FIELD_MAX and axis_ratio(ell) < 1.35:
                self.rms = min(self.rms, ell.rms)
        cov = self.coverage_part()
        if self.guided:
            p = 0.7 * self.poses_held() / 6 + 0.3 * cov
        else:
            p = cov
        if not self.fit_ok():
            p = min(p, 0.95)
        self.best = max(self.best, p)
        if p >= 0.9999:
            self.best = 1.0
        return self.best

    def done(self):
        return self.best >= 1.0

    def hint(self):
        """(key, text): what the person should do now, in plain words
        (translated).
        Guided: the poses not yet held, one at a time in a fixed order
        (screen up, down, top up, bottom up, the sides), the same request
        until that pose is held, so the line does not change while the
        phone is on its way; then the tumble the field's directions still
        need; then the metal nearby if the fit stays unclean."""
        if self.done():
            return 'done', _(HINT_DONE)
        if self.guided:
            missing = [i for i in range(6) if not self.held[i]]
            if missing:
                if self._target is None or self.held[self._target]:
                    self._target = missing[0]
                p = self.pose
                # «Держите так» in the pose asked for; in another one not
                # yet held only once the phone has stayed in it a moment
                # (not while it passes through on the way)
                if p in missing and (p == self._target or (
                        self._run and self._run[0] == p
                        and self._t - self._run[1] >= HOLD_SHOW_S)):
                    return 'hold', _(HINT_HOLD)
                k = self._target
                return 'pose-' + POSES[k][0], _(POSES[k][3])
        if self.coverage_part() < 1.0:
            j = self._motion_needed()
            return 'turn-' + MOTIONS[j][0], _(MOTIONS[j][2])
        if not self.fit_ok():
            return 'metal', _(HINT_METAL)
        return 'almost', _(HINT_ALMOST)

    def _motion_needed(self):
        """the tumble whose circle the field has seen least of; the same
        one while it is still among the least seen and keeps gaining, else
        (asked MOTION_STALL_S with nothing new: done otherwise than asked)
        the least seen of the others"""
        counts = [len(self.seen & ring) for ring in self.rings]
        low = min(counts)
        cur = self._motion
        if cur is not None and counts[cur] > self._motion_seen:
            self._motion_seen, self._motion_t = counts[cur], self._t
        stalled = cur is not None and self._t - self._motion_t > MOTION_STALL_S
        if cur is None or counts[cur] > low + 1 or stalled:
            cands = [j for j in range(len(MOTIONS)) if j != cur or cur is None]
            cur = min(cands, key=lambda j: (counts[j], j))
            self._motion, self._motion_seen, self._motion_t = cur, counts[cur], self._t
        return cur

    def result(self):
        """the final fit: the ellipsoid when the readings are spread enough,
        it is plausible and clearly better, else the sphere"""
        sphere = fit_sphere(self.points)
        if sphere is None:
            return None
        best = sphere
        if self.bins >= 12 and self.spread >= 0.08:
            ell = fit_ellipsoid(self.points)
            if (ell and FIELD_MIN < ell.f < FIELD_MAX and axis_ratio(ell) < 1.35
                    and ell.rms < 0.8 * sphere.rms):
                best = ell
        return best


# ------------------------------------------------------------ heading ---
def heading(up, b):
    """degrees clockwise from magnetic north of where the phone points: its
    top when it lies flat (any roll), its back (the camera) when it stands
    upright, in between both (they point the same way while the phone is
    only pitched): the top's horizontal part plus the back's, weighted by
    how far the top is raised (uy^2). None if undefined."""
    east = cross(b, up)
    north = cross(up, east)
    ux, uy, uz = up
    top = (-uy * ux, 1 - uy * uy, -uy * uz)            # y minus its vertical part
    back = (uz * ux, uz * uy, -1 + uz * uz)            # -z minus its vertical part
    w = uy * uy
    f = (top[0] + w * back[0], top[1] + w * back[1], top[2] + w * back[2])
    e, n = dot(east, f), dot(north, f)
    if abs(e) + abs(n) < 1e-6 * (norm(b) + 1e-9):
        return None
    return math.degrees(math.atan2(e, n)) % 360.0


def direction(deg):
    """(the point's letters, its word), translated"""
    i = int((deg % 360 + 22.5) // 45) % 8
    return C_('compass point', DIRECTIONS[i]), _(DIRECTION_WORDS[i])


def wrap180(a):
    return (a + 180.0) % 360.0 - 180.0


class Smoother:
    """a low pass, time constant tau seconds (on the vectors, before the
    heading: averaging angles fails at the wrap)"""

    def __init__(self, tau):
        self.tau, self.v, self.t = tau, None, None

    def __call__(self, v, t):
        if self.v is None or t - self.t > 1.0:
            self.v = v
        else:
            k = 1 - math.exp(-max(0.0, t - self.t) / self.tau)
            self.v = tuple(a + (b - a) * k for a, b in zip(self.v, v))
        self.t = t
        return self.v


class Spring:
    """the dial: a damped spring towards the target angle (degrees,
    unwrapped). omega 7/s, damping 0.72: it arrives in about half a second
    with a soft few-percent overshoot, follows a turning hand smoothly and
    shakes off the sensor's noise"""

    def __init__(self, omega=7.0, zeta=0.72):
        self.omega, self.zeta = omega, zeta
        self.x = None
        self.v = 0.0
        self.target = None

    def set_target(self, deg):
        if self.x is None:
            self.x = self.target = deg
            return
        self.target = self.x + wrap180(deg - self.x)

    def step(self, dt):
        if self.x is None:
            return
        dt = min(max(dt, 0.0), 0.1)
        n = int(dt / 0.004) + 1
        h = dt / n
        for _ in range(n):
            a = self.omega ** 2 * (self.target - self.x) - 2 * self.zeta * self.omega * self.v
            self.v += a * h
            self.x += self.v * h

    def settled(self):
        return self.x is None or (abs(self.target - self.x) < 0.08 and abs(self.v) < 0.3)


class Accuracy:
    """how far to trust the needle, from the field's strength and dip
    against the calibration's: steel or a magnet nearby change both.
    level: 3 good, 2 fair, 1 poor (smoothed over about two seconds)."""

    def __init__(self, f, dip):
        self.f, self.dip = f, dip
        self.q = Smoother(2.0)
        self.level = 3
        self.poor_since = None

    def update(self, up, b, t):
        r = norm(b) / self.f
        dd = abs(dip_of(up, b) - self.dip) if self.dip is not None else 0.0
        # 1.0 = the edge of good: 4 % or 2.5°. Tight, because a high
        # latitude's field is steep (dip ~70°): its horizontal part, the one that
        # points, is only a third of it, and 10 µT across it turns the
        # needle 30° while the strength changes 2 % and the dip 2.6°.
        bad = max(abs(r - 1) / 0.04, dd / 2.5)
        bad = self.q((bad, 0.0, 0.0), t)[0]
        self.level = 3 if bad < 1.0 else 2 if bad < 2.0 else 1
        if self.level == 1:
            self.poor_since = self.poor_since or t
        else:
            self.poor_since = None
        return self.level


# --------------------------------------------------------- declination ---
# The World Magnetic Model (NOAA/BGS, public domain): its coefficient file
# WMM.COF (the epoch, then lines "n m g h g' h'" in nT and nT a year, up to
# degree 12, ended by a line of 9s). Evaluated here: the geodetic point to
# geocentric (WGS 84), the Schmidt semi-normalised spherical harmonics of
# the main field at the date, the north and east parts in the geodetic
# frame, D = atan2(east, north).
WGS84_A = 6378.137                 # km
WGS84_F = 1 / 298.257223563
WMM_RADIUS = 6371.2                # km, the model's reference radius
WMM_YEARS = 5.0                    # a model holds for five years from its epoch


class MagneticModel:
    def __init__(self, epoch, coef, name=''):
        self.epoch, self.coef, self.name = epoch, coef, name   # {(n, m): (g, h, gd, hd)}
        self.nmax = max(n for n, _m in coef)

    @classmethod
    def load(cls, path):
        """the model of a WMM.COF file; None when it is missing or unreadable"""
        try:
            with open(path, encoding='ascii') as f:
                lines = f.read().split('\n')
            head = lines[0].split()
            epoch, name = float(head[0]), (head[1] if len(head) > 1 else '')
            coef = {}
            for line in lines[1:]:
                w = line.split()
                if not w or w[0].startswith('9999'):
                    break
                n, m = int(w[0]), int(w[1])
                if not 1 <= n <= 20 or not 0 <= m <= n:
                    return None
                coef[(n, m)] = tuple(float(x) for x in w[2:6])
            return cls(epoch, coef, name) if coef else None
        except (OSError, ValueError, IndexError, UnicodeDecodeError):
            return None

    @classmethod
    def installed(cls):
        for path in (os.environ.get('A13_COMPASS_WMM'),) + WMM_FILES:
            if path:
                model = cls.load(path)
                if model is not None:
                    return model
        return None

    def valid(self, year):
        return self.epoch <= year <= self.epoch + WMM_YEARS

    def field(self, lat, lon, alt_km, year):
        """(north, east, down) in nT at a geodetic point (degrees, km
        above the ellipsoid) on a decimal year"""
        phi, lam = math.radians(lat), math.radians(lon)
        e2 = WGS84_F * (2 - WGS84_F)
        rc = WGS84_A / math.sqrt(1 - e2 * math.sin(phi) ** 2)
        p = (rc + alt_km) * math.cos(phi)
        z = (rc * (1 - e2) + alt_km) * math.sin(phi)
        r = math.hypot(p, z)
        theta = math.atan2(p, z)              # geocentric colatitude
        x, st = math.cos(theta), math.sin(theta)
        st = max(st, 1e-9)                    # the poles: no direction there anyway
        dt = year - self.epoch
        # unnormalised P(n, m)(x) (no Condon-Shortley phase), then Schmidt's
        P = {}
        for m in range(self.nmax + 1):
            pmm = 1.0
            for k in range(1, m + 1):
                pmm *= (2 * k - 1) * st
            P[(m, m)] = pmm
            if m + 1 <= self.nmax:
                P[(m + 1, m)] = x * (2 * m + 1) * pmm
            for n in range(m + 2, self.nmax + 1):
                P[(n, m)] = ((2 * n - 1) * x * P[(n - 1, m)] - (n + m - 1) * P[(n - 2, m)]) / (n - m)
        bn = be = bd = 0.0
        for (n, m), (g, h, gd, hd) in self.coef.items():
            g, h = g + gd * dt, h + hd * dt
            s = math.sqrt((2 if m else 1) * math.factorial(n - m) / math.factorial(n + m))
            pn = P[(n, m)] * s
            # dP/dtheta from (1 - x^2) dP/dx = (n + m) P(n-1, m) - n x P(n, m)
            dp = -((n + m) * P.get((n - 1, m), 0.0) - n * x * P[(n, m)]) / st * s
            k = (WMM_RADIUS / r) ** (n + 2)
            cm, sm = math.cos(m * lam), math.sin(m * lam)
            bn += k * (g * cm + h * sm) * dp
            be += k * m * (g * sm - h * cm) * pn / st
            bd -= k * (n + 1) * (g * cm + h * sm) * pn
        # geocentric -> geodetic: a turn about the east axis
        psi = (math.pi / 2 - theta) - phi
        return (bn * math.cos(psi) - bd * math.sin(psi), be,
                bn * math.sin(psi) + bd * math.cos(psi))

    def declination(self, lat, lon, alt_km=0.0, year=None):
        """degrees east of true north; None out of the model's years or at
        a pole"""
        if year is None:
            year = decimal_year(time.time())
        if not self.valid(year) or abs(lat) > 89.9:
            return None
        n, e, _d = self.field(lat, lon, alt_km, year)
        return math.degrees(math.atan2(e, n))


def decimal_year(t):
    y = time.gmtime(t).tm_year
    start, end = calendar.timegm((y, 1, 1, 0, 0, 0)), calendar.timegm((y + 1, 1, 1, 0, 0, 0))
    return y + (t - start) / (end - start)


# -------------------------------------------------------------- config ---
def config_dir():
    base = os.environ.get('XDG_CONFIG_HOME') or os.path.expanduser('~/.config')
    return os.path.join(base, 'a13-compass')


SETTINGS_HEAD = '''\
# «Компас» settings. Lines starting with # are notes.
#
# true_north: yes = true (geographic) north: magnetic north plus the
#   declination; no = magnetic north (the default).
# declination: degrees, east positive, the person's own; empty = from the
#   phone's location and the World Magnetic Model (auto_declination: the
#   last one found that way; the location itself is not kept).
#
# [axes] (for the phone's builders): 9 numbers, rows, applied to the raw
#   IIO values (v' = M v), the device frame x right, y up, z out of the
#   screen. accel_matrix: raw accelerometer -> its reading at rest (flat on
#   its back (0, 0, +g), upright (0, +g, 0)). mag_matrix: raw magnetometer ->
#   the field. Unset: the built-in ones (and for the magnetometer the axes
#   the calibration found). The kernel's mount matrices are not used.
#
# [metal] (the page «Металл»): sound: yes/no (the ticks; the button on the
#   page). threshold: µT of change that counts as metal (default 2.5: three
#   times the magnetometer's noise; raise it if the page ticks at rest).
# [window] page: the page shown last, compass or metal.
'''


class Settings:
    def __init__(self, path=None):
        self.path = path or os.path.join(config_dir(), 'settings.ini')
        self.cp = configparser.ConfigParser()
        try:
            self.cp.read(self.path, encoding='utf-8')
        except configparser.Error:
            self.cp = configparser.ConfigParser()
        for s in ('compass', 'axes', 'metal', 'window'):
            if not self.cp.has_section(s):
                self.cp.add_section(s)

    def get(self, section, key, fallback=''):
        return self.cp.get(section, key, fallback=fallback).strip()

    def get_bool(self, section, key, fallback):
        try:
            return self.cp.getboolean(section, key, fallback=fallback)
        except ValueError:
            return fallback

    def get_float(self, section, key, fallback):
        try:
            return self.cp.getfloat(section, key, fallback=fallback)
        except ValueError:
            return fallback

    def set(self, section, key, value):
        """a value (bool -> yes/no), saved at once"""
        if isinstance(value, bool):
            value = 'yes' if value else 'no'
        self.cp.set(section, key, str(value))
        self.save()

    @property
    def true_north(self):
        try:
            return self.cp.getboolean('compass', 'true_north', fallback=False)
        except ValueError:
            return False

    @true_north.setter
    def true_north(self, on):
        self.cp.set('compass', 'true_north', 'yes' if on else 'no')
        self.save()

    @property
    def declination(self):
        """degrees east: the person's own, else the one found from the
        location; None when neither is known"""
        for key in ('declination', 'auto_declination'):
            try:
                v = self.cp.getfloat('compass', key, fallback=None)
            except ValueError:
                v = None
            if v is not None and math.isfinite(v) and abs(v) <= 180:
                return v
        return None

    @property
    def declination_own(self):
        return self.get('compass', 'declination') != ''

    def set_auto_declination(self, d):
        self.cp.set('compass', 'auto_declination', '%+.1f' % d)
        self.save()

    def matrix(self, key):
        text = self.cp.get('axes', key, fallback='').strip()
        if not text:
            return None
        try:
            return parse_matrix(text)
        except ValueError:
            return None

    def save(self):
        if not self.cp.has_option('compass', 'declination'):
            self.cp.set('compass', 'declination', '')
        for key in ('accel_matrix', 'mag_matrix'):
            if not self.cp.has_option('axes', key):
                self.cp.set('axes', key, '')
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        tmp = self.path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            f.write(SETTINGS_HEAD + '\n')
            self.cp.write(f)
        os.replace(tmp, self.path)


class CalibrationStore:
    """calibration.ini: one section per device (the magnetometer and the
    installation, so a home restored on another phone starts afresh)"""

    def __init__(self, path=None):
        self.path = path or os.path.join(config_dir(), 'calibration.ini')

    def _read(self):
        cp = configparser.ConfigParser()
        try:
            cp.read(self.path, encoding='utf-8')
        except configparser.Error:
            return configparser.ConfigParser()
        return cp

    def load(self, dev):
        cp = self._read()
        if not cp.has_section(dev):
            return None
        s = cp[dev]
        try:
            c = tuple(float(v) for v in s['offset'].split())
            fit = Fit(c, parse_matrix(s['soft_iron']), float(s['field']),
                      float(s.get('rms', '0')), s.get('kind', 'sphere'))
            dip = float(s['dip']) if s.get('dip') else None
            axes = parse_matrix(s['axes']) if s.get('axes') else None
            return {'fit': fit, 'dip': dip, 'axes': axes, 'time': float(s.get('time', '0'))}
        except (KeyError, ValueError):
            return None

    def save(self, dev, fit, dip, axes, note=''):
        cp = self._read()
        if not cp.has_section(dev):
            cp.add_section(dev)
        s = cp[dev]
        s['offset'] = ' '.join('%.3f' % v for v in fit.c)
        s['soft_iron'] = matrix_text(tuple(tuple(round(x, 5) for x in r) for r in fit.w))
        s['field'] = '%.2f' % fit.f
        s['rms'] = '%.4f' % fit.rms
        s['kind'] = fit.kind
        s['dip'] = '' if dip is None else '%.1f' % dip
        s['axes'] = matrix_text(axes) if axes else ''
        s['note'] = note.replace('%', '%%')
        s['time'] = '%d' % time.time()
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        tmp = self.path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            f.write("# «Компас»: the magnetometer's calibration (written by the app)\n")
            cp.write(f)
        os.replace(tmp, self.path)


# ------------------------------------------------------------- sources ---
class Sample:
    """t: seconds; accel: m/s^2 raw axes or None; mag: µT raw axes;
    still: the phone did not move while the sample was read; t0: when the
    magnetometer's read began (None: unknown; the metal page blanks the
    samples read while the phone ticked or vibrated)"""
    __slots__ = ('t', 'accel', 'mag', 'still', 't0')

    def __init__(self, t, accel, mag, still=True, t0=None):
        self.t, self.accel, self.mag, self.still, self.t0 = t, accel, mag, still, t0


IIO_ROOT = '/sys/bus/iio/devices'
MAG_NAMES = ('ak09918', '7-000c')
ACCEL_NAMES = ('lis2ds12',)


def _read_text(path, default=None):
    try:
        with open(path, encoding='ascii') as f:
            return f.read().strip()
    except (OSError, UnicodeDecodeError):
        return default


def find_iio(root=IIO_ROOT):
    """(accel dir, mag dir): by name first, then by their channels"""
    accel = mag = None
    try:
        devs = sorted(os.listdir(root))
    except OSError:
        return None, None
    for d in devs:
        p = os.path.join(root, d)
        name = _read_text(os.path.join(p, 'name'), '')
        if mag is None and (name in MAG_NAMES or name.startswith('ak09')):
            mag = p
        if accel is None and name in ACCEL_NAMES:
            accel = p
    for d in devs:
        p = os.path.join(root, d)
        if mag is None and os.path.exists(os.path.join(p, 'in_magn_x_raw')):
            mag = p
        if accel is None and os.path.exists(os.path.join(p, 'in_accel_x_raw')):
            accel = p
    return accel, mag


def _channel_scale(dev, kind):
    """one scale for the three axes (in_accel_scale) or one each
    (in_magn_x_scale, as the ak8975 driver has it)"""
    common = _read_text(os.path.join(dev, 'in_%s_scale' % kind))
    out = []
    for ax in 'xyz':
        s = _read_text(os.path.join(dev, 'in_%s_%s_scale' % (kind, ax)), common)
        try:
            out.append(float(s))
        except (TypeError, ValueError):
            out.append(1.0)
    return out


def device_id(name):
    mid = _read_text('/etc/machine-id', '') or ''
    return '%s-%s' % (name, hashlib.sha1(mid.encode()).hexdigest()[:8])


class _Thread:
    """a reading thread that runs only between start() and stop()"""

    def __init__(self):
        self.rate = 12.0
        self.callback = None
        self.errors = 0
        self._thread = None
        self._stop = threading.Event()

    def start(self, callback):
        self.callback = callback
        if self._thread and self._thread.is_alive():
            self._stop.clear()
            return
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, args=(self._stop,), daemon=True)
        self._thread.start()

    def stop(self):
        self._stop.set()

    def running(self):
        return bool(self._thread and self._thread.is_alive() and not self._stop.is_set())

    def _run(self, stop):
        raise NotImplementedError


class IIOSource(_Thread):
    """reads the two chips' sysfs files in a thread at up to `rate` samples
    a second while started; nothing at all while stopped. Each magnetometer
    axis is a single measurement the ak8975 driver waits for (~15 ms,
    asleep); each accelerometer axis one too (st_sensors powers the chip
    on, waits two periods, reads: ~40 ms at 200 Hz, the udev rule
    70-a13-accel-rate; 0.7 s at the driver's 10 Hz). So the loop reads the
    accelerometer, then the magnetometer, then the accelerometer again for
    the next sample, and a field reading is given with the average of the
    accelerometer before and after it (the same moment) and 'still' when
    those two agree within 12 % of g (about 7° of turn between them): one
    accelerometer read per sample, ~6 samples a second on the phone, one
    sample late. The files are world-readable (IIO makes read-only
    attributes 0444): no udev rule needed to read, no helper.

    mag_only (the metal page): the magnetometer as fast as it reads (~70
    ms for the three axes), each sample given at once, and the
    accelerometer only every `accel_every` seconds (the tilt; that sample
    carries it, the others accel None)."""

    def __init__(self, root=IIO_ROOT):
        super().__init__()
        self.mag_only = False
        self.accel_every = 0.5
        self.accel_dir, self.mag_dir = find_iio(root)
        self.ok = self.mag_dir is not None
        if not self.ok:
            self.device_id = None
            return
        self.mag_scale = [s * 100.0 for s in _channel_scale(self.mag_dir, 'magn')]  # G -> µT
        self.accel_scale = _channel_scale(self.accel_dir, 'accel') if self.accel_dir else None
        self.device_id = device_id(_read_text(os.path.join(self.mag_dir, 'name'), 'mag'))

    @staticmethod
    def _open(dev, kind):
        return [os.open(os.path.join(dev, 'in_%s_%s_raw' % (kind, ax)), os.O_RDONLY)
                for ax in 'xyz']

    @staticmethod
    def _read(fds, scales):
        return tuple(int(os.pread(fd, 32, 0)) * s for fd, s in zip(fds, scales))

    def _run(self, stop):
        try:
            mfd = self._open(self.mag_dir, 'magn')
            afd = self._open(self.accel_dir, 'accel') if self.accel_dir else []
        except OSError:
            self.errors += 1
            return
        prev = None         # (accel before, field, its time)
        t_accel = -1e9
        try:
            while not stop.is_set():
                t0 = time.monotonic()
                if self.mag_only:
                    prev = None
                    try:
                        a = None
                        if afd and t0 - t_accel >= self.accel_every:
                            a = self._read(afd, self.accel_scale)
                            t_accel = t0
                        tm = time.monotonic()
                        m = self._read(mfd, self.mag_scale)
                        if self.callback and not stop.is_set():
                            self.callback(Sample(time.monotonic(), a, m, True, tm))
                    except (OSError, ValueError):
                        self.errors += 1
                        stop.wait(0.2)
                    wait = 1.0 / self.rate - (time.monotonic() - t0)
                    if wait > 0:
                        stop.wait(wait)
                    continue
                try:
                    a = self._read(afd, self.accel_scale) if afd else None
                    if prev is not None and self.callback and not stop.is_set():
                        pa, pm, pt = prev
                        if a is None:
                            self.callback(Sample(pt, None, pm, True))
                        else:
                            avg = tuple((x + y) / 2 for x, y in zip(pa, a))
                            still = norm(sub(pa, a)) < 0.12 * (norm(avg) or 1)
                            self.callback(Sample(pt, avg, pm, still))
                    m = self._read(mfd, self.mag_scale)
                    prev = (a, m, time.monotonic())
                except (OSError, ValueError):
                    self.errors += 1
                    prev = None
                    stop.wait(0.2)
                wait = 1.0 / self.rate - (time.monotonic() - t0)
                if wait > 0:
                    stop.wait(wait)
        finally:
            for fd in mfd + afd:
                os.close(fd)


class ReplaySource(_Thread):
    """the tests' and the twin's stand-in: a log of 'ax ay az mx my mz'
    (sens-tumble.sh, raw counts) or 'mx my mz' (mag-turn.txt: the phone
    flat on its back), played back at `rate` and looped. Counts as the
    phone's: the accelerometer 0.000598 m/s^2, the magnetometer 0.15 µT.
    sens-tumble.sh reads the accelerometer, then the magnetometer (~0.6 s
    a line), so a line's accelerometer is averaged with the next line's,
    and 'still' when the two agree."""

    def __init__(self, path, rate=12.0, accel_scale=0.000598, mag_scale=0.15):
        super().__init__()
        self.rate = rate
        rows = []
        with open(path) as f:
            for line in f:
                v = line.split()
                try:
                    v = [float(x) for x in v]
                except ValueError:
                    continue
                if len(v) == 6:
                    rows.append((tuple(x * accel_scale for x in v[:3]),
                                 tuple(x * mag_scale for x in v[3:])))
                elif len(v) == 3:
                    rows.append(((0.0, 0.0, 9.8), tuple(x * mag_scale for x in v)))
        self.samples = []
        for i, (a, m) in enumerate(rows):
            a1 = rows[i + 1][0] if i + 1 < len(rows) else a
            avg = tuple((x + y) / 2 for x, y in zip(a, a1))
            still = norm(sub(a, a1)) < 0.3 * (norm(avg) or 1)
            self.samples.append((avg, m, still))
        self.ok = bool(self.samples)
        self.device_id = 'replay'
        self._i = 0

    def all(self, t0=0.0):
        """the samples at once (tests)"""
        return [Sample(t0 + i / self.rate, a, m, s) for i, (a, m, s) in enumerate(self.samples)]

    def _run(self, stop):
        while not stop.is_set():
            a, m, s = self.samples[self._i % len(self.samples)]
            self._i += 1
            if self.callback:
                self.callback(Sample(time.monotonic(), a, m, s))
            stop.wait(1.0 / self.rate)


def rot_world_to_device(yaw, pitch, roll, spin=0.0):
    """rows: the device's x, y, z axes in the world (east, north, up) frame.
    yaw: the heading of the device's y axis, clockwise from north; pitch:
    the top raised (about x); roll: about y; spin: about z, last (a
    standing phone turned like a steering wheel)."""
    cy, sy = math.cos(yaw), math.sin(yaw)
    cp, sp = math.cos(pitch), math.sin(pitch)
    cr, sr = math.cos(roll), math.sin(roll)
    x = (cy, -sy, 0.0)
    y = (sy, cy, 0.0)
    z = (0.0, 0.0, 1.0)
    y, z = (tuple(cp * a + sp * b for a, b in zip(y, z)),
            tuple(-sp * a + cp * b for a, b in zip(y, z)))
    x, z = (tuple(cr * a - sr * b for a, b in zip(x, z)),
            tuple(sr * a + cr * b for a, b in zip(x, z)))
    if spin:
        cs, ss = math.cos(spin), math.sin(spin)
        x, y = (tuple(cs * a + ss * b for a, b in zip(x, y)),
                tuple(-ss * a + cs * b for a, b in zip(x, y)))
    return (x, y, z)


def synth_reading(yaw, pitch, roll, spin=0.0, field=50.0, dip=70.0, hard=(22.0, -42.0, -240.0),
                  accel_m=DEFAULT_ACCEL_MATRIX, mag_m=DEFAULT_MAG_MATRIX, soft=IDENTITY):
    """raw accel (m/s^2, chip axes) and raw mag (µT, chip axes) for a pose
    (angles in radians; dip in degrees)"""
    r = rot_world_to_device(yaw, pitch, roll, spin)
    d = math.radians(dip)
    b_dev = mat_vec(r, (0.0, field * math.cos(d), -field * math.sin(d)))
    up_dev = mat_vec(r, (0.0, 0.0, 1.0))
    # device = M chip, M orthogonal: chip = M^T device
    a_chip = scale(mat_vec(transpose(accel_m), up_dev), 9.8)
    m_chip = mat_vec(soft, mat_vec(transpose(mag_m), b_dev))
    return a_chip, tuple(m_chip[i] + hard[i] for i in range(3))


# (pitch, roll) in degrees for the six poses, in POSES' order
POSE_ANGLES = ((0, 0), (0, 180), (90, 0), (-90, 0), (0, 90), (0, -90))


def motion_pose(key, f, yaw):
    """a tumble of MOTIONS, f of the way round (0..1): (yaw, pitch, roll,
    spin) in radians"""
    a = 2 * math.pi * f
    if key == 'roll':
        return yaw, 0.0, a, 0.0
    if key == 'pitch':
        return yaw, a, 0.0, 0.0
    return yaw, math.pi / 2, 0.0, a          # 'wheel': standing, turned in its plane


def guided_pose(k, order=(0, 1, 2, 3, 4, 5), hold=1.5, move=1.5, turn=8.0, turns=()):
    """a person following the guide: (yaw, pitch, roll, spin) in radians at
    time k s. Each pose of `order` held `hold` s, `move` s between them (the
    yaw wandering), then each tumble in `turns` (MOTIONS' keys) done slowly
    in `turn` s; then still in the last pose."""
    seg = hold + move
    n = len(order)
    yaw0 = 25.0
    if k < n * seg:
        i = int(k // seg)
        u = k - i * seg
        p0, r0 = POSE_ANGLES[order[i]]
        if u < hold or i == n - 1:
            pitch, roll = p0, r0
            yaw = yaw0 + 40 * i
        else:
            p1, r1 = POSE_ANGLES[order[i + 1]]
            f = (u - hold) / move
            f = f * f * (3 - 2 * f)
            pitch, roll = p0 + (p1 - p0) * f, r0 + (r1 - r0) * f
            yaw = yaw0 + 40 * (i + f)
        return math.radians(yaw), math.radians(pitch), math.radians(roll), 0.0
    k -= n * seg
    yaw_end = math.radians(yaw0 + 40 * (n - 1))
    for key in turns:
        if k < turn:
            return motion_pose(key, k / turn, yaw_end)
        k -= turn
    p0, r0 = POSE_ANGLES[order[-1]]
    return yaw_end, math.radians(p0), math.radians(r0), 0.0


class MockSource(_Thread):
    """a synthetic phone for the PC and the twin (A13_COMPASS_MOCK=1):
    a field of 55° N (dip ~70°), the real phone's hard iron, the chips' axes as the
    defaults say. It follows the guide (the six poses, then a roll over
    the side), then lies flat and turns slowly to and fro. mode 'jump':
    from pose to pose at once, then it lies still (the guide asks for a
    tumble); 'metal': the field bent as near steel (the guide says so)."""

    def __init__(self, rate=12.0, seed=1, mode=''):
        import random
        super().__init__()
        self.rnd = random.Random(seed)
        self.rate = rate
        self.ok = True
        self.device_id = 'mock'
        self.t0 = None
        self.span = 6 * 3.0 + 8.0
        self.mode = mode

    def pose(self, k):
        if self.mode == 'jump':
            return guided_pose(k, move=0.02)
        if k < self.span:
            return guided_pose(k, turns=('roll',))
        k -= self.span
        return math.radians(200 + 70 * math.sin(k / 6)), 0.0, 0.0, 0.0

    def _run(self, stop):
        while not stop.is_set():
            t = time.monotonic()
            if self.t0 is None:
                self.t0 = t
            k = t - self.t0
            pose = self.pose(k)
            a, m = synth_reading(*pose)
            if self.mode == 'metal':
                f = 1 + 0.25 * math.sin(2 * pose[0] + pose[1]) * math.cos(pose[2])
                m = (m[0] * f, m[1] * f, m[2])
            a_before, _ = synth_reading(*self.pose(max(0.0, k - 0.17)))
            still = norm(sub(a, a_before)) < 0.12 * 9.8
            m = tuple(x + self.rnd.gauss(0, 0.3) for x in m)
            a = tuple(x + self.rnd.gauss(0, 0.05) for x in a)
            if self.callback:
                self.callback(Sample(t, a, m, still))
            stop.wait(1.0 / self.rate)


# --------------------------------------------------------------- engine ---
class Engine:
    """samples in, heading and accuracy out (the window shows them); the
    matrices' choice (see the top of this file). Runs in the main thread."""

    def __init__(self, source, settings, store):
        self.src, self.settings, self.store = source, settings, store
        self.cal = store.load(source.device_id) if source.ok else None
        # slow while the phone holds still (the noise averaged away: a calm
        # needle), fast as soon as the raw heading or the tilt moves off by
        # more than 3° (the needle follows the hand)
        self.up_s = Smoother(0.6)
        self.b_s = Smoother(0.8)
        self.g_ref = None
        self.heading = None      # degrees, magnetic or true as set
        self._mag_heading = None
        self.up = None
        self.accuracy = None
        self.calibrator = None   # while calibrating
        self.background = Calibrator(guided=False)   # quietly, while the compass is shown
        self.note = ''
        self._setup_accuracy()

    def accel_matrix(self):
        return self.settings.matrix('accel_matrix') or DEFAULT_ACCEL_MATRIX

    def mag_matrix(self):
        m = self.settings.matrix('mag_matrix')
        if m:
            return m
        if self.cal and self.cal.get('axes'):
            return self.cal['axes']
        return DEFAULT_MAG_MATRIX

    def _setup_accuracy(self):
        self.accuracy = Accuracy(self.cal['fit'].f, self.cal['dip']) if self.cal else None

    def calibrated(self):
        return self.cal is not None

    def _up(self, s):
        """(the up unit vector, still) or (None, False)"""
        if s.accel is None:
            return (0.0, 0.0, 1.0), True
        a = mat_vec(self.accel_matrix(), s.accel)
        n = norm(a)
        if n <= 0:
            return None, False
        self.g_ref = n if self.g_ref is None else self.g_ref + (n - self.g_ref) * 0.02
        still = s.still and abs(n / self.g_ref - 1) < 0.1
        return scale(a, 1 / n), still

    def feed(self, s):
        """one sample; True when the heading changed"""
        up, still = self._up(s)
        if up is None:
            return False
        if self.calibrator is not None:
            self.calibrator.add(s.mag, up, still, s.t)
            return False
        if self.cal is None:
            return False
        self.background.add(s.mag, up, still, s.t)
        b = mat_vec(self.mag_matrix(), self.cal['fit'].apply(s.mag))
        moving = self.heading is None or self.up is None or dot(up, self.up) < 0.9986
        if not moving:
            raw = heading(up, b)
            moving = raw is None or abs(wrap180(raw - self._mag_heading)) > 3.0
        self.up_s.tau = 0.12 if moving else 0.6
        self.b_s.tau = 0.15 if moving else 0.8
        up = unit(self.up_s(up, s.t))
        b = self.b_s(b, s.t)
        self.up = up
        h = heading(up, b)
        if h is None:
            return False
        self._mag_heading = h
        if self.settings.true_north:
            h = (h + (self.settings.declination or 0.0)) % 360
        self.heading = h
        if self.accuracy:
            self.accuracy.update(up, b, s.t)
        return True

    def start_calibration(self):
        self.calibrator = Calibrator(mag_m=self.mag_matrix())

    def cancel_calibration(self):
        self.calibrator = None

    def finish_calibration(self, calibrator=None):
        """fit, check the axes, store; returns a note (for the log).
        None if the readings make no sensible calibration."""
        c = calibrator or self.calibrator
        self.calibrator = None
        fit = c.result()
        if fit is None or not (FIELD_MIN < fit.f < FIELD_MAX) or fit.rms > 0.06:
            self.note = 'no sensible fit'
            return None
        note = '%s F %.1f µT rms %.3f bins %d spread %.3f' % (
            fit.kind, fit.f, fit.rms, c.bins, c.spread)
        axes = self.cal.get('axes') if self.cal else None
        if not self.settings.matrix('mag_matrix'):
            r, ok, info = find_axes(fit, c.pairs)
            note += '; axes ' + info + (' (taken)' if ok else ' (not sure, kept)')
            if ok:
                axes = r if r != DEFAULT_MAG_MATRIX else None
        mag_m = self.settings.matrix('mag_matrix') or axes or DEFAULT_MAG_MATRIX
        dips = sorted(dip_of(u, mat_vec(mag_m, fit.apply(m))) for u, m in c.pairs)
        dip = dips[len(dips) // 2] if len(dips) >= 10 else None
        if dip is not None:
            note += '; dip %.1f' % dip
            if not DIP_MIN < dip < DIP_MAX:
                note += ' (implausible: the axes are wrong)'
        self.note = note
        self.store.save(self.src.device_id, fit, dip, axes, note)
        self.cal = {'fit': fit, 'dip': dip, 'axes': axes, 'time': time.time()}
        self._setup_accuracy()
        self.background = Calibrator(guided=False)
        self.b_s = Smoother(0.8)
        return note

    def maybe_refine(self, now=None):
        """while the compass is shown the readings collect too; when they
        cover the sphere and the stored calibration has gone off (accuracy
        not good), they replace it. True if so."""
        bg = self.background
        if self.calibrator is not None or self.cal is None or self.accuracy is None:
            return False
        if self.accuracy.level >= 3 or len(bg.points) < 60:
            return False
        bg.update(now)
        if not bg.done():
            return False
        fit = bg.result()
        if fit is None or fit.rms > 0.03:
            return False
        return self.finish_calibration(bg) is not None


# ------------------------------------------------------- for the builders ---
USAGE = '''usage: compasslib.py COMMAND
  log SECONDS        the raw values while the phone is turned, ~15 lines a
                     second: "ax ay az mx my mz" counts (the accelerometer
                     averaged over the reads before and after the
                     magnetometer's, as sens-tumble.sh's format)
  fit LOG            calibrate from such a log (or mag-turn's "mx my mz"):
                     the fit, the coverage, the magnetometer's axes
  watch [CONFIG_DIR] the heading twice a second with the stored calibration
                     (CONFIG_DIR: the user's ~/.config/a13-compass when run
                     as root)'''


def _main(argv):
    import sys
    if len(argv) < 2:
        print(USAGE)
        return 2
    cmd = argv[1]
    if cmd == 'log':
        src = IIOSource(os.environ.get('A13_COMPASS_IIO') or IIO_ROOT)
        if not src.ok or not src.accel_dir:
            print('sensors not found', file=sys.stderr)
            return 1
        src.rate = 15.0
        end = time.monotonic() + float(argv[2] if len(argv) > 2 else 60)
        done = threading.Event()

        def cb(s):
            a = [round(v / k) for v, k in zip(s.accel, src.accel_scale)]
            m = [round(v / k) for v, k in zip(s.mag, src.mag_scale)]
            print('%d %d %d %d %d %d' % tuple(a + m), flush=True)
            if s.t > end:
                done.set()
        src.start(cb)
        done.wait()
        src.stop()
        return 0
    if cmd == 'fit':
        src = ReplaySource(argv[2])
        eng = Engine(src, Settings(os.devnull), CalibrationStore(os.devnull + '.x'))
        eng.store.save = lambda *a, **k: None
        eng.start_calibration()
        for s in src.all():
            eng.feed(s)
        c = eng.calibrator
        print('samples %d, kept %d, still %d; progress %.2f (bins %d, spread %.3f)' % (
            len(src.samples), len(c.points), len(c.pairs), c.update(0), c.bins, c.spread))
        fit = c.result()
        if fit:
            print('fit: %s, offset %s µT = %s counts, field %.1f µT, rms %.3f' % (
                fit.kind, ' '.join('%.1f' % v for v in fit.c),
                ' '.join('%.0f' % (v / 0.15) for v in fit.c), fit.f, fit.rms))
            r, ok, info = find_axes(fit, c.pairs)
            print('axes: %s -> %s' % (info, 'confident' if ok else 'not sure'))
        print('engine:', eng.finish_calibration(c))
        return 0
    if cmd == 'watch':
        if len(argv) > 2:
            os.environ['XDG_CONFIG_HOME'] = os.path.dirname(argv[2].rstrip('/'))
        src = IIOSource(os.environ.get('A13_COMPASS_IIO') or IIO_ROOT)
        if not src.ok:
            print('sensors not found', file=sys.stderr)
            return 1
        eng = Engine(src, Settings(), CalibrationStore())
        if not eng.calibrated():
            print('not calibrated for %s (%s)' % (src.device_id, eng.store.path))
            return 1
        last = [0.0]

        def cb(s):
            if eng.feed(s) and s.t - last[0] > 0.5:
                last[0] = s.t
                up, b = eng.up, eng.b_s.v
                print('%5.1f° %-2s  |B| %.1f µT  dip %.1f°  tilt %.0f°  accuracy %d' % (
                    eng.heading, direction(eng.heading)[0], norm(b), dip_of(up, b),
                    math.degrees(math.acos(max(-1.0, min(1.0, up[2])))), eng.accuracy.level),
                    flush=True)
        src.start(cb)
        try:
            while True:
                time.sleep(1)
        except KeyboardInterrupt:
            src.stop()
        return 0
    print(USAGE)
    return 2


if __name__ == '__main__':
    import sys
    sys.exit(_main(sys.argv))
