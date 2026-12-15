# SPDX-License-Identifier: GPL-2.0-or-later
# «Компас», the page «Металл»: the soft ticks (GStreamer) and the light
# vibration (feedbackd), and a self-test that measures how much the phone's
# own speaker and vibrator move the magnetometer's reading.
#
# The ticks are made here, not played from a file: an appsrc fed in 40 ms
# chunks joined from pre-made bytes (the ticks' and silence), a tick placed
# in the stream when it is due, so the rate follows the signal smoothly and
# every tick sounds the same (no stream started per tick). The stream runs
# only while ticks come; 1.5 s without one and the pipeline is stopped (the
# codec can sleep). A tick: 30 ms, a sine with a quick soft attack and a
# 6 ms decay plus a fainter partial at 2.3 x (a small wooden knock), its
# pitch rising a little with the signal
# (900-1300 Hz). Each tick is marked in the Blanker for TICK_BLANK s from
# when it is due to sound (the sink's buffer: ~40 ms), so the readings
# taken meanwhile can be dropped (metallib.Detector.feed).
#
# Needs gir1.2-gstreamer-1.0 (in packages.txt) and GStreamer's appsrc,
# audioconvert and pulsesink (gstreamer1.0-plugins-base/-good, in the
# image). Without them the page is silent and says nothing.
import array
import math
import os
import random
import sys
import threading
import time

try:
    import gi
    gi.require_version('Gst', '1.0')
    from gi.repository import GLib, Gio, Gst
    try:
        gi.require_version('GstApp', '1.0')
        from gi.repository import GstApp  # noqa: F401  (appsrc's push_buffer: cheaper than emit)
    except (ImportError, ValueError):
        GstApp = None
except (ImportError, ValueError):
    Gst = None

RATE = 48000
CHUNK = 1920                # 40 ms: 25 wake-ups a second (each costs ~0.7 ms here)
TICK_S = 0.030
LATENCY = 0.04              # the sink's buffer (buffer-time below)
TICK_BLANK = 0.09           # s blanked from when a tick is due to sound
VIBRA_BLANK = 0.30          # s blanked from a vibration's request (30 ms + spin-down)
IDLE_STOP_S = 1.5
VIBRA_EVENT = 'a13-tick-key'        # feedbackd: 30 ms, the lightest
APP_ID = 'org.a13.Compass'


def log(*a):
    print('a13-compass:', *a, file=sys.stderr, flush=True)


def tick_wave(freq, amp=0.30):
    """one soft tick, int16 samples"""
    n = int(TICK_S * RATE)
    out = array.array('h', bytes(2 * n))
    for i in range(n):
        t = i / RATE
        env = (1 - math.exp(-t / 0.0008)) * math.exp(-t / 0.006)
        v = math.sin(2 * math.pi * freq * t) + 0.25 * math.sin(2 * math.pi * 2.3 * freq * t) \
            * math.exp(-t / 0.003)
        out[i] = int(32767 * amp * env * v / 1.25)
    return out


class Ticker:
    """ticks at `rate` a second while rate > 0; set from the main thread"""
    PITCHES = 8

    def __init__(self, blanker=None):
        self.blanker = blanker
        self.ok = False
        self.rate = 0.0
        self.pitch = 0
        self.muted = False
        self.count = 0
        self._lock = threading.Lock()
        self._to_next = 0           # samples until the next tick
        self._tick = None           # (wave, position) sounding now
        self._playing = False
        self._last_tick = 0.0
        self._rnd = random.Random()
        self.waves = [tick_wave(900 + 400 * i / (self.PITCHES - 1)).tobytes()
                      for i in range(self.PITCHES)]
        self.silence = bytes(2 * CHUNK)
        if Gst is None:
            return
        try:
            Gst.init(None)
            self.pipe = Gst.Pipeline.new('a13-metal-ticks')
            self.src = Gst.ElementFactory.make('appsrc', None)
            conv = Gst.ElementFactory.make('audioconvert', None)
            # A13_METAL_SINK: another sink (the PC's tests: fakesink)
            sink = Gst.ElementFactory.make(os.environ.get('A13_METAL_SINK') or 'pulsesink', None) \
                or Gst.ElementFactory.make('autoaudiosink', None)
            if sink.find_property('sync'):
                sink.set_property('sync', True)
            if not (self.src and conv and sink):
                return
            self.src.set_property('caps', Gst.Caps.from_string(
                'audio/x-raw,format=S16LE,channels=1,rate=%d,layout=interleaved' % RATE))
            self.src.set_property('format', Gst.Format.TIME)
            self.src.set_property('max-bytes', 2 * CHUNK)        # one chunk queued
            self.src.set_property('block', False)
            self.src.connect('need-data', self._need)
            if sink.find_property('buffer-time'):
                sink.set_property('buffer-time', int(LATENCY * 1e6))
                sink.set_property('latency-time', 10000)
            for el in (self.src, conv, sink):
                self.pipe.add(el)
            self.src.link(conv)
            conv.link(sink)
            self._pts = 0
            self.ok = True
        except (GLib.Error, TypeError, AttributeError) as e:
            log('ticks: no sound (%s)' % e)

    def set(self, rate, level=0.0):
        """the tick rate (a second) and the signal 0..1 (the pitch)"""
        if not self.ok:
            return
        rate = 0.0 if self.muted else rate
        with self._lock:
            if rate > 0 and self.rate <= 0:
                self._to_next = 0
            elif rate > 0:
                self._to_next = min(self._to_next, int(RATE / rate))
            self.rate = rate
            self.pitch = max(0, min(self.PITCHES - 1, int(level * self.PITCHES)))
        now = time.monotonic()
        if rate > 0:
            self._last_tick = now
            if not self._playing:
                self._playing = True
                self.pipe.set_state(Gst.State.PLAYING)
        elif self._playing and now - self._last_tick > IDLE_STOP_S:
            self.stop()

    def stop(self):
        if self.ok and self._playing:
            self._playing = False
            self.pipe.set_state(Gst.State.NULL)
            self._pts = 0
            self._tick = None

    def chunk(self, now=None):
        """the next CHUNK samples as bytes (S16LE): silence with the ticks
        placed where they are due. Joined from the ticks' and the
        silence's pre-made bytes (no per-sample Python work)"""
        now = time.monotonic() if now is None else now
        parts = []
        with self._lock:
            rate, pitch = self.rate, self.pitch
            i = 0
            while i < CHUNK:
                if self._tick is not None:
                    wave, pos = self._tick
                    k = min(CHUNK - i, len(wave) // 2 - pos)
                    parts.append(wave[2 * pos:2 * (pos + k)])
                    i += k
                    pos += k
                    self._tick = None if 2 * pos >= len(wave) else (wave, pos)
                    self._to_next -= k
                    continue
                if rate <= 0:
                    break
                if self._to_next <= 0:
                    self._tick = (self.waves[pitch], 0)
                    self.count += 1
                    if self.blanker is not None:
                        self.blanker.mark(now + LATENCY + i / RATE, TICK_BLANK)
                    period = RATE / rate
                    self._to_next = int(period * self._rnd.uniform(0.92, 1.08))
                    continue
                k = min(CHUNK - i, self._to_next)
                parts.append(self.silence[:2 * k])
                i += k
                self._to_next -= k
        if not parts:
            return self.silence
        if i < CHUNK:
            parts.append(self.silence[:2 * (CHUNK - i)])
        return b''.join(parts)

    def _need(self, src, length):
        """the streaming thread: the next CHUNK"""
        b = Gst.Buffer.new_wrapped(self.chunk())
        b.pts = self._pts
        b.duration = int(CHUNK * Gst.SECOND / RATE)
        self._pts += b.duration
        if GstApp is not None:
            src.push_buffer(b)
        else:
            src.emit('push-buffer', b)


def vibrate(blanker=None, event=VIBRA_EVENT):
    """one light tick of the vibrator through feedbackd (as the shell's
    haptics); asynchronous; marked for blanking"""
    if Gst is None:
        return
    if blanker is not None:
        blanker.mark(time.monotonic(), VIBRA_BLANK)
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        bus.call('org.sigxcpu.Feedback', '/org/sigxcpu/Feedback', 'org.sigxcpu.Feedback',
                 'TriggerFeedback', GLib.Variant('(ssa{sv}i)', (APP_ID, event, {}, -1)),
                 None, Gio.DBusCallFlags.NONE, 1000, None, _finish)
    except GLib.Error as e:
        log('haptics:', e.message)


def _finish(bus, result):
    try:
        bus.call_finish(result)
    except GLib.Error as e:
        log('haptics:', e.message)


# --------------------------------------------------------------- self-test ---
SELFTEST = '''usage: metalsound.py selftest [CONFIG_DIR]
  the phone lying still, away from metal, 24 s: quiet, ticks at 8 a second,
  quiet, a vibration every 0.6 s; the magnetometer read throughout as the
  page reads it. Prints |b| and the field vector in each phase and for the
  readings taken during a tick or a vibration against the quiet ones: if
  the shift is under ~0.3 µT the blanking is not needed (it costs little;
  see NOTES). Run as the person (the session's sound and feedbackd):
  runuser -u USER -- env XDG_RUNTIME_DIR=/run/user/UID \\
    DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/UID/bus python3 metalsound.py selftest'''


def _stats(rows):
    n = len(rows)
    if n < 2:
        return None
    f = [r[0] for r in rows]
    mu = sum(f) / n
    sd = math.sqrt(sum((x - mu) ** 2 for x in f) / (n - 1))
    vec = tuple(sum(r[1][i] for r in rows) / n for i in range(3))
    return n, mu, sd, vec


def selftest(argv):
    sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
    import compasslib as C
    import metallib as M
    if len(argv) > 2:
        os.environ['XDG_CONFIG_HOME'] = os.path.dirname(argv[2].rstrip('/'))
    src = C.IIOSource(os.environ.get('A13_COMPASS_IIO') or C.IIO_ROOT)
    if not src.ok:
        print('sensors not found')
        return 1
    cal = C.CalibrationStore().load(src.device_id)
    det = M.Detector(cal['fit'] if cal else None, (cal or {}).get('axes') or C.DEFAULT_MAG_MATRIX)
    tick_bl, vib_bl = M.Blanker(), M.Blanker()
    ticker = Ticker(tick_bl)
    if not ticker.ok:
        print('no sound (GStreamer): the tick part is skipped')
    rows = []
    t0 = time.monotonic()
    phase = ['quiet-1']

    def cb(s):
        b = det.field(s.mag)
        rows.append((phase[0], C.norm(b), b, tick_bl.dirty(s.t0, s.t), vib_bl.dirty(s.t0, s.t)))
    src.mag_only, src.rate, src.accel_every = True, 25.0, 1e9
    src.start(cb)
    loop = GLib.MainLoop()
    plan = [(6, 'ticks'), (12, 'quiet-2'), (18, 'vibration'), (24, None)]

    def step():
        k = time.monotonic() - t0
        while plan and k >= plan[0][0]:
            phase[0] = plan.pop(0)[1]
            if phase[0] is None:
                loop.quit()
                return False
        if phase[0] == 'ticks':
            ticker.set(8.0, 0.5)
        else:
            ticker.set(0.0)
        if phase[0] == 'vibration' and int(k / 0.6) != step.last:
            step.last = int(k / 0.6)
            vibrate(vib_bl)
        return True
    step.last = -1
    GLib.timeout_add(20, step)
    loop.run()
    src.stop()
    ticker.stop()
    print('%d readings in 24 s; calibration %s; %d ticks' % (
        len(rows), 'stored' if cal else 'none (built in)', ticker.count))
    quiet = [(f, b) for p, f, b, dt, dv in rows if p.startswith('quiet')]
    q = _stats(quiet)
    for name in ('quiet-1', 'ticks', 'quiet-2', 'vibration'):
        st = _stats([(f, b) for p, f, b, dt, dv in rows if p == name])
        if st:
            print('%-10s n %3d  |b| %.2f sd %.2f  b %s' % (
                name, st[0], st[1], st[2], ' '.join('%.2f' % v for v in st[3])))
    for name, k in (('during a tick', 3), ('during a vibration', 4)):
        st = _stats([(r[1], r[2]) for r in rows if r[k]])
        if st and q:
            se = math.sqrt(st[2] ** 2 / st[0] + q[2] ** 2 / q[0])
            shift = C.norm(C.sub(st[3], q[3]))
            print('%-19s n %3d: |b| %+.2f µT (± %.2f), the vector moved %.2f µT -> %s' % (
                name, st[0], st[1] - q[1], se, shift,
                'measurable' if abs(st[1] - q[1]) > max(3 * se, 0.2)
                or shift > max(5 * se, 0.3) else 'not measurable'))
    return 0


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == 'selftest':
        sys.exit(selftest(sys.argv))
    print(SELFTEST)
    sys.exit(2)
