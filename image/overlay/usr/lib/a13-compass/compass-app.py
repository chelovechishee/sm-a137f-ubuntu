#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
# «Компас»: where the phone points, from the magnetometer (AK09918) and the
# accelerometer (LIS2DS12), read raw from IIO sysfs (compasslib.py: the
# matrices, the calibration, the heading). A dial that turns under a fixed
# mark at the top, the heading in degrees and in words, how far to trust it.
# The dial moves on a soft spring; the sensors are read only while the window
# is seen (not in the background, not with the screen off or locked), and
# while it is seen the screen stays on. The first start, or a field that has
# gone off, asks for the calibration: six poses held a moment each, then if
# the field's directions are still short a slow tumble; the line under the
# ring always says the next thing to do (compasslib.Calibrator.hint).
# The second page, «Металл» (the bar at the bottom switches; the last one
# is remembered): a metal detector from the magnetometer alone
# (metallib.py: the measure, the threshold, the arrow; metalsound.py: the
# ticks and the vibration). An orb that swells and warms from teal through
# amber to red on a jelly spring, ripples with each tick, a soft arrow on
# its rim toward the iron, the change in µT and a word.
# Own code: GTK 4 and libadwaita.
#
# For the PC and the twin: A13_COMPASS_REPLAY=log (sens-tumble.sh or
# mag-turn.txt format), A13_COMPASS_MOCK=1 (a synthetic phone),
# A13_COMPASS_IIO=dir (another sysfs root), A13_COMPASS_SHOT=out.png
# [A13_COMPASS_SHOT_AFTER=s] (the window into a PNG, then quit);
# A13_COMPASS_MOCK=jump or metal: the guide's other requests (MockSource).
# A13_METAL_MOCK=1|near|strong|quiet: the metal page's stand-in
# (metallib.MetalMockSource); A13_COMPASS_PAGE=compass|metal: the page to
# open; A13_METAL_SINK=fakesink: the ticks into nothing.
import math
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))

import gi  # noqa: E402
gi.require_version('Gtk', '4.0')
gi.require_version('Adw', '1')
gi.require_version('Gsk', '4.0')
gi.require_version('Graphene', '1.0')
gi.require_version('Pango', '1.0')
from gi.repository import Adw, Gdk, Gio, GLib, Graphene, Gsk, Gtk, Pango  # noqa: E402

import compasslib as C  # noqa: E402
import metallib as Mt  # noqa: E402
import metalsound as Snd  # noqa: E402
from compasslib import _, C_, N_  # noqa: E402  (text domain a13-compass)

HERE = os.path.dirname(os.path.realpath(__file__))

APP_ID = 'org.a13.Compass'
RED = '#e01b24'

CSS = b'''
.compass-heading { font-size: 3.6em; font-weight: 300; font-feature-settings: "tnum"; }
.compass-dir { font-size: 2.2em; font-weight: bold; }
.compass-word { font-size: 1.1em; }
.compass-hint { font-size: 1.0em; }
.cal-title { font-size: 1.5em; font-weight: bold; }
.cal-text { font-size: 1.1em; }
.metal-number { font-size: 4.2em; font-weight: 300; font-feature-settings: "tnum"; }
.metal-unit { font-size: 1.2em; }
.metal-word { font-size: 1.5em; font-weight: bold; }
.metal-word.near { color: #c88800; }
.metal-word.close { color: #e01b24; }
.metal-guide { font-size: 1.0em; }
.metal-help { font-size: 0.9em; }
.metal-zero { font-size: 1.2em; font-weight: bold; min-height: 52px; min-width: 170px; }
.metal-mute { min-height: 52px; min-width: 52px; }
viewswitcherbar actionbar > revealer > box { padding-top: 2px; padding-bottom: 2px; }
viewswitcherbar button.toggle { min-height: 58px; min-width: 150px; }
'''


def log(*a):
    print('a13-compass:', *a, file=sys.stderr, flush=True)


def rgba(text, alpha=None):
    c = Gdk.RGBA()
    c.parse(text)
    if alpha is not None:
        c.alpha = alpha
    return c


def with_alpha(c, alpha):
    d = c.copy()
    d.alpha = c.alpha * alpha
    return d


def rect(x, y, w, h):
    return Graphene.Rect().init(x, y, w, h)


def point(x, y):
    return Graphene.Point().init(x, y)


def accent():
    try:
        return Adw.StyleManager.get_default().get_accent_color_rgba()
    except AttributeError:
        return rgba('#3584e4')


def text_layout(widget, text, px, bold=False):
    layout = widget.create_pango_layout(text)
    fd = Pango.FontDescription.from_string('Cantarell Bold' if bold else 'Cantarell')
    fd.set_absolute_size(px * Pango.SCALE)
    layout.set_font_description(fd)
    return layout


def arc_path(cx, cy, r, a0, a1, steps=96):
    """an arc, degrees clockwise from the top"""
    pb = Gsk.PathBuilder.new()
    n = max(2, int(steps * abs(a1 - a0) / 360) + 1)
    for i in range(n + 1):
        a = math.radians(a0 + (a1 - a0) * i / n)
        x, y = cx + r * math.sin(a), cy - r * math.cos(a)
        if i == 0:
            pb.move_to(x, y)
        else:
            pb.line_to(x, y)
    return pb.to_path()


def circle_path(cx, cy, r):
    pb = Gsk.PathBuilder.new()
    pb.add_circle(point(cx, cy), r)
    return pb.to_path()


def stroke(width, round_cap=True):
    s = Gsk.Stroke.new(width)
    if round_cap:
        s.set_line_cap(Gsk.LineCap.ROUND)
        s.set_line_join(Gsk.LineJoin.ROUND)
    return s


# ----------------------------------------------------------------- dial ---
class Dial(Gtk.Widget):
    """the compass rose. The ring of ticks and the north triangle are one
    render node, made once per size and colour and only turned each frame;
    the letters and numbers stay upright, moved round the ring."""

    def __init__(self):
        super().__init__(hexpand=True, vexpand=True)
        self.heading = 0.0       # degrees, as shown (the spring's)
        self.up = None           # the up vector, for the level's bubble
        self.accuracy = 3
        self._node = None
        self._key = None
        self._labels = {}
        Adw.StyleManager.get_default().connect('notify::dark', lambda *a: self.invalidate())

    def invalidate(self):
        self._node = None
        self._labels = {}
        self.queue_draw()

    def do_measure(self, orientation, for_size):
        return 240, 480, -1, -1

    def _geometry(self):
        w, h = self.get_width(), self.get_height()
        d = min(w, h)
        return w / 2, h / 2, d / 2 - 22      # 22: room for the mark at the top

    def _ring(self, r, fg):
        s = Gtk.Snapshot()
        thin = with_alpha(fg, 0.35)
        bold = with_alpha(fg, 0.85)
        for i in range(72):
            deg = i * 5
            major = deg % 30 == 0
            ln = r * (0.085 if major else 0.05)
            wd = max(2.0, r * (0.012 if major else 0.007))
            s.save()
            s.rotate(deg)
            s.append_color(rgba(RED) if deg == 0 else bold if major else thin,
                           rect(-wd / 2, -r, wd, ln))
            s.restore()
        # north: a red triangle inside the ring
        pb = Gsk.PathBuilder.new()
        t = r * 0.06
        y0 = -r * 0.88
        pb.move_to(0, y0 - t * 1.2)
        pb.line_to(t, y0 + t * 0.6)
        pb.line_to(-t, y0 + t * 0.6)
        pb.close()
        s.append_fill(pb.to_path(), Gsk.FillRule.WINDING, rgba(RED))
        return s.to_node()

    def _label(self, text, px, bold):
        key = (text, round(px), bold)
        lay = self._labels.get(key)
        if lay is None:
            lay = text_layout(self, text, px, bold)
            self._labels[key] = lay
        return lay

    def do_snapshot(self, snapshot):
        cx, cy, r = self._geometry()
        if r <= 20:
            return
        fg = self.get_color()
        key = (round(r), fg.to_string())
        if self._node is None or self._key != key:
            self._node = self._ring(r, fg)
            self._key = key
            self._labels = {}
        h = self.heading
        # the face
        snapshot.append_fill(circle_path(cx, cy, r * 1.02), Gsk.FillRule.WINDING,
                             with_alpha(fg, 0.04))
        snapshot.append_stroke(circle_path(cx, cy, r * 1.02), stroke(1.5), with_alpha(fg, 0.12))
        # the ring, turned
        snapshot.save()
        snapshot.translate(point(cx, cy))
        snapshot.rotate(-h)
        if self._node:
            snapshot.append_node(self._node)
        snapshot.restore()
        # upright letters and numbers
        for deg in range(0, 360, 30):
            if deg % 90 == 0:
                text = C_('compass point', {0: 'N', 90: 'E', 180: 'S', 270: 'W'}[deg])
                lay = self._label(text, r * 0.15, True)
                rad = r * 0.66
                color = rgba(RED) if deg == 0 else fg
            else:
                lay = self._label(str(deg), r * 0.075, False)
                rad = r * 0.78
                color = with_alpha(fg, 0.6)
            a = math.radians(deg - h)
            x, y = cx + rad * math.sin(a), cy - rad * math.cos(a)
            lw, lh = lay.get_pixel_size()
            snapshot.save()
            snapshot.translate(point(x - lw / 2, y - lh / 2))
            snapshot.append_layout(lay, color)
            snapshot.restore()
        # the fixed mark at the top: where the phone points
        mark = fg if self.accuracy >= 2 else rgba('#e5a50a')
        mw = max(4.0, r * 0.02)
        snapshot.append_color(mark, rect(cx - mw / 2, cy - r - 18, mw, r * 0.13 + 18))
        # the level: a cross and a bubble that goes to the high side
        cross_c = with_alpha(fg, 0.18)
        k = r * 0.16
        snapshot.append_color(cross_c, rect(cx - k, cy - 0.75, 2 * k, 1.5))
        snapshot.append_color(cross_c, rect(cx - 0.75, cy - k, 1.5, 2 * k))
        if self.up is not None:
            bx, by = self.up[0], self.up[1]
            m = math.hypot(bx, by)
            if m > 0.7:
                bx, by = bx * 0.7 / m, by * 0.7 / m
            px, py = cx - bx * k / 0.7 * 0.9, cy + by * k / 0.7 * 0.9
            flat = m < 0.05
            snapshot.append_fill(circle_path(px, py, r * 0.045), Gsk.FillRule.WINDING,
                                 with_alpha(accent(), 0.9 if flat else 0.55))


# ---------------------------------------------------------- calibration ---
# how the drawn phone shows each pose, seen from the person a little from
# above: (turn in the picture's plane, degrees; height, signed: lying flat
# is foreshortened, below 0 the phone is seen from the other side; width,
# signed the same way: on its edge it is a sliver)
POSE_DRAW = {
    'up': (0.0, 0.55, 1.0),
    'down': (0.0, 0.55, -1.0),
    'top': (0.0, 1.0, 1.0),
    'bottom': (180.0, 1.0, 1.0),
    'left': (90.0, 1.0, 1.0),
    'right': (-90.0, 1.0, 1.0),
}
TUMBLE_S = 5.0          # one round of the drawn tumble
VIEW_SIN = 0.55         # the height of a phone lying flat (seen from ~33° above)


def ellipse_path(cx, cy, rx, ry, a0, a1, steps=72):
    """an arc of an ellipse, degrees clockwise from the top"""
    pb = Gsk.PathBuilder.new()
    for i in range(steps + 1):
        a = math.radians(a0 + (a1 - a0) * i / steps)
        x, y = cx + rx * math.sin(a), cy - ry * math.cos(a)
        if i == 0:
            pb.move_to(x, y)
        else:
            pb.line_to(x, y)
    return pb.to_path()


class CalView(Gtk.Widget):
    """the guide's picture: a ring that fills as the calibration goes, a
    phone in the middle that moves on soft springs into the pose the guide
    asks for, or keeps tumbling the way it asks (over the side, end over
    end, round like a wheel) with a slow arrow showing the way; a check
    mark at the end. The springs chase the drawn motion, so it lags and
    overshoots a little: soft, never mechanical."""

    def __init__(self):
        super().__init__(hexpand=True)
        self.t = 0.0
        self.motion = None
        self.reset()

    def reset(self):
        self.progress = C.Spring(omega=5.0, zeta=0.9)
        self.progress.set_target(0.0)
        self.done_spring = C.Spring(omega=9.0, zeta=0.55)
        self.done_spring.set_target(0.0)
        # the phone: rotation (degrees), height and width (x100: the springs
        # count in degrees), a soft overshoot as it settles
        self.rot = C.Spring(omega=6.0, zeta=0.6)
        self.rot.set_target(0.0)
        self.squeeze = C.Spring(omega=6.0, zeta=0.6)
        self.squeeze.set_target(55.0)
        self.flip = C.Spring(omega=6.0, zeta=0.6)
        self.flip.set_target(100.0)
        self.motion = None

    def set_progress(self, p):
        self.progress.target = p * 100

    def set_done(self, on):
        self.done_spring.target = 100.0 if on else 0.0

    def show_pose(self, key):
        self.motion = None
        rot, sq, fl = POSE_DRAW.get(key, (0.0, 1.0, 1.0))
        self.rot.set_target(rot)
        self.squeeze.target = sq * 100
        self.flip.target = fl * 100

    def show_motion(self, key):
        """a tumble of compasslib.MOTIONS: 'roll', 'pitch' or 'wheel'"""
        if key != self.motion:
            self.motion = key
            self.t_motion = self.t

    def _drive(self):
        """the springs' targets for the tumble now: the phone seen from a
        little above. Over the side (about its long axis): the width goes
        as the cosine, the back shows half the time. End over end (about
        its short axis): the height goes as sin(angle + the view's 33°).
        Round like a wheel: standing, turned in the picture's plane."""
        a = 2 * math.pi * (self.t - self.t_motion) / TUMBLE_S
        if self.motion == 'roll':
            self.rot.target = self.rot.x + C.wrap180(0.0 - self.rot.x)
            self.squeeze.target = VIEW_SIN * 100
            self.flip.target = math.cos(a) * 100
        elif self.motion == 'pitch':
            self.rot.target = self.rot.x + C.wrap180(0.0 - self.rot.x)
            self.squeeze.target = math.sin(a + math.asin(VIEW_SIN)) * 100
            self.flip.target = 100.0
        else:
            self.squeeze.target = 100.0
            self.flip.target = 100.0
            self.rot.target = self.rot.x + C.wrap180(math.degrees(a) - self.rot.x)

    def step(self, dt):
        self.t += dt
        if self.motion:
            self._drive()
        for sp in (self.progress, self.done_spring, self.rot, self.squeeze, self.flip):
            sp.step(dt)
        self.queue_draw()

    def do_measure(self, orientation, for_size):
        return 220, 300, -1, -1

    def do_snapshot(self, s):
        w, h = self.get_width(), self.get_height()
        cx, cy = w / 2, h / 2
        r = min(w, h) / 2 - 10
        fg = self.get_color()
        acc = accent()
        p = max(0.0, min(1.0, self.progress.x / 100))
        s.append_stroke(circle_path(cx, cy, r), stroke(10), with_alpha(fg, 0.1))
        if p > 0.003:
            s.append_stroke(arc_path(cx, cy, r, 0, 360 * p), stroke(10), acc)
        dn = max(0.0, self.done_spring.x / 100)
        if dn > 0.01:
            # the check mark grows in, with a little bounce
            k = r * 0.45 * dn
            pb = Gsk.PathBuilder.new()
            pb.move_to(cx - k * 0.55, cy + k * 0.02)
            pb.line_to(cx - k * 0.12, cy + k * 0.42)
            pb.line_to(cx + k * 0.6, cy - k * 0.38)
            s.append_stroke(pb.to_path(), stroke(max(3.0, r * 0.09 * min(1.0, dn))), acc)
            return
        if self.motion:
            self.draw_arrow(s, cx, cy, r, fg)
        # the phone, breathing a little so the picture is alive but calm
        flip = self.flip.x / 100
        sq = self.squeeze.x / 100
        pw, ph = r * 0.42, r * 0.78
        s.save()
        s.translate(point(cx, cy + math.sin(self.t * 1.6) * r * 0.015))
        s.rotate(self.rot.x)
        fx = math.copysign(max(0.06, abs(flip)), flip)
        fy = math.copysign(max(0.06, abs(sq)), sq)
        s.scale(fx, fy)
        front = fx * fy > 0
        body = Gsk.RoundedRect()
        body.init_from_rect(rect(-pw / 2, -ph / 2, pw, ph), pw * 0.16)
        s.push_rounded_clip(body)
        if front:           # the screen, its top marked by the speaker slot
            s.append_color(fg, rect(-pw / 2, -ph / 2, pw, ph))
            s.append_color(acc, rect(-pw / 2 + 5, -ph / 2 + 14, pw - 10, ph - 28))
            s.append_color(with_alpha(self.bg(), 0.8), rect(-pw * 0.15, -ph / 2 + 5, pw * 0.3, 4))
        else:               # the back, with the camera at the top
            s.append_color(with_alpha(fg, 0.55), rect(-pw / 2, -ph / 2, pw, ph))
        s.pop()
        if not front:
            s.append_fill(circle_path(-pw * 0.2, -ph * 0.36, pw * 0.11), Gsk.FillRule.WINDING,
                          with_alpha(fg, 0.9))
        s.restore()

    def draw_arrow(self, s, cx, cy, r, fg):
        """a slow arrow round the phone the way it should turn: across it
        for over the side, up and over it for end over end, round it for
        the wheel"""
        rr = r * 0.66
        rx, ry = {'roll': (rr, rr * 0.28), 'pitch': (rr * 0.28, rr)}.get(self.motion, (rr, rr))
        a0 = ((self.t - self.t_motion) * 360 / TUMBLE_S) % 360
        if self.motion == 'roll':
            a0 = 90 + 40 * math.sin(self.t * 1.2)      # the front arc, to and fro
        elif self.motion == 'pitch':
            a0 = 40 * math.sin(self.t * 1.2)
        span = 150 if self.motion in ('roll', 'pitch') else 250
        col = with_alpha(fg, 0.35)
        s.append_stroke(ellipse_path(cx, cy, rx, ry, a0, a0 + span), stroke(4), col)
        a = math.radians(a0 + span)
        tx, ty = cx + rx * math.sin(a), cy - ry * math.cos(a)
        d = (rx * math.cos(a), ry * math.sin(a))         # the direction of travel
        n = math.hypot(*d) or 1.0
        d = (d[0] / n, d[1] / n)
        nn = (-d[1], d[0])
        k = 11
        pb = Gsk.PathBuilder.new()
        pb.move_to(tx + d[0] * k, ty + d[1] * k)
        pb.line_to(tx - d[0] * k * 0.4 + nn[0] * k * 0.8, ty - d[1] * k * 0.4 + nn[1] * k * 0.8)
        pb.line_to(tx - d[0] * k * 0.4 - nn[0] * k * 0.8, ty - d[1] * k * 0.4 - nn[1] * k * 0.8)
        pb.close()
        s.append_fill(pb.to_path(), Gsk.FillRule.WINDING, col)

    def bg(self):
        return rgba('#242424') if Adw.StyleManager.get_default().get_dark() else rgba('#ffffff')


class PoseDots(Gtk.Widget):
    """six dots, one per pose; a dot fills with a little pop when its pose
    has been held, the one asked for now has a ring"""
    N = 6

    def __init__(self):
        super().__init__(halign=Gtk.Align.CENTER)
        self.fill = [self._spring() for _i in range(self.N)]
        self.current = None

    @staticmethod
    def _spring():
        sp = C.Spring(omega=11.0, zeta=0.45)
        sp.set_target(0.0)
        return sp

    def reset(self):
        self.fill = [self._spring() for _i in range(self.N)]
        self.current = None

    def set_held(self, held):
        for sp, h in zip(self.fill, held):
            sp.target = 100.0 if h else 0.0

    def step(self, dt):
        for sp in self.fill:
            sp.step(dt)
        self.queue_draw()

    def do_measure(self, orientation, for_size):
        return (self.N * 34, self.N * 34, -1, -1) if orientation == Gtk.Orientation.HORIZONTAL \
            else (28, 28, -1, -1)

    def do_snapshot(self, s):
        fg = self.get_color()
        acc = accent()
        h = self.get_height()
        for i, sp in enumerate(self.fill):
            x = 17 + 34 * i
            y = h / 2
            s.append_stroke(circle_path(x, y, 8), stroke(2), with_alpha(fg, 0.25))
            f = max(0.0, sp.x / 100)
            if f > 0.01:
                s.append_fill(circle_path(x, y, 8 * f), Gsk.FillRule.WINDING, acc)
            if i == self.current:
                s.append_stroke(circle_path(x, y, 12.5), stroke(2), with_alpha(acc, 0.8))


def haptic_tick():
    """one short tick from the vibrator (feedbackd's a13-tick-confirm, as
    the shell's haptics.js): a pose is held, felt even with the screen
    down. Asynchronous; nothing if feedbackd is not there."""
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        bus.call('org.sigxcpu.Feedback', '/org/sigxcpu/Feedback', 'org.sigxcpu.Feedback',
                 'TriggerFeedback',
                 GLib.Variant('(ssa{sv}i)', (APP_ID, 'a13-tick-confirm', {}, -1)),
                 None, Gio.DBusCallFlags.NONE, 1000, None, lambda b, r: _finish(b, r))
    except GLib.Error as e:
        log('haptics:', e.message)


def _finish(bus, result):
    try:
        bus.call_finish(result)
    except GLib.Error as e:
        log('haptics:', e.message)


# ---------------------------------------------------------------- metal ---
# the signal's colours: calm teal, warm amber, red (light theme, dark theme)
METAL_COLORS = {False: ('#16968c', '#e5a50a', '#e01b24'),
                True: ('#2ec4b6', '#f5b82e', '#ff4d55')}
RIPPLE_S = 1.4          # a ripple's life
RIPPLE_RATE = 3.5       # ripples a second at most (one per tick up to that)
METAL_FRAME_S = 0.030   # the page draws at most every other frame (30 a second)


WHITE = rgba('#ffffff')
BLACK = rgba('#000000')


def mix(a, b, f):
    c = Gdk.RGBA()
    c.red = a.red + (b.red - a.red) * f
    c.green = a.green + (b.green - a.green) * f
    c.blue = a.blue + (b.blue - a.blue) * f
    c.alpha = a.alpha + (b.alpha - a.alpha) * f
    return c


def color_stop(offset, color):
    s = Gsk.ColorStop()
    s.offset = offset
    s.color = color
    return s


class MetalView(Gtk.Widget):
    """the signal as a soft orb in a calm field of rings: it swells and
    warms with the signal on a jelly spring (it overshoots, and its width
    and height wobble against each other while it moves), a ripple leaves
    it with every tick; a glow on its rim and a soft chevron point toward
    the iron; straight under the phone, a ring inside the orb. Draws only
    while something moves."""

    def __init__(self):
        super().__init__(hexpand=True, vexpand=True)
        self.level = C.Spring(omega=7.0, zeta=0.38)       # 0..100, jelly
        self.level.set_target(0.0)
        self.warm = C.Spring(omega=6.0, zeta=0.9)         # the colour, calmer
        self.warm.set_target(0.0)
        self.arrow = C.Spring(omega=6.0, zeta=0.55)       # degrees
        self.arrow_alpha = C.Spring(omega=5.0, zeta=0.9)  # 0..100
        self.arrow_alpha.set_target(0.0)
        self.below = C.Spring(omega=5.0, zeta=0.9)
        self.below.set_target(0.0)
        self.kick = C.Spring(omega=9.0, zeta=0.35)        # «Ноль»: a little bounce
        self.kick.set_target(0.0)
        self.ripples = []         # (age s, strength)
        self.t = 0.0
        self._phase = 0.0         # ticks drawn without sound
        self._col_key = self._col = None
        self._textures = {}       # name: (key, texture, size)
        self._tex_key = None
        self._orb_m = None
        self._nodes = {}          # name: (key, render node)
        Adw.StyleManager.get_default().connect('notify::dark', lambda *a: self.queue_draw())

    def do_measure(self, orientation, for_size):
        return 220, 420, -1, -1

    def set_signal(self, vis, zone):
        """the size follows the signal; the colour is teal while there is
        no metal and from amber to red once there is (a blend of teal and
        amber is a muddy green: passed through quickly on the spring)"""
        self.level.target = vis * 100
        self.warm.target = 0.0 if zone == 0 else 55 + 45 * vis

    def set_arrow(self, state, angle, conf):
        if state == 'arrow' and angle is not None:
            if self.arrow.x is None or self.arrow_alpha.x < 2:
                self.arrow.x = None
            self.arrow.set_target(angle)
            self.arrow_alpha.target = 100 * (0.3 + 0.7 * conf)
        else:
            self.arrow_alpha.target = 0.0
        self.below.target = 100.0 if state == 'below' else 0.0

    def settle(self):
        """the springs at rest at once (the PC's shots: broadway draws ~1
        frame a second), two ripples on their way if ticking"""
        for _i in range(200):
            for sp in (self.level, self.warm, self.arrow, self.arrow_alpha, self.below,
                       self.kick):
                sp.step(0.02)
        self.ripples = [[0.35, 0.8], [0.9, 0.8]] if self.level.x > 1 else []
        self.queue_draw()

    def ripple(self):
        """a ripple leaves the orb (a tick); at most RIPPLE_RATE a second
        (faster ticks would make a dozen rings at once: each costs the GPU)"""
        if self.ripples and self.ripples[-1][0] < 1.0 / RIPPLE_RATE:
            return
        self.ripples.append([0.0, max(0.35, self.level.x / 100)])

    def zeroed(self):
        self.kick.v = -260.0

    def step(self, dt, rate=0.0, sounding=False):
        """True while anything moves"""
        self.t += dt
        if not sounding and rate > 0:
            self._phase += dt * rate
            if self._phase >= 1.0:
                self._phase %= 1.0
                self.ripple()
        elif rate <= 0:
            self._phase = 0.9         # the first silent tick comes soon
        for sp in (self.level, self.warm, self.arrow, self.arrow_alpha, self.below, self.kick):
            if not sp.settled():
                sp.step(dt)
        for r in self.ripples:
            r[0] += dt
        self.ripples = [r for r in self.ripples
                        if 0.42 * r[1] * (1 - r[0] / RIPPLE_S) ** 2 >= RIPPLE_GONE]
        self.queue_draw()
        busy = not all(sp.settled() for sp in (self.level, self.warm, self.arrow_alpha,
                                                self.below, self.kick))
        return busy or bool(self.ripples) or (self.arrow_alpha.x > 1 and not self.arrow.settled())

    def color(self):
        """the colour now (made anew only when it changes)"""
        dark = Adw.StyleManager.get_default().get_dark()
        w = max(0.0, min(1.0, self.warm.x / 100))
        key = (dark, round(w * 400))
        if self._col_key != key:
            t, a, r = (rgba(c) for c in METAL_COLORS[dark])
            self._col = mix(t, a, w / 0.55) if w < 0.55 else mix(a, r, (w - 0.55) / 0.45)
            self._col_key = key
            self._orb_m = orb_matrix(self._col)
        return self._col

    # Cheap for this phone (Mali-G52 at scale 2, a slow CPU): a stroked
    # path is rasterised on the CPU in every frame it changes; a radial
    # gradient costs the GPU ~8 ms at this size, a big rounded border ~3
    # ms, a colour matrix an extra pass. So every part is drawn once per
    # size into a white picture (the orb's into weights) and each frame
    # only placed and scaled, painted through it as a mask over a plain
    # colour (one pass); the ripples come from rings of nine sizes (their
    # width must not grow with them) and fade out a little sooner.
    def do_snapshot(self, s):
        w, h = self.get_width(), self.get_height()
        cx, cy = w / 2, h / 2
        R = min(w, h) / 2 - 6
        if R < 40:
            return
        native = self.get_native()
        renderer = native.get_renderer() if native else None
        if renderer is None:
            return
        self._tex_key = (round(R * 4), self.get_scale_factor(), renderer)
        col = self.color()
        L = self.level.x / 100                       # may overshoot a little
        ck = self._col_key + self._tex_key
        Lc = max(0.0, min(1.0, L))

        # the calm field: faint rings, tinted as the signal grows
        def rings(sn):
            fg = self.get_color()
            ring_c = mix(with_alpha(fg, 0.07), with_alpha(col, 0.16), Lc)
            self._place(sn, 'rings', R, cx, cy, 1.0, 1.0, ring_c)
        self._node(s, 'rings', (ck, w, h, round(Lc * 255)), rings)
        r0 = R * (0.24 + 0.2 * max(-0.05, L)) * (1 + self.kick.x / 1000)
        # ripples, one per tick, out from the orb, fading
        for age, strength in self.ripples:
            f = age / RIPPLE_S
            alpha = 0.42 * strength * (1 - f) ** 2
            if alpha < RIPPLE_GONE:
                continue
            rr = r0 + (R - r0) * (1 - (1 - f) ** 3)
            j = ripple_bucket(f)
            k = rr / (R * ripple_radius(RIPPLE_F[j]))
            self._place(s, 'ripple%d' % j, R, cx, cy, k, k, with_alpha(col, alpha))
        # the glow (its middle is under the orb: drawn at one strength);
        # the orb: its width and height wobble against each other while the
        # spring moves (jelly), a light top-left, the colour at the rim
        v = max(-1.0, min(1.0, self.level.v / 250 + self.kick.v / 2500))
        sx, sy = 1 + 0.09 * v, 1 - 0.09 * v

        def orb(sn):
            k = r0 * 1.9 / (R * GLOW_T)
            self._place(sn, 'glow', R, cx, cy, k, k, with_alpha(col, GLOW_A))
            k = r0 / (R * ORB_T)
            self._place(sn, 'orb', R, cx, cy, k * sx, k * sy, None, matrix=self._orb_m)
        self._node(s, 'orb', (ck, w, h, round(r0 * 8), round(v * 500)), orb)
        b = self.below.x / 100
        if b > 0.01:
            pulse = 0.5 + 0.5 * math.sin(self.t * 4.0)
            s.save()
            s.translate(point(cx, cy))
            s.scale(sx, sy)
            ring(s, 0, 0, r0 * (0.5 + 0.08 * pulse), 3.0, with_alpha(WHITE, 0.75 * b))
            s.restore()
        # the arrow: a glow on the orb's rim and a soft chevron beyond it
        a = self.arrow_alpha.x / 100
        if a > 0.01 and self.arrow.x is not None:
            th = math.radians(self.arrow.x)
            ux, uy = math.sin(th), -math.cos(th)
            k = r0 * 1.1 / (R * ORB_T)
            self._place(s, 'arrow-glow', R, cx + ux * r0 * 0.95, cy + uy * r0 * 0.95, k, k,
                        with_alpha(col, 0.55 * a))
            d = r0 + R * 0.17 + R * 0.025 * math.sin(self.t * 3.0)
            self._place(s, 'chevron', R, cx + ux * d, cy + uy * d, 1.0, 1.0,
                        with_alpha(col, a), turn=self.arrow.x)

    def _node(self, s, name, key, draw):
        """a group of parts as one render node, made again only when its
        key changes (a still orb or a steady colour: one call a frame)"""
        old = self._nodes.get(name)
        if old is None or old[0] != key:
            sn = Gtk.Snapshot()
            draw(sn)
            old = self._nodes[name] = (key, sn.to_node())
        if old[1] is not None:
            s.append_node(old[1])

    def _place(self, s, name, R, x, y, kx, ky, color, matrix=None, turn=0.0):
        """one of the parts, its middle at (x, y), scaled by kx, ky,
        turned: a mask over `color` (or through a colour `matrix`). Unturned,
        it is placed by its box alone (no transform: fewer calls a frame)"""
        tex, size = self._texture(name, R)
        if tex is None:
            return
        if turn:
            s.save()
            s.translate(point(x, y))
            s.rotate(turn)
            x = y = 0.0
        hw, hh = size / 2 * kx, size / 2 * ky
        box = rect(x - hw, y - hh, 2 * hw, 2 * hh)
        if matrix is not None:
            s.push_color_matrix(*matrix)
            s.append_texture(tex, box)
            s.pop()
        else:
            s.push_mask(Gsk.MaskMode.ALPHA)
            s.append_texture(tex, box)
            s.pop()
            s.append_color(color, box)
            s.pop()
        if turn:
            s.restore()

    def _texture(self, name, R):
        """a part drawn once per size, scale and renderer (_tex_key, set
        by do_snapshot) into a texture about its middle: (the texture, its
        width = height in px)"""
        key = self._tex_key
        old = self._textures.get(name)
        if old is not None and old[0] == key:
            return old[1], old[2]
        scale, renderer = key[1], key[2]
        half, draw = metal_part(name, R)
        pw = math.ceil(2 * half * scale)
        snap = Gtk.Snapshot()
        snap.scale(scale, scale)
        snap.translate(point(pw / scale / 2, pw / scale / 2))
        draw(snap)
        node = snap.to_node()
        if node is None:
            return None, None
        tex = memory_texture(renderer.render_texture(node, rect(0, 0, pw, pw)),
                             alpha_only=name != 'orb')
        self._textures[name] = (key, tex, pw / scale)
        return tex, pw / scale


GLOW_T = 1.0            # the glow's picture radius, x R (drawn 1.9 r0: up to ~0.9 R)
GLOW_A = 0.42           # the glow's middle (0.32-0.52 with the signal; under the orb)
ORB_T = 0.5             # the orb's (and the arrow glow's) picture radius, x R
# the ripples' rings: one for each of these points of a ripple's life
# (age / RIPPLE_S; denser early, where it moves fast), at its radius and
# width there for an orb of a middle size (RIPPLE_R0), scaled to the
# ripple's own radius when drawn
RIPPLE_F = (0.0, 0.05, 0.11, 0.18, 0.27, 0.38, 0.52, 0.7, 0.9)
RIPPLE_R0 = 0.34        # x R
RIPPLE_GONE = 0.03      # a ripple fainter than this is not drawn (nor kept)


def ripple_radius(f, r0=RIPPLE_R0):
    """a ripple's radius (x R) at f of its life, from an orb of r0 (x R)"""
    return r0 + (1 - r0) * (1 - (1 - f) ** 3)


def ripple_width(f):
    """a ripple's width (px) at f of its life: 5 as it leaves the orb, 2 at the edge"""
    return 2.0 + 3.0 * (1 - f)


def ripple_bucket(f):
    """the ring (RIPPLE_F) nearest f"""
    return min(range(len(RIPPLE_F)), key=lambda i: abs(RIPPLE_F[i] - f))


def metal_part(name, R):
    """(half its size, a function that draws it about (0, 0)) for a part
    of MetalView's picture, white or, for the orb, weights"""
    if name == 'rings':
        def draw(s):
            for k in (0.48, 0.64, 0.80, 0.96):
                ring(s, 0, 0, R * k, 1.5, WHITE)
        return R * 0.96 + 3, draw
    if name.startswith('ripple'):
        f = RIPPLE_F[int(name[6:])]
        rt, wt = R * ripple_radius(f), ripple_width(f)

        def draw(s):
            ring(s, 0, 0, rt, wt, WHITE)
        return rt + wt + 2, draw
    if name in ('glow', 'arrow-glow'):
        g = R * (GLOW_T if name == 'glow' else ORB_T)
        mid, at = (0.55, 0.12 / GLOW_A) if name == 'glow' else (0.5, 0.2 / 0.55)

        def draw(s):
            s.append_radial_gradient(rect(-g, -g, 2 * g, 2 * g), point(0, 0), g, g, 0.0, 1.0,
                                     [color_stop(0.0, WHITE), color_stop(mid, with_alpha(WHITE, at)),
                                      color_stop(1.0, with_alpha(WHITE, 0.0))])
        return g + 1, draw
    if name == 'orb':
        # the gradient as weights: red towards white, green towards black
        # (orb_matrix makes the colour of them)
        r = R * ORB_T

        def draw(s):
            s.push_rounded_clip(round_rect(0, 0, r))
            s.append_radial_gradient(rect(-r, -r, 2 * r, 2 * r), point(-r * 0.3, -r * 0.35),
                                     r * 1.5, r * 1.5, 0.0, 1.0,
                                     [color_stop(0.0, weights(0.45, 0.0)),
                                      color_stop(0.65, weights(0.0, 0.0)),
                                      color_stop(1.0, weights(0.0, 0.12))])
            s.pop()
        return r + 2, draw
    if name == 'chevron':
        # the arrow's soft triangle, pointing up, its middle at (0, 0):
        # filled, its corners rounded by a stroke of the same colour
        k = R * 0.085

        def draw(s):
            pb = Gsk.PathBuilder.new()
            pb.move_to(0, -k)
            pb.line_to(k * 0.95, k * 0.55)
            pb.line_to(-k * 0.95, k * 0.55)
            pb.close()
            path = pb.to_path()
            s.append_fill(path, Gsk.FillRule.WINDING, WHITE)
            s.append_stroke(path, stroke(k * 0.45), WHITE)
        return k * 1.3 + 2, draw
    raise KeyError(name)


def memory_texture(tex, alpha_only=False):
    """a rendered texture copied into memory: GTK uploads that once and
    keeps it (a GL or dmabuf texture from render_texture is imported
    again per frame on some drivers). A mask needs its alpha only: a
    quarter of the memory (the ripples' nine rings: ~5 MB at scale 2)"""
    fmt = Gdk.MemoryFormat.A8 if alpha_only else Gdk.MemoryFormat.R8G8B8A8_PREMULTIPLIED
    try:
        d = Gdk.TextureDownloader.new(tex)
        d.set_format(fmt)
        data, stride = d.download_bytes()
        return Gdk.MemoryTexture.new(tex.get_width(), tex.get_height(), fmt, data, stride)
    except (AttributeError, TypeError, GLib.Error):
        return tex


def round_rect(cx, cy, r):
    rr = Gsk.RoundedRect()
    rr.init_from_rect(rect(cx - r, cy - r, 2 * r, 2 * r), r)
    return rr


def ring(s, cx, cy, r, width, color):
    """a circle's outline centred on radius r, `width` wide: a rounded
    border (drawn by the GPU; a stroked path is rasterised on the CPU)"""
    s.append_border(round_rect(cx, cy, r + width / 2), [width] * 4, [color] * 4)


def weights(white, black):
    c = Gdk.RGBA()
    c.red, c.green, c.blue, c.alpha = white, black, 0.0, 1.0
    return c


def color_matrix(rows, offset):
    """Gsk's colour matrix: out[j] = sum_i in[i] * rows[i][j] + offset[j],
    on straight (not premultiplied) colour"""
    m = Graphene.Matrix().init_from_float([v for row in rows for v in row])
    return m, Graphene.Vec4().init(*offset)


def orb_rows(color):
    """(rows, offset) that turn the orb's weights (red: towards white,
    green: towards black) into `color` mixed so"""
    c = (color.red, color.green, color.blue)
    return ((1 - c[0], 1 - c[1], 1 - c[2], 0), (-c[0], -c[1], -c[2], 0), (0, 0, 0, 0),
            (0, 0, 0, 1)), (c[0], c[1], c[2], 0.0)


def orb_matrix(color):
    return color_matrix(*orb_rows(color))


def apply_rows(rows, offset, px):
    """a colour matrix on one straight RGBA pixel (the tests)"""
    return tuple(sum(px[i] * rows[i][j] for i in range(4)) + offset[j] for j in range(4))


# --------------------------------------------------------------- window ---
ACCURACY_TEXT = {
    3: N_('Good accuracy'),
    2: N_('Fair accuracy: there may be metal nearby'),
    1: N_('The needle may be wrong: move away from metal and magnets'),
}


class Locator:
    """where the phone is, once, from GeoClue (the phone's GPS when the
    Maps extra is installed; GeoClue asks the person first): done((lat,
    lon, alt_km)) or done(None) when it does not answer in time. City
    accuracy is plenty: the declination changes about a degree in 100 km.
    Only the declination worked out from it is kept, never the place."""
    BUS = 'org.freedesktop.GeoClue2'
    TIMEOUT_S = 60

    def __init__(self, done):
        self.done, self.client, self.sub, self.timer = done, None, 0, 0
        try:
            self.bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
            path = self.call('/org/freedesktop/GeoClue2/Manager', 'org.freedesktop.GeoClue2.Manager',
                             'GetClient', None, '(o)')[0]
            self.client = path
            props = 'org.freedesktop.DBus.Properties'
            self.call(path, props, 'Set', GLib.Variant('(ssv)', (
                'org.freedesktop.GeoClue2.Client', 'DesktopId', GLib.Variant('s', APP_ID))))
            self.call(path, props, 'Set', GLib.Variant('(ssv)', (
                'org.freedesktop.GeoClue2.Client', 'RequestedAccuracyLevel', GLib.Variant('u', 4))))
            self.sub = self.bus.signal_subscribe(self.BUS, 'org.freedesktop.GeoClue2.Client',
                                                 'LocationUpdated', path, None,
                                                 Gio.DBusSignalFlags.NONE, self.on_location)
            self.timer = GLib.timeout_add_seconds(self.TIMEOUT_S, self.on_timeout)
            self.bus.call(self.BUS, path, 'org.freedesktop.GeoClue2.Client', 'Start', None, None,
                          Gio.DBusCallFlags.NONE, 30000, None, self.on_started)
        except GLib.Error as e:
            log('location: %s' % e.message)
            GLib.idle_add(self.finish, None)

    def call(self, path, iface, method, args, rtype=None):
        res = self.bus.call_sync(self.BUS, path, iface, method, args,
                                 GLib.VariantType(rtype) if rtype else None,
                                 Gio.DBusCallFlags.NONE, 5000, None)
        return res.unpack() if res is not None else None

    def on_started(self, bus, res):
        try:
            bus.call_finish(res)
        except GLib.Error as e:   # not allowed, or no source
            log('location: %s' % e.message)
            self.finish(None)

    def on_location(self, _bus, _sender, _path, _iface, _signal, params):
        try:
            loc = params.unpack()[1]
            get = lambda k: self.call(loc, 'org.freedesktop.DBus.Properties', 'Get',  # noqa: E731
                                      GLib.Variant('(ss)', ('org.freedesktop.GeoClue2.Location', k)),
                                      '(v)')[0]
            alt = get('Altitude')
            self.finish((get('Latitude'), get('Longitude'),
                         alt / 1000 if -1000 < alt < 10000 else 0.0))
        except (GLib.Error, TypeError, IndexError) as e:
            log('location: %s' % e)
            self.finish(None)

    def on_timeout(self):
        self.timer = 0
        log('location: none in %d s' % self.TIMEOUT_S)
        return self.finish(None)

    def finish(self, where):
        if self.done is None:
            return False
        done, self.done = self.done, None
        if self.timer:
            GLib.source_remove(self.timer)
            self.timer = 0
        if self.sub:
            self.bus.signal_unsubscribe(self.sub)
            self.sub = 0
        if self.client:
            self.bus.call(self.BUS, self.client, 'org.freedesktop.GeoClue2.Client', 'Stop', None,
                          None, Gio.DBusCallFlags.NONE, 5000, None, None)
            self.client = None
        done(where)
        return False


class CompassWindow(Adw.ApplicationWindow):
    def __init__(self, app, source):
        super().__init__(application=app, title=_('Compass'))
        self.set_default_size(420, 860)
        self.app = app
        self.src = source
        self.settings = C.Settings()
        self.engine = C.Engine(source, self.settings, C.CalibrationStore())
        self.spring = C.Spring()
        self.shown_deg = None
        self.running = False
        self.inhibit_cookie = 0
        self.screen_off = False
        self.tick_id = 0
        self.last_frame = None
        self.cal_started = None
        self.hint_key = None
        self.cal_finish_at = None
        self.last_refine = 0.0
        self.frames = 0          # for the log: frames drawn, samples read
        self.samples = 0
        self.t_open = time.monotonic()
        # the metal page
        self.metal_src = metal_source() or source
        self.detector = Mt.Detector(threshold=self.settings.get_float(
            'metal', 'threshold', Mt.THRESHOLD))
        self.tick_bl, self.vib_bl = Mt.Blanker(), Mt.Blanker()
        self.ticker = Snd.Ticker(self.tick_bl)
        self.ticker.muted = not self.settings.get_bool('metal', 'sound', True)
        self.ticks_seen = 0
        self.last_vib = 0.0
        self.last_number = 0.0
        self.metal_dt = 0.0
        self.shown_zone = None
        self.metal_samples = 0
        self.running_page = None

        tv = Adw.ToolbarView()
        header = Adw.HeaderBar()
        menu = self.menu = Gio.Menu()
        menu.append(_('Calibrate Again'), 'win.calibrate')
        menu.append(self.true_north_label(), 'win.true-north')
        header.pack_end(Gtk.MenuButton(icon_name='open-menu-symbolic', menu_model=menu,
                                       tooltip_text=_('Menu')))
        tv.add_top_bar(header)
        self.banner = Adw.Banner(title=_('The compass is off'), button_label=_('Calibrate'))
        self.banner.connect('button-clicked', lambda *a: self.show_calibration())
        tv.add_top_bar(self.banner)

        act = Gio.SimpleAction.new('calibrate', None)
        act.connect('activate', lambda *a: (self.views.set_visible_child_name('compass'),
                                            self.show_calibration()))
        self.add_action(act)
        tn = Gio.SimpleAction.new_stateful('true-north', None,
                                           GLib.Variant('b', self.settings.true_north))
        tn.connect('change-state', self.on_true_north)
        self.add_action(tn)
        # true north on and no declination yet: look where the phone is (a
        # switch of true north looks again, after a journey)
        if self.settings.true_north and self.settings.declination is None:
            self.find_declination()

        self.stack = Gtk.Stack(transition_type=Gtk.StackTransitionType.CROSSFADE,
                               transition_duration=250)
        self.stack.add_named(self.build_compass(), 'compass')
        self.stack.add_named(self.build_calibration(), 'calibrate')
        self.stack.add_named(Adw.StatusPage(
            icon_name='org.a13.Compass', title=_('No Sensor Found'),
            description=_('The compass cannot find the direction sensor in this phone.')),
            'none')
        # two pages, switched by the bar at the bottom (thumb-sized)
        self.views = Adw.ViewStack()
        self.views.add_titled_with_icon(self.stack, 'compass', _('Compass'),
                                        'a13-compass-symbolic')
        self.views.add_titled_with_icon(self.build_metal(), 'metal', _('Metal'),
                                        'a13-metal-symbolic')
        tv.set_content(self.views)
        bar = Adw.ViewSwitcherBar(stack=self.views, reveal=True)
        tv.add_bottom_bar(bar)
        tv.set_bottom_bar_style(Adw.ToolbarStyle.RAISED)
        self.set_content(tv)
        page = os.environ.get('A13_COMPASS_PAGE') or self.settings.get('window', 'page', 'compass')
        if page == 'metal' and self.metal_src.ok:
            self.views.set_visible_child_name('metal')
        self.views.connect('notify::visible-child-name', self.on_page)

        if not source.ok:
            self.stack.set_visible_child_name('none')
        elif not self.engine.calibrated():
            self.show_calibration(first=True)
        else:
            self.stack.set_visible_child_name('compass')

        self.connect('map', lambda *a: self.update_running())
        self.connect('unmap', lambda *a: self.update_running())
        self.connect('realize', self.on_realize)
        self.connect('close-request', self.on_close)
        self.watch_screen()

    # ---- pages
    def build_compass(self):
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6,
                      margin_top=12, margin_bottom=18, margin_start=12, margin_end=12)
        self.heading_label = Gtk.Label(label='—')
        self.heading_label.add_css_class('compass-heading')
        self.dir_label = Gtk.Label(label=' ')
        self.dir_label.add_css_class('compass-dir')
        self.word_label = Gtk.Label(label=' ')
        self.word_label.add_css_class('compass-word')
        self.word_label.add_css_class('dim-label')
        top = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=18,
                      halign=Gtk.Align.CENTER, valign=Gtk.Align.BASELINE_FILL)
        for lab in (self.heading_label, self.dir_label):
            lab.set_valign(Gtk.Align.BASELINE_FILL)
            top.append(lab)
        box.append(top)
        box.append(self.word_label)
        self.dial = Dial()
        box.append(self.dial)
        self.hint = Gtk.Label(label='', wrap=True, justify=Gtk.Justification.CENTER)
        self.hint.add_css_class('compass-hint')
        self.hint.add_css_class('dim-label')
        box.append(self.hint)
        return box

    def build_metal(self):
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6,
                      margin_top=12, margin_bottom=14, margin_start=18, margin_end=18)
        self.metal_number = Gtk.Label(label='0')
        self.metal_number.add_css_class('metal-number')
        unit = Gtk.Label(label=_('µT'))
        unit.add_css_class('metal-unit')
        unit.add_css_class('dim-label')
        top = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8,
                      halign=Gtk.Align.CENTER, valign=Gtk.Align.BASELINE_FILL)
        for lab in (self.metal_number, unit):
            lab.set_valign(Gtk.Align.BASELINE_FILL)
            top.append(lab)
        box.append(top)
        self.metal_word = Gtk.Label(label=_(Mt.WORDS[0]))
        self.metal_word.add_css_class('metal-word')
        box.append(self.metal_word)
        self.metal_view = MetalView()
        box.append(self.metal_view)
        self.metal_guide = Gtk.Label(label=_(Mt.GUIDE_IDLE), wrap=True, lines=2,
                                     justify=Gtk.Justification.CENTER)
        self.metal_guide.set_size_request(-1, 52)       # two lines kept: no jumps
        self.metal_guide.set_valign(Gtk.Align.START)
        self.metal_guide.add_css_class('metal-guide')
        box.append(self.metal_guide)
        row = Gtk.CenterBox(margin_top=6, margin_bottom=4)
        zero = Gtk.Button(label=_('Zero'), tooltip_text=_('Count what is here now as zero'))
        zero.add_css_class('pill')
        zero.add_css_class('metal-zero')
        zero.connect('clicked', self.on_zero)
        row.set_center_widget(zero)
        self.mute = Gtk.ToggleButton(active=self.ticker.muted, valign=Gtk.Align.CENTER)
        self.mute.add_css_class('circular')
        self.mute.add_css_class('metal-mute')
        self.mute.connect('toggled', self.on_mute)
        self.show_mute()
        row.set_end_widget(self.mute)
        spacer = Gtk.Box()
        spacer.set_size_request(52, -1)
        row.set_start_widget(spacer)
        box.append(row)
        help_ = Gtk.Label(label=_(Mt.HELP), wrap=True, justify=Gtk.Justification.CENTER)
        help_.add_css_class('metal-help')
        help_.add_css_class('dim-label')
        box.append(help_)
        return box

    def show_mute(self):
        muted = self.mute.get_active()
        self.mute.set_icon_name('audio-volume-muted-symbolic' if muted
                                else 'audio-volume-high-symbolic')
        self.mute.set_tooltip_text(_('Sound off') if muted else _('Sound on'))

    def on_mute(self, button):
        self.ticker.muted = button.get_active()
        self.settings.set('metal', 'sound', not self.ticker.muted)
        self.show_mute()
        if self.ticker.muted:
            self.ticker.set(0.0)
            self.ticker.stop()

    def on_zero(self, *a):
        self.detector.zero()
        self.ticker.set(0.0)
        self.metal_view.zeroed()
        self.show_metal()
        self.ensure_tick()

    def on_page(self, *a):
        page = self.views.get_visible_child_name()
        if page in ('compass', 'metal'):
            self.settings.set('window', 'page', page)
        if page == 'metal':
            self.banner.set_revealed(False)
        self.update_running()

    def page(self):
        return self.views.get_visible_child_name()

    def build_calibration(self):
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=14,
                      margin_top=18, margin_bottom=24, margin_start=24, margin_end=24,
                      valign=Gtk.Align.CENTER)
        self.cal_title = Gtk.Label(label=_('Compass Calibration'), wrap=True,
                                   justify=Gtk.Justification.CENTER)
        self.cal_title.add_css_class('cal-title')
        box.append(self.cal_title)
        self.calview = CalView()
        self.calview.set_size_request(-1, 280)
        box.append(self.calview)
        self.dots = PoseDots()
        box.append(self.dots)
        self.cal_text = Gtk.Label(wrap=True, justify=Gtk.Justification.CENTER, lines=3)
        self.cal_text.set_size_request(-1, 90)     # three lines kept: the page does not jump
        self.cal_text.set_valign(Gtk.Align.START)
        self.cal_text.set_yalign(0.0)              # and the first line stays where it was
        self.cal_text.add_css_class('cal-text')
        box.append(self.cal_text)
        self.cal_note = Gtk.Label(label=_(self.CAL_NOTE), wrap=True,
                                  justify=Gtk.Justification.CENTER)
        self.cal_note.add_css_class('dim-label')
        box.append(self.cal_note)
        self.cal_cancel = Gtk.Button(label=_('Cancel'), halign=Gtk.Align.CENTER)
        self.cal_cancel.add_css_class('pill')
        self.cal_cancel.connect('clicked', lambda *a: self.end_calibration(cancel=True))
        box.append(self.cal_cancel)
        return box

    # the small print under the request: what this part is for
    CAL_NOTE = N_('Six positions: in each, hold the phone still for a second; '
                  'it gives a short buzz and the dot fills in. Keep away from metal.')
    CAL_NOTE_TURN = N_('All six positions are done. Now slowly turn the phone over, '
                       'as in the picture, until the ring closes.')
    CAL_NOTE_METAL = N_('Metal or a magnet nearby bends the field, and the ring does not '
                        'close. Move away from it and turn the phone over again, as in the '
                        'picture.')

    def show_calibration(self, first=False):
        if not self.src.ok:
            return
        self.engine.start_calibration()
        self.cal_started = time.monotonic()
        self.cal_finish_at = None
        self.calview.reset()
        self.dots.reset()
        self.hint_key = None
        self.cal_title.set_label(_('Compass Calibration'))
        self.show_hint()
        self.cal_note.set_visible(True)
        self.cal_cancel.set_visible(self.engine.calibrated())
        self.banner.set_revealed(False)
        self.src.rate = 16.0     # as fast as the chips go (~6/s on the phone)
        self.stack.set_visible_child_name('calibrate')
        self.ensure_tick()
        log('calibration started' + (' (first)' if first else ''))

    def end_calibration(self, cancel=False):
        if cancel:
            self.engine.cancel_calibration()
        self.src.rate = 12.0
        self.cal_finish_at = None
        self.stack.set_visible_child_name('compass')
        self.ensure_tick()

    def on_true_north(self, action, value):
        action.set_state(value)
        self.settings.true_north = value.get_boolean()
        self.shown_deg = None
        if self.settings.true_north:
            self.find_declination()

    # ---- the declination: from where the phone is, else none (magnetic)
    def true_north_label(self):
        d = self.settings.declination
        if d is None:
            return _('True North (correction unknown)')
        # Translators: %+g is the magnetic declination in degrees, e.g. +12
        return _('True North (correction %+g°)') % round(d, 1)

    def find_declination(self):
        """when true north is on and the person set no declination of their own"""
        if self.settings.declination_own or getattr(self, 'locating', False):
            return
        self.model = C.MagneticModel.installed()
        if self.model is None or not self.model.valid(C.decimal_year(time.time())):
            self.why_magnetic = 'model'
            return
        self.why_magnetic = 'locating'
        self.locating = True
        Locator(self.on_located)

    def on_located(self, where):
        self.locating = False
        d = self.model.declination(*where) if where else None
        if d is None:
            self.why_magnetic = 'place'
        else:
            self.why_magnetic = None
            self.settings.set_auto_declination(d)
            log('declination %+.1f' % d)
        self.menu.remove(1)
        self.menu.insert(1, self.true_north_label(), 'win.true-north')
        self.shown_deg = None

    # ---- running only while seen
    def on_realize(self, *a):
        surface = self.get_surface()
        if surface is not None:
            surface.connect('notify::state', lambda *a: self.update_running())
        self.update_running()

    def watch_screen(self):
        """the screen off or locked: stop (a hidden window is 'suspended'
        too, but only after mutter's delay)"""
        def on_ss(proxy, sender, signal, params):
            if signal == 'ActiveChanged':
                self.screen_off = params.unpack()[0]
                self.update_running()
        try:
            self.ss = Gio.DBusProxy.new_for_bus_sync(
                Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_AUTO_START, None,
                'org.gnome.ScreenSaver', '/org/gnome/ScreenSaver', 'org.gnome.ScreenSaver', None)
            self.ss.connect('g-signal', on_ss)
        except GLib.Error:
            self.ss = None

    def seen(self):
        if not self.get_mapped() or self.screen_off:
            return False
        surface = self.get_surface()
        if surface is not None and isinstance(surface, Gdk.Toplevel):
            st = surface.get_state()
            if st & (Gdk.ToplevelState.MINIMIZED | Gdk.ToplevelState.SUSPENDED):
                return False
        return True

    def update_running(self):
        """the sensors run only while the window is seen, for the page
        shown: the compass reads both chips; the metal page the
        magnetometer as fast as it goes and the accelerometer 4 times a
        second, zeroing as it opens"""
        page = self.page() if hasattr(self, 'views') else 'compass'
        src = self.metal_src if page == 'metal' else self.src
        run = src.ok and self.seen()
        want = page if run else None
        if want == self.running_page:
            return
        for other in {self.src, self.metal_src}:
            if other is not src or not run:
                other.stop()
        self.ticker.set(0.0)
        self.ticker.stop()
        self.running = run
        self.running_page = want
        if run:
            if page == 'metal':
                src.mag_only, src.rate, src.accel_every = True, 25.0, Mt.ACCEL_EVERY
                eng = self.engine
                self.detector.set_calibration(eng.cal['fit'] if eng.cal else None,
                                              eng.mag_matrix(), eng.accel_matrix())
                self.detector.zero()
                self.show_metal()
                src.start(lambda s: GLib.idle_add(self.on_metal_sample, s))
            else:
                src.mag_only = False
                src.rate = 16.0 if self.engine.calibrator is not None else 12.0
                src.start(lambda s: GLib.idle_add(self.on_sample, s))
            if not self.inhibit_cookie:
                self.inhibit_cookie = self.app.inhibit(
                    self, Gtk.ApplicationInhibitFlags.IDLE, _('Compass is open'))
            self.ensure_tick()
        else:
            if self.inhibit_cookie:
                self.app.uninhibit(self.inhibit_cookie)
                self.inhibit_cookie = 0
        log('sensors', ('on (%s)' % page) if run else 'off')

    def stats(self):
        return ('open %.0f s, %d frames, %d samples, %d read errors; metal: %d samples, '
                '%d blanked, %d ticks' % (
                    time.monotonic() - self.t_open, self.frames, self.samples, self.src.errors,
                    self.metal_samples, self.detector.dropped, self.ticker.count))

    def on_close(self, *a):
        self.src.stop()
        self.metal_src.stop()
        self.ticker.stop()
        log(self.stats())
        return False

    # ---- data
    def on_sample(self, s):
        if self.running_page != 'compass':
            return False
        if s.accel is None and getattr(self.src, 'accel_dir', None):
            return False         # a metal page's reading, late
        eng = self.engine
        self.samples += 1
        changed = eng.feed(s)
        if eng.calibrator is not None:
            self.calibration_step()
        elif changed:
            # a still phone: the smoothed heading wanders by a few tenths of
            # a degree; the dial stays put (and the frames stop) under 0.3°
            sp = self.spring
            if sp.target is None or abs(C.wrap180(eng.heading - sp.target)) > 0.3:
                sp.set_target(eng.heading)
                self.ensure_tick()
            if self.dial.up is None or C.norm(C.sub(eng.up, self.dial.up)) > 0.01:
                self.dial.up = eng.up
                self.dial.queue_draw()
            if s.t - self.last_refine > 2.0:
                self.last_refine = s.t
                if eng.maybe_refine():
                    log('refined:', eng.note)
            self.update_accuracy(s.t)
        return False

    def calibration_step(self):
        cal = self.engine.calibrator
        if self.cal_finish_at is not None:
            return
        p = cal.update()
        self.calview.set_progress(p)
        if cal.new_held is not None:
            cal.new_held = None
            haptic_tick()
        self.dots.set_held(cal.held)
        self.show_hint()
        if cal.done():
            note = self.engine.finish_calibration()
            log('calibrated:', note or self.engine.note)
            if note is None:
                self.cal_title.set_label(_('That did not work'))
                self.cal_text.set_label(_('Try again, farther from metal.'))
                self.engine.start_calibration()
                self.calview.reset()
                self.dots.reset()
                self.hint_key = None
                self.cal_started = time.monotonic()
                return
            self.calview.set_progress(1.0)
            self.calview.set_done(True)
            self.cal_title.set_label(_(C.HINT_DONE))
            self.cal_text.set_label(_('The compass is calibrated.'))
            self.cal_note.set_visible(False)
            self.cal_cancel.set_visible(False)
            self.dots.current = None
            self.cal_finish_at = time.monotonic() + 1.4
            self.spring = C.Spring()
            self.shown_deg = None

    def show_hint(self):
        """the line under the ring: what to do now (compasslib's hint), the
        picture in that pose, the dot asked for"""
        cal = self.engine.calibrator
        if cal is None:
            return
        key, text = cal.hint()
        if key == self.hint_key:
            return
        self.hint_key = key
        self.cal_text.set_label(text)
        kind, _sep, what = key.partition('-')
        note = {'turn': self.CAL_NOTE_TURN, 'metal': self.CAL_NOTE_METAL,
                'almost': self.CAL_NOTE_TURN}.get(kind, self.CAL_NOTE)
        self.cal_note.set_label(_(note))
        if kind == 'pose':
            self.calview.show_pose(what)
            self.dots.current = [k for k, *_rest in C.POSES].index(what)
        elif kind == 'turn':
            self.calview.show_motion(what)
            self.dots.current = None
        elif kind == 'hold':
            # the picture in the pose the phone is in (the one asked, or
            # another one not yet held that it rests in)
            if cal.pose is not None:
                self.calview.show_pose(C.POSES[cal.pose][0])
            self.dots.current = cal.pose
        elif kind == 'metal':
            # away from the metal, the tumbles again: the clean readings
            # outvote the bent ones (the fit drops the far ones)
            self.calview.show_motion('roll')
            self.dots.current = None
        else:
            self.calview.motion = None
            self.dots.current = None
        self.dots.queue_draw()

    def update_accuracy(self, t):
        acc = self.engine.accuracy
        if acc is None:
            return
        self.dial.accuracy = acc.level
        self.hint.set_label(_(ACCURACY_TEXT[acc.level]))
        poor = acc.poor_since is not None and t - acc.poor_since > 8
        if poor != self.banner.get_revealed():
            self.banner.set_revealed(poor)

    def on_metal_sample(self, s):
        if self.running_page != 'metal':
            return False
        det = self.detector
        t0 = s.t0 if s.t0 is not None else s.t - 0.07
        # read while the phone itself ticked (at a weak signal, where it
        # could matter) or vibrated: dropped (metallib.Detector.feed)
        dirty = (self.tick_bl.dirty(t0, s.t) and det.level < 6 * det.threshold) \
            or self.vib_bl.dirty(t0, s.t)
        was = det.zone
        det.feed(s, dirty)
        self.metal_samples += 1
        self.ticker.set(det.rate(), det.visual())
        now = time.monotonic()
        if det.zone == 2 and was < 2 and now - self.last_vib > 1.2:
            self.last_vib = now
            Snd.vibrate(self.vib_bl)
        if now - self.last_number > 0.15 or det.zone != was:
            self.last_number = now
            self.show_metal()
        self.metal_view.set_signal(det.visual(), det.zone)
        self.metal_view.set_arrow(det.arrow_state, det.arrow, det.arrow_conf)
        if det.zone or not self.metal_view.level.settled():
            self.ensure_tick()
        return False

    def show_metal(self):
        det = self.detector
        # a label set (even to its own text) or a style class changed
        # re-measures the page: only what has changed
        number = det.number()
        if number != self.metal_number.get_label():
            self.metal_number.set_label(number)
        if det.zone != self.shown_zone:
            self.shown_zone = det.zone
            self.metal_word.set_label(det.word())
            for z, cls in ((1, 'near'), (2, 'close')):
                if det.zone == z:
                    self.metal_word.add_css_class(cls)
                else:
                    self.metal_word.remove_css_class(cls)
        st = det.arrow_state
        arrow, below, lost = _(Mt.GUIDE_ARROW), _(Mt.GUIDE_BELOW), _(Mt.HINT_LOST)
        if det.zone and st == 'lost' and det.hint_lost(det.t or 0.0):
            text = lost
        elif det.zone and st == 'arrow':
            text = arrow
        elif det.zone and st == 'below':
            text = below
        elif det.zone:
            text = self.metal_guide.get_label() if self.metal_guide.get_label() in (
                arrow, below, lost) else _(Mt.GUIDE_IDLE)
        else:
            text = _(Mt.GUIDE_IDLE)
        if text != self.metal_guide.get_label():
            self.metal_guide.set_label(text)

    # ---- frames
    def ensure_tick(self):
        if not self.tick_id:
            self.last_frame = None
            self.metal_dt = 0.0
            self.tick_id = self.add_tick_callback(self.on_tick)

    def on_tick(self, widget, clock):
        now = clock.get_frame_time() / 1e6
        self.frames += 1
        dt = 0.0 if self.last_frame is None else now - self.last_frame
        self.last_frame = now
        if self.page() == 'metal':
            # 30 frames a second are plenty for the orb (and half the
            # drawing of 60): the springs step over the skipped frame
            self.metal_dt += dt
            if 0 < self.metal_dt < METAL_FRAME_S:
                self.frames -= 1
                return GLib.SOURCE_CONTINUE
            dt, self.metal_dt = self.metal_dt, 0.0
            sounding = self.ticker.ok and not self.ticker.muted
            for _i in range(min(3, self.ticker.count - self.ticks_seen)):
                self.metal_view.ripple()
            self.ticks_seen = self.ticker.count
            busy = self.metal_view.step(dt, self.detector.rate() if self.running else 0.0,
                                        sounding)
            if (not busy and self.detector.zone == 0) or not self.running:
                self.tick_id = 0
                return GLib.SOURCE_REMOVE
            return GLib.SOURCE_CONTINUE
        page = self.stack.get_visible_child_name()
        if page == 'calibrate':
            self.calview.step(dt)
            self.dots.step(dt)
            if self.cal_finish_at is not None and time.monotonic() > self.cal_finish_at:
                self.end_calibration()
            return GLib.SOURCE_CONTINUE
        self.spring.step(dt)
        if self.spring.x is not None:
            deg = self.spring.x % 360
            self.dial.heading = deg
            self.dial.queue_draw()
            self.show_heading(deg)
        if self.spring.settled() or not self.running:
            self.tick_id = 0
            return GLib.SOURCE_REMOVE
        return GLib.SOURCE_CONTINUE

    def show_heading(self, deg):
        # the number changes only when the needle has moved past it a bit,
        # so it does not flicker between two values
        if self.shown_deg is not None and abs(C.wrap180(deg - self.shown_deg)) < 0.7:
            return
        n = int(round(deg)) % 360
        if self.shown_deg is not None and n == int(round(self.shown_deg)) % 360:
            return
        self.shown_deg = deg
        self.heading_label.set_label('%d°' % n)
        short, word = C.direction(deg)
        self.dir_label.set_label(short)
        word = word.capitalize()
        if self.settings.true_north and self.settings.declination is not None:
            # Translators: after the direction word, "Northwest · true"
            word += ' · ' + C_('true north', 'true')
        elif self.settings.true_north:
            # true north asked, no declination known: the heading stays magnetic
            why = getattr(self, 'why_magnetic', None)
            word += ' · ' + (_('magnetic: where is the phone?') if why == 'place' else
                             _('magnetic: no magnetic model') if why == 'model' else
                             _('magnetic'))
        self.word_label.set_label(word)


class CompassApp(Adw.Application):
    def __init__(self):
        super().__init__(application_id=APP_ID, flags=Gio.ApplicationFlags.DEFAULT_FLAGS)

    def do_startup(self):
        Adw.Application.do_startup(self)
        provider = Gtk.CssProvider()
        provider.load_from_data(CSS, len(CSS))
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), provider,
                                                  Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        Gtk.IconTheme.get_for_display(Gdk.Display.get_default()).add_search_path(
            os.path.join(HERE, 'icons'))

    def do_activate(self):
        window = self.props.active_window
        if window is None:
            window = CompassWindow(self, make_source())
            shot = os.environ.get('A13_COMPASS_SHOT')
            if shot:
                GLib.timeout_add(int(float(os.environ.get('A13_COMPASS_SHOT_AFTER', '3')) * 1000),
                                 self.save_shot, window, shot)
        size = os.environ.get('A13_COMPASS_SIZE')        # shots: the phone's 540x1150
        if size:
            window.set_default_size(*(int(v) for v in size.split('x')))
        ts = os.environ.get('A13_COMPASS_TEXT_SCALE')    # shots: the phone's 1.4
        if ts:
            Gtk.Settings.get_default().props.gtk_xft_dpi = int(96 * 1024 * float(ts))
        window.present()

    def save_shot(self, window, path):
        if not getattr(window, 'shot_settled', False):
            # frozen (a moving window snapshots empty now and then), the
            # springs at rest, then a frame or two to draw them
            window.shot_settled = True
            window.src.stop()
            window.metal_src.stop()
            window.ticker.stop()
            window.running, window.running_page = False, None
            if window.tick_id:
                # no frame after this one steps on (pending ticks would add
                # a ripple at random): the same picture every time
                window.remove_tick_callback(window.tick_id)
                window.tick_id = 0
            if window.page() == 'metal':
                window.metal_view.settle()
            GLib.timeout_add(2500, self.save_shot, window, path)
            return False
        paintable = Gtk.WidgetPaintable.new(window)
        w, h = window.get_width(), window.get_height()
        snap = Gtk.Snapshot()
        snap.append_color(rgba('#ffffff' if not Adw.StyleManager.get_default().get_dark()
                               else '#242424'), rect(0, 0, w, h))
        paintable.snapshot(snap, w, h)
        node = snap.to_node()
        tex = window.get_renderer().render_texture(node, rect(0, 0, w, h))
        tex.save_to_png(path)
        log('shot', path, w, h, window.stats())
        window.src.stop()
        window.metal_src.stop()
        window.ticker.stop()
        self.quit()
        return False


def metal_source():
    mock = os.environ.get('A13_METAL_MOCK')
    return Mt.MetalMockSource(mock) if mock else None


def make_source():
    if os.environ.get('A13_COMPASS_REPLAY'):
        return C.ReplaySource(os.environ['A13_COMPASS_REPLAY'])
    mock = os.environ.get('A13_COMPASS_MOCK')
    if mock:
        return C.MockSource(mode=mock if mock in ('jump', 'metal') else '')
    return C.IIOSource(os.environ.get('A13_COMPASS_IIO') or C.IIO_ROOT)


if __name__ == '__main__':
    sys.exit(CompassApp().run(sys.argv))
