# SPDX-License-Identifier: GPL-2.0-or-later
# The liveness test of a13-faced on the PC (not shipped): a face from
# OpenCV's samples painted on surfaces and turned in front of the camera,
# frame by frame, through the engine's following (flags 16/32):
#   flat     a photo or a screen: a plane, turned and moved;
#   bent     a photo bent around a vertical axis (a cylinder);
#   head     a rough head: an ellipsoid with a nose (depth from the samples'
#            own landmarks), turned by a few degrees.
# Per scenario: the largest "res" over the frames (live from logic.LIVE_RES).
# Images are rendered here, orthographic, with the camera's noise added.
# Usage: python3 liveness.py ENGINE MODELS SAMPLES
import math
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, '..', '..', '..', 'image', 'overlay', 'usr', 'lib', 'a13-face'))
import engine_client as ec  # noqa: E402
import logic  # noqa: E402

ENGINE, MODELS, SAMPLES = sys.argv[1:4]
rng = np.random.default_rng(1)


def surface(kind, h, w, face, depth=1.0):
    """height (towards the camera, pixels) of each texture pixel"""
    x, y, fw, fh = face['box']
    cx, cy = x + fw / 2, y + fh / 2
    ys, xs = np.mgrid[0:h, 0:w].astype(float)
    if kind == 'flat':
        return np.zeros((h, w))
    if kind == 'bent':
        # a sheet bent around a vertical axis: radius 2.5 face widths
        r = 2.5 * fw
        return np.sqrt(np.maximum(r * r - (xs - cx) ** 2, 0)) - r
    # head: an ellipsoid as wide as the face box, half as deep, and a nose
    a, b, c = 0.62 * fw, 0.75 * fh, 0.55 * fw * depth
    q = 1 - ((xs - cx) / a) ** 2 - ((ys - cy) / b) ** 2
    z = c * np.sqrt(np.clip(q, 0, None)) - c
    lm = face['lm']
    nx, ny = lm[4], lm[5]
    nose = 0.20 * fw * depth * np.exp(-(((xs - nx) / (0.10 * fw)) ** 2 + ((ys - ny + 0.06 * fh) / (0.18 * fh)) ** 2))
    return z + nose


def render(tex, z, yaw, pitch, shift, scale, face, S=2):
    """the textured surface turned by yaw/pitch (degrees), shifted and
    scaled, orthographic: every texture pixel splatted as S x S samples
    onto an S times finer grid with a z-buffer, then averaged down (no
    pixel-rounding jitter, which a real camera does not have)"""
    h, w = z.shape
    x, y, fw, fh = face['box']
    cx, cy = x + fw / 2, y + fh / 2
    zc = -0.5 * fw                      # turns about the head's centre
    K = 2 * S                           # texture samples per output pixel, per axis
    ys, xs = np.mgrid[0:h * K, 0:w * K].astype(np.float32) / K
    zz = np.kron(z, np.ones((K, K), np.float32))
    X, Y, Z = xs - cx, ys - cy, zz - zc
    ry, rp = math.radians(yaw), math.radians(pitch)
    X1 = X * math.cos(ry) + Z * math.sin(ry)
    Z1 = -X * math.sin(ry) + Z * math.cos(ry)
    Y1 = Y * math.cos(rp) - Z1 * math.sin(rp)
    Z2 = Y * math.sin(rp) + Z1 * math.cos(rp)
    ox = np.floor((cx + scale * X1 + shift[0]) * S).astype(np.int64).ravel()
    oy = np.floor((cy + scale * Y1 + shift[1]) * S).astype(np.int64).ravel()
    depth = Z2.ravel()
    ok = (ox >= 0) & (oy >= 0) & (ox < w * S) & (oy < h * S)
    idx = np.nonzero(ok)[0]
    order = idx[np.argsort(depth[idx])]  # far first, near last wins
    fine = np.full((h * S, w * S, 3), 60.0, np.float32)
    ty, tx = (order // (w * K)) // K, (order % (w * K)) // K
    fine[oy[order], ox[order]] = tex[ty, tx]
    out = fine.reshape(h, S, w, S, 3).mean(axis=(1, 3))
    out += rng.normal(0, 2.0, out.shape)
    return out.clip(0, 255).astype(np.uint8)


def prepare(e, path, width=230):
    """the sample cropped around its face and scaled so that the face is
    `width` pixels wide (a phone's camera at arm's length)"""
    w, h, rgb = ec.ppm(path)
    face = e.frame(w, h, rgb)['face']
    x, y, fw, fh = face['box']
    k = width / fw
    cw, ch = int(2.4 * fw), int(2.6 * fh)
    cx, cy = int(x + fw / 2 - cw / 2), int(y + fh / 2 - ch / 2)
    vf = f'pad=iw+2*{cw}:ih+2*{ch}:{cw}:{ch}:gray,crop={cw}:{ch}:{cx + cw}:{cy + ch},scale={int(cw * k) // 2 * 2}:-2:flags=lanczos'
    w2, h2, rgb2 = ec.ppm(path, vf)
    tex = np.frombuffer(rgb2, np.uint8).reshape(h2, w2, 3)
    face2 = e.frame(w2, h2, rgb2)['face']
    return tex, face2


SCENARIOS = [
    # name, kind, depth, per-frame (yaw, pitch, shift x, shift y, scale)
    ('flat, held still', 'flat', 0, [(0, 0, 0, 0, 1)] * 10),
    ('flat, turned 0..30 deg', 'flat', 0, [(3 * i, 0, 0, 0, 1) for i in range(11)]),
    ('flat, tilted 0..25 deg', 'flat', 0, [(0, 2.5 * i, 0, 0, 1) for i in range(11)]),
    ('flat, waved (shift, scale, turn)', 'flat', 0,
     [(10 * math.sin(i / 2), 6 * math.cos(i / 3), 8 * math.sin(i / 2), 5 * i, 1 + 0.02 * i) for i in range(11)]),
    ('bent sheet, turned 0..30 deg', 'bent', 0, [(3 * i, 0, 0, 0, 1) for i in range(11)]),
    ('head, still', 'head', 1, [(0, 0, 0, 0, 1)] * 10),
    ('head, turned 0..3 deg', 'head', 1, [(0.3 * i, 0, 0, 0, 1) for i in range(11)]),
    ('head, turned 0..6 deg', 'head', 1, [(0.6 * i, 0, 0, 0, 1) for i in range(11)]),
    ('head, turned 0..10 deg', 'head', 1, [(1.0 * i, 0, 0, 0, 1) for i in range(11)]),
    ('head, nod 0..6 deg', 'head', 1, [(0, 0.6 * i, 0, 0, 1) for i in range(11)]),
    ('flat head (half depth), turned 0..6 deg', 'head', 0.5, [(0.6 * i, 0, 0, 0, 1) for i in range(11)]),
]


def main():
    e = ec.Engine(ENGINE, MODELS)
    print(f'live from res >= {logic.LIVE_RES}')
    for f in ('lena.jpg', 'mona-lisa.png', 'audrybt1.png', 'karen-and-rob.png'):
        tex, face = prepare(e, os.path.join(SAMPLES, f))
        h, w = tex.shape[:2]
        print(f'{f} (face {face["box"][2]:.0f} px wide)')
        for name, kind, depth, poses in SCENARIOS:
            z = surface(kind, h, w, face, depth)
            res, pts, track = [], [], []
            for i, (yaw, pitch, sx, sy, sc) in enumerate(poses):
                img = render(tex, z, yaw, pitch, (sx, sy), sc, face)
                r = e.frame(w, h, img.tobytes(), flags=1 | 16 | (32 if i == 0 else 0))
                m = r.get('motion') or {}
                if 'res' in m:
                    res.append(m['res'])
                    pts.append(m['pts'])
                track.append(r)
            mx = max(res) if res else 0
            print(f'   {name:42s} res max {mx:.4f} ({"LIVE" if mx >= logic.LIVE_RES else "flat"}), '
                  f'points {min(pts) if pts else 0}..{max(pts) if pts else 0}')
    e.close()


if __name__ == '__main__':
    main()
