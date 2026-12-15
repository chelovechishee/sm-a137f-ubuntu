# SPDX-License-Identifier: GPL-2.0-or-later
# What a13-faced decides from the engine's answers (own code, plain Python:
# no numpy on the phone): whose face it is, whether it is a living face and
# not a photo, and the enrolment's steps. The engine's answer for a frame:
# {"n": faces, "luma": 0..1, "face": {"score", "box": [x, y, w, h],
#  "lm": [right eye x, y, left eye x, y, nose x, y, mouth right x, y,
#  mouth left x, y], "emb": [128 numbers, length 1]}, "motion": {...},
#  "eyes": [right eye, left eye], "sharp": ...} (coordinates upright).
#
# Liveness (an RGB camera, no infrared), LIVE in /etc/a13-face.conf:
#
# 'wink' (the default): a wink of either eye, or a blink. The engine
# measures how open each eye is ("eyes": the contrast of a dark blob of an
# iris's size at the eye, which a shut lid lacks; independent of the light's
# strength and the camera's gain). Each eye has its own open level: the
# median of its last frames while open (up to 12), set over the first
# WINK_BASE frames of the face and following it after that. A wink:
# one eye falls below WINK_SHUT of its level for at least one frame while
# the other one stays above it, and then it comes back to WINK_OPEN or
# more, within WINK_MAX_S (an eye whose open score wanders much, as on a
# waved photo, must fall further: WINK_NOISE). A blink: both fall below WINK_SHUT and come
# back. The levels are each attempt's own, so the numbers are shares that
# hold for any face enrolled (eyes small or large, deep-set, behind
# glasses): nothing is calibrated per person. At ~15 frames a second a blink is 1-2 frames
# shut, so one frame is enough. A photo or a still frame does not change
# its eyes, however it is held, waved or turned (the engine carries the eye
# points along with the face's own motion, so the detector's wandering eye points
# do not make an eye look shut). Frames in which the face jumped
# (WINK_JUMP), lost its texture (smeared: WINK_SHARP of the usual) or
# changed its brightness (WINK_LIGHT: the exposure jumped) are not judged,
# and end a closure under way without a wink.
#
# 'turn': a small turn of the head. A photo or a screen is flat: however it
# is held, tilted, turned or waved in front of the camera, its texture moves
# as a plane, and one homography maps the points of a key frame onto where
# they are now, up to the tracker's noise. A head does not move as a plane:
# the nose, the eyes and the cheeks lie at different depths, and turning it
# by a few degrees leaves the points off any homography by about 1 % of the
# face's width (the engine's "motion": "res", the 80th percentile of that
# distance, in face widths). So a face counts as alive once res reaches
# LIVE_RES within one attempt, while the face stays the same person and
# does not jump. (The landmarks of the detector alone are too unsteady for this:
# on photos turned by the PC test they moved as much as a real 10-degree
# turn moves the nose.)
#
# 'either': a wink, a blink or a turn.
#
# The screen's light (light.py, LIGHT in /etc/a13-face.conf) is a second
# sign on top of these where it works (a dim room): the daemon decides from
# the room's light whether it is needed (light_need), runs the glow's
# sequence and puts its decision into `light`; then 'ok' needs both the
# sign of LIVE and a 'live' answer to the light, and any other answer
# ('flat', 'none', 'weak') fails the attempt at once (the daemon runs a
# second sequence first when the first one saw too few frames or a 'weak'
# answer).
#
# What passes anyway: a video of the person winking or turning their head,
# played on another screen, a good mask; for 'wink' also a photo whose eye
# is covered for a moment (a finger, a cut-out flap), for 'turn' maybe a
# photo bent strongly while moving (REPORT.md has the numbers).
import math
import time

# the recognizer's cosine similarity (OpenCV's own threshold for "the same
# person" with the recognizer of its samples is 0.363); a face matches at
# MATCH, and stays the same face at SAME
MATCH = 0.48
SAME = 0.30
# what counts as alive: 'wink', 'turn' or 'either' (see above)
LIVE = 'wink'
# the motion off a plane that counts as a turned head (see above)
LIVE_RES = 0.008
# the wink (shares of an eye's own open level, see above)
WINK_SHUT = 0.70           # an eye below this is shut
WINK_OPEN = 0.80           # at or above this it is open again
WINK_NOISE = 4.0           # but an eye whose open level wanders is shut only this many
                           # times its wandering below it (see Eyes.feed)
WINK_BASE = 3              # frames of the face that set the open levels first
WINK_MAX_S = 1.5           # the longest a wink may stay shut
WINK_SHARP = 0.70          # a frame whose face lost texture below this share is not judged
WINK_JUMP = 0.08           # nor one where the face moved more than this share of its width
WINK_LIGHT = 0.12          # nor one whose brightness changed by more than this share (the
                           # exposure jumped; also against the level before a closure)
# (the nose's spread: only to tell the enrolment's turns left and right)
LIVE_SPREAD = 0.07
# the frames of one attempt
HINT_AFTER_S = 0.9         # a matching face that is not alive yet: the hint
LOOK_HINT_S = 1.2          # no face this long: "look at the screen"
TIMEOUT_S = 5.0            # the whole attempt, from the first frame (a wink
                           # comes after the hint: reading it and winking
                           # take 1-2 s; 4.0 was enough for a turn)
MIN_FACE = 0.16            # a face narrower than this share of the frame: too far
DARK = 0.06                # mean brightness below this: too dark to see

# What to do, as keys: the daemon sends these, the Shell (faceUnlock.js)
# and Settings (the face panel) show them in the person's language
HINT_TURN = 'turn'         # turn the head a little
HINT_WINK = 'wink'         # wink
HINT_LOOK = 'look'         # look at the screen
HINT_DARK = 'dark'         # too dark
HINT_CLOSER = 'closer'     # hold the phone closer
HINT_NO_FACE = 'no-face'   # (enrolment) no face seen: hold the phone in front of you
HINT_ONE_FACE = 'one-face'     # (enrolment) only one face in view
HINT_SAME_FACE = 'same-face'   # (enrolment) keep the same face in view


def dot(a, b):
    return sum(x * y for x, y in zip(a, b))


def nose_coords(lm):
    """the nose in the frame of the eyes and the mouth: N - E = a*u + b*v,
    E the eyes' middle, u from the right eye to the left one, v from E to
    the mouth's middle"""
    rx, ry, lx, ly, nx, ny, mrx, mry, mlx, mly = lm
    ex, ey = (rx + lx) / 2, (ry + ly) / 2
    ux, uy = lx - rx, ly - ry
    vx, vy = (mrx + mlx) / 2 - ex, (mry + mly) / 2 - ey
    det = ux * vy - uy * vx
    if abs(det) < 1e-6:
        return 0.0, 0.0
    dx, dy = nx - ex, ny - ey
    a = (dx * vy - dy * vx) / det
    b = (ux * dy - uy * dx) / det
    return a, b


def _median3(xs):
    if len(xs) < 3:
        return list(xs)
    return [sorted(xs[max(0, i - 1):i + 2])[len(xs[max(0, i - 1):i + 2]) // 2] for i in range(len(xs))]


def parallax(coords):
    """the spread of the nose's coordinates over frames (a median of three
    first: one frame's stray landmark is not a turn); b counts a little less
    (a nod moves it less than a turn moves a)"""
    if len(coords) < 3:
        return 0.0
    a = _median3([c[0] for c in coords])
    b = _median3([c[1] for c in coords])
    return max(max(a) - min(a), 0.8 * (max(b) - min(b)))


def best_match(emb, faces):
    """the highest similarity to any stored description of any face, and its slot"""
    best, slot = -1.0, None
    for s, embs in faces.items():
        for e in embs:
            d = dot(emb, e)
            if d > best:
                best, slot = d, s
    return best, slot


def _upper(xs, q=0.7):
    xs = sorted(xs)
    return xs[int(q * (len(xs) - 1))]


def _spread(xs):
    xs = sorted(xs)
    med = xs[len(xs) // 2]
    dev = sorted(abs(x - med) for x in xs)
    return 1.4826 * dev[len(dev) // 2] / max(med, 1e-3)


EYE_NAMES = ('right', 'left')     # the detector's order (the person's, unmirrored)


class Eyes:
    """the wink test of one face (see the top): feed() each frame's eye
    scores; .event becomes 'wink-right', 'wink-left' or 'blink'"""

    KEEP = 12                    # frames kept for the open levels

    def __init__(self):
        self.hist = ([], [])
        self.sharp = []
        self.shut = None         # a closure under way: its numbers
        self.event = None
        self.rejected = ''       # the last closure that did not count, and why
        self.low = [None, None]  # each eye's lowest score after its level was set
        self.low_r = [None, None]  # and its lowest share of its level then
        self.base = [None, None]
        self.spread = [None, None]
        self.frames = 0
        self.bright = None       # the face's brightness in the last frame

    def level(self, k):
        return _upper(self.hist[k][-self.KEEP:], 0.5)

    def feed(self, eyes, sharp, jump, t, bright=None):
        if not eyes or self.event:
            return self.event
        self.frames += 1
        prev, self.bright = self.bright, bright
        flicker = bool(bright and prev) and abs(bright / prev - 1) > WINK_LIGHT
        if len(self.hist[0]) < WINK_BASE:
            if jump <= WINK_JUMP and not flicker:
                for k in (0, 1):
                    self.hist[k].append(eyes[k])
                self.sharp.append(sharp)
            return None
        base = [max(self.level(k), 1e-3) for k in (0, 1)]
        self.base = base
        # how much each eye's open score wanders over its last frames (a
        # robust standard deviation, 1.48 x the median absolute deviation,
        # as a share of the median: one or two frames of an eye half way
        # shut do not count): about 0.01-0.03 for a face in front of the
        # phone, more for a photo waved, turned and smeared, whose eye then
        # dips by chance; such an eye counts as shut only below
        # 1 - WINK_NOISE x that, whatever WINK_SHUT says
        spread = [_spread(self.hist[k][-self.KEEP:]) for k in (0, 1)]
        self.spread = spread
        shut_at = [min(WINK_SHUT, 1 - WINK_NOISE * spread[k]) for k in (0, 1)]
        r = [eyes[k] / base[k] for k in (0, 1)]
        for k in (0, 1):
            self.low[k] = eyes[k] if self.low[k] is None else min(self.low[k], eyes[k])
            self.low_r[k] = r[k] if self.low_r[k] is None else min(self.low_r[k], r[k])
        smeared = sharp < WINK_SHARP * _upper(self.sharp[-self.KEEP:], 0.5)
        c = self.shut
        if c and bright and c['bright'] and abs(bright / c['bright'] - 1) > WINK_LIGHT:
            flicker = True
        if smeared or jump > WINK_JUMP or flicker:
            if c:
                self.rejected = 'smeared' if smeared else 'moved' if jump > WINK_JUMP else 'light changed'
                self.shut = None
            return None
        if c is None:
            if r[0] < shut_at[0] or r[1] < shut_at[1]:
                self.shut = {'t0': t, 'shut': {k for k in (0, 1) if r[k] < shut_at[k]},
                             'low': list(r), 'base': base, 'bright': prev}
            else:
                for k in (0, 1):
                    self.hist[k].append(eyes[k])
                self.sharp.append(sharp)
            return None
        c['shut'] |= {k for k in (0, 1) if r[k] < shut_at[k]}
        c['low'] = [min(a, b) for a, b in zip(c['low'], r)]
        if t - c['t0'] > WINK_MAX_S:
            self.rejected = 'shut too long'
            self.shut = None
            # the eye may simply be narrower now: its level starts again
            self.hist = ([eyes[0]], [eyes[1]])
            return None
        if any(r[k] < WINK_OPEN for k in c['shut']):
            return None
        # open again
        self.shut = None
        if len(c['shut']) == 2:
            self.event = 'blink'
        else:
            self.event = f'wink-{EYE_NAMES[next(iter(c["shut"]))]}'
        return self.event

    def summary(self):
        """the journal's numbers: each eye's open level (the last) and how
        much it wanders, its lowest score and, in brackets, its lowest share
        of its open level at that time (what WINK_SHUT is compared with), the
        frames judged, the result"""
        parts = []
        for k in (0, 1):
            b, lo, lr = self.base[k], self.low[k], self.low_r[k]
            if b is None or lo is None:
                parts.append(f'{EYE_NAMES[k]} -')
            else:
                parts.append(f'{EYE_NAMES[k]} base {b:.3f} spread {self.spread[k]:.2f} low {lo:.3f} ({lr:.2f})')
        res = self.event or (f'none ({self.rejected})' if self.rejected else 'none')
        return f'{", ".join(parts)}, {self.frames} frames, {res}'


class Verify:
    """one attempt at unlocking: feed() every frame's answer; it returns the
    status to show ('looking', 'hint', 'ok', 'failed', 'no-face') and a text.
    reset_motion: the engine's following must start anew with the next frame
    (another face, or the same one after a jump)"""

    def __init__(self, faces):
        self.faces = faces
        self.start = None
        self.track = []          # (similarity, centre, width, res) of the current face
        self.best = -1.0
        self.best_res = 0.0
        self.seen = False
        self.last_face = None
        self.matched_slot = None
        self.reason = ''
        self.state = ('looking', '')
        self.frames = 0
        self.reset_motion = True
        self.rot = None
        self.eyes = Eyes()       # the wink test of the current face
        self.eyes_log = None     # the face whose eyes go to the journal
        self.live_by = ''
        self.light_need = False  # the screen's light must answer (set by the daemon)
        self.light = None        # its decision: None (not yet), 'live', 'flat', 'none', 'weak'
        self.light_busy = False  # the sequence runs (no hint meanwhile)
        self.extra_s = 0.0       # the time the sequences took (the timeout waits that much longer)

    def _new_face(self):
        self.track = []
        self.reset_motion = True
        if self.eyes.frames:
            self.eyes_log = self.eyes
        self.eyes = Eyes()

    def eyes_summary(self):
        """the journal's line about the eyes: the current face's, or the
        last one that was judged"""
        e = self.eyes if self.eyes.frames or not self.eyes_log else self.eyes_log
        return e.summary()

    def _live(self):
        turned = max((e[3] for e in self.track), default=0) >= LIVE_RES
        if LIVE in ('wink', 'either') and self.eyes.event:
            return self.eyes.event
        if LIVE in ('turn', 'either') and turned:
            return 'turn'
        return ''

    def feed(self, r, now=None):
        now = time.monotonic() if now is None else now
        if self.start is None:
            self.start = now
        self.frames += 1
        t = now - self.start
        f = r.get('face')
        self.reset_motion = False
        if f and f.get('emb'):
            self.seen = True
            self.last_face = t
            sim, slot = best_match(f['emb'], self.faces)
            self.best = max(self.best, sim)
            x, y, w, h = f['box']
            centre = (x + w / 2, y + h / 2)
            jump = 0.0
            if self.track:
                pc, pw = self.track[-1][1], self.track[-1][2]
                jump = math.hypot(centre[0] - pc[0], centre[1] - pc[1]) / pw
                if jump > 0.6 or sim < SAME or r.get('rot') != self.rot:
                    self._new_face()
            self.rot = r.get('rot')
            res = (r.get('motion') or {}).get('res', 0.0) if self.track else 0.0
            if sim >= SAME:
                # (the eyes of the first frame of a face are not judged: the
                # engine follows it from the next one)
                if self.track:
                    self.eyes.feed(r.get('eyes'), r.get('sharp', 0.0), jump, t, r.get('bright'))
                self.track.append((sim, centre, w, res))
                self.best_res = max(self.best_res, res)
            else:
                self.reset_motion = True
            matched = [e for e in self.track if e[0] >= MATCH]
            live = self._live()
            if self.light_need and self.light not in (None, 'live'):
                # the light's answer was not a face's: no use waiting
                self.reason = f'light-{self.light}'
                self.state = ('failed', '')
                return self.state
            if len(self.track) >= 3 and len(matched) >= 2 and live and \
                    (not self.light_need or self.light == 'live'):
                self.matched_slot = slot
                self.live_by = live + (' + light' if self.light_need else '')
                self.state = ('ok', '')
                return self.state
            if self.light_busy:
                pass
            elif matched and not live and t >= HINT_AFTER_S + self.extra_s:
                self.state = ('hint', HINT_TURN if LIVE == 'turn' else HINT_WINK)
            elif r.get('frame_w') and w < MIN_FACE * r['frame_w']:
                self.state = ('hint', HINT_CLOSER)
            elif self.state[0] != 'hint':
                self.state = ('looking', '')
        else:
            if self.track:
                self._new_face()
            if r.get('luma', 1) < DARK and t >= 0.5:
                self.state = ('hint', HINT_DARK)
            elif t >= LOOK_HINT_S and (self.last_face is None or t - self.last_face >= LOOK_HINT_S):
                self.state = ('hint', HINT_LOOK)
        if t >= TIMEOUT_S + self.extra_s:
            if not self.seen:
                self.reason = 'no-face'
                self.state = ('no-face', '')
            else:
                self.reason = 'not-live' if self.best >= MATCH else 'no-match'
                if self.best >= MATCH and self.light_need and self.light is None:
                    self.reason = 'not-live (no light answer)'
                self.state = ('failed', '')
        return self.state


# Enrolment: the face looked at straight on, then turned a little to each
# side; the descriptions of several frames are kept (a match is the best of
# them), and the turn must be a real head's (as for unlocking: no photos)
ENROLL_KEEP = 7
ENROLL_TIMEOUT_S = 40
ENROLL_SAME = 0.40       # every kept frame stays this close to the first
ENROLL_MIN_SCORE = 0.85


class Enroll:
    # the steps; the text sent with a step is its name (the panel words it:
    # look straight at the camera, slowly turn the head to one side, now to
    # the other side, done), with 'hint' one of the HINT_ keys, with
    # 'failed' the reason ('timeout', 'not-live')
    STEPS = ['straight', 'left', 'right', 'done']

    def __init__(self, others=None):
        self.kept = []           # descriptions
        self.coords = []
        self.first = None
        self.step = 0
        self.start = None
        self.a0 = None
        self.others = others or {}
        self.reason = ''
        self.best_res = 0.0
        self.reset_motion = True
        self._started_motion = False
        self.side = 1

    @property
    def progress(self):
        return min(1.0, len(self.kept) / ENROLL_KEEP)

    def text(self):
        return self.STEPS[self.step]

    def feed(self, r, now=None):
        """returns (step name, text, progress) or ('failed', reason, p)"""
        now = time.monotonic() if now is None else now
        if self.start is None:
            self.start = now
        if now - self.start > ENROLL_TIMEOUT_S:
            self.reason = 'timeout'
            return 'failed', self.reason, self.progress
        f = r.get('face')
        if not f or not f.get('emb') or f['score'] < ENROLL_MIN_SCORE:
            if r.get('luma', 1) < DARK:
                return 'hint', HINT_DARK, self.progress
            return 'hint', HINT_NO_FACE, self.progress
        if r.get('n', 1) > 1:
            return 'hint', HINT_ONE_FACE, self.progress
        if r.get('frame_w') and f['box'][2] < MIN_FACE * 1.3 * r['frame_w']:
            return 'hint', HINT_CLOSER, self.progress
        emb = f['emb']
        if self.first is not None and dot(emb, self.first) < ENROLL_SAME:
            return 'hint', HINT_SAME_FACE, self.progress
        a, b = nose_coords(f['lm'])
        self.reset_motion = not self._started_motion
        self._started_motion = True
        self.best_res = max(self.best_res, (r.get('motion') or {}).get('res', 0.0))
        name = self.STEPS[self.step]
        if name == 'straight':
            if self.first is None:
                self.first = emb
            self.coords.append((a, b))
            if len(self.coords) >= 3:
                self.a0 = sorted(c[0] for c in self.coords[-3:])[1]
                self.kept.append(emb)
                self.step = 1
        elif name in ('left', 'right'):
            self.coords.append((a, b))
            a = sorted(c[0] for c in self.coords[-3:])[len(self.coords[-3:]) // 2]
            # the first turn either way (a mirrored camera swaps the detector's
            # eyes), the second one the other way
            if name == 'left':
                turned = abs(a - self.a0)
                self.side = 1 if a > self.a0 else -1
            else:
                turned = (self.a0 - a) * self.side
            if turned >= LIVE_SPREAD * 0.6 and len(self.kept) < ENROLL_KEEP:
                self.kept.append(emb)
            if turned >= LIVE_SPREAD * 1.2:
                if len(self.kept) < (3 if name == 'left' else ENROLL_KEEP - 1):
                    self.kept.append(emb)
                self.step += 1
        if self.STEPS[self.step] == 'done':
            if self.best_res < LIVE_RES:
                self.reason = 'not-live'
                return 'failed', self.reason, self.progress
            self.kept = self.kept[:ENROLL_KEEP]
            return 'done', self.text(), 1.0
        return self.STEPS[self.step], self.text(), self.progress
