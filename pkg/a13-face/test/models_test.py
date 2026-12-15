# SPDX-License-Identifier: GPL-2.0-or-later
# a13-faced's models on the PC (not shipped): the real service and
# a13-face-models on a private bus (no polkit there: A13_FACE_TEST_BUS),
# with a stand-in engine that "loads" a detector file starting with DET
# and a recognizer file starting with REC (the real engine's check of the
# models: pkg/a13-face/engine.cpp). Missing models, adding (either order,
# refused junk), the system's models, broken ones, removing, the PIN
# refused; face unlock without models never runs the camera: Available
# 'no-models', Enroll 'no-models', Presence 'off'.
# Usage: python3 models_test.py [WORKDIR]   (default: a new temp directory)
import os
import shutil
import subprocess
import sys
import tempfile
import time

import gi
gi.require_version('Gio', '2.0')
from gi.repository import Gio, GLib  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
LIB = os.path.join(HERE, '..', '..', '..', 'image', 'overlay', 'usr', 'lib', 'a13-face')
DAEMON = os.path.join(LIB, 'a13faced.py')
CLI = os.path.join(LIB, 'a13-face-models')
USER = GLib.get_user_name()
fails = 0

FAKE_ENGINE = '''#!/usr/bin/python3
import sys
det, rec = sys.argv[1:3]
if open(det, 'rb').read(3) != b'DET':
    print('E models: not a detector'); sys.exit(1)
if open(rec, 'rb').read(3) != b'REC':
    print('E models: not a recognizer'); sys.exit(1)
print('I ready 1 ms, 1 threads', flush=True)
for line in sys.stdin:
    if line.startswith('Q'):
        break
'''


def check(name, ok, extra=''):
    global fails
    print(f'{"PASS" if ok else "FAIL"} {name} {extra}', flush=True)
    if not ok:
        fails += 1


class Daemon:
    def __init__(self, work, env_extra=None):
        self.work = work
        self.addr = f'unix:path={work}/bus'
        env = dict(os.environ, A13_FACE_TEST_BUS=self.addr, A13_FACE_STATE=f'{work}/state',
                   A13_FACE_RUN=f'{work}/run', A13_FACE_CONF=f'{work}/a13-face.conf',
                   A13_FACE_ENGINE=f'{work}/engine', A13_FACE_FRAMES=f'{work}/frames', **(env_extra or {}))
        self.log = open(f'{work}/daemon.log', 'a')
        self.p = subprocess.Popen([sys.executable, '-I', DAEMON], env=env, stdout=self.log,
                                  stderr=subprocess.STDOUT)
        self.bus = Gio.DBusConnection.new_for_address_sync(
            self.addr, Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
            Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, None, None)
        for _ in range(100):
            try:
                self.bus.call_sync('org.a13.Face', '/org/a13/Face', 'org.freedesktop.DBus.Peer', 'Ping', None,
                                   None, Gio.DBusCallFlags.NO_AUTO_START, 500, None)
                return
            except GLib.Error:
                time.sleep(0.1)
        raise RuntimeError('the service did not start')

    def call(self, method, args=None, out='(s)', fds=None):
        if fds is None:
            return self.bus.call_sync('org.a13.Face', '/org/a13/Face', 'org.a13.Face1', method, args,
                                      GLib.VariantType(out), Gio.DBusCallFlags.NONE, 30000, None).unpack()
        r, _ = self.bus.call_with_unix_fd_list_sync('org.a13.Face', '/org/a13/Face', 'org.a13.Face1', method,
                                                    args, GLib.VariantType(out), Gio.DBusCallFlags.NONE, 30000,
                                                    fds, None)
        return r.unpack()

    def add(self, a, b):
        fds = Gio.UnixFDList.new()
        for f in (a, b):
            fd = os.open(f, os.O_RDONLY)
            fds.append(fd)
            os.close(fd)
        return self.call('AddModels', GLib.Variant('(hh)', (0, 1)), '(s)', fds)[0]

    def stop(self):
        self.p.terminate()
        self.p.wait(timeout=10)


def cli(work, *args):
    env = dict(os.environ, A13_FACE_TEST_BUS=f'unix:path={work}/bus')
    p = subprocess.run([sys.executable, '-I', CLI, *args], env=env, capture_output=True, text=True, timeout=60)
    return p.returncode, (p.stdout + p.stderr).strip().splitlines()[-1:]


def write(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb') as f:
        f.write(data)


def main():
    work = sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp(prefix='a13-face-models.')
    shutil.rmtree(work, ignore_errors=True)
    os.makedirs(f'{work}/run/pin', mode=0o700)
    os.makedirs(f'{work}/run/fail', mode=0o700)
    os.makedirs(f'{work}/frames/empty')
    models, system = f'{work}/state/models', f'{work}/system'
    with open(f'{work}/a13-face.conf', 'w') as f:
        f.write(f'SYSTEM_MODELS={system}\nLIGHT=off\n')
    write(f'{work}/engine', FAKE_ENGINE.encode())
    os.chmod(f'{work}/engine', 0o755)
    write(f'{work}/in/det.onnx', b'DET' + b'\0' * 1000)
    write(f'{work}/in/rec.onnx', b'REC' + b'\0' * 1000)
    write(f'{work}/in/junk.onnx', b'JUNK')
    write(f'{work}/in/empty.onnx', b'')
    with open(f'{work}/bus.conf', 'w') as f:
        f.write(f'''<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>unix:path={work}/bus</listen><auth>EXTERNAL</auth>
<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/>
<allow own="*"/></policy></busconfig>''')
    busd = subprocess.Popen(['dbus-daemon', '--config-file', f'{work}/bus.conf', '--nofork', '--nopidfile'])
    time.sleep(0.3)
    d = None
    try:
        d = Daemon(work)
        # no models: nothing of face unlock runs, the lock screen asks for the PIN
        check('missing: Models', d.call('Models', None, '(ss)') == ('missing', ''))
        check('missing: Available', d.call('Available', GLib.Variant('(s)', (USER,)))[0] == 'no-models')
        check('missing: Presence off', d.call('Presence')[0] == 'off')
        check('missing: Verify', d.call('Verify', GLib.Variant('(s)', (USER,)))[0] == 'no-models')
        fds = Gio.UnixFDList.new()
        r, w = os.pipe()
        fds.append(w)
        os.close(w)
        check('missing: Enroll', d.call('Enroll', GLib.Variant('(sih)', (USER, 1, 0)), '(s)', fds)[0] == 'no-models')
        os.close(r)
        rc, out = cli(work)
        check('missing: a13-face-models', rc == 1 and out and out[0].startswith('missing'), out)

        # refused: junk, an empty file, the same detector twice; nothing left behind
        check('junk refused', d.add(f'{work}/in/junk.onnx', f'{work}/in/rec.onnx') == 'invalid')
        check('empty refused', d.add(f'{work}/in/det.onnx', f'{work}/in/empty.onnx') == 'invalid')
        check('two detectors refused', d.add(f'{work}/in/det.onnx', f'{work}/in/det.onnx') == 'invalid')
        check('nothing kept', not os.path.isdir(models) or os.listdir(models) == [], os.listdir(models)
              if os.path.isdir(models) else '')
        check('still missing', d.call('Models', None, '(ss)') == ('missing', ''))

        # added, in the other order: sorted out by loading them
        check('added (recognizer first)', d.add(f'{work}/in/rec.onnx', f'{work}/in/det.onnx') == 'done')
        ok = (open(f'{models}/detector.onnx', 'rb').read(3) == b'DET' and
              open(f'{models}/recognizer.onnx', 'rb').read(3) == b'REC')
        check('kept as detector.onnx and recognizer.onnx', ok, sorted(os.listdir(models)))
        check('ready (added)', d.call('Models', None, '(ss)') == ('ready', 'added'))
        check('available: no face yet', d.call('Available', GLib.Variant('(s)', (USER,)))[0] == 'none')
        rc, out = cli(work)
        check('a13-face-models: ready', rc == 0 and out and out[0].startswith('ready'), out)

        # removed
        check('removed', d.call('RemoveModels')[0] == 'done')
        check('missing again', d.call('Models', None, '(ss)') == ('missing', ''))

        # the command line adds them too
        rc, out = cli(work, 'add', f'{work}/in/det.onnx', f'{work}/in/rec.onnx')
        check('a13-face-models add', rc == 0 and out == ['done'], out)
        rc, out = cli(work, 'add', f'{work}/in/junk.onnx', f'{work}/in/rec.onnx')
        check('a13-face-models add junk', rc == 1 and out and out[0].startswith('not added'), out)
        check('the good ones stay', d.call('Models', None, '(ss)') == ('ready', 'added'))
        rc, out = cli(work, 'add', f'{work}/in/nothing.onnx', f'{work}/in/rec.onnx')
        check('a13-face-models add: no such file', rc == 1, out)
        rc, out = cli(work, 'remove')
        check('a13-face-models remove', rc == 0 and out == ['done'], out)

        # the system's models (a package of the phone's own), then broken ones
        write(f'{system}/detector.onnx', b'DET')
        write(f'{system}/recognizer.onnx', b'REC')
        check("the system's", d.call('Models', None, '(ss)') == ('ready', 'system'))
        check("remove keeps the system's", d.call('RemoveModels')[0] == 'done' and
              d.call('Models', None, '(ss)') == ('ready', 'system'))
        write(f'{system}/recognizer.onnx', b'XXX')
        check('broken', d.call('Models', None, '(ss)') == ('broken', 'system'))
        rc, out = cli(work)
        check('a13-face-models: broken', rc == 1 and out and out[0].startswith('broken'), out)
        shutil.rmtree(system)
        d.stop()

        # the PIN not given: nothing changes
        d = Daemon(work, {'A13_FACE_TEST_DENY': 'org.a13.face.enroll'})
        check('denied: add', d.add(f'{work}/in/det.onnx', f'{work}/in/rec.onnx') == 'denied')
        check('denied: nothing added', d.call('Models', None, '(ss)') == ('missing', ''))
        rc, out = cli(work, 'remove')
        check('denied: remove', rc == 1 and out and 'PIN' in out[0], out)
    finally:
        if d:
            d.stop()
        busd.terminate()
        busd.wait(timeout=10)
    print(f'== {fails} failed')
    if fails:
        print(f'the service log: {work}/daemon.log')
    else:
        shutil.rmtree(work, ignore_errors=True)
    return 1 if fails else 0


if __name__ == '__main__':
    sys.exit(main())
