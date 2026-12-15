# SPDX-License-Identifier: GPL-2.0-or-later
# light.FillJudge, the fill light's decision, on frames as the phone's
# camera gives them (not shipped): the exposure and gain the soft IPA
# reports, the face's linear brightness, the picture's mean. Frames come
# about every 100 ms (the engine's time per frame on the phone); the
# numbers of the phone's journal (12-13) are among them. No engine, no
# models, no camera.
# Usage: python3 fill_test.py
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..',
                                'image', 'overlay', 'usr', 'lib', 'a13-face'))
import light  # noqa: E402

fails = 0
DEFAULTS = {k: getattr(light, k) for k in ('FILL', 'FILL_FACE', 'FILL_LUMA', 'FILL_LUX', 'FILL_WAIT_MS',
                                           'CAM_EXP_MAX_MS', 'CAM_GAIN_MAX', 'LUX_K')}
MAX = (16.6, 16.0)          # the front camera's limits (ms, gain)


def check(name, ok, extra=''):
    global fails
    print(f'{"PASS" if ok else "FAIL"} {name} {extra}', flush=True)
    if not ok:
        fails += 1


def play(frames, step_ms=100.0, t0=5000.0):
    """frames: (exposure ms or None, gain or None, face or None, luma or
    None) each; the decision, its frame's time after the first (ms), the
    judge"""
    j = light.FillJudge()
    for i, (exp_ms, gain, face, luma) in enumerate(frames):
        d = j.feed(t0 + i * step_ms, exp_ms / 1000 if exp_ms else exp_ms, gain, face, luma)
        if d is not None:
            return d, j.at['t'], j
    return None, None, j


def main():
    # a lit room; the camera starts where its last use left it: at its
    # limits (a face check in the dark, the presence check in a pocket).
    # The picture is bright at once, and the soft IPA walks down
    d, t, j = play([(16.6, 16.0, 0.62, 0.7), (16.6, 6.1, 0.41, 0.6), (16.6, 2.3, 0.25, 0.5),
                    (16.6, 1.0, 0.21, 0.45)])
    check('lit room, AE converging from max gain: no fill, decided at the first frame',
          d == 'no' and t == 0 and j.why == 'lit', f'{d} at {t} ms: {j.describe()}')

    # a lit room; the camera starts low (a fill-lit check left gain 2.19):
    # the first frame is dark (journal: face 0.005 at 2.19), the soft IPA
    # steps up and the face is fine at the limits
    d, t, j = play([(16.6, 2.19, 0.005, 0.08), (16.6, 16.0, 0.078, 0.3), (16.6, 16.0, 0.08, 0.3)])
    check('lit room, AE starting low (dark first frame): no fill once the AE has stepped up',
          d == 'no' and j.why == 'lit' and t == 100, f'{d} at {t} ms: {j.describe()}')

    # the IPA reports the limits while the frame still has the old exposure
    # (its numbers lag two frames): one dark frame "at the limits", then the
    # real picture: no fill
    d, t, j = play([(16.6, 2.19, 0.006, 0.08), (16.6, 16.0, 0.006, 0.08), (16.6, 16.0, 0.09, 0.3)],
                   step_ms=40.0)
    check('lit room, one lagging frame reported at the limits: no fill',
          d == 'no' and j.why == 'lit', f'{d} at {t} ms: {j.describe()}')

    # the journal's lamp-lit evening (12-13 17:19): face 0.078 at the limits
    d, t, j = play([(16.6, 16.0, 0.078, 0.3)] * 5)
    check('a lamp-lit room (journal: 11 lx, face 0.078 at the limits): no fill', d == 'no' and t == 0,
          f'{d}: {j.describe()}')
    d, t, j = play([(16.6, 16.0, 0.139, 0.4)] * 5)
    check('the journal\'s brightest fill (19 lx, face 0.139 at the limits): no fill now', d == 'no')

    # a dark room, the camera at its limits from the start (journal: face
    # 0.004, 0.020, 0.023 at 16.6 ms x 16): the fill once a second frame
    # confirms it (past the IPA's start-up numbers)
    for face in (0.004, 0.020, 0.023):
        d, t, j = play([(16.6, 16.0, face, 0.05)] * 8)
        check(f'dark room, AE stuck at the limits, face {face}: fill at the second frame',
              d == 'fill' and t == 100 and j.why == 'dark at the limits', f'{d} at {t} ms: {j.describe()}')

    # a dark room, the camera starting low: dark below the limits, then at them
    d, t, j = play([(16.6, 2.19, 0.001, 0.02), (16.6, 16.0, 0.006, 0.04), (16.6, 16.0, 0.006, 0.04),
                    (16.6, 16.0, 0.006, 0.04)])
    check('dark room, AE starting low: fill once two frames at the limits are dark',
          d == 'fill' and t == 200, f'{d} at {t} ms: {j.describe()}')

    # a dark room where the face is not found at all: the picture's mean
    d, t, j = play([(16.6, 16.0, None, 0.03)] * 6)
    check('dark room, no face found, dark picture at the limits: fill at the second frame',
          d == 'fill' and t == 100, f'{d} at {t} ms: {j.describe()}')
    d, t, j = play([(16.6, 16.0, None, 0.4)] * 30)
    check('no face in a lit room: no fill, nothing decided (the face may come)',
          d is None and j.describe().startswith('undecided'), j.describe())

    # no exposure numbers (a camera, or a libcamera, that gives none): only
    # the picture; dark: the fill after FILL_WAIT_MS (the AE had its time
    # to brighten it), bright: none at once
    d, t, j = play([(None, None, 0.004, 0.05)] * 12)
    check('AE metadata missing, dark face: fill after FILL_WAIT_MS, not before',
          d == 'fill' and t == light.FILL_WAIT_MS and 'no exposure numbers' in j.why, f'{d} at {t} ms: {j.why}')
    d, t, j = play([(0.0, None, 0.3, 0.5)] * 12)
    check('AE metadata missing, bright face: no fill at once', d == 'no' and t == 0, f'{d} at {t} ms')
    d, t, j = play([(None, None, None, 0.03)] * 12)
    check('AE metadata missing, no face and a dark picture: fill after FILL_WAIT_MS',
          d == 'fill' and t == light.FILL_WAIT_MS, f'{d} at {t} ms')

    # a window behind the face: the exposure settles below the limits and
    # the face stays dark: the room is lit, no fill
    d, t, j = play([(5.0, 1.0, 0.02, 0.5)] * 8)
    check('backlit: AE settled below the limits, dark face: no fill',
          d == 'no' and j.why == 'settled below the limits' and t == 100, f'{d} at {t} ms: {j.describe()}')
    # settled nearer the limits than BELOW (the limits set wrong for this
    # camera: its gain stops at 12): no "settled", the wait decides: fill
    d, t, j = play([(16.6, 12.0, 0.01, 0.05)] * 8)
    check('dark, AE settled just under limits set too high: fill at FILL_WAIT_MS (never left dark)',
          d == 'fill' and t == light.FILL_WAIT_MS, f'{d} at {t} ms: {j.why}')
    # the exposure keeps climbing below the limits (another camera's
    # limits, say): the fill at the wait's end
    d, t, j = play([(16.6, 1.0 + i, 0.01, 0.05) for i in range(12)])
    check('AE still moving below the limits, dark: fill at FILL_WAIT_MS',
          d == 'fill' and t == light.FILL_WAIT_MS and j.why == 'dark after the wait', f'{d} at {t} ms')

    # the switches
    light.FILL = 'no'
    d, t, j = play([(16.6, 16.0, 0.004, 0.05)] * 8)
    check('FILL=no: never', d == 'no' and j.why == 'FILL=no', f'{d}')
    light.FILL = DEFAULTS['FILL']
    light.FILL_LUX = 25.0
    d, t, j = play([(16.6, 16.0, 0.078, 0.3)] * 8)
    check('FILL_LUX=25 in the config still counts (the old bound: 11 lx is dark then)', d == 'fill', f'{d}')
    light.FILL_LUX = DEFAULTS['FILL_LUX']
    light.FILL_WAIT_MS = 300.0
    d, t, j = play([(None, None, 0.004, 0.05)] * 12)
    check('FILL_WAIT_MS from the config', d == 'fill' and t == 300.0, f'{d} at {t} ms')
    light.FILL_WAIT_MS = DEFAULTS['FILL_WAIT_MS']
    light.CAM_GAIN_MAX = 8.0
    d, t, j = play([(16.6, 8.0, 0.004, 0.05)] * 8)
    check('CAM_GAIN_MAX from the config (another camera\'s limits)', d == 'fill' and t == 100, f'{d} at {t} ms')
    light.CAM_GAIN_MAX = DEFAULTS['CAM_GAIN_MAX']

    # the journal's line: the numbers that decided, the first frame's too
    d, t, j = play([(16.6, 2.19, 0.001, 0.02), (16.6, 16.0, 0.006, 0.04), (16.6, 16.0, 0.006, 0.04)])
    line = light.summary(None, 2.0, True, [], 0.0166, 2.19, 0.001, '', j.describe())
    check('the journal line: fill on (why: numbers, frame, time; the first frame)',
          'fill on (dark at the limits: face 0.006 exp 16.6 ms gain 16.00 (limits), frame 3 at 200 ms; '
          'first face 0.001 exp 16.6 ms gain 2.19)' in line, line)
    d, t, j = play([(16.6, 16.0, 0.078, 0.3)])
    line = light.summary(None, 11.0, False, [], 0.0166, 16.0, 0.078, '', j.describe())
    check('the journal line: fill off (lit: ...)',
          'fill off (lit: face 0.078 exp 16.6 ms gain 16.00 (limits), frame 1 at 0 ms), light skipped' in line,
          line)

    print(f'\n{fails} failed')
    return 1 if fails else 0


if __name__ == '__main__':
    sys.exit(main())
