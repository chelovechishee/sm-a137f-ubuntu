# SPDX-License-Identifier: GPL-2.0-or-later
# a13-faced's camera process (CameraProcess, a13faced.py --camera) with the
# fake camera of the tests: frames come through it; a busy camera, a camera
# process that stalls (libcamera stuck), one that dies at its first frame
# (libcamera's abort; once: the attempt goes on in a fresh process), one
# that never lets go, and a kill from another thread (a job's watchdog) all
# end within their limits, and no camera process is left behind. No engine
# and no models needed. Not shipped.
# Usage: python3 camera_test.py
import os
import shutil
import sys
import tempfile
import threading
import time

WORK = tempfile.mkdtemp(prefix='a13-camera-test-')
FRAMES = os.path.join(WORK, 'frames')
os.makedirs(FRAMES)
for k in range(3):
    with open(os.path.join(FRAMES, f'{k:03d}.ppm'), 'wb') as f:
        f.write(b'P6\n8 6\n255\n' + bytes([k * 40]) * (8 * 6 * 3))
# (read when the module loads: the fake camera, in the camera process too)
os.environ['A13_FACE_FRAMES'] = FRAMES

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..',
                                'image', 'overlay', 'usr', 'lib', 'a13-face'))
import a13faced  # noqa: E402

CONF = dict(a13faced.DEFAULTS)
P = a13faced.CameraProcess
fails = 0
spawned = []
_spawn = P._spawn


def spawn():
    p = _spawn()
    spawned.append(p)
    return p


P._spawn = staticmethod(spawn)


def check(name, ok, extra=''):
    global fails
    print(f'{"PASS" if ok else "FAIL"} {name} {extra}', flush=True)
    fails += 0 if ok else 1


def marker(name, on=True):
    path = os.path.join(FRAMES, name)
    if on:
        open(path, 'w').close()
    elif os.path.exists(path):
        os.unlink(path)


def timed(fn):
    t = time.monotonic()
    try:
        return fn(), None, time.monotonic() - t
    except a13faced.CameraError as e:
        return None, str(e), time.monotonic() - t


try:
    # frames through the camera process
    P.prepare()
    cam, err, s = timed(lambda: a13faced.open_camera(CONF))
    check('the camera process starts', cam is not None and err is None, f'{err} in {s:.2f} s')
    frames = [cam.read() for _ in range(3)]
    w, h, stride, fmt, data = frames[0]
    check('frames come: size, format, bytes, meta',
          (w, h, stride, fmt, len(data)) == (8, 6, 24, 'RGB', 144) and set(cam.meta) >= {'ts', 'exp', 'period'},
          f'{(w, h, stride, fmt, len(data))} {cam.meta}')
    check('frames in order', [f[4][0] for f in frames] == [0, 40, 80], [f[4][0] for f in frames])
    p = cam.p
    _, err, s = timed(cam.close)
    check('close: the camera let go, the process ended', err is None and p.poll() is not None and s < 1.5,
          f'{s:.2f} s, exit {p.poll()}')
    check('no exposure numbers without an ae file', cam.meta.get('gain') is None, cam.meta)

    # the exposure numbers per read (the fake camera's 'ae' file), through
    # the camera process as the soft IPA's would come: a gap ('-'), the
    # last line holding on
    with open(os.path.join(FRAMES, 'ae'), 'w') as f:
        f.write('16.6 16\n-\n16.6 2.19\n')
    try:
        cam = a13faced.open_camera(CONF)
        metas = []
        for _ in range(4):
            cam.read()
            metas.append((cam.meta.get('exp'), cam.meta.get('gain')))
        cam.close()
    finally:
        os.unlink(os.path.join(FRAMES, 'ae'))
    check('exposure numbers come through the camera process, per read',
          metas == [(0.0166, 16.0), (0.0, None), (0.0166, 2.19), (0.0166, 2.19)], metas)

    # busy (another app has it): a clean error at once
    marker('busy')
    _, err, s = timed(lambda: a13faced.open_camera(CONF))
    marker('busy', False)
    check('a busy camera: CameraError busy at the start', err == 'busy' and s < P.OPEN_S, f'{err} in {s:.2f} s')

    # a stalled camera process: the read gives up after its wait and the margin
    cam = a13faced.open_camera(CONF)
    cam.read()
    marker('stall')
    p = cam.p
    _, err, s = timed(lambda: cam.read(timeout=1.0))
    marker('stall', False)
    check('a stalled read: CameraError within the read\'s wait + margin, the process killed',
          err is not None and s < 1.0 + P.READ_MARGIN_S + 0.5 and p.poll() is not None,
          f'{err} in {s:.2f} s, exit {p.poll()}')
    cam.close()

    # a stall before the first frame: once more in a fresh process, which stalls too
    marker('stall')
    cam = a13faced.open_camera(CONF)
    _, err, s = timed(lambda: cam.read(timeout=0.5))
    marker('stall', False)
    check('a stall before the first frame: tried once more, then CameraError',
          err is not None and cam.retried and s < 2 * (0.5 + P.READ_MARGIN_S) + 2.0, f'{err} in {s:.2f} s')
    cam.close()

    # the process dies at its first frame (libcamera's abort), once: the read goes on
    marker('die-once')
    cam = a13faced.open_camera(CONF)
    f, err, s = timed(cam.read)
    check('dies at its first frame once: the frame comes from a fresh process',
          f is not None and cam.retried and s < 3.0, f'{err} in {s:.2f} s')
    cam.close()
    marker('die')
    cam = a13faced.open_camera(CONF)
    f, err, s = timed(cam.read)
    marker('die', False)
    check('dies every time: CameraError after one more try', f is None and err and cam.retried and s < 3.0,
          f'{err} in {s:.2f} s')
    cam.close()

    # dies after frames: no second try
    cam = a13faced.open_camera(CONF)
    cam.read()
    marker('die')
    f, err, s = timed(cam.read)
    marker('die', False)
    check('dies after its first frame: CameraError, no second try', f is None and not cam.retried, err)
    cam.close()

    # never lets go: killed after CLOSE_S
    cam = a13faced.open_camera(CONF)
    cam.read()
    marker('stall-close')
    p = cam.p
    _, err, s = timed(cam.close)
    marker('stall-close', False)
    check('never lets the camera go: killed after CLOSE_S', err is None and s < P.CLOSE_S + 1.5 and
          p.poll() is not None, f'{s:.2f} s, exit {p.poll()}')

    # a kill from another thread (a job's watchdog) ends a stalled read at once, no second try
    cam = a13faced.open_camera(CONF)
    cam.read()
    marker('stall')
    threading.Timer(0.3, cam.kill).start()
    _, err, s = timed(lambda: cam.read(timeout=5.0))
    marker('stall', False)
    check('a kill from another thread: the read ends at once, no second try',
          err is not None and s < 1.0 and not cam.retried, f'{err} in {s:.2f} s')
    cam.close()

    # nothing left: every camera process ended (the one started ahead aside)
    time.sleep(2.5)
    with P._spare_lock:
        spare = P._spare
    left = [p.pid for p in spawned if p is not spare and p.poll() is None]
    check('no camera process left behind', not left, f'{len(spawned)} started, left {left}')
finally:
    with P._spare_lock:
        if P._spare:
            P._spare.kill()
    for p in spawned:
        if p.poll() is None:
            p.kill()
    shutil.rmtree(WORK, ignore_errors=True)
print(f'{fails} failed')
sys.exit(1 if fails else 0)
