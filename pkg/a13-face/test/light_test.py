# SPDX-License-Identifier: GPL-2.0-or-later
# The screen-light test of a13-faced on the PC (not shipped): faces of
# OpenCV's public samples painted on surfaces, lit by the glow of the
# phone's screen at each stop of a random sequence, rendered as the camera
# sees them, through the real engine (flags 256/512: the light cells, the
# fast frames) and light.py's model.
# The light: each texel's albedo is the sample (gamma undone), lit by the
# room (a lamp above and to one side, plus an even part) and by the band
# along the screen's edge (light.glow_points, Lambertian, the cosine at the
# screen, the distance squared), with the surface's own normals; then the camera: the pose, its
# noise, a gain that jumps from frame to frame, the gamma, and JPEG-ish
# blocks (an 8x8 DCT quantised). The surfaces:
#   head      a face's relief (test_head: a head's ellipsoid, eye sockets,
#             brows, nose, cheekbones, lips, chin, each with its own size,
#             depth and place drawn per sample and seed: a population of
#             faces round the average, not light.py's generic face itself),
#             still, drifting, or turning by 8 degrees during the sequence;
#   blob      liveness.py's smooth head (no features; reported only);
#   flat      a photo (a plane) at the face's distance, or a smaller one held
#             nearer, tilted;
#   bent      a photo bent round a vertical axis;
#   vfold     a photo folded along the nose's line (both halves 20 degrees back);
#   screen    a face on another screen: it shines by itself (no answer);
#   glossy    a photo on glossy paper: the glow's glare moves over it.
# Also: another tone curve in the camera than the one the engine undoes
# (reported only). A 'weak', 'none' or 'frames' answer gets a second
# sequence, as in a13-faced. Each stop lasts as a13-faced paces it: until
# LIGHT_FRAMES clean frames came (by their timestamps); the dark room's
# cases add a camera at its highest gain (noise, a dim face), at 30 fps,
# an engine that keeps up with every second frame only, and the light
# coming 30 ms later than LIGHT_SETTLE_MS allows (frames lit by two stops).
# The room's light against the glow's (ambient/glow): 0.3 (dark, the screen
# rules), 1, 3, 10 (as bright as auto still runs the test).
# The camera's picture mirrored or not (light.MIRROR auto tries both).
# Usage: python3 light_test.py ENGINE MODELS SAMPLES [sample ...]
#   (A13_FACE_LIBS for the engine's libraries on the PC; A13_LIGHT_ONLY=a,b
#   runs only the scenarios whose names hold a or b; A13_LIGHT_FRAMES=dir
#   writes the daemon test's lit frame sets instead)
import math
import os
import pickle
import sys
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, '..', '..', '..', 'image', 'overlay', 'usr', 'lib', 'a13-face'))
import liveness as L  # noqa: E402  (reads ENGINE MODELS SAMPLES from argv)
import engine_client as ec  # noqa: E402
import light  # noqa: E402

SAMPLES = sys.argv[4:] or ['lena.jpg', 'mona-lisa.png', 'audrybt1.png', 'karen-and-rob.png']
rng = np.random.default_rng(7)
light.UPRIGHT_TURN = 0          # the frames here are upright already (the engine's turn 0)
FPS = 60.0
EXPOSURE = 0.6 / FPS
DIST_MM = 300.0
# A13_LIGHT_DUMP=dir: each run's frames per stop and geometry into dir (pickles)
DUMP = os.environ.get('A13_LIGHT_DUMP')


def frame_into(img):
    """the rendered picture into a 480x640 frame (as frames.py does)"""
    h, w = img.shape[:2]
    out = np.full((640, 480, 3), 70, np.uint8)
    y0, x0 = max(0, (640 - h) // 2), max(0, (480 - w) // 2)
    sy, sx = max(0, (h - 640) // 2), max(0, (w - 480) // 2)
    hh, ww = min(h, 640), min(w, 480)
    out[y0:y0 + hh, x0:x0 + ww] = img[sy:sy + hh, sx:sx + ww]
    return out, (x0 - sx, y0 - sy)


def _g(x, sg):
    return np.exp(-x * x / (2 * sg * sg))


def _smooth(x, a, b):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def test_head(u, v, p):
    """a face's height (eye distances, towards the camera) in its own frame:
    the features of a face (a head's ellipsoid, eye sockets, brows, nose,
    cheekbones, lips, chin), each with its own size, depth and place drawn
    per sample (p): a population of faces around the average, not
    light.py's generic face itself"""
    a, b, c, v0 = 1.10 * p[0], 1.45 * p[1], 1.25 * p[2], 0.35 + 0.1 * (p[3] - 1)
    q = (u / a) ** 2 + ((v - v0) / b) ** 2
    h = c * (np.sqrt(np.clip(1 - q, 0, None)) - 1)
    h -= 0.16 * p[4] * _g(np.abs(u) - 0.5, 0.20 * p[5]) * _g(v - 0.02 * p[6], 0.15 * p[5])
    h += 0.10 * p[7] * _g(v + 0.24 * p[8], 0.09 * p[5]) * _g(u, 0.65)
    tip = 0.58 * p[8]
    hn = 0.42 * p[9] * np.where(v <= tip, _smooth(v, -0.12, tip), _g(v - tip, 0.07 * p[10]))
    h += hn * _g(u, 0.09 * p[10] + 0.10 * _smooth(v, 0.25, 0.62))
    h += 0.07 * p[11] * _g(np.abs(u) - 0.58 * p[3], 0.18) * _g(v - 0.48, 0.15)
    h += 0.09 * p[12] * _g(u, 0.33) * _g(v - 1.12 * p[6], 0.14)
    h += 0.08 * p[13] * _g(u, 0.26) * _g(v - 1.58 * p[1], 0.13)
    return h


def surface(kind, h, w, face, seed=0):
    if kind == 'head':
        r = np.random.default_rng(seed)
        p = np.clip(r.normal(1.0, 0.2, 14), 0.55, 1.5)
        lm = face['lm']
        e0, e1 = np.array(lm[0:2]), np.array(lm[2:4])
        mid, d = (e0 + e1) / 2, np.linalg.norm(e1 - e0)
        ang = math.atan2(*(e1 - e0)[::-1])
        ys, xs = np.mgrid[0:h, 0:w].astype(float)
        dx, dy = xs - mid[0], ys - mid[1]
        u = (dx * math.cos(ang) + dy * math.sin(ang)) / d
        v = (-dx * math.sin(ang) + dy * math.cos(ang)) / d
        return test_head(u, v, p) * d
    if kind == 'blob':
        return L.surface('head', h, w, face)
    if kind == 'vfold':
        x, y, fw, fh = face['box']
        nx = face['lm'][4]
        xs = np.arange(w, dtype=float)[None, :].repeat(h, 0)
        return -np.tan(math.radians(20)) * np.abs(xs - nx)
    return L.surface({'flat': 'flat', 'bent': 'bent', 'screen': 'flat'}[kind], h, w, face)


def shading(kind, tex, z, face, off, stops, ratio, mirrored, scale, gloss=0.0):
    """the lit texture per stop (uint8, gamma 2.2): the room's light and the
    glow at each stop. scale: the surface's size against a real face's (a
    smaller photo is held nearer: its distance scales with it). gloss: a
    glossy print's mirror-like share (Blinn-Phong, exponent 30), of the
    diffuse light at its brightest"""
    h, w = z.shape
    lm = face['lm']
    eye_px = math.hypot(lm[2] - lm[0], lm[3] - lm[1])
    mmpp = light.IPD_MM / eye_px * scale
    d = DIST_MM * scale
    ys, xs = np.mgrid[0:h, 0:w].astype(float)
    # camera axes: x right, y down, z away; the frame's centre is the axis
    X = (xs + off[0] - 240) * mmpp
    Y = (ys + off[1] - 320) * mmpp
    Z = d - z * mmpp
    gy, gx = np.gradient(z)
    n = np.stack([-gx, -gy, np.ones_like(z)], -1)
    n /= np.linalg.norm(n, axis=-1, keepdims=True)
    N = np.stack([n[..., 0], n[..., 1], -n[..., 2]], -1)        # towards the camera is -z
    albedo = (tex / 255.0) ** 2.2
    # the room: a lamp above, a little to the side, and an even part
    lamp = np.array([0.35, -0.75, -0.55])
    lamp /= np.linalg.norm(lamp)
    room = 0.35 + np.clip((N * lamp).sum(-1), 0, None)
    out = {}
    glows, specs = {}, {}
    # towards the camera (at the origin)
    R0 = np.sqrt(X * X + Y * Y + Z * Z)
    V = np.stack([-X / R0, -Y / R0, -Z / R0], -1)
    for s in stops:
        E = np.zeros((h, w))
        S = np.zeros((h, w))
        for lx, ly, wt in light.glow_points(s, 3.0, 6.0):
            px, py = light.to_picture(lx, ly, 0, mirrored)
            dx, dy, dz = px - X, py - Y, -Z
            r2 = dx * dx + dy * dy + dz * dz
            r = np.sqrt(r2)
            cs = (N[..., 0] * dx + N[..., 1] * dy + N[..., 2] * dz) / r
            E += wt * np.clip(cs, 0, None) * (Z / r) / r2
            if gloss:
                H = np.stack([dx / r, dy / r, dz / r], -1) + V
                H /= np.linalg.norm(H, axis=-1, keepdims=True)
                S += wt * np.clip((N * H).sum(-1), 0, None) ** 30 * (Z / r) / r2
        glows[s] = E
        specs[s] = S
    mean_e = np.mean([g.mean() for g in glows.values()])
    for s in stops:
        if kind == 'screen':
            lit = albedo * 0.8                       # it shines by itself
        else:
            lit = albedo * (ratio * room[..., None] / room.mean() + glows[s][..., None] / mean_e)
            if gloss:
                peak = max(sp.max() for sp in specs.values()) or 1.0
                lit = lit + gloss * (specs[s] / peak * max(g.max() for g in glows.values()) / mean_e)[..., None]
        out[s] = lit
    return out


def jpegish(img, q=10.0):
    """8x8 blocks of the luma's DCT quantised (step q), as a camera's
    encoder leaves them"""
    y = img.astype(float)
    h, w = y.shape[:2]
    h8, w8 = h // 8 * 8, w // 8 * 8
    k = np.arange(8)
    D = np.sqrt(2 / 8) * np.cos(np.pi * (2 * k[None, :] + 1) * k[:, None] / 16)
    D[0] /= np.sqrt(2)
    for c in range(3):
        b = y[:h8, :w8, c].reshape(h8 // 8, 8, w8 // 8, 8).transpose(0, 2, 1, 3)
        coef = D @ b @ D.T
        coef = np.round(coef / q) * q
        y[:h8, :w8, c] = (D.T @ coef @ D).transpose(0, 2, 1, 3).reshape(h8, w8)
    return y.clip(0, 255).astype(np.uint8)


def camera(lin, gain, noise=1.5, jpeg=True, tone=False):
    """linear light -> the camera's picture: exposure fitted to the face,
    a gain jitter, noise, gamma, blocks. tone: not the gamma 2.2 the engine
    undoes, but gamma 1.8 and an S-shaped contrast (a soft ISP's own tone
    curve)"""
    if tone:
        v = np.clip(lin * gain, 0, 1) ** (1 / 1.8)
        v = np.clip(v + 0.25 * v * (1 - v) * (2 * v - 1) * 2, 0, 1) * 255
    else:
        v = np.clip(lin * gain, 0, 1) ** (1 / 2.2) * 255
    v = v + rng.normal(0, noise, v.shape)
    v = v.clip(0, 255).astype(np.uint8)
    return jpegish(v) if jpeg else v


def run(e, base, kind, ratio=1.0, mirrored=False, scale=1.0, motion='still', jitter=0.06, tilt=0.0, seed=0,
        tone=False, gloss=0.0, noise=1.5, level=0.20, fps=FPS, late=0.0, every=1):
    """one sequence as a13-faced runs it: the band rests at a stop until
    LIGHT_FRAMES clean frames came (counted by their timestamps), then
    glides on. noise: the camera's noise (DN; a dark room's gain 16: ~6);
    level: the face's mean linear brightness (a dark room at the gain's
    end: ~0.06); fps: the camera's; late: ms the light comes later on the
    face than LIGHT_SETTLE_MS allows for (the frames then mix two stops);
    every: the engine keeps up with every n-th frame only"""
    tex, face = base
    z = surface(kind, *tex.shape[:2], face, seed)
    stops = light.make_plan()
    names = list(dict.fromkeys(stops + ['T']))
    # the face's place in the frame (the render is centred)
    _, off = frame_into(tex)
    lit = shading(kind, tex.astype(float), z, face, off, names, ratio, mirrored, scale, gloss)
    # the camera's exposure: the face's mean at about a fifth of full scale (linear;
    # half way up after the gamma, as the soft IPA's exposure aims)
    expo = level / np.mean(list(lit.values()))
    glide = light.LIGHT_GLIDE_MS / 1000
    period = 1 / fps
    exposure = min(EXPOSURE * FPS / fps, period)
    # (for the motions: about the sequence's length)
    total = len(stops) * (glide + 0.2)

    def pose(t):
        if motion == 'turn':
            return 8.0 * t / total + tilt, 0.0
        if motion == 'drift':
            return 1.5 * math.sin(t * 5) + tilt, 0.8 * math.sin(t * 3)
        return tilt, 0.0

    def shot(lin, t, gain):
        yaw, pitch = pose(t)
        img = (np.clip(lin * expo, 0, 1) ** (1 / 2.2) * 255).astype(np.float32)
        r = L.render(img, z, yaw, pitch, (0, 0), 1.0, face, S=1)
        lin2 = (r / 255.0) ** 2.2
        f, _ = frame_into(camera(lin2, gain, noise=noise, tone=tone))
        return f

    t0 = 10.0
    # the frame before the sequence: the face found, its geometry
    first = shot(lit['T'], 0, 1.0)
    r = e.frame(480, 640, first.tobytes(), flags=1 | 16 | 32 | 256)
    if not r.get('face') or not r.get('cellgeo'):
        return None
    geo = light.Geometry(r['cellgeo'], (480, 640), 0)
    frames, shown = [], []
    t = 0.0
    prev = None
    n = 0                                   # the camera's frame count
    for k, s in enumerate(stops):
        t += glide
        a = t0 + t
        good = 0
        leave = None
        # the camera's frames go on at their own pace; every `every`-th is read
        while leave is None:
            n += 1
            ts = t0 + n * period                 # this frame's end
            if ts <= a:
                continue
            if n % every:
                continue
            # the share of its exposure (first line's start to the end)
            # under this stop's light: it reaches the face LIGHT_SETTLE_MS +
            # late after the paint (before that, the stop before's light)
            sw = a + (light.LIGHT_SETTLE_MS + late) / 1000.0
            share = min(max((ts - sw) / (period + exposure), 0.0), 1.0)
            lin = lit[s] if share >= 1 or prev is None else share * lit[s] + (1 - share) * lit[prev]
            gain = math.exp(rng.normal(0, jitter))
            img = shot(lin, ts - t0, gain)
            rr = e.frame(480, 640, img.tobytes(), flags=16 | 256 | 512)
            f = {'ts': int(ts * 1e9), 'exp': exposure, 'cells': rr.get('cells')}
            if f['cells']:
                frames.append(f)
                if light.clean_after(f, a * 1e6, period):
                    good += 1
            # the daemon's 'next' and the Shell's next paint: ~30 ms on
            if (good >= light.LIGHT_FRAMES and ts - a >= light.LIGHT_HOLD_MS / 1000) or \
                    ts - a > light.LIGHT_HOLD_MAX_MS / 1000:
                leave = ts + 0.030
        shown.append((int(a * 1e6), int(leave * 1e6)))
        t = leave - t0
        prev = s
    per = light.assign(frames, shown, period)
    if DUMP:
        # the model's input, to try its numbers without rendering again
        with open(os.path.join(DUMP, f'{len(os.listdir(DUMP)):03d}.pickle'), 'wb') as fh:
            pickle.dump({'name': run.name, 'stops': stops, 'per': per, 'geo': vars(geo)}, fh)
    res = light.evaluate(stops, per, geo)
    res['stops'] = stops
    return res


SCENARIOS = [
    # name, kind, kwargs, must ('live', 'not', or None: reported only)
    ('head, dark room (0.3)', 'head', dict(ratio=0.3), 'live'),
    ('head, dim (1)', 'head', dict(ratio=1.0), 'live'),
    ('head, dim (3)', 'head', dict(ratio=3.0), 'live'),
    ('head, dim (3), mirrored camera', 'head', dict(ratio=3.0, mirrored=True), 'live'),
    ('head, brighter (10)', 'head', dict(ratio=10.0), None),
    ('head, dark room, gain 16 (noise 6, face 0.04)', 'head', dict(ratio=0.05, noise=6.0, level=0.04), 'live'),
    ('head, dark, gain 16, engine every 2nd frame', 'head', dict(ratio=0.05, noise=6.0, level=0.04, every=2), 'live'),
    ('head, dark, gain 16, 30 fps', 'head', dict(ratio=0.05, noise=6.0, level=0.04, fps=30.0), 'live'),
    ('head, dim (1), the light 30 ms later than allowed', 'head', dict(ratio=1.0, late=30.0), 'live'),
    ('head, dim (3), drifting', 'head', dict(ratio=3.0, motion='drift'), 'live'),
    ('head, dim (3), turned 10 deg', 'head', dict(ratio=3.0, tilt=10.0), 'live'),
    ('head, dim (3), turning 8 deg during it', 'head', dict(ratio=3.0, motion='turn'), None),
    ('head, dim (3), gain jumps 15 %', 'head', dict(ratio=3.0, jitter=0.15), 'live'),
    ('another face shape, dim (1)', 'head', dict(ratio=1.0, seed=1), 'live'),
    ('a third face shape, dim (3)', 'head', dict(ratio=3.0, seed=2), 'live'),
    # (another tone curve than the 2.2 power the engine undoes: the soft
    # IPA's is that power, Contrast 1.0; a stress test, reported only)
    ('head, dim (1), another tone curve', 'head', dict(ratio=1.0, tone=True), None),
    ('a smooth head (no features), dim (1)', 'blob', dict(ratio=1.0), None),
    ('photo, dark (0.3)', 'flat', dict(ratio=0.3), 'not'),
    ('photo, dark room, gain 16', 'flat', dict(ratio=0.05, noise=6.0, level=0.04), 'not'),
    ('photo, dim (1)', 'flat', dict(ratio=1.0), 'not'),
    ('photo, dim (3)', 'flat', dict(ratio=3.0), 'not'),
    ('photo, half size held nearer (1)', 'flat', dict(ratio=1.0, scale=0.5), 'not'),
    ('photo, dim (1), drifting', 'flat', dict(ratio=1.0, motion='drift'), 'not'),
    ('photo, tilted 15 deg (1)', 'flat', dict(ratio=1.0, tilt=15.0), 'not'),
    ('photo, mirrored camera (1)', 'flat', dict(ratio=1.0, mirrored=True), 'not'),
    ('photo, dim (1), another tone curve', 'flat', dict(ratio=1.0, tone=True), None),
    ('photo, glossy print, dark (0.3)', 'flat', dict(ratio=0.3, gloss=0.5), 'not'),
    ('photo, glossy print (1)', 'flat', dict(ratio=1.0, gloss=0.3), 'not'),
    ('photo bent (1)', 'bent', dict(ratio=1.0), 'not'),
    ('photo folded along the nose (1)', 'vfold', dict(ratio=1.0), None),
    ('photo folded along the nose (0.3)', 'vfold', dict(ratio=0.3), None),
    ('screen (self-lit)', 'screen', dict(ratio=1.0), 'not'),
    ('screen (self-lit), drifting', 'screen', dict(ratio=1.0, motion='drift'), 'not'),
]


def write_lit(e, base, kind, ratio, out, n=4):
    """the daemon test's lit frames (a13faced.py FakeCamera): for each stop
    lit/<stop>/NNN.ppm, and lit/dark (the screen dark, or the glow moving),
    480x640 upright, the face at rest (pose 0) as frames.py renders it"""
    tex, face = base
    z = surface(kind, *tex.shape[:2], face, 0)
    _, off = frame_into(tex)
    names = list(light.STOPS)
    lit = shading(kind, tex.astype(float), z, face, off, names, ratio, False, 1.0)
    lit['dark'] = np.mean(list(lit.values()), axis=0)
    expo = 0.20 / np.mean(list(lit.values()))
    for s, lin in lit.items():
        d = os.path.join(out, 'lit', s)
        os.makedirs(d, exist_ok=True)
        for i in range(n):
            img = (np.clip(lin * expo, 0, 1) ** (1 / 2.2) * 255).astype(np.float32)
            r = L.render(img, z, 0, 0, (0, 0), 1.0, face, S=1)
            f, _ = frame_into(camera((r / 255.0) ** 2.2, math.exp(rng.normal(0, 0.05))))
            with open(f'{d}/{i:03d}.ppm', 'wb') as fh:
                fh.write(b'P6\n480 640\n255\n' + f.tobytes())


def main():
    e = ec.Engine(L.ENGINE, L.MODELS)
    out = os.environ.get('A13_LIGHT_FRAMES')
    if out:
        # the daemon test's sets: a lit head, a lit photo (frames.py's
        # 'live' and 'photo' sets give the frames outside the sequence)
        base = L.prepare(e, os.path.join(L.SAMPLES, 'lena.jpg'))
        write_lit(e, base, 'head', 1.0, os.path.join(out, 'light-head'))
        write_lit(e, base, 'flat', 1.0, os.path.join(out, 'light-photo'))
        e.close()
        return 0
    print(f'light: live when Fflat >= {light.LIGHT_F}, relief >= {light.LIGHT_RELIEF}, relief/noise >= '
          f'{light.LIGHT_SNR}, r >= {light.LIGHT_R}; MIRROR {light.MIRROR}; '
          f'{light.LIGHT_STOPS} stops, {light.LIGHT_FRAMES} frames each (hold {light.LIGHT_HOLD_MS}..'
          f'{light.LIGHT_HOLD_MAX_MS} ms), glide {light.LIGHT_GLIDE_MS} ms, {FPS:.0f} fps, '
          f'settle {light.LIGHT_SETTLE_MS} ms; band {light.BAND_LEN_MM:.0f} mm, glow {light.BAND_DEPTH_MM:.0f} mm')
    fails = 0
    stats = {}
    t_eval = []
    only = os.environ.get('A13_LIGHT_ONLY', '')
    for si, f in enumerate(SAMPLES):
        base = L.prepare(e, os.path.join(L.SAMPLES, f))
        print(f'{f} (face {base[1]["box"][2]:.0f} px wide)', flush=True)
        for name, kind, kw, must in SCENARIOS:
            if only and not any(o in name for o in only.split(',')):
                continue
            t = time.monotonic()
            # (each sample its own face shapes)
            run.name = f'{f}: {name}'
            res = run(e, base, kind, **dict(kw, seed=kw.get('seed', 0) + 10 * si))
            if res is not None and res['decision'] in ('weak', 'frames', 'none'):
                # as a13-faced does: a second sequence, stops drawn anew
                first = res
                run.name = f'{f}: {name} (2nd)'
                res = run(e, base, kind, **dict(kw, seed=kw.get('seed', 0) + 10 * si))
                res['fit'] = f'2nd sequence, the 1st {first["decision"]} relief {first["relief"]:.3f} ' \
                    f'r {first["r"]:.2f}; ' + res['fit']
            if res is None:
                print(f'   {name:42s} no face')
                continue
            t_eval.append(time.monotonic() - t)
            dec = res['decision']
            ok = must is None or (dec == 'live') == (must == 'live')
            fails += not ok
            stats.setdefault(name, []).append((res['relief'], res['r'], dec))
            amp = ' '.join(f'{k[:5]} {v:.1f}' for k, v in res['amp'].items())
            print(f'   {"PASS" if ok and must else "FAIL" if not ok else "    "} {name:40s} {dec:6s} '
                  f'Fflat {res["Fflat"]:7.1f} relief {res["relief"]:.3f} F3 {res["F3"]:6.1f} r {res["r"]:4.2f} '
                  f'frames {"/".join(map(str, res["frames"]))} [{amp}] ({res["fit"]})', flush=True)
    e.close()
    print('\nper scenario: relief min..max, r min..max')
    for name, v in stats.items():
        print(f'   {name:42s} relief {min(x[0] for x in v):.3f}..{max(x[0] for x in v):.3f}  '
              f'r {min(x[1] for x in v):5.2f}..{max(x[1] for x in v):5.2f}  {",".join(x[2] for x in v)}')
    print(f'{fails} failed')
    return 1 if fails else 0


if __name__ == '__main__':
    sys.exit(main())
