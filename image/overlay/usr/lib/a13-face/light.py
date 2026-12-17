# SPDX-License-Identifier: GPL-2.0-or-later
# The screen as a fill light for face unlock (own code, plain Python: no
# numpy on the phone).
#
# In a dark room the camera cannot see a face at all: the Shell then lights
# it with the screen (faceLight.js: the lock screen's page turns warm white
# and grows brighter, the backlight with it, until a13-faced says it saw a
# face: Status 'seen'). Whether the room is that dark is decided here, frame
# by frame, from the camera's own numbers (FillJudge): the camera is the
# only light meter.
#
# (There was a second liveness sign here once, a luminous band running
# along the screen's edge whose light the face's relief had to answer. It
# was turned off on the phone on 2026-12-08: on the real camera a real
# face in a dark room answered with 0.4-2 % of shading and failed as
# "weak". The head turn (logic.py, LIVE=turn) is the liveness sign; the
# band, its model and its test went on 2026-12-17.)

# ---- the decision (config lines of /etc/a13-face.conf, same names) ----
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
FILL_LEVEL = 1.0           # the backlight with the fill light at its brightest (share of
                           # its range: a dark room, the face needs all of it)

# the engine's cells (engine.cpp light_cells: flag 256): 6 x 8 squares of 0.3
# eye distances in the face's own frame, linear brightness
CELL_COLS, CELL_ROWS = 6, 8
CELL_U0, CELL_V0, CELL_STEP = -0.9, -0.75, 0.3


def cell_centre(i):
    r, c = divmod(i, CELL_COLS)
    return CELL_U0 + (c + 0.5) * CELL_STEP, CELL_V0 + (r + 0.5) * CELL_STEP


NCELLS = CELL_COLS * CELL_ROWS
CELL_UV = [cell_centre(i) for i in range(NCELLS)]
# cells inside the face (the rest is hair, ears or background)
CELL_IN = [((u / 0.98) ** 2 + ((v - 0.42) / 1.28) ** 2) <= 1.0 for u, v in CELL_UV]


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


def summary(lux, fill, exp_s, gain, face, fill_why=''):
    """the journal's line (fill_why: FillJudge.describe())"""
    amb = 'ambient ' + (f'{lux:.0f} lx' if lux is not None else '?')
    cam = (f'exp {exp_s * 1000:.1f} ms gain {gain:.2f}' if exp_s and gain else 'exp ?') + \
        (f' face {face:.3f}' if face is not None else '')
    fl = f'fill {"on" if fill else "off"}' + (f' ({fill_why})' if fill_why else '')
    return f'{amb} ({cam}), {fl}'
