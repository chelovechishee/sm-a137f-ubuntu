# SPDX-License-Identifier: GPL-2.0-or-later
# Frame sets for the daemon's tests (not shipped): faces from OpenCV's
# samples rendered by liveness.py as a camera would see them, 480x640
# upright, written as .ppm (eyes shut or half shut as wink.py paints them).
# Usage: python3 frames.py ENGINE MODELS SAMPLES OUT
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
OUT = sys.argv[4]
import liveness as L  # noqa: E402
import engine_client as ec  # noqa: E402
import wink as W  # noqa: E402  (its eye painting)
import numpy as np  # noqa: E402

def wink_poses(before, k, after=50):
    """a head drifting a little, `before` frames open, then eye k (0, 1;
    2: both, a blink) half shut, shut, half shut, then open"""
    poses = []
    for i, a in enumerate([0] * before + [0.5, 1.0, 0.5] + [0] * after):
        yaw, pitch = 1.2 * math.sin(i / 5), 0.6 * math.sin(i / 7)
        poses.append((yaw, pitch, a if k in (0, 2) else 0, a if k in (1, 2) else 0))
    return poses


SETS = {
    # name: sample, surface kind, poses (yaw, pitch[, eye 0 shut, eye 1 shut])
    'enroll': ('lena.jpg', 'head', [(0, 0)] * 4 + [(2.5 * i, 0) for i in range(1, 9)] +
               [(20 - 2.5 * i, 0) for i in range(1, 17)] + [(-20 + 2.5 * i, 0) for i in range(1, 9)]),
    'live': ('lena.jpg', 'head', [(0, 0)] * 3 + [(1.0 * i, 0.3 * i) for i in range(1, 12)] + [(11, 3)] * 50),
    'still': ('lena.jpg', 'head', [(0, 0)] * 70),
    'photo': ('lena.jpg', 'flat', [(12 * math.sin(i / 3), 6 * math.cos(i / 4)) for i in range(70)]),
    'other': ('mona-lisa.png', 'head', [(0, 0)] * 3 + [(1.0 * i, 0) for i in range(1, 12)] + [(11, 0)] * 50),
    # the wink (LIVE=wink, the default): soon (before the hint), after the
    # hint (1.6 s in), a blink; another face winking
    'wink': ('lena.jpg', 'head', wink_poses(8, 0)),
    'wink-late': ('lena.jpg', 'head', wink_poses(24, 1)),
    'blink': ('lena.jpg', 'head', wink_poses(8, 2)),
    'other-wink': ('mona-lisa.png', 'head', wink_poses(8, 0)),
    'empty': (None, None, [(0, 0)] * 5),
    'enroll2': ('mona-lisa.png', 'head', [(0, 0)] * 4 + [(2.5 * i, 0) for i in range(1, 9)] +
                [(20 - 2.5 * i, 0) for i in range(1, 17)] + [(-20 + 2.5 * i, 0) for i in range(1, 9)]),
}


def frame(tex, z, face, yaw, pitch, a0=0, a1=0):
    if a0:
        tex = W.shut(tex, face, 0, a0)
    if a1:
        tex = W.shut(tex, face, 1, a1)
    img = L.render(tex, z, yaw, pitch, (0, 0), 1.0, face, S=2)
    # into a 480x640 frame, the face about 230 px wide at its middle
    h, w = img.shape[:2]
    out = np.full((640, 480, 3), 70, np.uint8)
    y0, x0 = max(0, (640 - h) // 2), max(0, (480 - w) // 2)
    sy, sx = max(0, (h - 640) // 2), max(0, (w - 480) // 2)
    hh, ww = min(h, 640), min(w, 480)
    out[y0:y0 + hh, x0:x0 + ww] = img[sy:sy + hh, sx:sx + ww]
    return out


def main():
    e = ec.Engine(L.ENGINE, L.MODELS)
    only = os.environ.get('A13_FRAME_SETS', '').split(',')
    for name, (sample, kind, poses) in SETS.items():
        if only != [''] and name not in only:
            continue
        d = os.path.join(OUT, name)
        os.makedirs(d, exist_ok=True)
        if sample is None:
            for i in range(len(poses)):
                with open(f'{d}/{i:03d}.ppm', 'wb') as f:
                    f.write(b'P6\n480 640\n255\n' + bytes([60]) * (480 * 640 * 3))
            continue
        tex, face = L.prepare(e, os.path.join(L.SAMPLES, sample))
        z = L.surface(kind, *tex.shape[:2], face)
        cache = {}
        for i, pose in enumerate(poses):
            key = tuple(round(p, 2) for p in pose)
            if key not in cache:
                cache[key] = frame(tex, z, face, *pose)
            img = cache[key]
            with open(f'{d}/{i:03d}.ppm', 'wb') as f:
                f.write(b'P6\n480 640\n255\n' + img.tobytes())
        print(name, len(poses), 'frames', flush=True)
    e.close()


if __name__ == '__main__':
    main()
