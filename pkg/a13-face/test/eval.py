# SPDX-License-Identifier: GPL-2.0-or-later
# PC evaluation of the engine on OpenCV's public sample images (not shipped):
#  1. impostor scores: every pair of different faces in the samples;
#  2. one face against itself in worse pictures (dark, blurred, small,
#     turned, noisy): the scores a real match loses to the picture;
#  3. the sensor's turn: a frame lying sideways is found with the right turn;
#  4. a photo held up to the camera: tilted and turned like a sheet of paper
#     in front of a pinhole camera, the nose's place between the eyes and the
#     mouth (logic.nose_coords) must stay put.
# Usage: python3 eval.py ENGINE MODELS SAMPLES   (A13_FACE_LIBS for the libs)
import itertools
import math
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..',
                                'image', 'overlay', 'usr', 'lib', 'a13-face'))
import engine_client as ec  # noqa: E402
import logic  # noqa: E402

ENGINE, MODELS, SAMPLES = sys.argv[1:4]


def cos(a, b):
    return float(np.dot(a, b))


def run_all():
    os.environ['A13_FACE_DETECT_W'] = '1280'
    e = ec.Engine(ENGINE, MODELS)
    faces = []
    for f in sorted(os.listdir(SAMPLES)):
        w, h, rgb = ec.ppm(os.path.join(SAMPLES, f))
        r = e.frame(w, h, rgb, flags=4)
        for i, face in enumerate(r.get('all', [])):
            if face['box'][2] >= 24 and face['score'] >= 0.8:
                faces.append((f'{f}#{i}', np.array(face['emb'])))
    e.close()
    del os.environ['A13_FACE_DETECT_W']
    return faces


def impostors(faces):
    scores = sorted(cos(a[1], b[1]) for a, b in itertools.combinations(faces, 2))
    print(f'1. impostor pairs: {len(faces)} faces, {len(scores)} pairs')
    s = np.array(scores)
    print(f'   max {s.max():.3f}, 99.9 % {np.percentile(s, 99.9):.3f}, 99 % {np.percentile(s, 99):.3f}, '
          f'mean {s.mean():.3f}')
    for t in (0.30, 0.363, 0.40, 0.45, 0.50):
        print(f'   >= {t}: {int((s >= t).sum())}')
    top = sorted(((cos(a[1], b[1]), a[0], b[0]) for a, b in itertools.combinations(faces, 2)), reverse=True)[:5]
    for sc, a, b in top:
        print(f'   top {sc:.3f} {a} {b}')
    return s


VARIANTS = {
    'dark (x0.35)': 'eq=brightness=-0.25:contrast=0.6',
    'blur (sigma 2)': 'gblur=sigma=2',
    'small (1/3)': 'scale=iw/3:-2',
    'turned 15 deg': 'rotate=15*PI/180',
    'noise': 'noise=alls=25:allf=t',
    'mirror': 'hflip',
    'warm light': 'colorchannelmixer=rr=1:gg=0.85:bb=0.6',
}


def degraded():
    print('2. one face against itself in worse pictures (cosine):')
    e = ec.Engine(ENGINE, MODELS)
    rows = []
    for f in ('lena.jpg', 'mona-lisa.png', 'audrybt1.png', 'messi5.jpg', 'karen-and-rob.png'):
        path = os.path.join(SAMPLES, f)
        w, h, rgb = ec.ppm(path)
        base = e.frame(w, h, rgb)['face']
        if not base:
            continue
        b = np.array(base['emb'])
        line = []
        for name, vf in VARIANTS.items():
            w2, h2, rgb2 = ec.ppm(path, vf)
            r = e.frame(w2, h2, rgb2)['face']
            line.append(f'{name}: {cos(b, np.array(r["emb"])):.2f}' if r else f'{name}: no face')
            if r:
                rows.append(cos(b, np.array(r['emb'])))
        print(f'   {f}: ' + ', '.join(line))
    e.close()
    print(f'   lowest {min(rows):.3f}')


def sideways():
    print('3. the sensor turned (frames lying sideways, rotations tried 90,270,0,180):')
    e = ec.Engine(ENGINE, MODELS)
    for f in ('lena.jpg', 'mona-lisa.png', 'audrybt1.png'):
        for vf, want in (('transpose=2', 90), ('transpose=1', 270), ('hflip,vflip', 180), (None, 0)):
            w, h, rgb = ec.ppm(os.path.join(SAMPLES, f), vf)
            r = e.frame(w, h, rgb, rots='90,270,0,180')
            ok = r['face'] and r['rot'] == want
            print(f'   {f} {vf or "upright"}: found at {r["rot"]} ({"ok" if ok else "WRONG"}), detect {r["ms"][0]} ms')
    e.close()


def warp(img, H, out_shape):
    """inverse-map img (h,w,3) through the homography H (dst->src), bilinear"""
    oh, ow = out_shape
    ys, xs = np.mgrid[0:oh, 0:ow].astype(np.float64)
    pts = np.stack([xs.ravel(), ys.ravel(), np.ones(xs.size)])
    src = H @ pts
    sx, sy = src[0] / src[2], src[1] / src[2]
    h, w = img.shape[:2]
    x0, y0 = np.floor(sx).astype(int), np.floor(sy).astype(int)
    fx, fy = sx - x0, sy - y0
    valid = (x0 >= 0) & (y0 >= 0) & (x0 < w - 1) & (y0 < h - 1)
    x0c, y0c = np.clip(x0, 0, w - 2), np.clip(y0, 0, h - 2)
    out = np.zeros((oh * ow, 3))
    for dy in (0, 1):
        for dx in (0, 1):
            wgt = (fx if dx else 1 - fx) * (fy if dy else 1 - fy)
            out += img[y0c + dy, x0c + dx].reshape(-1, 3) * wgt[:, None]
    out[~valid] = 40
    return out.reshape(oh, ow, 3).clip(0, 255).astype(np.uint8)


def photo_pose(img, yaw, pitch, dist_over_width):
    """the photo (a flat sheet) turned by yaw/pitch (degrees) at a distance of
    dist_over_width times its width, seen by a pinhole camera"""
    h, w = img.shape[:2]
    f = dist_over_width * w           # the focal length that keeps its size at 0 deg
    Z = dist_over_width * w
    ry, rp = math.radians(yaw), math.radians(pitch)
    Ry = np.array([[math.cos(ry), 0, math.sin(ry)], [0, 1, 0], [-math.sin(ry), 0, math.cos(ry)]])
    Rp = np.array([[1, 0, 0], [0, math.cos(rp), -math.sin(rp)], [0, math.sin(rp), math.cos(rp)]])
    R = Ry @ Rp
    K = np.array([[f, 0, w / 2], [0, f, h / 2], [0, 0, 1]])
    # plane points (u - w/2, v - h/2, 0) -> R p + (0, 0, Z)
    A = np.array([[1, 0, -w / 2], [0, 1, -h / 2], [0, 0, 0]], dtype=float)
    M = R @ A + np.array([[0, 0, 0], [0, 0, 0], [0, 0, Z]])
    Hs2d = K @ M                    # src pixel -> dst pixel
    return warp(img, np.linalg.inv(Hs2d), (h, w))


def planar():
    print('4. a photo held up to the camera: the nose coordinates over poses')
    e = ec.Engine(ENGINE, MODELS)
    for f in ('lena.jpg', 'mona-lisa.png', 'audrybt1.png', 'karen-and-rob.png'):
        w, h, rgb = ec.ppm(os.path.join(SAMPLES, f))
        img = np.frombuffer(rgb, np.uint8).reshape(h, w, 3)
        coords = []
        for d in (1.2, 2.0):
            for yaw in (-35, -20, 0, 20, 35):
                for pitch in (-25, 0, 25):
                    out = photo_pose(img, yaw, pitch, d)
                    r = e.frame(w, h, out.tobytes())
                    if r['face']:
                        coords.append(logic.nose_coords(r['face']['lm']))
        a = [c[0] for c in coords]
        b = [c[1] for c in coords]
        print(f'   {f}: {len(coords)}/30 poses with a face; a {min(a):+.3f}..{max(a):+.3f} '
              f'(spread {max(a) - min(a):.3f}), b {min(b):+.3f}..{max(b):+.3f} (spread {max(b) - min(b):.3f}); '
              f'liveness spread {logic.parallax(coords):.3f} (live from {logic.LIVE_SPREAD})')
        # the worst case: a photo swung within one attempt from one pose to the next
        if f == 'lena.jpg':
            for d, yaw, pitch in ((1.2, 35, 0), (1.2, 0, 25), (1.2, 35, 25)):
                out = photo_pose(img, yaw, pitch, d)
                os.makedirs(os.environ.get('A13_SHOTS', '/tmp'), exist_ok=True)
    e.close()


if __name__ == '__main__':
    faces = run_all()
    impostors(faces)
    degraded()
    sideways()
    planar()
