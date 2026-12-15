# SPDX-License-Identifier: GPL-2.0-or-later
# The wink test of a13-faced on the PC (not shipped): faces of OpenCV's
# public samples rendered as a camera would see them (liveness.py's
# renderer), frame by frame at ~15 frames a second, through the real engine
# (flags 1|16|64: the face, its following, its eyes) and logic.Verify.
# A shut eye is painted: the eye's skin filled in from the lid above and
# the skin below (a smooth blend with the skin's grain), in the harder
# variant with a dark line of lashes along the lid's edge; half shut: the
# lid only half way down.
#   must pass: a wink of the right eye, of the left eye, a one-frame wink, a
#   blink of one frame and of three, with lashes, with glasses (rims and a
#   glint), with one eye a little narrowed;
#   limits, reported only: low light, an eye already half shut;
#   must fail: a living face that does not wink, a still photo, a moving
#   photo (shifted, scaled, rolled, turned in perspective), the same smeared
#   by motion, a photo with noise over its eyes, a photo whose exposure
#   jumps, a photo with glasses moving;
#   and LIVE=turn / either: a head turn without a wink, a wink without a turn.
# Usage: python3 wink.py ENGINE MODELS SAMPLES [sample ...]
#   (A13_FACE_LIBS for the engine's libraries on the PC)
import math
import multiprocessing
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, '..', '..', '..', 'image', 'overlay', 'usr', 'lib', 'a13-face'))
import liveness as L  # noqa: E402  (reads ENGINE MODELS SAMPLES from argv)
import engine_client as ec  # noqa: E402
import logic  # noqa: E402

FPS = 15
SAMPLES = sys.argv[4:] or ['lena.jpg', 'mona-lisa.png', 'audrybt1.png', 'karen-and-rob.png']


# ---- painting the eyes ---------------------------------------------------------

def _smooth_x(p, n):
    n = max(1, n) | 1
    pad = np.pad(p, ((n // 2, n // 2), (0, 0)), mode='edge')
    k = np.ones(n) / n
    return np.stack([np.convolve(pad[:, c], k, mode='valid') for c in range(p.shape[1])], axis=1)


def eye_geom(face, k):
    lm = face['lm']
    ex, ey = lm[2 * k], lm[2 * k + 1]
    ox, oy = lm[2 - 2 * k], lm[3 - 2 * k]
    return ex, ey, math.hypot(ox - ex, oy - ey)


def shut(tex, face, k, amount=1.0, lash=False):
    """eye k (the detector's order) shut by `amount` (1: shut, 0.5: half way)"""
    ex, ey, d = eye_geom(face, k)
    h, w = tex.shape[:2]
    ys, xs = np.mgrid[0:h, 0:w].astype(float)
    ax, ay = 0.32 * d, 0.16 * d
    f = tex.astype(float)
    x0, x1 = int(ex - ax - 2), int(ex + ax + 3)
    yt, yb = int(ey - ay - 0.04 * d), int(ey + ay + 0.04 * d)
    band = max(2, int(0.06 * d))
    top = _smooth_x(np.median(f[yt - band:yt + 1, x0:x1], axis=0), int(0.2 * d))   # the lid's skin
    bot = _smooth_x(np.median(f[yb:yb + band, x0:x1], axis=0), int(0.2 * d))       # the skin below
    fill = f.copy()
    for y in range(yt, yb + 1):
        a = (y - yt) / (yb - yt)
        fill[y, x0:x1] = top * (1 - a) + bot * a
    fill += np.random.default_rng(k).normal(0, 2.5, fill.shape)                      # the skin's grain
    y_lid = ey - ay + 2 * ay * amount
    q = ((xs - ex) / ax) ** 2 + ((ys - ey) / ay) ** 2
    m = np.clip((1.25 - q) / 0.5, 0, 1) * np.clip((y_lid - ys) / (0.03 * d) + 0.5, 0, 1)
    out = f * (1 - m[..., None]) + fill * m[..., None]
    if lash:
        yl = (ey + 0.05 * d - 0.07 * d * ((xs - ex) / ax) ** 2) if amount >= 0.99 else y_lid + 0 * xs
        line = np.exp(-((ys - yl) / (0.018 * d)) ** 2) * np.clip(1.15 - np.abs(xs - ex) / ax, 0, 1)
        out = out * (1 - 0.6 * line[..., None])
    return out.clip(0, 255).astype(np.uint8)


def glasses(tex, face):
    """dark rims round both eyes, a bridge, a glint on one lens"""
    f = tex.astype(float)
    h, w = tex.shape[:2]
    ys, xs = np.mgrid[0:h, 0:w].astype(float)
    rim = np.zeros((h, w))
    for k in (0, 1):
        ex, ey, d = eye_geom(face, k)
        q = np.sqrt(((xs - ex) / (0.36 * d)) ** 2 + ((ys - ey - 0.03 * d) / (0.27 * d)) ** 2)
        rim = np.maximum(rim, np.exp(-((q - 1) / 0.07) ** 2))
    (x0, y0, d), (x1, y1, _) = eye_geom(face, 0), eye_geom(face, 1)
    bx0, bx1 = min(x0, x1) + 0.36 * d, max(x0, x1) - 0.36 * d
    by = (y0 + y1) / 2 - 0.05 * d
    rim = np.maximum(rim, ((xs > bx0) & (xs < bx1)) * np.exp(-((ys - by) / (0.03 * d)) ** 2))
    f = f * (1 - 0.8 * rim[..., None])
    ex, ey, d = eye_geom(face, 1)
    glint = np.exp(-(((xs - ex - 0.17 * d) / (0.05 * d)) ** 2 + ((ys - ey + 0.12 * d) / (0.03 * d)) ** 2))
    f = f + (255 - f) * 0.85 * glint[..., None]
    return f.clip(0, 255).astype(np.uint8)


# ---- frames ---------------------------------------------------------------------

def roll(img, deg, cx, cy):
    """the frame turned in its plane about (cx, cy), bilinear"""
    h, w = img.shape[:2]
    a = math.radians(deg)
    ys, xs = np.mgrid[0:h, 0:w].astype(float)
    sx = math.cos(a) * (xs - cx) + math.sin(a) * (ys - cy) + cx
    sy = -math.sin(a) * (xs - cx) + math.cos(a) * (ys - cy) + cy
    x0, y0 = np.floor(sx).astype(int), np.floor(sy).astype(int)
    fx, fy = (sx - x0)[..., None], (sy - y0)[..., None]
    x0, y0 = x0.clip(0, w - 2), y0.clip(0, h - 2)
    f = img.astype(float)
    out = (f[y0, x0] * (1 - fx) * (1 - fy) + f[y0, x0 + 1] * fx * (1 - fy) +
           f[y0 + 1, x0] * (1 - fx) * fy + f[y0 + 1, x0 + 1] * fx * fy)
    return out.clip(0, 255).astype(np.uint8)


def smear(img, n, axis):
    """motion blur: n pixels along an axis"""
    f = img.astype(float)
    acc = sum(np.roll(f, i - n // 2, axis=axis) for i in range(n))
    return (acc / n).clip(0, 255).astype(np.uint8)


class Scene:
    """one sample's textures (open, painted) and surfaces, frames cached"""

    def __init__(self, e, sample):
        self.tex, self.face = L.prepare(e, os.path.join(L.SAMPLES, sample))
        h, w = self.tex.shape[:2]
        self.z = {'head': L.surface('head', h, w, self.face), 'flat': L.surface('flat', h, w, self.face)}
        self.texs = {}
        self.cache = {}
        self.rng = np.random.default_rng(7)

    def texture(self, key):
        """key: (base, eye 0 shut amount, eye 1 shut amount, lash)"""
        if key not in self.texs:
            base, a0, a1, lash = key
            t = self.tex
            if base == 'dark':
                t = (t.astype(float) * 0.28).astype(np.uint8)
            if base == 'narrow':
                t = shut(t, self.face, 0, 0.3)
            if base == 'narrow-more':
                t = shut(t, self.face, 0, 0.5)
            if a0:
                t = shut(t, self.face, 0, a0, lash)
            if a1:
                t = shut(t, self.face, 1, a1, lash)
            if base == 'glasses':
                t = glasses(t, self.face)
            self.texs[key] = t
        return self.texs[key]

    def frame(self, kind, key, yaw=0.0, pitch=0.0, sx=0.0, sy=0.0, scale=1.0, rolldeg=0.0, post=None):
        ck = (kind, key, round(yaw, 3), round(pitch, 3), round(sx, 2), round(sy, 2), round(scale, 4),
              round(rolldeg, 3))
        if ck not in self.cache:
            img = L.render(self.texture(key), self.z[kind], yaw, pitch, (sx, sy), scale, self.face)
            if rolldeg:
                x, y, fw, fh = self.face['box']
                img = roll(img, rolldeg, x + fw / 2 + sx, y + fh / 2 + sy)
            if key[0] == 'dark':
                img = (img.astype(float) + self.rng.normal(0, 3, img.shape)).clip(0, 255).astype(np.uint8)
            self.cache[ck] = img
        img = self.cache[ck]
        if post:
            img = post(img)
        return img


def live_seq(base, plan, drift=True):
    """a living head that drifts a little (up to ~1 degree) while its eyes
    follow `plan`: a list of (eye 0 shut, eye 1 shut) per frame"""
    out = []
    for i, (a0, a1) in enumerate(plan):
        yaw = 1.2 * math.sin(i / 5) if drift else 0
        pitch = 0.6 * math.sin(i / 7) if drift else 0
        out.append(('head', (base, a0, a1, False), dict(yaw=yaw, pitch=pitch, sx=0.4 * math.sin(i / 4))))
    return out


O = (0, 0)
OPEN6 = [O] * 6
OPEN = [O] * 8


def wink_plan(k, frames=(0.5, 1.0, 0.5)):
    return OPEN6 + [((a, 0) if k == 0 else (0, a)) for a in frames] + OPEN


def blink_plan(frames):
    return OPEN6 + [(a, a) for a in frames] + OPEN


def lash(seq):
    return [(kd, (k[0], k[1], k[2], True), p) for kd, k, p in seq]


def waved(i):
    """liveness.py's waved photo, plus a roll and a slow zoom"""
    return dict(yaw=10 * math.sin(i / 2), pitch=6 * math.cos(i / 3), sx=8 * math.sin(i / 2), sy=3 * i % 40 - 20,
                scale=1 + 0.015 * (i % 20), rolldeg=12 * math.sin(i / 3))


def scenarios(sc):
    rng = np.random.default_rng(11)

    def noisy_eyes(img):
        out = img.astype(float)
        for k in (0, 1):
            ex, ey, d = eye_geom(sc.face, k)
            y0, y1, x0, x1 = int(ey - 0.2 * d), int(ey + 0.2 * d), int(ex - 0.35 * d), int(ex + 0.35 * d)
            out[y0:y1, x0:x1] += rng.normal(0, 25, out[y0:y1, x0:x1].shape)
        return out.clip(0, 255).astype(np.uint8)

    def gain(gk):
        return lambda img: (img.astype(float) * gk).clip(0, 255).astype(np.uint8)

    photo = ('open', 0, 0, False)
    return [
        # name, expected, frames [(kind, texture key, pose[, post])]
        ('wink right eye', 'ok', live_seq('open', wink_plan(0))),
        ('wink left eye', 'ok', live_seq('open', wink_plan(1))),
        ('wink right, one frame', 'ok', live_seq('open', wink_plan(0, (1.0,)))),
        ('wink left, with lashes', 'ok', lash(live_seq('open', wink_plan(1)))),
        ('blink, one frame', 'ok', live_seq('open', blink_plan((1.0,)))),
        ('blink, half-shut-half', 'ok', live_seq('open', blink_plan((0.5, 1.0, 0.5)))),
        ('blink with lashes, one frame', 'ok', lash(live_seq('open', blink_plan((1.0,))))),
        ('glasses, wink left', 'ok', live_seq('glasses', wink_plan(1))),
        ('glasses, wink right', 'ok', live_seq('glasses', wink_plan(0))),
        ('right eye narrowed (lid 30 % down), winks it', 'ok', live_seq('narrow', wink_plan(0))),
        ('right eye narrowed (lid 30 % down), winks left', 'ok', live_seq('narrow', wink_plan(1))),
        # the limits: reported, not counted
        ('LIMIT low light (x0.28, noise), wink right', 'limit', live_seq('dark', wink_plan(0))),
        ('LIMIT low light (x0.28, noise), wink left', 'limit', live_seq('dark', wink_plan(1))),
        ('LIMIT right eye half shut already, winks it', 'limit', live_seq('narrow-more', wink_plan(0))),
        ('living face, no wink', 'failed', live_seq('open', [O] * 30)),
        ('still photo', 'failed', [('flat', photo, {})] * 30),
        ('moving photo (shift, scale, roll, perspective)', 'failed',
         [('flat', photo, waved(i)) for i in range(30)]),
        ('moving photo, smeared every other frame', 'failed',
         [('flat', photo, waved(i), (lambda im, i=i: smear(im, 9, (i // 2) % 2)) if i % 2 else None)
          for i in range(30)]),
        ('photo, noise over the eyes', 'failed',
         [('flat', photo, dict(yaw=2 * math.sin(i / 3)), noisy_eyes) for i in range(30)]),
        ('photo, exposure jumps', 'failed',
         [('flat', photo, {}, gain([1.0, 0.6, 1.0, 1.4, 0.8][(i // 3) % 5] if i > 5 else 1.0))
          for i in range(30)]),
        ('photo, exposure dips for a frame or two', 'failed',
         [('flat', photo, {}, gain(0.55) if i in (8, 16, 17) else None) for i in range(30)]),
        ('photo with glasses, moving', 'failed',
         [('flat', ('glasses', 0, 0, False), waved(i)) for i in range(30)]),
    ]


TURN = [('head', ('open', 0, 0, False), dict(yaw=min(i, 11) * 1.0, pitch=0.3 * min(i, 11))) for i in range(25)]


def run(e, sc, frames, live, enrolled):
    logic.LIVE = live
    v = logic.Verify({1: [enrolled]})
    reset = True
    h, w = sc.tex.shape[:2]
    for i, fr in enumerate(frames):
        kind, key, pose = fr[:3]
        post = fr[3] if len(fr) > 3 else None
        img = sc.frame(kind, key, post=post, **pose)
        r = e.frame(w, h, img.tobytes(), flags=1 | 16 | 64 | (32 if reset else 0))
        r['frame_w'] = w
        state = v.feed(r, now=i / FPS)
        reset = v.reset_motion
        if state[0] == 'ok':
            return 'ok', i + 1, v
    return 'failed', len(frames), v


def one(sample):
    out = []
    e = ec.Engine(L.ENGINE, L.MODELS)
    sc = Scene(e, sample)
    h, w = sc.tex.shape[:2]
    first = sc.frame('head', ('open', 0, 0, False))
    enrolled = e.frame(w, h, first.tobytes())['face']['emb']
    fails = 0
    out.append(f'{sample} (face {sc.face["box"][2]:.0f} px wide)')
    for name, want, frames in scenarios(sc):
        got, n, v = run(e, sc, frames, 'wink', enrolled)
        ok = got == want or want == 'limit'
        fails += not ok
        mark = 'info' if want == 'limit' else 'PASS' if ok else 'FAIL'
        out.append(f'  {mark} {name:48s} {got:6s} after {n:2d} frames: '
                   f'{v.eyes_summary()}, match {v.best:.2f}')
    for live, want in (('wink', 'failed'), ('turn', 'ok'), ('either', 'ok')):
        got, n, v = run(e, sc, TURN, live, enrolled)
        ok = got == want
        fails += not ok
        out.append(f'  {"PASS" if ok else "FAIL"} {"head turn, no wink, LIVE=" + live:48s} {got:6s} after '
                   f'{n:2d} frames ({v.live_by or "-"}, motion {v.best_res:.4f}): {v.eyes_summary()}')
    for live, want in (('turn', 'failed'), ('either', 'ok')):
        got, n, v = run(e, sc, live_seq('open', wink_plan(0)), live, enrolled)
        ok = got == want
        fails += not ok
        out.append(f'  {"PASS" if ok else "FAIL"} {"wink, no turn, LIVE=" + live:48s} {got:6s} after '
                   f'{n:2d} frames ({v.live_by or "-"}, motion {v.best_res:.4f}): {v.eyes_summary()}')
    e.close()
    return '\n'.join(out), fails


def main():
    print(f'shut below {logic.WINK_SHUT}, open again at {logic.WINK_OPEN}, '
          f'{FPS} frames a second', flush=True)
    with multiprocessing.Pool(min(4, len(SAMPLES))) as pool:
        results = pool.map(one, SAMPLES)
    fails = 0
    for text, n in results:
        print(text)
        fails += n
    print(f'{fails} failed')
    return 1 if fails else 0


if __name__ == '__main__':
    sys.exit(main())
