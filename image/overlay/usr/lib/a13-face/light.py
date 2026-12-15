# SPDX-License-Identifier: GPL-2.0-or-later
# The screen's light as a second liveness sign of face unlock, and the
# screen as a fill light (own code, plain Python: no numpy on the phone).
#
# While a face is checked, a luminous band lies along the screen's edge (a
# thin bright line at the very edge with a soft glow inward, rounded ends)
# and runs along the edge from stop to stop in an order drawn at random for
# this attempt: the top, the bottom, the sides, the corners (a corner: the
# band bends round it, half on each edge). The face's shading answers each
# stop:
# - a real face is a 3D surface: with the band at the bottom of the screen
#   the underside of the nose, the eye sockets under the brows and the
#   chin catch it and the forehead much less; from the top it is the other
#   way round; from a side, the cheek and the side of the nose on that
#   side. Each patch of skin answers by its own normal;
# - a photo (paper, or a screen turned off) is flat: one normal for all of
#   it. It brightens too, but as a smooth gradient over the whole face
#   (the parts nearer the band get more);
# - a video on another screen shines by itself: it hardly answers at all,
#   and it cannot follow an order made up on the spot.
# The band rests at a stop until the camera has given LIGHT_FRAMES clean
# frames of it (a13-faced counts them by the frames' own timestamps and
# then tells the Shell to move on; LIGHT_HOLD_MAX_MS at most), so a slow
# camera (a dark room, a high gain) or a slow engine only makes the stops
# longer, never empty.
# The engine measures the face's brightness in a grid of cells (flag 256:
# 6 x 8 squares of 0.3 eye distances in the face's own frame, linear
# brightness), frame by frame. Here the frames whose whole exposure fell
# into a stop's rest (the Shell reports when it painted each stop) are
# averaged per stop, and the cells' log brightness over the stops is split:
#   nuisance: per stop the camera's exposure and gain and the band's total
#         light; per cell its skin's colour and a slow drift (e.g. the head
#         turning in the room's own light);
#   smooth:  per stop any smooth shape over the face (1, u, v, u2, uv, v2):
#         all a plane (a photo, near or far, tilted, bent a little) can
#         answer with, and a head's broad curve too;
#   relief:  the rest. A face in relief answers here (the nose's sides and
#         underside, the eye sockets, the brows, the lips, the chin), and
#         the generic face's light (the normals of an average face, turned
#         like the face, any ambient-to-band ratio) should explain it.
# The decision, all of:
# - the face answers at all: the smooth answer over the noise of a stop's
#   mean (Fflat, the noise from the frames within a stop) >= LIGHT_F, and
#   it follows the band (rs: its correlation with the band's smooth light
#   on the face) >= LIGHT_RS. Else 'none': a self-lit screen, a room too
#   bright for the screen to matter, or changes the band did not cause
#   (a video of a moving face);
# - the relief answers: its rms >= LIGHT_RELIEF of the smooth answer's
#   (relief). Else 'flat': a photo, flat or bent;
# - and the way a face does: the generic face's light explains it (r, a
#   correlation, >= LIGHT_R) and it stands out of the noise (>= LIGHT_SNR
#   times). Else 'weak': relief, but not a face's (a glossy print's
#   glare, a tone curve that is not the one assumed), or too near the
#   noise.
# 'frames': too few clean frames. 'weak', 'frames' and 'none' get a second
# sequence (stops drawn anew); the second answer counts.
# Because every frame loses its own mean, the camera's exposure, gain and
# white balance may change from frame to frame: only the pattern over the
# face counts (the soft IPA cannot hold its exposure).
# The geometry: the phone's screen (SCREEN_MM, corners rounded CORNER_MM)
# with the front camera at CAMERA_MM from its top left corner; the face's
# distance from its eyes' distance in the picture (63 mm between the eyes)
# and the camera's focal length (CAM_F pixels for a picture 480 wide).
import math
import random

# ---- the decision (config lines of /etc/a13-face.conf, same names) ----
LIGHT = 'auto'             # auto: when the room is dim enough; off; require: always
LIGHT_MAX_LUX = 150.0      # auto: the light test runs at this ambient light or below
LIGHT_UNKNOWN = 'apply'    # the ambient light not known (no exposure numbers): apply or skip
FILL = 'yes'               # the screen lights a face in the dark: yes or no (FillJudge)
FILL_FACE = 0.035          # dark: the face's linear brightness below this with the camera
                           # at its limits
FILL_LUMA = 0.12           # no face seen: the picture's mean brightness (as shown, 0..1) below this
FILL_LUX = 0.0             # dark too: rough lux at or below this (0: only FILL_FACE counts)
FILL_WAIT_MS = 500.0       # a dark picture with the camera's limits not shown (no exposure
                           # numbers, or the exposure still moving): the fill after this long
CAM_EXP_MAX_MS = 16.6      # the camera's limits: its longest exposure (the front camera's
CAM_GAIN_MAX = 16.0        # 800x600 mode at 60 fps: 1264 lines) and highest gain
LUX_K = 37000.0            # rough lux = LUX_K x face brightness / (exposure ms x gain):
                           # NOT calibrated (the phone's journal lines are for that)
LIGHT_F = 25.0             # the face answers the band at all: its smooth answer over the noise
LIGHT_RS = 0.7             # and that answer follows the band (correlation)
LIGHT_RELIEF = 0.045       # live: the relief's answer at least this share of the smooth one
LIGHT_SNR = 3.0            # and this many times the noise
LIGHT_R = 0.25             # and the generic face's light explains this much of it (correlation)
LIGHT_STOPS = 5            # stops per sequence
LIGHT_FRAMES = 3           # clean frames per stop: the band rests until the camera gave them
LIGHT_HOLD_MS = 100        # the band rests at least this long at a stop
LIGHT_HOLD_MAX_MS = 700    # and at most this long (then it moves on, frames or not)
LIGHT_GLIDE_MS = 220       # its glide half way round the edge (shorter ways faster)
LIGHT_SETTLE_MS = 60       # light is on the face this long after the Shell painted a stop
                           # (the next refresh, the panel's scan, its liquid crystal)
LIGHT_LEVEL = 1.0          # the backlight during the sequence (share of its range, at least)
FILL_LEVEL = 1.0           # and with the fill light (a dark room: the face needs all of it)
MIRROR = 'auto'            # the camera's picture is mirrored: yes, no, auto (both tried)
UPRIGHT_TURN = 'auto'      # the engine's turn of a face in front of the phone held upright;
                           # auto: the face is upright against the phone (as one holds it)
CAM_F = 500.0              # the front camera's focal length, px, for a picture 480 wide
SCREEN_MM = (68.6, 152.9)  # the screen's active area
CAMERA_MM = (34.3, 3.0)    # the camera's lens from the screen's top left corner
IPD_MM = 63.0              # the eyes' distance of an average adult
# the band (faceLight.js paints the same, from the plan's "band"): its
# spine lies on the screen's edge (a rounded rectangle, corners CORNER_MM),
# BAND_LEN_MM long. Its light, the brighter of (a soft union):
# - a bright core: 1 up to BAND_CORE_MM from the spine, easing to 0 over
#   BAND_SOFT_MM more (a thin line), fading in and out over BAND_TAPER_MM
#   inside and outside each end (soft ends, no edge);
# - a glow inward: BAND_HALO x (1 - d / BAND_DEPTH_MM)^3, d the depth from
#   the edge taken round corners of BAND_ROUND_MM (so the glow bends round
#   a corner without a crease), fading over BAND_ENDS_MM past the band's ends
BAND_LEN_MM = 115.0
BAND_CORE_MM = 1.2
BAND_SOFT_MM = 2.0
BAND_TAPER_MM = 12.0
BAND_DEPTH_MM = 30.0
BAND_HALO = 0.65
BAND_ROUND_MM = 24.0
BAND_ENDS_MM = 18.0
CORNER_MM = 6.0            # the edge's corners (the panel's own are rounder than its pixels)

# the engine's cells (engine.cpp light_cells)
CELL_COLS, CELL_ROWS = 6, 8
CELL_U0, CELL_V0, CELL_STEP = -0.9, -0.75, 0.3

# where the glow rests (its centre on the screen's edge), in shares of the
# screen's width and height, x to the right as one looks at the screen;
# faceUnlock.js paints the same names
STOPS = {
    'T': (0.5, 0.0), 'B': (0.5, 1.0), 'L': (0.0, 0.5), 'R': (1.0, 0.5),
    'TL': (0.0, 0.0), 'TR': (1.0, 0.0), 'BL': (0.0, 1.0), 'BR': (1.0, 1.0),
}
TOP = {'T', 'TL', 'TR'}
BOTTOM = {'B', 'BL', 'BR'}
LEFT = {'L', 'TL', 'BL'}
RIGHT = {'R', 'TR', 'BR'}

# the ambient-to-glow ratios tried (in units of the glow's mean light on the face)
GAMMAS = (0.05, 0.15, 0.4, 1.0, 2.5, 6.0, 15.0)
# the generic face's turns tried (degrees): yaw and pitch
HEAD_YAW = (-12.0, 0.0, 12.0)
HEAD_PITCH = (-10.0, 0.0, 10.0)
# the smooth shapes a stop's answer may have without counting (6: up to u2, uv, v2)
SMOOTH_SHAPES = 6
# each cell may drift over the sequence (the head turning in the room's light)
CELL_TREND = True


def _smoothstep(a, b, x):
    t = min(max((x - a) / (b - a), 0.0), 1.0)
    return t * t * (3 - 2 * t)


def band_core(r):
    """the band's core (0..1) at r mm from its spine"""
    return 1.0 - _smoothstep(BAND_CORE_MM, BAND_CORE_MM + BAND_SOFT_MM, r)


def band_glow(d, ds):
    """the band's glow (0..BAND_HALO) at the depth d mm from the edge and
    ds mm (along the edge) past the band's nearer end (0 beside it)"""
    if d >= BAND_DEPTH_MM:
        return 0.0
    return BAND_HALO * (1 - max(d, 0.0) / BAND_DEPTH_MM) ** 3 * (1 - _smoothstep(0.0, BAND_ENDS_MM, ds))


def round_rect_place(x, y, w, h, R):
    """(depth inside, place along the edge) of (x, y) against the rounded
    rectangle w x h with corners R, its place walked as edge_path's"""
    a, b, q = w - 2 * R, h - 2 * R, math.pi * R / 2
    cx, cy = x - w / 2, y - h / 2
    qx, qy = abs(cx) - (w / 2 - R), abs(cy) - (h / 2 - R)
    if qx > 0 and qy > 0:
        d = R - math.hypot(qx, qy)
        # the corner: 0 TR, 1 BR, 2 BL, 3 TL
        k = (0 if cy < 0 else 1) if cx > 0 else (2 if cy > 0 else 3)
        ox, oy = (w - R if cx > 0 else R), (h - R if cy > 0 else R)
        th0 = -math.pi / 2 + k * math.pi / 2
        t = (math.atan2(y - oy, x - ox) - th0 + math.pi) % (2 * math.pi) - math.pi
        return d, (a, a + q + b, 2 * a + 2 * q + b, 2 * a + 3 * q + 2 * b)[k] + min(max(t, 0.0), math.pi / 2) * R
    if qx > qy:
        d = R - qx
        if cx > 0:
            return d, a + q + min(max(y - R, 0.0), b)
        return d, 2 * a + 3 * q + b + min(max(h - R - y, 0.0), b)
    d = R - qy
    if cy < 0:
        return d, min(max(x - R, 0.0), a)
    return d, a + 2 * q + b + min(max(w - R - x, 0.0), a)


def along_in(s, tail, head, per):
    """how far (along the edge) s lies inside the band [tail, head] from
    its nearer end (< 0: past it)"""
    u = (s - tail) % per
    n = head - tail
    return min(u, n - u) if u <= n else -min(u - n, per - u)


def band_light(x, y, tail, head):
    """the band's light (0..1) at (x, y) mm on the screen, its spine from
    tail to head (places on edge()'s path); faceLight.js paints this"""
    path, per, rc = edge()
    core = band_core(spine_dist(x, y, tail, head, path, per, rc))
    # the glow's own path (rounder corners): the band's ends placed on it
    W, H = SCREEN_MM
    gpath, gper, R = glow_edge()
    ends = _GLOW_ENDS.get((tail, head))
    if ends is None:
        ends = _GLOW_ENDS[(tail, head)] = tuple(round_rect_place(*point_on(path, per, rc, v), W, H, R)[1]
                                                for v in (tail, head))
    gt, gh = ends
    if gh < gt:
        gh += gper
    d, sg = round_rect_place(x, y, W, H, R)
    e = along_in(sg, gt, gh, gper)
    core *= _smoothstep(-BAND_TAPER_MM, BAND_TAPER_MM, e)
    glow = band_glow(d, max(-e, 0.0))
    return core + (1 - core) * glow


_GLOW_ENDS = {}


def point_on(path, per, rc, v):
    """the point at place v on the edge"""
    v %= per
    for kind, s0, s1, d in path:
        if s0 <= v <= s1:
            if kind == 'line':
                ax, ay, bx, by = d
                t = (v - s0) / (s1 - s0)
                return ax + (bx - ax) * t, ay + (by - ay) * t
            cx, cy, th0 = d
            ang = th0 + (v - s0) / rc
            return cx + rc * math.cos(ang), cy + rc * math.sin(ang)
    return path[0][3][0], path[0][3][1]


# ---- the screen's edge: a rounded rectangle, walked clockwise from the top
# left corner's end (faceLight.js walks it the same way) ---------------------------

def edge_path(w, h, rc):
    """the edge's pieces: ('line', s0, s1, (ax, ay, bx, by)) and ('arc', s0,
    s1, (cx, cy, angle at s0)), angles in picture axes (y down, clockwise)"""
    a, b, q = w - 2 * rc, h - 2 * rc, math.pi * rc / 2
    out, s = [], 0.0
    lines = [(rc, 0, w - rc, 0), (w, rc, w, h - rc), (w - rc, h, rc, h), (0, h - rc, 0, rc)]
    arcs = [(w - rc, rc), (w - rc, h - rc), (rc, h - rc), (rc, rc)]
    for k in range(4):
        n = a if k % 2 == 0 else b
        out.append(('line', s, s + n, lines[k]))
        s += n
        out.append(('arc', s, s + q, (*arcs[k], -math.pi / 2 + k * math.pi / 2)))
        s += q
    return out, s


def _prim_dist(x, y, prim, u0, u1, rc):
    """the distance from (x, y) to the part [u0, u1] of one edge piece"""
    kind, s0, s1, d = prim
    if kind == 'line':
        ax, ay, bx, by = d
        n = s1 - s0
        dx, dy = (bx - ax) / n, (by - ay) / n
        t = min(max((x - ax) * dx + (y - ay) * dy, u0 - s0), u1 - s0)
        return math.hypot(x - ax - dx * t, y - ay - dy * t)
    cx, cy, th0 = d
    t0, t1 = th0 + (u0 - s0) / rc, th0 + (u1 - s0) / rc
    phi = math.atan2(y - cy, x - cx)
    while phi < t0 - math.pi:
        phi += 2 * math.pi
    while phi >= t0 + math.pi:
        phi -= 2 * math.pi
    if t0 <= phi <= t1:
        return abs(math.hypot(x - cx, y - cy) - rc)
    return min(math.hypot(x - cx - rc * math.cos(t), y - cy - rc * math.sin(t)) for t in (t0, t1))


def spine_dist(x, y, tail, head, path, per, rc):
    """the distance from (x, y) to the band's spine: the edge from s = tail
    to s = head (head - tail < the perimeter; any s, taken round)"""
    best = 1e9
    for shift in (-per, 0.0, per):
        for prim in path:
            u0, u1 = max(prim[1], tail + shift), min(prim[2], head + shift)
            if u0 <= u1:
                best = min(best, _prim_dist(x, y, prim, u0, u1, rc))
    return best


def s_of_point(x, y, path, rc):
    """the place on the edge nearest to (x, y)"""
    best = (1e9, 0.0)
    for prim in path:
        kind, s0, s1, d = prim
        if kind == 'line':
            ax, ay, bx, by = d
            n = s1 - s0
            dx, dy = (bx - ax) / n, (by - ay) / n
            t = min(max((x - ax) * dx + (y - ay) * dy, 0.0), n)
            c = (math.hypot(x - ax - dx * t, y - ay - dy * t), s0 + t)
        else:
            cx, cy, th0 = d
            phi = math.atan2(y - cy, x - cx)
            while phi < th0 - math.pi / 4 - 1e-9:
                phi += 2 * math.pi
            while phi > th0 + 2 * math.pi - math.pi / 4:
                phi -= 2 * math.pi
            t = min(max(phi - th0, 0.0), math.pi / 2) * rc
            ang = th0 + t / rc
            c = (math.hypot(x - cx - rc * math.cos(ang), y - cy - rc * math.sin(ang)), s0 + t)
        best = min(best, c)
    return best[1]


# ---- the generic face ---------------------------------------------------------------
# Height towards the camera of an average face, in eye distances, over the
# face's own frame (u from the first eye to the second, v down, the eyes'
# middle at 0, 0): a broad ellipsoid (the head), the eye sockets, the brow
# ridge, the nose (a ridge growing to the tip, a steep underside), the
# cheekbones, the lips and the chin. Only its normals matter, roughly.

def _g(x, s):
    return math.exp(-x * x / (2 * s * s))


def _smooth(x, a, b):
    t = min(max((x - a) / (b - a), 0.0), 1.0)
    return t * t * (3 - 2 * t)


def face_height(u, v):
    a, b, c, v0 = 1.10, 1.45, 1.25, 0.35
    q = (u / a) ** 2 + ((v - v0) / b) ** 2
    h = c * (math.sqrt(max(1 - q, 0.0)) - 1)
    h -= 0.16 * _g(abs(u) - 0.5, 0.20) * _g(v - 0.02, 0.15)          # eye sockets
    h += 0.10 * _g(v + 0.24, 0.09) * _g(u, 0.65)                     # brow ridge
    tip = 0.58
    hn = 0.42 * (_smooth(v, -0.12, tip) if v <= tip else _g(v - tip, 0.07))
    su = 0.09 + 0.10 * _smooth(v, 0.25, 0.62)
    h += hn * _g(u, su)                                              # nose
    h += 0.07 * _g(abs(u) - 0.58, 0.18) * _g(v - 0.48, 0.15)         # cheekbones
    h += 0.09 * _g(u, 0.33) * _g(v - 1.12, 0.14)                     # lips
    h += 0.08 * _g(u, 0.26) * _g(v - 1.58, 0.13)                     # chin
    return h


def face_normal(u, v, e=0.02):
    """the outward normal (u, v, towards the camera), unit length"""
    hu = (face_height(u + e, v) - face_height(u - e, v)) / (2 * e)
    hv = (face_height(u, v + e) - face_height(u, v - e)) / (2 * e)
    n = math.sqrt(hu * hu + hv * hv + 1)
    return (-hu / n, -hv / n, 1 / n)


def cell_centre(i):
    r, c = divmod(i, CELL_COLS)
    return CELL_U0 + (c + 0.5) * CELL_STEP, CELL_V0 + (r + 0.5) * CELL_STEP


def _cell_normal(i):
    """a cell's normal: the mean of its surface's normals (3 x 3 samples)"""
    u0, v0 = cell_centre(i)
    sx = sy = sz = 0.0
    for du in (-1, 0, 1):
        for dv in (-1, 0, 1):
            n = face_normal(u0 + du * CELL_STEP / 3, v0 + dv * CELL_STEP / 3)
            sx, sy, sz = sx + n[0], sy + n[1], sz + n[2]
    m = math.sqrt(sx * sx + sy * sy + sz * sz)
    return sx / m, sy / m, sz / m


NCELLS = CELL_COLS * CELL_ROWS
CELL_UV = [cell_centre(i) for i in range(NCELLS)]
CELL_H = [face_height(*CELL_UV[i]) for i in range(NCELLS)]
CELL_N = [_cell_normal(i) for i in range(NCELLS)]
# cells inside the face (the rest is hair, ears or background)
CELL_IN = [((u / 0.98) ** 2 + ((v - 0.42) / 1.28) ** 2) <= 1.0 for u, v in CELL_UV]


def region(i):
    """the journal's face regions (image sides: cheekL is the picture's left)"""
    u, v = CELL_UV[i]
    if v < -0.3:
        return 'forehead'
    if v < 0.15:
        return 'eyes'
    if v < 1.0:
        if abs(u) <= 0.35:
            return 'nose' if v < 0.8 else 'mouth'
        return 'cheekL' if u < 0 else 'cheekR'
    return 'chin'


REGIONS = ('forehead', 'eyes', 'cheekL', 'nose', 'cheekR', 'mouth', 'chin')


# ---- the plan ----------------------------------------------------------------------

def _corr(a, b):
    n = len(a)
    ma, mb = sum(a) / n, sum(b) / n
    sa = math.sqrt(sum((x - ma) ** 2 for x in a))
    sb = math.sqrt(sum((x - mb) ** 2 for x in b))
    if sa < 1e-9 or sb < 1e-9:
        return 0.0
    return sum((x - ma) * (y - mb) for x, y in zip(a, b)) / (sa * sb)


def make_plan(rng=None):
    """the stops of one sequence in a random order: the top and the bottom
    at least twice each, both sides at least once, and an order that does
    not drift from top to bottom (or side to side) with the time (a slow
    drift of the face's own light must not look like the answer)"""
    rng = rng or random.SystemRandom()
    names = list(STOPS)
    k = max(4, min(LIGHT_STOPS, len(names)))
    for _ in range(5000):
        seq = rng.sample(names, k)
        s = set(seq)
        if len(s & TOP) < 2 or len(s & BOTTOM) < 2 or not s & LEFT or not s & RIGHT:
            continue
        t = list(range(k))
        if abs(_corr(t, [STOPS[n][1] for n in seq])) > 0.5:
            continue
        if abs(_corr(t, [STOPS[n][0] for n in seq])) > 0.6:
            continue
        return seq
    return ['T', 'BR', 'L', 'B', 'TR'][:k]


# ---- the light on the face -------------------------------------------------------------

_EDGE = {}


def edge():
    """the screen's edge (mm): its pieces, perimeter, corner radius"""
    key = (SCREEN_MM, CORNER_MM)
    if key not in _EDGE:
        path, per = edge_path(SCREEN_MM[0], SCREEN_MM[1], CORNER_MM)
        _EDGE[key] = (path, per, CORNER_MM)
    return _EDGE[key]


def glow_edge():
    """the glow's edge: the screen's with corners of BAND_ROUND_MM"""
    key = ('glow', SCREEN_MM, BAND_ROUND_MM)
    if key not in _EDGE:
        path, per = edge_path(SCREEN_MM[0], SCREEN_MM[1], BAND_ROUND_MM)
        _EDGE[key] = (path, per, BAND_ROUND_MM)
    return _EDGE[key]


def stop_place(stop):
    """a stop's place on the edge (mm along it from the top left corner)"""
    path, per, rc = edge()
    return s_of_point(STOPS[stop][0] * SCREEN_MM[0], STOPS[stop][1] * SCREEN_MM[1], path, rc)


def band_plan():
    """the band's numbers for the Shell (mm; it scales them to its pixels)"""
    return {'len': BAND_LEN_MM, 'core': BAND_CORE_MM, 'soft': BAND_SOFT_MM, 'taper': BAND_TAPER_MM,
            'depth': BAND_DEPTH_MM,
            'halo': BAND_HALO, 'round': BAND_ROUND_MM, 'ends': BAND_ENDS_MM, 'corner': CORNER_MM,
            'screen': list(SCREEN_MM)}


_POINTS = {}


def glow_points(stop, grid=3.0, cell=12.0):
    """the band at rest at a stop as weighted points on the screen (mm from
    the camera; x to the right of the screen as one looks at it, y down):
    its light on a grid of `grid` mm, gathered into squares of `cell` mm
    (each at its light's centre). Weights in full-white mm2."""
    key = (stop, grid, cell, SCREEN_MM, CAMERA_MM, BAND_LEN_MM, BAND_CORE_MM, BAND_SOFT_MM, BAND_TAPER_MM,
           BAND_DEPTH_MM, BAND_HALO, BAND_ROUND_MM, BAND_ENDS_MM, CORNER_MM)
    if key in _POINTS:
        return _POINTS[key]
    W, H = SCREEN_MM
    path, per, rc = edge()
    c = stop_place(stop)
    tail, head = c - BAND_LEN_MM / 2, c + BAND_LEN_MM / 2
    bins = {}
    nx, ny = int(round(W / grid)), int(round(H / grid))
    gx, gy = W / nx, H / ny
    for j in range(ny):
        y = (j + 0.5) * gy
        for i in range(nx):
            x = (i + 0.5) * gx
            w = band_light(x, y, tail, head) * gx * gy
            if w <= 0:
                continue
            k = (int(x // cell), int(y // cell))
            b = bins.setdefault(k, [0.0, 0.0, 0.0])
            b[0] += w
            b[1] += w * x
            b[2] += w * y
    pts = [(bx / w - CAMERA_MM[0], by / w - CAMERA_MM[1], w) for w, bx, by in bins.values() if w > 1e-6]
    _POINTS[key] = pts
    return pts


def to_picture(x, y, delta, mirrored):
    """a point of the screen (mm from the camera) in the upright picture's
    axes: unmirrored, the screen's left (as one looks at it) is the
    picture's right (the camera looks back at the person); then the
    picture's turn against the phone held upright (delta, clockwise)"""
    px, py = (x if mirrored else -x), y
    for _ in range((delta // 90) % 4):
        px, py = -py, px            # 90 degrees clockwise, in picture axes (y down)
    return px, py


def _rot_yaw(n, yaw):
    c, s = math.cos(yaw), math.sin(yaw)
    return (c * n[0] + s * n[2], n[1], -s * n[0] + c * n[2])


def _rot_pitch(n, p):
    c, s = math.cos(p), math.sin(p)
    return (n[0], c * n[1] + s * n[2], -s * n[1] + c * n[2])


class Geometry:
    """the face in front of the camera, from the engine's cellgeo (the eyes'
    middle, distance (px) and angle in the upright picture), the picture's
    size and the engine's turn"""

    def __init__(self, cellgeo, size, rot):
        mx, my, eye_px, ang = cellgeo
        w, h = size
        self.f = CAM_F * w / 480.0
        self.d = self.f * IPD_MM / max(eye_px, 1.0)
        self.c = (w / 2.0, h / 2.0)
        self.mid = (mx, my)
        self.eye_px = eye_px
        self.ang = ang
        self.delta = (rot - int(UPRIGHT_TURN)) % 360 if rot is not None and UPRIGHT_TURN != 'auto' else 0

    def cell_points(self, cells, scale=1.0, depth=True):
        """the cells' centres in mm (camera axes: x right, y down, z away
        from it), for a face `scale` times a real one's size and distance"""
        d = self.d * scale
        x0 = (self.mid[0] - self.c[0]) / self.f * d
        y0 = (self.mid[1] - self.c[1]) / self.f * d
        ca, sa = math.cos(self.ang), math.sin(self.ang)
        unit = IPD_MM * scale
        out = []
        for i in cells:
            u, v = CELL_UV[i]
            out.append((x0 + unit * (u * ca - v * sa), y0 + unit * (u * sa + v * ca),
                        d - (unit * CELL_H[i] if depth else 0.0)))
        return out

    def turn_normal(self, n):
        """a normal in the face's frame (u, v, towards the camera) in camera axes"""
        ca, sa = math.cos(self.ang), math.sin(self.ang)
        return (n[0] * ca - n[1] * sa, n[0] * sa + n[1] * ca, -n[2])


_GLOW = {}


def irradiance(geo, stops, normals, points, mirrored):
    """E[k][j]: the glow's light at stop k on cell j (Lambertian: the cosine
    at the skin, the cosine at the screen, over the distance squared), as a
    share of its mean over all"""
    E = []
    for s in stops:
        key = (s, geo.delta, mirrored)
        glow = _GLOW.get(key)
        if glow is None:
            glow = _GLOW[key] = [(*to_picture(x, y, geo.delta, mirrored), w) for x, y, w in glow_points(s)]
        row = []
        for (px, py, pz), n in zip(points, normals):
            e = 0.0
            for lx, ly, w in glow:
                dx, dy, dz = lx - px, ly - py, -pz
                r2 = dx * dx + dy * dy + dz * dz
                r = math.sqrt(r2)
                cos_skin = (n[0] * dx + n[1] * dy + n[2] * dz) / r
                if cos_skin > 0:
                    e += w * cos_skin * (pz / r) / r2
            row.append(e)
        E.append(row)
    m = sum(map(sum, E)) / (len(E) * len(E[0]))
    return [[e / m for e in row] for row in E] if m > 0 else E


# ---- the fit -----------------------------------------------------------------------------

def _basis(cells):
    """the smooth shapes over the face (1, u, v, u2, uv, v2 at the cells'
    places), orthonormal: a plane's light is one of them, near enough"""
    vecs = []
    fs = (lambda u, v: 1.0, lambda u, v: u, lambda u, v: v,
          lambda u, v: u * u, lambda u, v: u * v, lambda u, v: v * v)
    for f in fs[:SMOOTH_SHAPES]:
        x = [f(*CELL_UV[j]) for j in cells]
        for q in vecs:
            dq = sum(a * b for a, b in zip(x, q))
            x = [a - dq * b for a, b in zip(x, q)]
        n = math.sqrt(sum(a * a for a in x))
        if n > 1e-9:
            vecs.append([a / n for a in x])
    return vecs


def project(M, t, basis=None):
    """M (stops x cells) without the nuisance: per cell a constant and a
    slope over the stops' times (its colour, a slow drift), per stop a
    constant (the camera's exposure, the glow's total light) or, with a
    basis, any of its smooth shapes. Exact in one pass: each column off its
    line over the times, then each row off the shapes (both sets of
    matrices are spanned by outer products: the projections commute)."""
    K, C = len(M), len(M[0])
    tm = sum(t) / K
    tc = [x - tm for x in t]
    tt = sum(x * x for x in tc) or 1.0
    R = [[0.0] * C for _ in range(K)]
    for j in range(C):
        col = [M[k][j] for k in range(K)]
        a = sum(col) / K
        b = sum(x * y for x, y in zip(col, tc)) / tt if CELL_TREND else 0.0
        for k in range(K):
            R[k][j] = col[k] - a - b * tc[k]
    for k in range(K):
        if basis is None:
            m = sum(R[k]) / C
            R[k] = [x - m for x in R[k]]
        else:
            row = R[k]
            for q in basis:
                dq = sum(a * b for a, b in zip(row, q))
                row = [a - dq * b for a, b in zip(row, q)]
            R[k] = row
    return R


def _dot(A, B):
    return sum(x * y for ra, rb in zip(A, B) for x, y in zip(ra, rb))


def exposure_span(f, period_s):
    """when a frame's light was gathered (s, monotonic): its first line's
    exposure start to its end. f: 'ts' (the frame's end, monotonic ns:
    libcamera's SensorTimestamp, which our camsv driver takes when the
    frame is written), 'exp' (exposure, s, or None). The readout counts as
    a whole frame period (a safe bound)."""
    end = f['ts'] / 1e9
    exp = f.get('exp')
    exp = period_s if exp is None else min(exp, period_s)
    return end - period_s - exp, end


def clean_after(f, arrive_us, period_s, settle_ms=None):
    """the frame's whole exposure came after the stop was on the face"""
    settle = (LIGHT_SETTLE_MS if settle_ms is None else settle_ms) / 1000.0
    return exposure_span(f, period_s)[0] >= arrive_us / 1e6 + settle


def assign(frames, shown, period_s, settle_ms=None):
    """the frames whose whole exposure fell into a stop's rest. frames:
    dicts with 'ts', 'exp' (exposure_span), 'cells'; shown: [(arrive us,
    leave us)] per stop (the Shell painted the band at rest there, and
    moved on)."""
    out = [[] for _ in shown]
    for f in frames:
        if not f.get('cells'):
            continue
        start, end = exposure_span(f, period_s)
        for k, (a, b) in enumerate(shown):
            if a is None or b is None:
                continue
            if clean_after(f, a, period_s, settle_ms) and end <= b / 1e6:
                out[k].append(f)
                break
    return out


def evaluate(stops, per_stop, geo):
    """the light test over the frames of each stop (from assign()): a dict
    with the decision ('live', 'flat', 'none', 'weak', 'frames'), the
    scores and the journal's numbers.
    The answer is split in two: its smooth part (per stop a smooth shape
    over the face: what a plane, a photo, answers with, and also most of
    a head's broad curve) and the rest (the nose, the eye sockets, the
    brows, the lips, the chin: what only a face in relief answers with).
      Fflat:  the smooth answer over the noise: does the face answer;
      rs:     the smooth answer's correlation with the glow's smooth light;
      relief: the rest's rms against the smooth part's;
      F3, r:  what the generic face's light explains of the rest (over
              what it leaves, and as a correlation).
    The noise comes from the frames within a stop (the same light on them)."""
    res = {'decision': 'frames', 'F3': 0.0, 'Fflat': 0.0, 'r': 0.0, 'relief': 0.0, 'rs': 0.0,
           'frames': [len(p) for p in per_stop], 'amp': {}, 'fit': ''}
    used = [k for k, p in enumerate(per_stop) if p]
    names = [stops[k] for k in used]
    if len(used) < 4 or not set(names) & TOP or not set(names) & BOTTOM or geo is None:
        return res
    # the cells seen (not clipped) in every frame used
    frames = [f for k in used for f in per_stop[k]]
    cells = [j for j in range(NCELLS) if CELL_IN[j] and all(f['cells'][j] > 1e-4 for f in frames)]
    if len(cells) < 16:
        res['fit'] = f'{len(cells)} cells'
        return res
    # per frame the log brightness without the frame's own mean (exposure,
    # gain, the glow's total light); per stop the mean of its frames; the
    # noise from each frame's difference to its stop's mean
    Y, t = [], []
    within, wdof, inv_n = 0.0, 0, 0.0
    C = len(cells)
    stop_rows = {}
    for k in used:
        rows = []
        for f in per_stop[k]:
            logs = [math.log(f['cells'][j]) for j in cells]
            m = sum(logs) / C
            rows.append([x - m for x in logs])
        stop_rows[k] = rows
    # a frame lit by two stops (the light came later than LIGHT_SETTLE_MS
    # allows, the panel slower) or blurred stands out of its stop's others:
    # off, when it is far further from their median than frames usually are
    # (at most one per stop, two always kept)
    def dist(r, med):
        return math.sqrt(sum((a - b) ** 2 for a, b in zip(r, med)) / C)
    meds = {k: [sorted(col)[len(col) // 2] for col in zip(*rows)] for k, rows in stop_rows.items()}
    ds = sorted(dist(r, meds[k]) for k, rows in stop_rows.items() if len(rows) >= 3 for r in rows)
    dropped = 0
    if ds:
        typical = ds[len(ds) // 2]
        for k, rows in stop_rows.items():
            if len(rows) >= 3:
                far = max(range(len(rows)), key=lambda i: dist(rows[i], meds[k]))
                if dist(rows[far], meds[k]) > 3.0 * typical:
                    del rows[far]
                    per_stop[k] = [f for i, f in enumerate(per_stop[k]) if i != far]
                    dropped += 1
    res['dropped'] = dropped
    for k in used:
        rows = stop_rows[k]
        n = len(rows)
        mean = [sum(r[i] for r in rows) / n for i in range(C)]
        within += sum((r[i] - mean[i]) ** 2 for r in rows for i in range(C))
        wdof += (n - 1) * (C - 1)
        inv_n += 1.0 / n
        Y.append(mean)
        t.append(sum(f['ts'] for f in per_stop[k]) / n / 1e9)
    K = len(Y)
    # the noise of a stop's mean (per cell value)
    noise = within / wdof * inv_n / K if wdof else None
    B = _basis(cells)
    Yp = project(Y, t)
    Yr = project(Y, t, B)
    all_, rest = _dot(Yp, Yp), _dot(Yr, Yr)
    kc = K - (2 if CELL_TREND else 1)
    dof_s = max(kc * (len(B) - 1), 1)
    dof_r = max(kc * (C - len(B)), 2)
    if noise is None:
        noise = rest / dof_r            # one frame per stop: the rest is all noise, at worst
    noise = max(noise, 1e-12)
    res['Fflat'] = (all_ - rest) / noise / dof_s
    res['smooth_rms'] = math.sqrt(max(all_ - rest, 0.0) / dof_s)
    res['rest_rms'] = math.sqrt(rest / dof_r)
    res['noise_rms'] = math.sqrt(noise)
    # the generic face, turned a little, mirrored or not, at the ambient-to-glow ratios
    mirrors = (False, True) if MIRROR == 'auto' else (MIRROR == 'yes',)
    pts = geo.cell_points(cells)
    best = (0.0, None, '', 0.0)
    Ys = [[a - b for a, b in zip(ra, rb)] for ra, rb in zip(Yp, Yr)]
    ss = _dot(Ys, Ys)
    smooth_r = 0.0
    for yaw in HEAD_YAW:
        for pitch in HEAD_PITCH:
            normals = [geo.turn_normal(_rot_pitch(_rot_yaw(CELL_N[j], math.radians(yaw)),
                                                  math.radians(pitch))) for j in cells]
            for mir in mirrors:
                E = irradiance(geo, names, normals, pts, mir)
                for g in GAMMAS:
                    Lg = [[math.log(g + e) for e in row] for row in E]
                    T = project(Lg, t, B)
                    # the smooth part: does it follow the glow at all
                    Ts = [[a - b for a, b in zip(ra, rb)] for ra, rb in zip(project(Lg, t), T)]
                    st = _dot(Ts, Ts)
                    sy = _dot(Ys, Ts)
                    if st > 1e-12 and sy > 0 and ss > 0:
                        smooth_r = max(smooth_r, sy / math.sqrt(st * ss))
                    tt = _dot(T, T)
                    yt = _dot(Yr, T)
                    if tt <= 1e-12 or yt <= 0:
                        continue
                    expl = yt * yt / tt
                    f = expl / max((rest - expl) / (dof_r - 1), noise)
                    if f > best[3]:
                        best = (expl, g, f'yaw {yaw:+.0f} pitch {pitch:+.0f} mirror {"yes" if mir else "no"} '
                                f'gamma {g} scale {yt / tt:.2f}', f)
    expl = best[0]
    res['rs'] = smooth_r
    res['F3'] = best[3]
    res['r'] = math.sqrt(expl / rest) if rest > 0 else 0.0
    res['fit'] = (f'{best[2] or "no fit"}; {C} cells, {dropped} frames off, noise {res["noise_rms"] * 100:.2f}%, smooth '
                  f'{res["smooth_rms"] * 100:.2f}%, relief {res["rest_rms"] * 100:.2f}%')
    # each region's swing over the stops (without the nuisance, % of its brightness)
    for name in REGIONS:
        idx = [i for i, j in enumerate(cells) if region(j) == name]
        if idx:
            vals = [sum(Yp[k][i] for i in idx) / len(idx) for k in range(K)]
            res['amp'][name] = (max(vals) - min(vals)) * 100
    res['relief'] = res['rest_rms'] / max(res['smooth_rms'], 1e-12)
    snr = res['rest_rms'] / res['noise_rms']
    if res['Fflat'] < LIGHT_F or res['rs'] < LIGHT_RS:
        res['decision'] = 'none'
    elif res['relief'] < LIGHT_RELIEF:
        res['decision'] = 'flat'
    elif snr >= LIGHT_SNR and res['r'] >= LIGHT_R:
        res['decision'] = 'live'
    else:
        res['decision'] = 'weak'
    return res


# ---- the room's light -------------------------------------------------------------------

def face_brightness(cells):
    """the face's linear brightness: the median of its cells inside the face"""
    vals = sorted(c for i, c in enumerate(cells or []) if CELL_IN[i] and c > 0)
    return vals[len(vals) // 2] if vals else None


def ambient_lux(face, exp_s, gain):
    """rough lux on the face from its brightness and the camera's exposure
    and gain (None when one of them is not known)"""
    if face is None or not exp_s or not gain:
        return None
    return LUX_K * face / (exp_s * 1000.0 * gain)


def wants_light(lux):
    """whether the light test runs (LIGHT, the ambient light)"""
    if LIGHT == 'off':
        return False
    if LIGHT == 'require':
        return True
    if lux is None:
        return LIGHT_UNKNOWN == 'apply'
    return lux <= LIGHT_MAX_LUX


class FillJudge:
    """whether the screen lights the face, from the camera's frames as they
    come (feed() each one; its answer once: 'fill' or 'no').

    The camera is the only light meter, and its numbers lag: each attempt
    starts the camera anew with the exposure and gain the last use of the
    camera left in the sensor (a face check in the dark, the presence check
    in a pocket: often the limits), and libcamera's soft IPA reports for
    a frame what it wrote two frames before it (from the session's start
    values for the first three), while its exposure control moves in steps
    of a few frames. One early frame's brightness against its reported
    exposure and gain says little about the room. So:
    - a face bright enough (FILL_FACE, linear) on any frame: the camera
      sees it with the light there is (whatever the exposure, it can only
      get brighter up to the limits): no fill, at once. In a lit room the
      answer comes with the first face, no later than before;
    - a dark picture (the face below FILL_FACE, or rough lux at or below
      FILL_LUX; no face: the picture's mean below FILL_LUMA) with the
      camera at its limits (CAM_EXP_MAX_MS and CAM_GAIN_MAX, 5 % spare) on
      frames over CONFIRM_MS (past the session's start values and the
      sensor's delay): a dark room, the fill;
    - a dark picture with the exposure settled well below the limits (the
      same exposure x gain within STEADY over STEADY_MS, at most BELOW of
      the limits' product): there is light, the face is in shadow (a
      window behind it): no fill. (Settled nearer the limits: limits set
      wrong for this camera, say: the wait decides, so a dark room still
      gets its light);
    - a dark picture still after FILL_WAIT_MS from the first frame (no
      exposure numbers at all, or the exposure still moving): the fill
      (the soft IPA settles in about half a second; a picture still dark
      then needs the light to be seen at all).
    No face and a picture not dark: nothing decided yet (the face may come)."""

    CONFIRM_MS = 50.0          # dark at the limits this long: 3 frames at 60 fps
    STEADY = 0.06              # the soft IPA's own tolerance of a change it waits for
    STEADY_MS = 100.0          # 6 frames: its exposure would have moved in that time
    LIMIT = 0.95               # at the limits: this share of them or more
    BELOW = 0.5                # well below them: this share of their product or less

    def __init__(self):
        self.decision = None       # 'fill', 'no' or None (not yet)
        self.why = ''
        self.readings = 0
        self.t0 = None             # the first frame's time (ms)
        self.first = None          # the first, the last and the deciding frame's numbers (dicts)
        self.last = None
        self.at = None
        self._dark_since = None    # (ms) the first of the dark frames at the limits in a row
        self._steady = None        # (ms, exposure x gain) since the exposure did not change

    def feed(self, ts_ms, exp_s, gain, face=None, luma=None):
        """a frame: its time (ms, monotonic), the camera's exposure (s) and
        gain as reported (None or 0: not known), the face's linear
        brightness (face_brightness(); None: no face measured) and the
        picture's mean brightness. The decision when it is made now, else
        None (also after it was made)"""
        if self.decision is not None:
            return None
        self.readings += 1
        if self.t0 is None:
            self.t0 = ts_ms
        t = ts_ms - self.t0
        known = bool(exp_s) and bool(gain)
        total = exp_s * 1000.0 * gain if known else None
        limits = known and exp_s * 1000.0 >= self.LIMIT * CAM_EXP_MAX_MS and gain >= self.LIMIT * CAM_GAIN_MAX
        lux = ambient_lux(face, exp_s, gain)
        if face is not None:
            dark = face < FILL_FACE or (lux is not None and lux <= FILL_LUX)
        else:
            dark = luma is not None and luma < FILL_LUMA
        now = {'t': t, 'n': self.readings, 'exp': exp_s if known else None, 'gain': gain if known else None,
               'face': face, 'luma': luma, 'lux': lux, 'limits': limits}
        if self.first is None:
            self.first = now
        self.last = now
        if FILL != 'yes':
            return self._decide('no', 'FILL=no', now)
        if known:
            if self._steady is None or abs(total / self._steady[1] - 1.0) > self.STEADY:
                self._steady = (t, total)
        else:
            self._steady = None
        if not dark:
            self._dark_since = None
            if face is not None:
                return self._decide('no', 'lit', now)
            return None
        if limits:
            if self._dark_since is None:
                self._dark_since = t
            if t - self._dark_since >= self.CONFIRM_MS:
                return self._decide('fill', 'dark at the limits', now)
        else:
            self._dark_since = None
            if self._steady is not None and t - self._steady[0] >= self.STEADY_MS and \
                    total <= self.BELOW * CAM_EXP_MAX_MS * CAM_GAIN_MAX:
                return self._decide('no', 'settled below the limits', now)
        if t >= FILL_WAIT_MS:
            return self._decide('fill', 'dark after the wait' + ('' if known else ', no exposure numbers'), now)
        return None

    def _decide(self, decision, why, now):
        self.decision, self.why, self.at = decision, why, now
        return decision

    @staticmethod
    def _numbers(r):
        cam = (f'exp {r["exp"] * 1000:.1f} ms gain {r["gain"]:.2f}{" (limits)" if r["limits"] else ""}'
               if r['exp'] else 'exp ?')
        pic = f'face {r["face"]:.3f}' if r['face'] is not None else \
            (f'luma {r["luma"]:.3f}' if r['luma'] is not None else 'no picture')
        return f'{pic} {cam}'

    def describe(self):
        """the journal's numbers that made the decision (no picture, nothing
        about the face but its brightness): the deciding frame (its number
        and time after the first) and the first frame"""
        if self.readings == 0:
            return 'no frames'
        if self.decision is None:
            return (f'undecided: {self._numbers(self.last)}, frame {self.last["n"]} at {self.last["t"]:.0f} ms; '
                    f'first {self._numbers(self.first)}')
        s = f'{self.why}: {self._numbers(self.at)}, frame {self.at["n"]} at {self.at["t"]:.0f} ms'
        if self.at['n'] > 1:
            s += f'; first {self._numbers(self.first)}'
        return s


def summary(res, lux, fill, stops, exp_s, gain, face, timing='', fill_why=''):
    """the journal's line (timing: the sequence's own numbers, the daemon's;
    fill_why: FillJudge.describe())"""
    amb = 'ambient ' + (f'{lux:.0f} lx' if lux is not None else '?')
    cam = (f'exp {exp_s * 1000:.1f} ms gain {gain:.2f}' if exp_s and gain else 'exp ?') + \
        (f' face {face:.3f}' if face is not None else '')
    fl = f'fill {"on" if fill else "off"}' + (f' ({fill_why})' if fill_why else '')
    if res is None:
        what = f'stops {",".join(stops)}, light interrupted' if stops else 'light skipped'
        return f'{amb} ({cam}), {fl}, {what}'
    amp = ' '.join(f'{k} {v:.1f}%' for k, v in res['amp'].items())
    return (f'{amb} ({cam}), {fl}, stops {",".join(stops)}, frames '
            f'{"/".join(map(str, res["frames"]))}, amp {amp or "-"}, Fflat {res["Fflat"]:.1f} relief '
            f'{res["relief"]:.3f} rs {res["rs"]:.2f} F3 {res["F3"]:.1f} r {res["r"]:.2f} ({res["fit"]}'
            f'{", %.0f ms" % res["ms"] if "ms" in res else ""}){", " + timing if timing else ""}, '
            f'light {res["decision"]}')
