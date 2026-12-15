# SPDX-License-Identifier: GPL-2.0-or-later
# a13-faced's presence judgement (looking()) on made-up engine answers:
# sure, near and turned towards the screen, or not. Not shipped.
# Usage: python3 presence_test.py
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..',
                                'image', 'overlay', 'usr', 'lib', 'a13-face'))
import a13faced  # noqa: E402

CONF = dict(a13faced.DEFAULTS)
fails = 0


def check(name, ok):
    global fails
    print(f'{"PASS" if ok else "FAIL"} {name}')
    fails += 0 if ok else 1


def answer(score=0.92, width=160, yaw=0.0, roll=0.0, frame_w=480):
    """a face `width` px wide in an upright frame `frame_w` wide, the nose
    off the eyes' middle by `yaw` eye distances, the eye line turned `roll`
    (radians)"""
    import math
    cx, cy, d = 240.0, 300.0, width * 0.4
    ux, uy = math.cos(roll), math.sin(roll)
    rx, ry = cx - ux * d / 2, cy - uy * d / 2
    lx, ly = cx + ux * d / 2, cy + uy * d / 2
    # the nose below the eyes' middle, shifted along the eye line
    nx, ny = cx + ux * yaw * d - uy * 0.4 * d, cy + uy * yaw * d + ux * 0.4 * d
    lm = [rx, ry, lx, ly, nx, ny, rx, ry + d, lx, ly + d]
    return {'rot': 90, 'frame_w': frame_w,
            'face': {'score': score, 'box': [cx - width / 2, cy - width / 2, width, width * 1.2], 'lm': lm}}


check('a face straight at the screen: yes', a13faced.looking(answer(), CONF))
check('no face: no', not a13faced.looking({'rot': 90, 'face': None, 'frame_w': 480}, CONF))
check('an unsure face (score 0.6): no', not a13faced.looking(answer(score=0.6), CONF))
check('a face far away (30 px of 480): no', not a13faced.looking(answer(width=30), CONF))
check('a face 45 px wide (~1.4 m): yes', a13faced.looking(answer(width=45), CONF))
check('turned a little (0.2): yes', a13faced.looking(answer(yaw=0.2), CONF))
check('turned the other way a little (-0.2): yes', a13faced.looking(answer(yaw=-0.2), CONF))
check('turned away (0.5, ~50 deg): no', not a13faced.looking(answer(yaw=0.5), CONF))
check('the head tilted sideways (roll 30 deg), facing: yes', a13faced.looking(answer(roll=0.52), CONF))
check('tilted and turned away: no', not a13faced.looking(answer(roll=0.52, yaw=-0.5), CONF))
check('a broken config line keeps the defaults', a13faced.looking(answer(), dict(CONF, PRESENCE_SCORE='x')))
print(f'{fails} failed')
sys.exit(1 if fails else 0)
