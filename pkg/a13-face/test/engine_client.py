# SPDX-License-Identifier: GPL-2.0-or-later
# A small client of a13-face-engine for the PC tests: images (any format
# ffmpeg reads) in, the engine's answers out. Not shipped. MODELS (here
# and in every test's usage): a directory with the two models as
# a13-faced keeps them, detector.onnx and recognizer.onnx.
import json
import os
import subprocess

ENV_LIB = os.environ.get('A13_FACE_LIBS', '')


def ppm(path, vf=None):
    """the image as (w, h, RGB bytes), through ffmpeg, optionally filtered"""
    cmd = ['ffmpeg', '-v', 'error', '-i', path]
    if vf:
        cmd += ['-vf', vf]
    cmd += ['-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'ppm', '-pix_fmt', 'rgb24', '-']
    data = subprocess.run(cmd, check=True, capture_output=True).stdout
    # P6\n<w> <h>\n255\n
    parts = data.split(b'\n', 3)
    w, h = map(int, parts[1].split())
    return w, h, parts[3][:w * h * 3]


class Engine:
    def __init__(self, binary, models):
        env = dict(os.environ)
        if ENV_LIB:
            env['LD_LIBRARY_PATH'] = ENV_LIB
        self.p = subprocess.Popen([binary, f'{models}/detector.onnx',
                                   f'{models}/recognizer.onnx'],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
        self.ready = self.p.stdout.readline().decode().strip()

    def frame(self, w, h, rgb, rots='0', flags=1, fmt='RGB'):
        ch = 3 if fmt in ('RGB', 'BGR') else 4
        self.p.stdin.write(f'F {w} {h} {w * ch} {fmt} {rots} {flags}\n'.encode() + rgb)
        self.p.stdin.flush()
        line = self.p.stdout.readline().decode()
        if not line.startswith('R '):
            raise RuntimeError(line)
        r = json.loads(line[2:])
        if flags & 2:
            pw, ph, n = map(int, self.p.stdout.readline().split()[1:])
            r['preview'] = (pw, ph, self.p.stdout.read(n))
        return r

    def close(self):
        self.p.stdin.write(b'Q\n')
        self.p.stdin.flush()
        self.p.wait()
