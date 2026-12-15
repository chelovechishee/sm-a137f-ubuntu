#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
# a13-faced: face unlock for the lock screen of the A13 (own code).
#
# A system service (root), org.a13.Face on the system bus, object
# /org/a13/Face, interface org.a13.Face1. The camera is on only during a
# Verify or an Enroll and off right after; frames go to a13-face-engine
# (a face detector and a face recognizer, through OpenCV) and are gone
# after that: no image is ever stored, only each enrolled face's
# descriptions (a few times 128 numbers) in
# /var/lib/a13-face/<user>/faces.json (root only).
#
# The two models are not part of the package: the person adds them (an
# ONNX face detection model for OpenCV's FaceDetectorYN and an ONNX face
# recognition model for FaceRecognizerSF giving 128 numbers), in Settings
# or with a13-face-models. They are kept as detector.onnx and
# recognizer.onnx in MODELS (/var/lib/a13-face/models), else looked for
# under the same names in SYSTEM_MODELS (/usr/share/a13-face/models: a
# package of the phone's own may put them there). Without them face
# unlock is simply not available: the lock screen asks for the PIN.
#
#   Available(s user) -> (s state)
#       'ready', or why not: 'none' (no face enrolled), 'pin' (no PIN since
#       the boot), 'pin-timeout' (the last PIN is older than HOURS),
#       'locked-out' (FAILURES failed tries since the last PIN), 'off'
#       (switched off in /etc/a13-face.conf), 'no-models' (none added)
#   Models() -> (s state, s source)
#       the models: 'ready' (they load), 'missing' or 'broken' (there, but
#       the engine does not load them); source 'added' (MODELS), 'system'
#       (SYSTEM_MODELS) or ''. Anyone may ask.
#   AddModels(h first, h second) -> (s result)
#       asks for the PIN (polkit org.a13.face.enroll), copies the two
#       files (open file descriptors, in either order) and keeps them only
#       if the engine loads them as a detector and a recognizer: 'done',
#       'invalid' (not such models, or not readable), 'too-big' (over
#       MODEL_MAX bytes each), 'busy' (an unlock or an enrolment runs),
#       'denied'. The enrolled faces are kept (other models may describe
#       them differently: the panel says to add them again).
#   RemoveModels() -> (s result)
#       asks for the PIN too; deletes the added models: 'done', 'denied',
#       'busy'
#   Verify(s user) -> (s result)
#       one attempt, at most ~5 s (TIMEOUT) with the camera on: 'ok', 'failed' (a face
#       that is not one of the enrolled, or not alive: counts towards
#       FAILURES), 'no-face' (none seen: does not count), 'cancelled',
#       'camera' (busy, e.g. «Камера» is open, or broken: its process
#       stalled or died; always within VERIFY_ANSWER_S, under the Shell's
#       15 s), 'busy' (an
#       enrolment runs) or a state of Available. Status(s state, s text)
#       signals go to the caller only while it runs: 'looking', 'hint'
#       (text: what to do, a key the Shell words in the person's language:
#       'wink', 'turn', 'look', 'dark', 'closer'; logic.py HINT_*), then
#       the result.
#       While it runs, in a dark room (light.py), also Status('fill', '{"level": ..}'):
#       the Shell lights the face with the screen until the result comes;
#       and in a dim or dark room Status('light', '{"id", "stops", "hold",
#       "hold_max", "glide", "level", "band"}'): the Shell lays a luminous
#       band along the screen's edge at the first stop and calls LightAt
#       when it painted it there; a13-faced answers Status('light-next',
#       '{"id", "k"}') once the camera gave LIGHT_FRAMES clean frames of
#       stop k, and the band glides on along the edge (or by itself after
#       hold_max ms). After the last stop the Shell calls LightShown with
#       all the times. The result's Status ends both, whatever the result.
#   LightAt(u id, u k, x at) -> ()
#       the band of sequence `id` was first painted at rest at stop k at
#       `at` (CLOCK_MONOTONIC microseconds, the Shell's after-paint).
#   LightShown(u id, a(xx) times) -> ()
#       for each stop of sequence `id`: when the band was first painted at
#       rest there and when it was first painted moving on (CLOCK_MONOTONIC
#       microseconds, the Shell's after-paint); (0, 0) for a stop not shown.
#       Only from the caller of the Verify that runs (LightAt too).
#   Cancel() -> ()             stops the caller's attempt or enrolment
#   List(s user) -> (a(ix))    the enrolled faces: slot, when (unix time)
#   Enroll(s user, i slot, h preview) -> (s result)
#       asks for the PIN (polkit org.a13.face.enroll), then the face, looked
#       at straight and turned a little to each side: 'done', 'failed:<why>',
#       'cancelled', 'camera', 'denied', 'no-models'. EnrollStatus(s step, s text,
#       d progress) to the caller (step 'straight', 'left', 'right', 'done'
#       with text the same name; 'hint' with a key: 'dark', 'closer',
#       'no-face', 'one-face', 'same-face'; 'failed' with the reason:
#       'timeout', 'not-live'; Settings words them); a small live picture into the pipe
#       `preview` ("A13P", width and height as two little-endian u16, RGB),
#       frames dropped when the pipe is full; the picture is never stored.
#   Remove(s user, i slot) -> ()  asks for the PIN too
#   Presence() -> (s result)
#       is anyone looking at the screen now? (the Shell's smart screen
#       timeout, smartStay.js: once at the point GNOME would dim the
#       screen). The camera at PRESENCE_SIZE (320x240: the 800x600 mode
#       binned 2x2, the same view as 640x480 and the same 240-pixel input
#       for the detector; PRESENCE_FPS, if set, caps its frame rate) for at most
#       PRESENCE_S after its first frame (PRESENCE_MAX_S in all), the detector
#       only (no description, no identity), stopping at the first face that
#       looks at the screen (one camera that fails at the small size: the
#       service's SIZE for the next checks, until a restart): 'yes', 'no',
#       'busy' (an unlock attempt or an enrolment runs, or the camera is
#       still being let go), 'camera' (busy elsewhere, e.g. «Камера», or
#       broken), 'off' (PRESENCE=no, or no models), 'denied'. Who may call: the active
#       session of the seat (polkit org.a13.face.presence) or root. It
#       yields at once to a Verify or an Enroll: they cancel it and wait
#       for the camera (Verify's 3 s wait covers it). The journal gets the
#       answer and its times only.
#
# Who may call: the user named, from the active session of the seat
# (polkit org.a13.face.verify: allow_active yes), or root. Face unlock
# opens the screen only: the Shell acts on Verify's 'ok' and nothing else
# does; sudo, polkit, ssh, the login screen and the keyring use their own
# PAM services, where the face does not exist.
#
# The rules (enforced here, whatever the caller does):
# - only after the PIN has been used once since the boot: a13-face-pin, run
#   by pam_exec in the auth stack of gdm-password right after the PIN was
#   accepted, writes /run/a13-face/pin/<user> (the uptime then; /run is
#   empty after every boot);
# - at most HOURS after that PIN;
# - after FAILURES failed tries, the PIN only (counted in
#   /run/a13-face/fail/<user>, reset by the next PIN).
import errno
import fcntl
import json
import os
import pwd
import select
import shutil
import signal
import struct
import subprocess
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import gi  # noqa: E402
gi.require_version('Gst', '1.0')
from gi.repository import Gio, GLib, Gst  # noqa: E402

import light  # noqa: E402
import logic  # noqa: E402

NAME = 'org.a13.Face'
PATH = '/org/a13/Face'
IFACE = 'org.a13.Face1'
LIB = os.path.dirname(os.path.abspath(__file__))
STATE = os.environ.get('A13_FACE_STATE', '/var/lib/a13-face')
RUN = os.environ.get('A13_FACE_RUN', '/run/a13-face')
CONF = os.environ.get('A13_FACE_CONF', '/etc/a13-face.conf')
TEST_FRAMES = os.environ.get('A13_FACE_FRAMES')     # tests: a directory of .ppm frames
TEST_LIGHT_DUMP = os.environ.get('A13_LIGHT_DUMP')   # tests: each light sequence's input, pickled here
TEST_BUS = os.environ.get('A13_FACE_TEST_BUS')      # tests: a private bus, no polkit
ENGINE = os.environ.get('A13_FACE_ENGINE', os.path.join(LIB, 'a13-face-engine'))

DEFAULTS = {
    'ENABLED': 'yes',
    'HOURS': '24',
    'FAILURES': '5',
    'SLOTS': '3',
    'CAMERA': '/base/soc/i2c@11005000/camera@2d',
    'SIZE': '640x480',
    'TURNS': '90,270,0,180',
    'MODELS': os.path.join(STATE, 'models'),
    'SYSTEM_MODELS': '/usr/share/a13-face/models',
    'MATCH': str(logic.MATCH),
    'LIVE': logic.LIVE,
    'LIVE_RES': str(logic.LIVE_RES),
    'TIMEOUT': str(logic.TIMEOUT_S),
    # Presence: on, the camera's time after its first frame and in all (s),
    # the detector's score, the face's least width (share of the upright frame's
    # width: 0.08 is ~1.5 m away), how far it may be turned away (the nose
    # off the eyes' middle, in eye distances: 0.35 is ~35-40 degrees)
    'PRESENCE': 'yes',
    'PRESENCE_S': '0.6',
    'PRESENCE_MAX_S': '1.2',
    'PRESENCE_SIZE': '320x240',
    'PRESENCE_FPS': '0',
    'PRESENCE_SCORE': '0.8',
    'PRESENCE_MIN': '0.08',
    'PRESENCE_YAW': '0.35',
}
# the wink's numbers: config lines with logic.py's names (WINK_SHUT=0.70, ...)
WINK_KEYS = ('WINK_SHUT', 'WINK_OPEN', 'WINK_NOISE', 'WINK_BASE', 'WINK_MAX_S', 'WINK_SHARP', 'WINK_JUMP',
             'WINK_LIGHT')
for _k in WINK_KEYS:
    DEFAULTS[_k] = str(getattr(logic, _k))
# the screen's light: config lines with light.py's names (LIGHT=auto, ...)
LIGHT_KEYS = {'LIGHT': ('auto', 'off', 'require'), 'LIGHT_UNKNOWN': ('apply', 'skip'), 'FILL': ('yes', 'no'),
              'MIRROR': ('auto', 'yes', 'no'),
              'LIGHT_MAX_LUX': float, 'FILL_LUX': float, 'FILL_FACE': float, 'FILL_LUMA': float,
              'FILL_WAIT_MS': float, 'CAM_EXP_MAX_MS': float, 'CAM_GAIN_MAX': float, 'LUX_K': float, 'LIGHT_F': float,
              'LIGHT_RS': float, 'LIGHT_RELIEF': float, 'LIGHT_SNR': float, 'LIGHT_R': float,
              'LIGHT_STOPS': int, 'LIGHT_FRAMES': int, 'LIGHT_HOLD_MS': int, 'LIGHT_HOLD_MAX_MS': int,
              'LIGHT_GLIDE_MS': int, 'LIGHT_SETTLE_MS': float, 'LIGHT_LEVEL': float, 'FILL_LEVEL': float,
              'UPRIGHT_TURN': 'turn', 'CAM_F': float, 'BAND_LEN_MM': float, 'BAND_CORE_MM': float,
              'BAND_SOFT_MM': float, 'BAND_TAPER_MM': float, 'BAND_DEPTH_MM': float, 'BAND_HALO': float,
              'BAND_ROUND_MM': float, 'BAND_ENDS_MM': float, 'CORNER_MM': float,
              # the device's geometry (the tablet: its own screen and camera)
              'SCREEN_MM': 'pair', 'CAMERA_MM': 'pair'}
LIGHT_DEFAULTS = {k: getattr(light, k) for k in LIGHT_KEYS}
for _k in LIGHT_KEYS:
    DEFAULTS[_k] = (','.join(f'{x:g}' for x in LIGHT_DEFAULTS[_k])
                    if LIGHT_KEYS[_k] == 'pair' else str(LIGHT_DEFAULTS[_k]))

XML = f'''
<node>
  <interface name="{IFACE}">
    <method name="Available"><arg type="s" name="user" direction="in"/><arg type="s" name="state" direction="out"/></method>
    <method name="Verify"><arg type="s" name="user" direction="in"/><arg type="s" name="result" direction="out"/></method>
    <method name="LightShown"><arg type="u" name="id" direction="in"/><arg type="a(xx)" name="times" direction="in"/></method>
    <method name="LightAt"><arg type="u" name="id" direction="in"/><arg type="u" name="k" direction="in"/>
      <arg type="x" name="at" direction="in"/></method>
    <method name="Cancel"/>
    <method name="List"><arg type="s" name="user" direction="in"/><arg type="a(ix)" name="faces" direction="out"/></method>
    <method name="Enroll"><arg type="s" name="user" direction="in"/><arg type="i" name="slot" direction="in"/>
      <arg type="h" name="preview" direction="in"/><arg type="s" name="result" direction="out"/></method>
    <method name="Remove"><arg type="s" name="user" direction="in"/><arg type="i" name="slot" direction="in"/></method>
    <method name="Presence"><arg type="s" name="result" direction="out"/></method>
    <method name="Models"><arg type="s" name="state" direction="out"/><arg type="s" name="source" direction="out"/></method>
    <method name="AddModels"><arg type="h" name="first" direction="in"/><arg type="h" name="second" direction="in"/>
      <arg type="s" name="result" direction="out"/></method>
    <method name="RemoveModels"><arg type="s" name="result" direction="out"/></method>
    <signal name="Status"><arg type="s" name="state"/><arg type="s" name="text"/></signal>
    <signal name="EnrollStatus"><arg type="s" name="step"/><arg type="s" name="text"/><arg type="d" name="progress"/></signal>
  </interface>
</node>'''


def log(*a):
    print('a13-faced:', *a, flush=True)


def read_conf():
    conf = dict(DEFAULTS)
    try:
        with open(CONF) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith('#') and '=' in line:
                    k, v = line.split('=', 1)
                    conf[k.strip()] = v.strip().strip('"')
    except OSError:
        pass
    return conf


def apply_conf(conf):
    """the decision's numbers from the config (read again at every attempt);
    a line that does not parse keeps the built-in value"""
    for key, name, kind in [('MATCH', 'MATCH', float), ('LIVE_RES', 'LIVE_RES', float),
                            ('TIMEOUT', 'TIMEOUT_S', float)] + \
            [(k, k, int if k == 'WINK_BASE' else float) for k in WINK_KEYS]:
        try:
            setattr(logic, name, kind(conf[key]))
        except (KeyError, ValueError):
            log(f'{CONF}: {key}={conf.get(key)!r} is not a number: kept {getattr(logic, name)}')
    for key, kind in LIGHT_KEYS.items():
        v = conf.get(key, str(LIGHT_DEFAULTS[key]))
        if kind == 'turn':
            # auto, or the engine's turn (0, 90, 180, 270)
            if v != 'auto' and v not in ('0', '90', '180', '270'):
                log(f'{CONF}: {key}={v!r}: auto, 0, 90, 180 or 270; kept {LIGHT_DEFAULTS[key]}')
                v = LIGHT_DEFAULTS[key]
            setattr(light, key, v)
        elif kind == 'pair':
            # two numbers, mm: "136,217" (or 136x217)
            try:
                a, b = (float(x) for x in v.replace('x', ',').split(','))
                setattr(light, key, (a, b))
            except ValueError:
                log(f'{CONF}: {key}={v!r}: two numbers, mm (a,b); kept {LIGHT_DEFAULTS[key]}')
                setattr(light, key, LIGHT_DEFAULTS[key])
        elif isinstance(kind, tuple):
            if v not in kind:
                log(f'{CONF}: {key}={v!r}: {", ".join(kind)}; kept {LIGHT_DEFAULTS[key]}')
                v = LIGHT_DEFAULTS[key]
            setattr(light, key, v)
        else:
            try:
                setattr(light, key, kind(v))
            except ValueError:
                log(f'{CONF}: {key}={v!r} is not a number: kept {LIGHT_DEFAULTS[key]}')
                setattr(light, key, LIGHT_DEFAULTS[key])
    live = conf.get('LIVE', 'wink')
    if live not in ('wink', 'turn', 'either'):
        log(f'{CONF}: LIVE={live!r}: wink, turn or either; kept wink')
        live = 'wink'
    logic.LIVE = live


def uptime():
    with open('/proc/uptime') as f:
        return float(f.read().split()[0])


def write_private(path, text):
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    tmp = f'{path}.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        f.write(text)
    os.replace(tmp, path)


def valid_user(user):
    return bool(user) and '/' not in user and not user.startswith('.')


# ---- the stored faces -------------------------------------------------------

def faces_path(user):
    return os.path.join(STATE, user, 'faces.json')


def load_faces(user):
    try:
        with open(faces_path(user)) as f:
            data = json.load(f)
        return {int(k): v for k, v in data.get('slots', {}).items()}
    except (OSError, ValueError):
        return {}


def save_faces(user, slots):
    os.makedirs(STATE, mode=0o700, exist_ok=True)
    os.makedirs(os.path.join(STATE, user), mode=0o700, exist_ok=True)
    data = {'version': 1, 'slots': {str(k): v for k, v in sorted(slots.items())}}
    write_private(faces_path(user), json.dumps(data))


# ---- the rules ----------------------------------------------------------------

def pin_stamp(user):
    """when the PIN was last accepted (uptime seconds), or None"""
    try:
        with open(os.path.join(RUN, 'pin', user)) as f:
            return float(f.read().split()[0])
    except (OSError, ValueError, IndexError):
        return None


def failures(user):
    stamp = pin_stamp(user)
    try:
        with open(os.path.join(RUN, 'fail', user)) as f:
            s, n = f.read().split()
        return int(n) if float(s) == stamp else 0
    except (OSError, ValueError):
        return 0


def add_failure(user):
    stamp = pin_stamp(user)
    n = failures(user) + 1
    write_private(os.path.join(RUN, 'fail', user), f'{stamp} {n}\n')
    return n


# ---- the models -------------------------------------------------------------------

MODEL_FILES = ('detector.onnx', 'recognizer.onnx')
MODEL_MAX = 256 << 20       # bytes, each: far above any face model


def find_models(conf):
    """(detector path, recognizer path), source: the added ones, else the
    system's; (None, '') without both of either"""
    for d, source in ((conf['MODELS'], 'added'), (conf['SYSTEM_MODELS'], 'system')):
        paths = tuple(os.path.join(d, n) for n in MODEL_FILES)
        if all(os.path.isfile(x) for x in paths):
            return paths, source
    return None, ''


def engine_loads(paths, timeout=120):
    """'' if the engine loads the detector and the recognizer (it runs
    both once on a blank picture), else its message"""
    try:
        p = subprocess.run([ENGINE, *paths], input=b'Q\n', stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, timeout=timeout, close_fds=True)
    except (OSError, subprocess.TimeoutExpired) as e:
        return str(e) or 'timeout'
    line = p.stdout.decode(errors='replace').splitlines()[:1]
    if p.returncode == 0 and line and line[0].startswith('I ready'):
        return ''
    return (line[0] if line else f'exit {p.returncode}')[:200]


def availability(user, conf):
    if conf['ENABLED'] != 'yes':
        return 'off'
    if find_models(conf)[0] is None:
        return 'no-models'
    if not load_faces(user):
        return 'none'
    stamp = pin_stamp(user)
    if stamp is None:
        return 'pin'
    if uptime() - stamp > float(conf['HOURS']) * 3600:
        return 'pin-timeout'
    if failures(user) >= int(conf['FAILURES']):
        return 'locked-out'
    return 'ready'


# ---- presence ---------------------------------------------------------------------

def looking(r, conf):
    """a face in the engine's answer `r` that looks at the screen: sure
    enough, near enough, turned towards the camera (the nose between the
    eyes); upright size from r['frame_w']"""
    face = r.get('face') if r else None
    if not face:
        return False
    try:
        score, min_w, yaw_max = (float(conf['PRESENCE_SCORE']), float(conf['PRESENCE_MIN']),
                                 float(conf['PRESENCE_YAW']))
    except (KeyError, ValueError):
        score, min_w, yaw_max = 0.8, 0.08, 0.35
    if face.get('score', 0) < score:
        return False
    box = face.get('box') or [0, 0, 0, 0]
    if r.get('frame_w') and box[2] < min_w * r['frame_w']:
        return False
    lm = face.get('lm')
    if lm and len(lm) >= 6:
        (rx, ry), (lx, ly), (nx, ny) = (lm[0], lm[1]), (lm[2], lm[3]), (lm[4], lm[5])
        eyes = ((lx - rx) ** 2 + (ly - ry) ** 2) ** 0.5
        if eyes <= 0:
            return False
        # the nose's offset from the eyes' middle, along the eye line
        ux, uy = (lx - rx) / eyes, (ly - ry) / eyes
        off = ((nx - (rx + lx) / 2) * ux + (ny - (ry + ly) / 2) * uy) / eyes
        if abs(off) > yaw_max:
            return False
    return True


# ---- the engine -----------------------------------------------------------------

class Engine:
    """a13-face-engine, kept running (its models load once)"""

    def __init__(self, conf):
        self.conf = conf
        self.p = None
        self.lock = threading.Lock()

    def start(self):
        if self.p and self.p.poll() is None:
            return
        paths, _source = find_models(self.conf)
        if paths is None:
            raise RuntimeError('no models (Settings, Face and Unlock; a13-face-models)')
        t = time.monotonic()
        self.p = subprocess.Popen([ENGINE, *paths],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, close_fds=True)
        line = self.p.stdout.readline().decode().strip()
        if not line.startswith('I ready'):
            self.p.kill()
            self.p = None
            raise RuntimeError(f'engine: {line or "died"}')
        log(f'engine {line[2:]} ({(time.monotonic() - t) * 1000:.0f} ms with the start)')

    def frame(self, frame, turns, flags):
        w, h, stride, fmt, data = frame
        with self.lock:
            self.start()
            self.p.stdin.write(f'F {w} {h} {stride} {fmt} {turns} {flags}\n'.encode())
            self.p.stdin.write(data)
            self.p.stdin.flush()
            line = self.p.stdout.readline().decode()
            if not line.startswith('R '):
                self.p.kill()
                self.p = None
                raise RuntimeError(f'engine: {line.strip() or "died"}')
            r = json.loads(line[2:])
            if flags & 2:
                pw, ph, n = map(int, self.p.stdout.readline().split()[1:])
                r['preview'] = (pw, ph, self.p.stdout.read(n))
            return r

    def kill(self):
        """from another thread: a running engine ends now (a frame that
        waits for it fails; the next frame starts it again)"""
        p = self.p
        if p and p.poll() is None:
            p.kill()

    def stop(self):
        """the running engine ends (other models next time)"""
        with self.lock:
            if self.p and self.p.poll() is None:
                try:
                    self.p.stdin.write(b'Q\n')
                    self.p.stdin.flush()
                    self.p.wait(timeout=5)
                except (OSError, subprocess.TimeoutExpired):
                    self.p.kill()
            self.p = None


# ---- the camera -------------------------------------------------------------------

class CameraError(Exception):
    pass


class Camera:
    """the front camera through libcamera (GStreamer's libcamerasrc), on
    while the object is open; frames are (w, h, stride, format, bytes), and
    .meta tells of the last one: 'ts' (its end, CLOCK_MONOTONIC ns:
    libcamera's SensorTimestamp, which libcamerasrc turns into the buffer's
    time against the pipeline's monotonic clock), 'exp' (s) and 'gain' (the
    soft IPA's metadata, as libcamerasrc's properties show the newest:
    about this frame), 'period' (s, between frames)"""

    def __init__(self, conf, size=None, fps=0):
        w, h = (size or conf['SIZE']).split('x')
        rate = f',framerate={int(fps)}/1' if fps and fps > 0 else ''
        # a few frames queue up: the light's sequence wants every one of them
        self.pipe = Gst.parse_launch(
            f'libcamerasrc name=src camera-name="{conf["CAMERA"]}" ! video/x-raw,width={w},height={h}{rate} ! '
            'appsink name=sink max-buffers=8 drop=true sync=false')
        self.sink = self.pipe.get_by_name('sink')
        self.src = self.pipe.get_by_name('src')
        self.started = time.monotonic()
        self.meta = {}
        self._last = None           # (ts, sequence) of the frame before
        self._periods = []
        if self.pipe.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            self.close()
            raise CameraError('start')

    def _error(self):
        msg = self.pipe.get_bus().pop_filtered(Gst.MessageType.ERROR)
        return msg.parse_error()[0].message if msg else None

    def _prop(self, name):
        try:
            return self.src.get_property(name)
        except (TypeError, AttributeError):
            return None

    def read(self, timeout=1.0, newest=True, max_lag=None):
        """the next frame; newest: the newest one, the older ones dropped
        (for the face's frames: the engine is slower than the camera);
        max_lag (s): the next one in order, unless it is older than that
        (then the newest: the light's stops want fresh frames, every one
        while the engine keeps up)"""
        sample = self.sink.emit('try-pull-sample', int(timeout * Gst.SECOND))
        if sample is None:
            err = self._error()
            raise CameraError(err or 'no frame')
        base = self.pipe.get_base_time()

        def ts_of(smp):
            b = smp.get_buffer()
            return b.pts + base if b.pts != Gst.CLOCK_TIME_NONE else time.monotonic_ns()
        self.skipped = 0
        while newest or (max_lag is not None and time.monotonic_ns() - ts_of(sample) > max_lag * 1e9):
            more = self.sink.emit('try-pull-sample', 0)
            if more is None:
                break
            sample = more
            self.skipped += 1
        buf = sample.get_buffer()
        ts = ts_of(sample)
        seq = buf.offset
        if self._last and seq != Gst.BUFFER_OFFSET_NONE and seq > self._last[1]:
            self._periods = (self._periods + [(ts - self._last[0]) / 1e9 / (seq - self._last[1])])[-15:]
        self._last = (ts, seq)
        exp = self._prop('exposure-time')
        gain = self._prop('analogue-gain')
        period = sorted(self._periods)[len(self._periods) // 2] if self._periods else 1 / 30
        self.meta = {'ts': ts, 'exp': exp / 1e6 if exp else None, 'gain': gain or None, 'period': period}
        caps = sample.get_caps().get_structure(0)
        w, h = caps.get_value('width'), caps.get_value('height')
        fmt = caps.get_value('format')
        ok, info = buf.map(Gst.MapFlags.READ)
        if not ok:
            raise CameraError('map')
        try:
            data = bytes(info.data)
        finally:
            buf.unmap(info)
        return w, h, len(data) // h, fmt, data

    def close(self):
        if self.pipe:
            self.pipe.set_state(Gst.State.NULL)
            self.pipe = None


class FakeCamera:
    """tests: the .ppm frames of A13_FACE_FRAMES, at ~15 frames a second
    (a file 'busy' there: the camera is busy). The light's sequence: with a
    directory lit/<stop> there and A13_FACE_LIGHTSTATE naming a file that
    holds the stop the test's stand-in for the Shell shows now, the frames
    come from that stop's directory (lit/dark: the screen dark or moving).
    The exposure numbers: none (as a camera without them), or from a file
    'ae' there: a line per read, 'exposure-ms gain' (the last one holds on;
    a line '-': none for that read), as the soft IPA would report them."""

    def __init__(self, conf, size=None, fps=0):
        if os.path.exists(os.path.join(TEST_FRAMES, 'busy')):
            raise CameraError('busy')
        # a size of half the frames' in both directions: binned 2x2 here,
        # as the soft ISP does (tests of the presence check's small size)
        self.size = size
        self.files = sorted(f for f in os.listdir(TEST_FRAMES) if f.endswith('.ppm'))
        self.i = 0
        self.lit = {}
        self.started = time.monotonic()
        self.meta = {}
        self.reads = 0
        self.ae = []
        try:
            with open(os.path.join(TEST_FRAMES, 'ae')) as f:
                self.ae = [line.split() for line in f if line.strip()]
        except OSError:
            pass

    def _lit_file(self):
        state = os.environ.get('A13_FACE_LIGHTSTATE')
        if not state or not os.path.isdir(os.path.join(TEST_FRAMES, 'lit')):
            return None
        try:
            with open(state) as f:
                stop = f.read().strip()
        except OSError:
            return None
        if not stop:
            return None
        d = os.path.join(TEST_FRAMES, 'lit', stop)
        if not os.path.isdir(d):
            return None
        files = sorted(f for f in os.listdir(d) if f.endswith('.ppm'))
        if not files:
            return None
        n = self.lit.get(stop, 0)
        self.lit[stop] = n + 1
        return os.path.join(d, files[n % len(files)])

    def _marker(self, name):
        return os.path.exists(os.path.join(TEST_FRAMES, name))

    def read(self, timeout=1.0, newest=True, max_lag=None):
        # the camera process's troubles, by files in the frames' directory:
        # 'stall' (a read never comes back: libcamera stuck), 'die' (the
        # process dies at the read: libcamera's abort; SIGKILL here, no core
        # dump on the PC), 'die-once' (the same once: the file goes first)
        if self._marker('stall'):
            time.sleep(3600)
        if self._marker('die-once'):
            os.unlink(os.path.join(TEST_FRAMES, 'die-once'))
            os.kill(os.getpid(), signal.SIGKILL)
        if self._marker('die'):
            os.kill(os.getpid(), signal.SIGKILL)
        time.sleep(1 / 15)
        self.skipped = 0
        if not self.files:
            raise CameraError('no frames')
        path = self._lit_file()
        if not path:
            # (the face's own frames go on where they were before the glow)
            path = os.path.join(TEST_FRAMES, self.files[min(self.i, len(self.files) - 1)])
            self.i += 1
        # (an instant exposure at the read: no rolling shutter here)
        self.meta = {'ts': time.monotonic_ns(), 'exp': 0.0, 'gain': None, 'period': 0.001}
        if self.ae:
            ae = self.ae[min(self.reads, len(self.ae) - 1)]
            if ae[0] != '-':
                self.meta['exp'], self.meta['gain'] = float(ae[0]) / 1000, float(ae[1])
        self.reads += 1
        with open(path, 'rb') as f:
            data = f.read()
        parts = data.split(b'\n', 3)
        w, h = map(int, parts[1].split())
        pixels = parts[3][:w * h * 3]
        if self.size and self.size not in (f'{w}x{h}', f'{h}x{w}'):
            # (the test frames may be stored upright: either way round)
            sw, sh = map(int, self.size.split('x'))
            if (sw * 2, sh * 2) not in ((w, h), (h, w)):
                raise CameraError(f'size {self.size}')
            import numpy
            a = numpy.frombuffer(pixels, numpy.uint8).reshape(h, w, 3).astype(numpy.uint16)
            a = (a[0::2, 0::2] + a[1::2, 0::2] + a[0::2, 1::2] + a[1::2, 1::2] + 2) // 4
            return w // 2, h // 2, w // 2 * 3, 'RGB', a.astype(numpy.uint8).tobytes()
        return w, h, w * 3, 'RGB', pixels

    def close(self):
        # ('stall-close': letting the camera go never ends)
        if self._marker('stall-close'):
            time.sleep(3600)


# The camera runs in a process of its own (this file with --camera), one per
# use: the service asks it for each frame over a pipe and never touches
# libcamera itself. libcamera's soft ISP may abort the whole process at a
# stream's first frame (an index past the end of its gamma table, computed
# from parameters not yet set: 22 times on the phone in 12-06..12-11, about
# one camera start in twenty; most likely on 12-12 too, while «Камера» was
# opening, when the core dump held the dying process, and the camera, for
# 16 s, past the Shell's wait): inside the service that ended the unlock
# attempt and the service with it. Now only the camera process ends; the
# service notices it
# (no answer in time, or the pipe closed), kills it if it is still there (a
# SIGKILL also cuts a core dump short, and the kernel lets the camera go),
# and an attempt whose camera died before its first frame starts one fresh
# camera process once. A camera process that does not answer in time (a
# frame: the read's own wait and READ_MARGIN_S; the start: OPEN_S; letting
# go: CLOSE_S) is killed the same way: no wait of the service is longer
# than that, and the camera is never on longer than an attempt. Only the
# thread of the attempt talks to its camera process; the watchdog of a job
# (Service._watch) only kills it. One camera process is started ahead
# (prepare), so an attempt does not wait for Python and GStreamer to load.

class CameraDied(CameraError):
    pass


class CameraProcess:
    """the camera (Camera, or FakeCamera in the tests) in its own process;
    the same calls and .meta as Camera"""

    OPEN_S = 6.0                # the start: the process loaded, libcamera started
    READ_MARGIN_S = 1.0         # a frame: the read's own wait and this
    CLOSE_S = 3.0               # letting the camera go
    _spare = None               # the process started ahead
    _spare_lock = threading.Lock()

    @staticmethod
    def _spawn():
        p = subprocess.Popen([sys.executable, '-I', os.path.abspath(__file__), '--camera'],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0, close_fds=True)
        try:
            fcntl.fcntl(p.stdout.fileno(), 1031, 2 << 20)     # F_SETPIPE_SZ: a whole frame at once
        except OSError:
            pass
        return p

    @classmethod
    def prepare(cls):
        """a camera process waiting for the next use"""
        with cls._spare_lock:
            if cls._spare is None or cls._spare.poll() is not None:
                cls._spare = cls._spawn()

    @staticmethod
    def prepare_later():
        """the next one, a little later (not while the screen opens)"""
        t = threading.Timer(2.0, CameraProcess.prepare)
        t.daemon = True
        t.start()

    @classmethod
    def _take(cls):
        with cls._spare_lock:
            p, cls._spare = cls._spare, None
        if p is None or p.poll() is not None:
            p = cls._spawn()
        return p

    def __init__(self, conf, size=None, fps=0):
        self.args = {'do': 'open', 'camera': conf['CAMERA'], 'SIZE': conf['SIZE'], 'size': size,
                     'fps': fps}
        self.started = time.monotonic()
        self.meta = {}
        self.skipped = 0
        self.frames = 0
        self.retried = False
        self.killed = False
        self.p = None
        self._start()

    def _start(self):
        self.p = self._take()
        self.buf = bytearray()
        try:
            r = self._ask(self.args, self.OPEN_S)
        except CameraError:
            self._end()
            self.prepare_later()
            raise
        if 'error' in r:
            self._end(wait=self.CLOSE_S)     # (it answers: it ends by itself)
            self.prepare_later()
            raise CameraError(r['error'])

    def _send(self, cmd):
        try:
            os.write(self.p.stdin.fileno(), (json.dumps(cmd) + '\n').encode())
        except (OSError, AttributeError, ValueError):
            raise CameraDied('the camera process ended') from None

    def _wait(self, deadline):
        """more bytes from the process into self.buf, by `deadline`"""
        fd = self.p.stdout.fileno()
        poll = select.poll()
        poll.register(fd, select.POLLIN)
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                raise CameraDied('the camera process did not answer')
            if poll.poll(max(1, int(left * 1000))):
                break
        chunk = os.read(fd, 1 << 20)
        if not chunk:
            raise CameraDied('the camera process ended')
        self.buf += chunk

    def _ask(self, cmd, wait):
        """the process's answer to `cmd`: its header line (dict)"""
        deadline = time.monotonic() + wait
        self._send(cmd)
        while b'\n' not in self.buf:
            self._wait(deadline)
        line, _, rest = bytes(self.buf).partition(b'\n')
        self.buf = bytearray(rest)
        return json.loads(line)

    def read(self, timeout=1.0, newest=True, max_lag=None):
        try:
            return self._read(timeout, newest, max_lag)
        except CameraDied as e:
            self._end()
            if self.killed or self.frames or self.retried:
                raise
            # (died before its first frame, as libcamera's abort does: once
            # more, in a fresh process)
            log(f'camera: {e} before its first frame: once more')
            self.retried = True
            self._start()
            try:
                return self._read(timeout, newest, max_lag)
            except CameraDied:
                self._end()
                raise

    def _read(self, timeout, newest, max_lag):
        deadline = time.monotonic() + timeout + self.READ_MARGIN_S
        r = self._ask({'do': 'read', 'timeout': timeout, 'newest': newest, 'max_lag': max_lag},
                      timeout + self.READ_MARGIN_S)
        if 'error' in r:
            raise CameraError(r['error'])
        n = r['n']
        while len(self.buf) < n:
            self._wait(deadline + 1.0)
        data, self.buf = self.buf[:n], self.buf[n:]
        self.meta = r['meta']
        self.skipped = r['skipped']
        self.frames += 1
        return r['w'], r['h'], r['stride'], r['fmt'], data

    def kill(self):
        """from another thread: the process ends now (the attempt's read
        or start then fails at once)"""
        self.killed = True
        p = self.p
        if p and p.poll() is None:
            p.kill()

    def _end(self, wait=0.0):
        """the process gone: asked to let the camera go and end (wait > 0),
        else (or when it does not answer by then) killed; reaped in the
        background, its end in the journal if it was not a plain exit"""
        p = self.p
        if not p:
            return
        done = False
        if wait and not self.killed:
            try:
                r = self._ask({'do': 'close'}, wait)
                done = True
                if 'error' in r:
                    log(f'camera: {r["error"]}')
            except (CameraError, ValueError) as e:
                log(f'camera: letting go: {e}')
        self.p = None
        if not done and p.poll() is None:
            p.kill()
        try:
            # (the camera is free once the process is gone: a SIGKILL also
            # ends a core dump at once)
            p.wait(timeout=1.0)
        except subprocess.TimeoutExpired:
            p.kill()
        for f in (p.stdin, p.stdout):
            f.close()

        def reap():
            rc = p.wait()
            if rc < 0:
                try:
                    name = signal.Signals(-rc).name
                except ValueError:
                    name = str(-rc)
                log(f'camera process {p.pid}: ended by {name}')
            elif rc:
                log(f'camera process {p.pid}: exit {rc}')
        threading.Thread(target=reap, daemon=True).start()

    def close(self):
        self._end(wait=self.CLOSE_S)
        self.prepare_later()


def camera_main():
    """a13faced.py --camera: the camera process. Lines of JSON in on stdin
    ('open', 'read', 'close'), a line of JSON out for each (and a frame's
    bytes after its line); ends after 'close' or when stdin closes"""
    out = os.dup(1)
    os.dup2(2, 1)               # (anything printed goes to the journal, not the pipe)

    def send(head, data=b''):
        b = memoryview((json.dumps(head) + '\n').encode() + bytes(data))
        while b:
            b = b[os.write(out, b):]
    if not TEST_FRAMES:
        Gst.init(None)
    cam = None
    for line in sys.stdin.buffer:
        cmd = json.loads(line)
        try:
            if cmd['do'] == 'open':
                conf = {'CAMERA': cmd['camera'], 'SIZE': cmd['SIZE']}
                cam = (FakeCamera if TEST_FRAMES else Camera)(conf, cmd['size'], cmd['fps'])
                send({'ok': 1})
            elif cmd['do'] == 'read':
                w, h, stride, fmt, data = cam.read(cmd['timeout'], cmd['newest'], cmd['max_lag'])
                send({'w': w, 'h': h, 'stride': stride, 'fmt': fmt, 'n': len(data), 'meta': cam.meta,
                      'skipped': getattr(cam, 'skipped', 0)}, data)
            elif cmd['do'] == 'close':
                if cam:
                    c, cam = cam, None
                    c.close()
                send({'ok': 1})
                break
        except CameraError as e:
            send({'error': str(e)})
        except Exception as e:  # noqa: BLE001
            send({'error': f'error: {e}'})
    if cam:
        cam.close()


def open_camera(conf, size=None, fps=0):
    return CameraProcess(conf, size, fps)


# ---- the service ----------------------------------------------------------------

# The longest a call waits for its answer (s, from the start of its job):
# a little under its caller's own wait (the Shell's Verify 15 s,
# smartStay.js's Presence 6 s; Settings waits 180 s for an Enroll, the PIN
# included, whose own limit is logic.ENROLL_TIMEOUT_S after its first
# frame). An attempt still running then ends with what it knows (a Verify
# 1 s before, see _verify), and a job whose thread hangs is answered by its
# watchdog (Service._watch).
VERIFY_ANSWER_S = 13.0
PRESENCE_ANSWER_S = 5.0
ENROLL_ANSWER_S = logic.ENROLL_TIMEOUT_S + 20.0

class Job:
    def __init__(self, kind, sender, user):
        self.kind = kind
        self.sender = sender
        self.user = user
        self.cancelled = threading.Event()
        self.shown = {}                     # LightShown: sequence id -> times
        self.light_at = {}                  # LightAt: (sequence id, stop) -> us
        self.shown_event = threading.Event()
        self.cam = None                     # its camera while on (the watchdog may kill it)
        self.done = threading.Event()       # its thread has ended
        self._answered = False
        self._answer_lock = threading.Lock()

    def claim(self):
        """True for the first one to answer the call: the job's thread, or
        its watchdog when the thread is late (then the thread's own answer
        is dropped)"""
        with self._answer_lock:
            if self._answered:
                return False
            self._answered = True
            return True


class LightRun:
    """the screen's light in one Verify (light.py): the room's light, the
    fill light, the glow's sequences and their answer"""

    SEQ_ID = 0

    def __init__(self):
        self.lux = None             # rough lux, from the first face (None: not known)
        self.face = None            # the face's linear brightness then
        self.exp = self.gain = None
        self.measured = False
        self.fill = False
        self.judge = light.FillJudge()  # the fill light: frame by frame until it decides
        self.need = False
        self.runs = 0
        self.seq = None             # the running sequence: dict
        self.result = None          # light.evaluate()'s dict of the last sequence
        self.stops = []

    def measure(self, r, meta):
        """the room's light from a frame with a face (once)"""
        face = light.face_brightness(r.get('cells'))
        if face is None:
            return False
        self.face = face
        self.exp, self.gain = meta.get('exp'), meta.get('gain')
        self.lux = light.ambient_lux(face, self.exp, self.gain)
        self.measured = True
        return True

    def start(self, geo, now):
        LightRun.SEQ_ID = (LightRun.SEQ_ID + 1) % 0xffffffff
        self.stops = light.make_plan()
        n = len(self.stops)
        # the longest it may take: every stop at its longest, every glide, the fades
        dur = (n * (light.LIGHT_HOLD_MAX_MS + light.LIGHT_GLIDE_MS + 150) + 600) / 1000
        self.seq = {'id': LightRun.SEQ_ID, 'geo': geo, 'frames': [], 't0': now, 'deadline': now + dur + 1.0,
                    'k': 0, 'count': 0, 'next': {}, 'read': 0, 'skipped': 0, 'eng': [], 'lag': []}
        self.runs += 1
        return {'id': LightRun.SEQ_ID, 'stops': self.stops, 'hold': light.LIGHT_HOLD_MS,
                'hold_max': light.LIGHT_HOLD_MAX_MS, 'glide': light.LIGHT_GLIDE_MS,
                'level': light.LIGHT_LEVEL, 'band': light.band_plan()}

    def frame(self, f, light_at, period):
        """a frame of the sequence (dict: ts, exp, cells): counted for the
        stop the band rests at; the stop k whose frames are all there, or None"""
        seq = self.seq
        seq['frames'].append(f)
        # (the Shell moved on by itself after hold_max: the stop it rests at now)
        while (seq['id'], seq['k'] + 1) in light_at:
            seq['k'] += 1
            seq['count'] = 0
        k = seq['k']
        if k >= len(self.stops) or k in seq['next']:
            return None
        arrive = light_at.get((seq['id'], k))
        if arrive is None or not f.get('cells'):
            return None
        if light.clean_after(f, arrive, period):
            seq['count'] += 1
        if seq['count'] >= light.LIGHT_FRAMES:
            seq['next'][k] = time.monotonic_ns() // 1000 - arrive
            seq['count'] = 0
            return k
        return None

    def finish(self, times, period):
        """the answer of the running sequence (times: the Shell's, or None)"""
        seq, self.seq = self.seq, None
        shown = [(a or None, b or None) for a, b in (times or [])]
        shown += [(None, None)] * (len(self.stops) - len(shown))
        per = light.assign(seq['frames'], shown[:len(self.stops)], period)
        t = time.monotonic()
        self.result = light.evaluate(self.stops, per, seq['geo'])
        self.result['ms'] = (time.monotonic() - t) * 1000
        # the sequence's timing: each stop's rest as painted (ms), the frames
        # read (and skipped as too old), the engine's time per frame, how old
        # a frame was when read, the camera's frame period
        holds = '/'.join(f'{(b - a) / 1000:.0f}' if a and b else '-' for a, b in shown[:len(self.stops)])
        eng = sorted(seq['eng'])
        lag = sorted(seq['lag'])
        self.timing = (f'holds {holds} ms, read {seq["read"]} skipped {seq["skipped"]}, engine '
                       f'{eng[len(eng) // 2] if eng else 0:.0f} ms, lag {lag[len(lag) // 2] if lag else 0:.0f} ms, '
                       f'period {period * 1000:.1f} ms')
        if TEST_LIGHT_DUMP:
            import pickle
            with open(os.path.join(TEST_LIGHT_DUMP, f'daemon-{seq["id"]:03d}.pickle'), 'wb') as f:
                pickle.dump({'name': f'daemon: sequence {seq["id"]}', 'stops': self.stops, 'per': per,
                             'geo': vars(seq['geo'])}, f)
        if times is None:
            self.result['fit'] = 'no times from the Shell'
        return self.result['decision']

    def summary(self):
        return light.summary(self.result if self.runs else None, self.lux, self.fill,
                             self.stops if self.runs else [], self.exp, self.gain, self.face,
                             getattr(self, 'timing', ''), self.judge.describe())


class Service:
    def __init__(self, bus):
        self.bus = bus
        self.conf = read_conf()
        apply_conf(self.conf)
        self.engine = Engine(self.conf)
        self.job = None
        self.lock = threading.Lock()
        self.turn = None          # the turn of the last face found
        self.presence_plain = False   # PRESENCE_SIZE/FPS failed once: SIZE
        self.cam_lock = threading.Lock()
        node = Gio.DBusNodeInfo.new_for_xml(XML)
        self.iface = node.interfaces[0]
        register = getattr(bus, 'register_object_with_closures2', None) or bus.register_object
        register(PATH, self.iface, self._call, None, None)
        threading.Thread(target=self._warm, daemon=True).start()

    def _warm(self):
        if find_models(self.conf)[0] is None:
            log('no models yet: face unlock waits for them (Settings, Face and Unlock)')
            return
        CameraProcess.prepare()
        try:
            self.engine.start()
        except Exception as e:  # noqa: BLE001
            log(f'engine: {e}')

    # -- who calls ------------------------------------------------------------
    def _uid(self, sender):
        r = self.bus.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
                               'GetConnectionUnixUser', GLib.Variant('(s)', (sender,)),
                               GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, 2000, None)
        return r.unpack()[0]

    def _polkit(self, sender, action, interactive, done):
        """done(allowed) once polkit has answered (asynchronously: an
        interactive check waits for the person's PIN)"""
        if TEST_BUS:
            GLib.idle_add(lambda: done(os.environ.get('A13_FACE_TEST_DENY') != action) and False)
            return
        subject = ('system-bus-name', {'name': GLib.Variant('s', sender)})
        args = GLib.Variant('((sa{sv})sa{ss}us)', (subject, action, {}, 1 if interactive else 0, ''))

        def answered(bus, result):
            try:
                r = bus.call_finish(result).unpack()[0]
                done(bool(r[0]))
            except GLib.Error as e:
                log(f'polkit: {e.message}')
                done(False)
        self.bus.call('org.freedesktop.PolicyKit1', '/org/freedesktop/PolicyKit1/Authority',
                      'org.freedesktop.PolicyKit1.Authority', 'CheckAuthorization', args,
                      GLib.VariantType('((bba{ss}))'), Gio.DBusCallFlags.NONE,
                      120000 if interactive else 5000, None, answered)

    def _check(self, sender, user, inv):
        """the caller may act for `user`: True, or the error is returned"""
        if not valid_user(user):
            inv.return_dbus_error('org.a13.Face.Error.User', 'no such user')
            return False
        try:
            uid = self._uid(sender)
            name = pwd.getpwnam(user)
        except (KeyError, GLib.Error):
            inv.return_dbus_error('org.a13.Face.Error.User', 'no such user')
            return False
        if uid != 0 and uid != name.pw_uid:
            inv.return_dbus_error('org.freedesktop.DBus.Error.AccessDenied', 'not your face')
            return False
        return True

    def _signal(self, sender, name, args):
        try:
            self.bus.emit_signal(sender, PATH, IFACE, name, args)
        except GLib.Error:
            pass

    # -- methods -----------------------------------------------------------------
    def _call(self, bus, sender, path, iface, method, params, inv):
        args = params.unpack()
        try:
            getattr(self, f'm_{method}')(sender, inv, *args)
        except Exception as e:  # noqa: BLE001
            log(f'{method}: {e}')
            inv.return_dbus_error('org.a13.Face.Error.Failed', str(e))

    def m_Available(self, sender, inv, user):
        if not self._check(sender, user, inv):
            return
        self.conf = read_conf()
        inv.return_value(GLib.Variant('(s)', (availability(user, self.conf),)))

    def m_List(self, sender, inv, user):
        if not self._check(sender, user, inv):
            return
        faces = load_faces(user)
        inv.return_value(GLib.Variant('(a(ix))', ([(k, int(v.get('added', 0))) for k, v in sorted(faces.items())],)))

    def m_LightShown(self, sender, inv, seq_id, times):
        job = self.job
        if job and job.kind == 'verify' and job.sender == sender:
            job.shown[seq_id] = [(int(a), int(b)) for a, b in times]
            job.shown_event.set()
        inv.return_value(None)

    def m_LightAt(self, sender, inv, seq_id, k, at):
        job = self.job
        if job and job.kind == 'verify' and job.sender == sender:
            job.light_at[(seq_id, k)] = int(at)
        inv.return_value(None)

    def m_Presence(self, sender, inv):
        def allowed(ok):
            if not ok:
                inv.return_value(GLib.Variant('(s)', ('denied',)))
                return
            conf = read_conf()
            if conf.get('PRESENCE', 'yes') != 'yes' or find_models(conf)[0] is None:
                inv.return_value(GLib.Variant('(s)', ('off',)))
                return
            job = self._take('presence', sender, None)
            if not job:
                inv.return_value(GLib.Variant('(s)', ('busy',)))
                return
            threading.Thread(target=self._presence, args=(job, inv, conf), daemon=True).start()
        self._polkit(sender, 'org.a13.face.presence', False, allowed)

    def m_Cancel(self, sender, inv):
        job = self.job
        if job and (job.sender == sender or self._uid(sender) == 0):
            job.cancelled.set()
        inv.return_value(None)

    def m_Verify(self, sender, inv, user):
        if not self._check(sender, user, inv):
            return

        def allowed(ok):
            if not ok:
                inv.return_value(GLib.Variant('(s)', ('denied',)))
                return
            self.conf = read_conf()
            apply_conf(self.conf)
            state = availability(user, self.conf)
            if state != 'ready':
                inv.return_value(GLib.Variant('(s)', (state,)))
                return
            job = self._take('verify', sender, user)
            if not job:
                inv.return_value(GLib.Variant('(s)', ('busy',)))
                return
            threading.Thread(target=self._verify, args=(job, inv), daemon=True).start()
        self._polkit(sender, 'org.a13.face.verify', False, allowed)

    def m_Enroll(self, sender, inv, user, slot, fd_index):
        if not self._check(sender, user, inv):
            return
        fds = inv.get_message().get_unix_fd_list()
        fd = fds.get(fd_index) if fds and fd_index >= 0 else -1
        if not 1 <= slot <= int(self.conf['SLOTS']):
            inv.return_dbus_error('org.a13.Face.Error.Slot', 'no such slot')
            return

        def allowed(ok):
            if not ok:
                if fd >= 0:
                    os.close(fd)
                inv.return_value(GLib.Variant('(s)', ('denied',)))
                return
            self.conf = read_conf()
            if find_models(self.conf)[0] is None:
                if fd >= 0:
                    os.close(fd)
                inv.return_value(GLib.Variant('(s)', ('no-models',)))
                return
            job = self._take('enroll', sender, user)
            if not job:
                if fd >= 0:
                    os.close(fd)
                inv.return_value(GLib.Variant('(s)', ('busy',)))
                return
            threading.Thread(target=self._enroll, args=(job, inv, slot, fd), daemon=True).start()
        self._polkit(sender, 'org.a13.face.enroll', True, allowed)

    def m_Remove(self, sender, inv, user, slot):
        if not self._check(sender, user, inv):
            return

        def allowed(ok):
            if not ok:
                inv.return_dbus_error('org.freedesktop.DBus.Error.AccessDenied', 'denied')
                return
            faces = load_faces(user)
            faces.pop(slot, None)
            save_faces(user, faces)
            log(f'{user}: face {slot} removed')
            inv.return_value(None)
        self._polkit(sender, 'org.a13.face.enroll', True, allowed)

    def m_Models(self, sender, inv):
        self.conf = read_conf()

        def answer():
            paths, source = find_models(self.conf)
            if paths is None:
                state = 'missing'
            elif self.engine.p and self.engine.p.poll() is None:
                state = 'ready'
            else:
                state = 'broken' if engine_loads(paths) else 'ready'
            GLib.idle_add(lambda: inv.return_value(GLib.Variant('(ss)', (state, source))) and False)
        threading.Thread(target=answer, daemon=True).start()

    def m_AddModels(self, sender, inv, i1, i2):
        fds = inv.get_message().get_unix_fd_list()
        got = [fds.get(i) if fds and i >= 0 else -1 for i in (i1, i2)]

        def close():
            for fd in got:
                if fd >= 0:
                    os.close(fd)

        def allowed(ok):
            if not ok:
                close()
                inv.return_value(GLib.Variant('(s)', ('denied',)))
                return
            job = self._take('models', sender, None)
            if not job:
                close()
                inv.return_value(GLib.Variant('(s)', ('busy',)))
                return

            def run():
                try:
                    result = self._add_models(got)
                except Exception as e:  # noqa: BLE001
                    log(f'models: {e}')
                    result = 'invalid'
                finally:
                    close()
                    self._release(job)
                GLib.idle_add(lambda: inv.return_value(GLib.Variant('(s)', (result,))) and False)
            threading.Thread(target=run, daemon=True).start()
        if min(got) < 0:
            close()
            inv.return_dbus_error('org.freedesktop.DBus.Error.InvalidArgs', 'two files')
            return
        self._polkit(sender, 'org.a13.face.enroll', True, allowed)

    def m_RemoveModels(self, sender, inv):
        def allowed(ok):
            if not ok:
                inv.return_value(GLib.Variant('(s)', ('denied',)))
                return
            job = self._take('models', sender, None)
            if not job:
                inv.return_value(GLib.Variant('(s)', ('busy',)))
                return
            try:
                self.engine.stop()
                d = read_conf()['MODELS']
                for n in MODEL_FILES:
                    try:
                        os.unlink(os.path.join(d, n))
                    except FileNotFoundError:
                        pass
                log('models removed')
            finally:
                self._release(job)
            inv.return_value(GLib.Variant('(s)', ('done',)))
        self._polkit(sender, 'org.a13.face.enroll', True, allowed)

    def _add_models(self, fds):
        """the two files into MODELS/.new, tried in both orders; kept
        (renamed into place) only when the engine loads them"""
        self.conf = read_conf()
        d = self.conf['MODELS']
        new = os.path.join(d, '.new')
        os.makedirs(d, mode=0o755, exist_ok=True)
        os.chmod(d, 0o755)
        shutil.rmtree(new, ignore_errors=True)
        os.mkdir(new, 0o700)
        try:
            tmp = []
            for k, fd in enumerate(fds):
                path = os.path.join(new, f'{k}.onnx')
                size = 0
                try:
                    os.lseek(fd, 0, os.SEEK_SET)
                except OSError:
                    pass            # a pipe: read as it comes
                with open(path, 'wb') as out:
                    while True:
                        b = os.read(fd, 1 << 20)
                        if not b:
                            break
                        size += len(b)
                        if size > MODEL_MAX:
                            return 'too-big'
                        out.write(b)
                if size == 0:
                    return 'invalid'
                tmp.append(path)
            for first, second in ((0, 1), (1, 0)):
                paths = (tmp[first], tmp[second])
                why = engine_loads(paths)
                if not why:
                    break
                log(f'models: not in this order: {why}')
            else:
                return 'invalid'
            self.engine.stop()
            for src, n in zip(paths, MODEL_FILES):
                os.chmod(src, 0o644)
                os.replace(src, os.path.join(d, n))
        finally:
            shutil.rmtree(new, ignore_errors=True)
        log('models added')
        threading.Thread(target=self._warm, daemon=True).start()
        return 'done'

    # -- the jobs --------------------------------------------------------------------
    def _take(self, kind, sender, user):
        with self.lock:
            if self.job:
                if self.job.kind == 'verify' and kind == 'verify':
                    # a new attempt replaces the old one (the curtain lifted again)
                    self.job.cancelled.set()
                elif self.job.kind == 'presence' and kind != 'presence':
                    # the lock screen's unlock and an enrolment come first: the
                    # presence check gives the camera up at its next frame
                    self.job.cancelled.set()
                else:
                    return None
            # wait for the old attempt to let the camera go
            self.job = Job(kind, sender, user)
            return self.job

    def _release(self, job):
        with self.lock:
            if self.job is job:
                self.job = None

    def _watch(self, job, inv, limit, status=False):
        """the job's watchdog: if its thread has not answered `limit` s
        after it began (something below it hangs: libcamera, the engine),
        the call gets 'camera' now, before its caller stops waiting, and
        the job is ended: cancelled, its camera process killed, and the
        engine killed too if the thread is still not done 2 s later (it
        starts again at the next frame). The thread's own answer is then
        dropped. status: the Status signal with the result too (Verify)"""
        def fire():
            if job.done.is_set() or not job.claim():
                return
            log(f'{job.kind}: no answer after {limit:.0f} s: camera (its camera stopped)')
            job.cancelled.set()
            cam = job.cam
            if cam:
                cam.kill()
            if status:
                self._signal(job.sender, 'Status', GLib.Variant('(ss)', ('camera', '')))
            GLib.idle_add(lambda: inv.return_value(GLib.Variant('(s)', ('camera',))) and False)
            if not job.done.wait(2.0):
                log(f'{job.kind}: still not done: the engine stopped')
                self.engine.kill()
        t = threading.Timer(limit, fire)
        t.daemon = True
        t.start()
        return t

    def _turns(self):
        turns = self.conf['TURNS'].split(',')
        if self.turn and str(self.turn) in turns:
            turns.remove(str(self.turn))
            turns.insert(0, str(self.turn))
        return ','.join(turns)

    def _signal_json(self, job, state, data):
        self._signal(job.sender, 'Status', GLib.Variant('(ss)', (state, json.dumps(data))))

    def _verify(self, job, inv):
        t0 = time.monotonic()
        watch = self._watch(job, inv, VERIFY_ANSWER_S, status=True)
        # (the attempt ends with what it knows before the Shell stops
        # waiting: a long light sequence, frames that come slowly)
        hard = t0 + VERIFY_ANSWER_S - 1.0
        result, info = 'failed', ''
        cam = None
        v = logic.Verify({k: f['emb'] for k, f in load_faces(job.user).items()})
        lt = LightRun()
        have = False
        last = None
        locked_turn = None
        frames = 0
        last_full = None            # (engine answer, upright size) of the last frame with a face
        try:
            # an attempt that replaced another one waits for it to let the
            # camera go
            if not self.cam_lock.acquire(timeout=3):
                raise CameraError('still in use')
            have = True
            cam = job.cam = open_camera(self.conf)
            self._signal(job.sender, 'Status', GLib.Variant('(ss)', ('looking', '')))
            first = None
            reset = True
            while not job.cancelled.is_set():
                if time.monotonic() > hard:
                    result = 'failed' if v.seen else 'no-face'
                    v.reason = v.reason or 'out of time'
                    break
                if lt.seq:
                    # the glow's sequence: every frame, fast (no detection,
                    # no description): the face's cells, carried along
                    period = cam.meta.get('period') or 1 / 30
                    frame = cam.read(newest=False, max_lag=2.5 * period)
                    meta = dict(cam.meta)
                    frames += 1
                    seq = lt.seq
                    seq['read'] += 1
                    seq['skipped'] += getattr(cam, 'skipped', 0)
                    seq['lag'].append((time.monotonic_ns() - meta['ts']) / 1e6)
                    r = self.engine.frame(frame, str(locked_turn), 16 | 256 | 512)
                    if r.get('ms'):
                        seq['eng'].append(r['ms'][0])
                    done_k = lt.frame({'ts': meta['ts'], 'exp': meta.get('exp'), 'cells': r.get('cells')},
                                      job.light_at, meta.get('period') or period)
                    if done_k is not None:
                        # this stop's frames are in: the band moves on
                        self._signal_json(job, 'light-next', {'id': seq['id'], 'k': done_k})
                    sid = seq['id']
                    if sid in job.shown or time.monotonic() > seq['deadline']:
                        took = time.monotonic() - lt.seq['t0']
                        decision = lt.finish(job.shown.get(sid), meta.get('period') or 1 / 30)
                        v.extra_s += took
                        v.light_busy = False
                        # the following starts anew: its points went through
                        # the glow's changing light
                        reset = True
                        if decision in ('frames', 'weak', 'none') and lt.runs < 2:
                            # the stops were not seen (the Shell late, the
                            # face lost), the relief hardly above the noise,
                            # or no answer (the face moved, a blink): once
                            # more, with stops drawn anew
                            g = lt.result
                            log(f'{job.user}: light again ({decision}: '
                                f'{g["fit"] or "frames " + str(g["frames"])})')
                        else:
                            v.light = decision
                    continue
                frame = cam.read()
                meta = dict(cam.meta)
                first = first or time.monotonic()
                frames += 1
                # the face's points followed (the turn's test, and where the
                # eyes are), the eyes measured, the light cells
                flags = 1 | 16 | 64 | 256 | (32 if reset else 0)
                if locked_turn is None:
                    flags |= 8
                r = self.engine.frame(frame, str(locked_turn) if locked_turn is not None else self._turns(), flags)
                r['frame_w'] = frame[0] if r['rot'] in (0, 180) else frame[1]
                face = r.get('face')
                if face and face['score'] >= 0.85 and locked_turn is None:
                    locked_turn = self.turn = r['rot']
                # the room's light: fill the face, run the glow?
                if face and face['score'] >= 0.85 and r.get('cells') and not lt.measured:
                    lt.measure(r, meta)
                    # (a face found only with the fill light on: a dark room)
                    lt.need = light.wants_light(0.0 if lt.fill else lt.lux)
                    v.light_need = lt.need
                # the fill light: decided over the first frames, as the
                # camera's exposure finds the room's light (light.FillJudge)
                if lt.judge.decision is None:
                    bright = light.face_brightness(r.get('cells')) \
                        if face and face['score'] >= 0.85 else None
                    if lt.judge.feed(meta['ts'] / 1e6, meta.get('exp'), meta.get('gain'), bright,
                                     r.get('luma')) == 'fill':
                        lt.fill = True
                        self._signal_json(job, 'fill', {'level': light.FILL_LEVEL})
                if face and r.get('cellgeo'):
                    up = (frame[0], frame[1]) if r['rot'] in (0, 180) else (frame[1], frame[0])
                    last_full = (r, up)
                state, text = v.feed(r)
                reset = v.reset_motion
                if state not in ('ok', 'failed', 'no-face') and lt.need and v.light is None and \
                        lt.seq is None and lt.runs < 2 and face and face['score'] >= 0.85 and \
                        r.get('cellgeo') and not reset and locked_turn is not None:
                    geo = light.Geometry(r['cellgeo'], last_full[1], locked_turn)
                    plan = lt.start(geo, time.monotonic())
                    v.light_busy = True
                    self._signal_json(job, 'light', plan)
                    state, text = ('looking', '')
                if (state, text) != last and state in ('looking', 'hint'):
                    self._signal(job.sender, 'Status', GLib.Variant('(ss)', (state, text)))
                last = (state, text)
                if state in ('ok', 'failed', 'no-face'):
                    result = state
                    break
            else:
                result = 'cancelled'
            info = (f'{frames} frames, first after {((first or t0) - t0) * 1000:.0f} ms, best match '
                    f'{v.best:.2f}, motion {v.best_res:.4f}, turn {locked_turn}, live {logic.LIVE}'
                    f'{": " + v.live_by if v.live_by else ""}')
        except CameraError as e:
            result, info = 'camera', str(e)
        except Exception as e:  # noqa: BLE001
            result, info = 'camera', f'error: {e}'
        finally:
            job.cam = None
            if cam:
                cam.close()
            if have:
                self.cam_lock.release()
            self._release(job)
            watch.cancel()
            job.done.set()
        # (an attempt its watchdog already answered tells nobody, and its
        # failure does not count: the person was told 'camera')
        answer = job.claim()
        if result == 'failed' and answer:
            n = add_failure(job.user)
            info += f', {v.reason}, failure {n} of {self.conf["FAILURES"]}'
        log(f'{job.user}: verify {result} in {(time.monotonic() - t0) * 1000:.0f} ms ({info})'
            f'{"" if answer else ", answered camera before"}')
        # the wink's numbers for calibrating it on the phone (no picture: only
        # these numbers): each eye's open level, its lowest score and their
        # share, the frames judged, the result, the best match
        log(f'{job.user}: eyes {v.eyes_summary()}, match {v.best:.2f}')
        # the screen's light: the room's light, the answer per face region,
        # the models' scores, the decision (for tuning light.py's numbers)
        log(f'{job.user}: light {lt.summary()}, verify {result}')
        if not answer:
            return
        # (this Status ends the fill light and the glow in the Shell, too)
        self._signal(job.sender, 'Status', GLib.Variant('(ss)', (result, '')))
        GLib.idle_add(lambda: inv.return_value(GLib.Variant('(s)', (result,))) and False)

    def _presence(self, job, inv, conf):
        """the camera for a moment: any face looking at the screen? Nothing
        of the frames is kept, nothing about the face is logged"""
        t0 = time.monotonic()
        watch = self._watch(job, inv, PRESENCE_ANSWER_S)
        result = 'no'
        cam = None
        have = False
        frames = 0
        on = first = None
        try:
            short, longest = float(conf['PRESENCE_S']), float(conf['PRESENCE_MAX_S'])
        except (KeyError, ValueError):
            short, longest = 0.6, 1.2
        size = conf.get('PRESENCE_SIZE') or conf['SIZE']
        try:
            fps = float(conf.get('PRESENCE_FPS') or 0)
        except ValueError:
            fps = 0
        small = (size, fps) != (conf['SIZE'], 0)
        if small and self.presence_plain:
            size, fps, small = conf['SIZE'], 0, False
        try:
            # (never waits: a Verify or an Enroll holds the camera, or one
            # is letting it go)
            if not self.cam_lock.acquire(blocking=False):
                result = 'busy'
                raise StopIteration
            have = True
            cam = job.cam = open_camera(conf, size, fps)
            on = time.monotonic()
            while not job.cancelled.is_set():
                t = time.monotonic()
                end = min(on + longest, (first + short) if first else on + longest)
                if t >= end:
                    break
                try:
                    # (short waits: a cancel by a Verify is seen soon)
                    frame = cam.read(timeout=min(0.3, max(0.05, end - t)))
                except CameraError as e:
                    if str(e) == 'no frame':
                        continue        # not yet: the loop's clock decides
                    raise
                first = first or time.monotonic()
                frames += 1
                r = self.engine.frame(frame, self._turns(), 0)
                r['frame_w'] = frame[0] if r['rot'] in (0, 180) else frame[1]
                if looking(r, conf):
                    self.turn = r['rot']
                    result = 'yes'
                    break
            if job.cancelled.is_set():
                # (a Verify or an Enroll came: the screen is locked or the
                # camera is wanted; the answer no longer matters)
                result = 'busy'
            elif not frames:
                raise CameraError('no frame')
        except StopIteration:
            pass
        except CameraError as e:
            result = 'camera'
            log(f'presence: camera: {e}')
            if small and str(e) not in ('busy', 'start') and not frames and not isinstance(e, CameraDied):
                # (the small size or the rate refused, not the camera busy
                # elsewhere or its process dead: the plain size from now on)
                self.presence_plain = True
                log(f'presence: {size} at {fps:g} fps failed: {conf["SIZE"]} from now on')
        except Exception as e:  # noqa: BLE001
            result = 'camera'
            log(f'presence: {e}')
        finally:
            job.cam = None
            if cam:
                cam.close()
            off = time.monotonic()
            if have:
                self.cam_lock.release()
            self._release(job)
            watch.cancel()
            job.done.set()
        answer = job.claim()
        cam_ms = (off - on) * 1000 if on else 0
        log(f'presence {result} in {(time.monotonic() - t0) * 1000:.0f} ms (camera on {cam_ms:.0f} ms, '
            f'first frame after {((first or off) - (on or t0)) * 1000:.0f} ms, {frames} frames, {size})'
            f'{"" if answer else ", answered camera before"}')
        if answer:
            GLib.idle_add(lambda: inv.return_value(GLib.Variant('(s)', (result,))) and False)

    def _enroll(self, job, inv, slot, fd):
        t0 = time.monotonic()
        watch = self._watch(job, inv, ENROLL_ANSWER_S)
        hard = t0 + ENROLL_ANSWER_S - 5.0
        result = 'failed'
        cam = None
        others = {k: v['emb'] for k, v in load_faces(job.user).items() if k != slot}
        en = logic.Enroll(others)
        pending = b''               # the rest of a picture the pipe did not take
        if fd >= 0:
            fl = fcntl.fcntl(fd, fcntl.F_GETFL)
            fcntl.fcntl(fd, fcntl.F_SETFL, fl | os.O_NONBLOCK)
            try:
                fcntl.fcntl(fd, 1031, 1 << 20)     # F_SETPIPE_SZ: a few pictures
            except OSError:
                pass
        have = False
        try:
            if not self.cam_lock.acquire(timeout=3):
                raise CameraError('still in use')
            have = True
            cam = job.cam = open_camera(self.conf)
            last = None
            reset = True
            locked_turn = None
            while not job.cancelled.is_set():
                if time.monotonic() > hard:
                    # (frames that come too slowly for logic.Enroll's own
                    # limit to be reached in time)
                    result = 'failed:timeout'
                    break
                frame = cam.read()
                flags = 1 | 2 | 16 | (32 if reset else 0) | (8 if locked_turn is None else 0)
                r = self.engine.frame(frame, str(locked_turn) if locked_turn is not None else self._turns(), flags)
                r['frame_w'] = frame[0] if r['rot'] in (0, 180) else frame[1]
                if r.get('face') and r['face']['score'] >= 0.85 and locked_turn is None:
                    locked_turn = self.turn = r['rot']
                if fd >= 0 and 'preview' in r:
                    # whole pictures only: the rest of one first, a new one
                    # only when the pipe has taken it (else this one is skipped)
                    pw, ph, data = r['preview']
                    try:
                        if pending:
                            pending = pending[os.write(fd, pending):]
                        if not pending:
                            pic = b'A13P' + struct.pack('<HH', pw, ph) + data
                            pending = pic[os.write(fd, pic):]
                    except BlockingIOError:
                        pass
                    except OSError as e:
                        if e.errno == errno.EPIPE:
                            job.cancelled.set()
                step, text, progress = en.feed(r)
                reset = en.reset_motion
                if (step, text, round(progress, 2)) != last:
                    self._signal(job.sender, 'EnrollStatus', GLib.Variant('(ssd)', (step, text, progress)))
                    last = (step, text, round(progress, 2))
                if step == 'done':
                    faces = load_faces(job.user)
                    faces[slot] = {'added': int(time.time()),
                                   'emb': [[round(x, 5) for x in e] for e in en.kept]}
                    save_faces(job.user, faces)
                    result = 'done'
                    break
                if step == 'failed':
                    result = f'failed:{en.reason}'
                    break
            else:
                result = 'cancelled'
        except CameraError as e:
            result = 'camera'
            log(f'camera: {e}')
        except Exception as e:  # noqa: BLE001
            result = 'camera'
            log(f'enroll: {e}')
        finally:
            job.cam = None
            if cam:
                cam.close()
            if have:
                self.cam_lock.release()
            if fd >= 0:
                os.close(fd)
            self._release(job)
            watch.cancel()
            job.done.set()
        answer = job.claim()
        log(f'{job.user}: enroll slot {slot} {result} in {(time.monotonic() - t0):.1f} s '
            f'({len(en.kept)} descriptions, motion {en.best_res:.4f})'
            f'{"" if answer else ", answered camera before"}')
        if answer:
            GLib.idle_add(lambda: inv.return_value(GLib.Variant('(s)', (result,))) and False)


def main():
    # (GStreamer and libcamera only in the camera process: camera_main)
    loop = GLib.MainLoop()
    if TEST_BUS:
        bus = Gio.DBusConnection.new_for_address_sync(
            TEST_BUS, Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
            Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, None, None)
    else:
        bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
    Service(bus)

    def lost(*_):
        log('lost the bus name')
        loop.quit()
    Gio.bus_own_name_on_connection(bus, NAME, Gio.BusNameOwnerFlags.NONE, None, lost)
    log('ready')
    loop.run()


if __name__ == '__main__':
    if sys.argv[1:] == ['--camera']:
        camera_main()
    else:
        main()
