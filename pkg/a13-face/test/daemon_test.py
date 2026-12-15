# SPDX-License-Identifier: GPL-2.0-or-later
# a13-faced end to end on the PC (not shipped): the real service on a
# private bus (no polkit there: A13_FACE_TEST_BUS), the real engine, a fake
# camera playing the frame sets of frames.py, the rules with their files in
# a temporary state and run directory.
# The screen's light: this test stands in for the Shell. It answers the
# daemon's Status 'light' by "showing" the stops (it writes the stop shown
# into the file A13_FACE_LIGHTSTATE, from which the fake camera takes the
# frames rendered under that stop: light_test.py's lit sets) and calls
# LightShown with the times; the fill light is a Status 'fill'.
# Usage: python3 daemon_test.py ENGINE MODELS FRAMES WORKDIR
#   (MODELS: a directory with detector.onnx and recognizer.onnx)
#   (A13_FACE_LIBS: the engine's libraries on the PC)
import json
import os
import re
import shutil
import subprocess
import sys
import time

import gi
from gi.repository import Gio, GLib

HERE = os.path.dirname(os.path.abspath(__file__))
DAEMON = os.path.join(HERE, '..', '..', '..', 'image', 'overlay', 'usr', 'lib', 'a13-face', 'a13faced.py')
PIN_HELPER = os.path.join(HERE, '..', '..', '..', 'image', 'overlay', 'usr', 'lib', 'a13-face', 'a13-face-pin')
ENGINE, MODELS, FRAMES, WORK = sys.argv[1:5]
USER = GLib.get_user_name()
fails = 0


def check(name, ok, extra=''):
    global fails
    print(f'{"PASS" if ok else "FAIL"} {name} {extra}', flush=True)
    if not ok:
        fails += 1


def main():
    shutil.rmtree(WORK, ignore_errors=True)
    os.makedirs(WORK)
    state, run = f'{WORK}/state', f'{WORK}/run'
    os.makedirs(f'{run}/pin', mode=0o700)
    os.makedirs(f'{run}/fail', mode=0o700)
    conf = f'{WORK}/a13-face.conf'
    with open(conf, 'w') as f:
        f.write(f'MODELS={MODELS}\nHOURS=24\nFAILURES=5\nLIGHT=off\n')
    cur = f'{WORK}/current'
    bus_conf = f'{WORK}/bus.conf'
    with open(bus_conf, 'w') as f:
        f.write(f'''<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>unix:path={WORK}/bus</listen><auth>EXTERNAL</auth>
<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/>
<allow own="*"/></policy></busconfig>''')
    busd = subprocess.Popen(['dbus-daemon', '--config-file', bus_conf, '--nofork', '--nopidfile'])
    time.sleep(0.3)
    addr = f'unix:path={WORK}/bus'

    def frames(name):
        if os.path.islink(cur):
            os.unlink(cur)
        os.symlink(os.path.join(FRAMES, name), cur)

    frames('empty')
    env = dict(os.environ, A13_FACE_TEST_BUS=addr, A13_FACE_FRAMES=cur, A13_FACE_STATE=state,
               A13_FACE_RUN=run, A13_FACE_CONF=conf, A13_FACE_ENGINE=ENGINE,
               A13_FACE_LIGHTSTATE=f'{WORK}/lightstate',
               LD_LIBRARY_PATH=os.environ.get('A13_FACE_LIBS', ''))
    log = open(f'{WORK}/daemon.log', 'w')
    daemon = subprocess.Popen([sys.executable, '-I', DAEMON], env=env, stdout=log, stderr=subprocess.STDOUT)
    bus = Gio.DBusConnection.new_for_address_sync(
        addr, Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        None, None)
    for _ in range(50):
        try:
            bus.call_sync('org.a13.Face', '/org/a13/Face', 'org.freedesktop.DBus.Peer', 'Ping', None, None,
                          Gio.DBusCallFlags.NO_AUTO_START, 500, None)
            break
        except GLib.Error:
            time.sleep(0.1)
    signals = []
    loop = GLib.MainLoop()
    lightstate = f'{WORK}/lightstate'
    open(lightstate, 'w').close()
    shell = {'answer': True, 'runs': []}

    def show(stop):
        with open(lightstate, 'w') as f:
            f.write(stop)

    def call_bus(method, sig, args):
        bus.call('org.a13.Face', '/org/a13/Face', 'org.a13.Face1', method, GLib.Variant(sig, args), None,
                 Gio.DBusCallFlags.NONE, 5000, None, None)

    def run_light(plan):
        """the Shell's part: the band at the first stop (LightAt), on to the
        next one when the daemon says (light-next) or after hold_max, then
        all the times (LightShown)"""
        stops, glide = plan['stops'], plan['glide']
        run = {'plan': plan, 'times': [], 'k': -1, 'arrive': 0, 'go': set(), 'moved': False}
        shell['runs'].append(plan)
        shell['run'] = run
        show('dark')

        def arrive(k):
            if shell.get('run') is not run:
                return False
            run['k'], run['arrive'], run['moved'] = k, GLib.get_monotonic_time(), False
            show(stops[k])
            if shell['answer']:
                call_bus('LightAt', '(uux)', (plan['id'], k, run['arrive']))
            GLib.timeout_add(plan['hold_max'], lambda: leave(k) and False)
            if k in run['go']:
                GLib.timeout_add(plan['hold'], lambda: leave(k) and False)
            return False

        def leave(k):
            if shell.get('run') is not run or run['k'] != k or run['moved']:
                return False
            run['moved'] = True
            run['times'].append((run['arrive'], GLib.get_monotonic_time()))
            show('dark')
            if k + 1 < len(stops):
                GLib.timeout_add(glide, lambda: arrive(k + 1))
            else:
                show('')
                if shell['answer']:
                    call_bus('LightShown', '(ua(xx))', (plan['id'], run['times']))
            return False
        run['leave'] = leave
        GLib.timeout_add(150, lambda: arrive(0))

    def on_signal(c, s, p, i, n, a):
        args = a.unpack()
        signals.append((n, args))
        if n == 'Status' and args[0] == 'light':
            run_light(json.loads(args[1]))
        if n == 'Status' and args[0] == 'light-next':
            j = json.loads(args[1])
            run = shell.get('run')
            if run and run['plan']['id'] == j['id']:
                run['go'].add(j['k'])
                if run['k'] == j['k']:
                    left = run['plan']['hold'] - (GLib.get_monotonic_time() - run['arrive']) / 1000
                    GLib.timeout_add(max(int(left), 0), lambda: run['leave'](j['k']) and False)
    bus.signal_subscribe('org.a13.Face', 'org.a13.Face1', None, '/org/a13/Face', None, Gio.DBusSignalFlags.NONE,
                         on_signal)

    def call(method, args, rtype='(s)', fds=None, timeout=20000):
        out = {}

        def done(b, res):
            try:
                if fds is not None:
                    out['v'] = b.call_with_unix_fd_list_finish(res)[0].unpack()
                else:
                    out['v'] = b.call_finish(res).unpack()
            except GLib.Error as e:
                out['e'] = e.message
            loop.quit()
        t = time.monotonic()
        if fds is not None:
            bus.call_with_unix_fd_list('org.a13.Face', '/org/a13/Face', 'org.a13.Face1', method, args,
                                       GLib.VariantType(rtype) if rtype else None, Gio.DBusCallFlags.NONE,
                                       timeout, fds, None, done)
        else:
            bus.call('org.a13.Face', '/org/a13/Face', 'org.a13.Face1', method, args,
                     GLib.VariantType(rtype) if rtype else None, Gio.DBusCallFlags.NONE, timeout, None, done)
        loop.run()
        out['ms'] = (time.monotonic() - t) * 1000
        return out

    def verify(name):
        frames(name)
        signals.clear()
        r = call('Verify', GLib.Variant('(s)', (USER,)))
        return r.get('v', (r.get('e'),))[0], r['ms'], [s[1] for s in signals if s[0] == 'Status']

    def pin(stamp=None):
        # the PAM helper itself, with its paths moved into the work dir
        helper = open(PIN_HELPER).read().replace('/run/a13-face', run)
        if stamp is not None:
            helper = helper.replace('read -r up _ < /proc/uptime', f'up={stamp}')
        subprocess.run(['sh', '-c', helper], env=dict(os.environ, PAM_TYPE='auth', PAM_USER=USER), check=True)

    r = call('Available', GLib.Variant('(s)', (USER,)))
    check('nothing enrolled: Available = none', r.get('v') == ('none',), r)
    r = call('Available', GLib.Variant('(s)', ('root' if USER != 'root' else 'daemon',)))
    check('another user: denied', 'not your face' in r.get('e', ''), r)

    # enrol
    frames('enroll')
    rfd, wfd = os.pipe()
    fdl = Gio.UnixFDList.new()
    idx = fdl.append(wfd)
    os.close(wfd)
    os.set_blocking(rfd, False)
    signals.clear()
    got = []

    def readable(fd, cond):
        try:
            chunk = os.read(fd, 1 << 20)
        except BlockingIOError:
            return True
        if not chunk:
            return False
        got.append(chunk)
        return True
    GLib.unix_fd_add_full(GLib.PRIORITY_DEFAULT, rfd, GLib.IOCondition.IN | GLib.IOCondition.HUP, readable)
    r = call('Enroll', GLib.Variant('(sih)', (USER, 1, idx)), fds=fdl, timeout=60000)
    preview = b''.join(got)
    # whole pictures, one after another
    pos, pictures = 0, 0
    while pos + 8 <= len(preview) and preview[pos:pos + 4] == b'A13P':
        w, h = int.from_bytes(preview[pos + 4:pos + 6], 'little'), int.from_bytes(preview[pos + 6:pos + 8], 'little')
        pos += 8 + w * h * 3
        pictures += 1
    steps = [s[1][0] for s in signals if s[0] == 'EnrollStatus']
    check('enrol slot 1 (lena, turning)', r.get('v') == ('done',), f'{r} steps {sorted(set(steps))}')
    texts = {(s[1][0], s[1][1]) for s in signals if s[0] == 'EnrollStatus'}
    keys = {'straight', 'left', 'right', 'done', 'dark', 'closer', 'no-face', 'one-face', 'same-face',
            'timeout', 'not-live'}
    check('enrol status: steps and hints are keys, no words',
          all(t in keys and (k == 'hint' or k == 'failed' or t == k) for k, t in texts), sorted(texts))
    check('enrol preview: whole pictures in the pipe', pictures >= 10 and pos == len(preview),
          f'{pictures} pictures, {len(preview)} bytes, parsed to {pos}')
    r = call('List', GLib.Variant('(s)', (USER,)), '(a(ix))')
    check('List shows slot 1', [s for s, _ in r.get('v', ([],))[0]] == [1], r)
    st = os.stat(f'{state}/{USER}/faces.json')
    check('faces.json is 0600', (st.st_mode & 0o777) == 0o600, oct(st.st_mode))
    data = open(f'{state}/{USER}/faces.json').read()
    check('faces.json holds numbers only', 'emb' in data and 'P6' not in data, f'{len(data)} bytes')

    def set_conf(extra=''):
        with open(conf, 'w') as f:
            f.write(f'MODELS={MODELS}\nHOURS=24\nFAILURES=5\n{extra}')
            if 'LIGHT=' not in extra:
                f.write('LIGHT=off\n')

    res, ms, _ = verify('wink')
    check('no PIN since boot: Verify = pin', res == 'pin', res)
    pin()
    r = call('Available', GLib.Variant('(s)', (USER,)))
    check('after the PIN: ready', r.get('v') == ('ready',), r)

    # LIVE=wink, the default (no LIVE line)
    res, ms, st = verify('wink')
    check('wink: enrolled face winks its right eye: ok', res == 'ok', f'{ms:.0f} ms, status {st}')
    res, ms, st = verify('wink-late')
    check('wink: winks after the hint (key wink): ok', res == 'ok' and ('hint', 'wink') in st,
          f'{ms:.0f} ms, status {st}')
    res, ms, st = verify('blink')
    check('wink: blinks: ok', res == 'ok', f'{ms:.0f} ms, status {st}')
    res, ms, st = verify('still')
    check('wink: enrolled face held still: failed (not live), hint (key wink)',
          res == 'failed' and ('hint', 'wink') in st, f'{ms:.0f} ms, status {st}')
    res, ms, st = verify('photo')
    check('wink: photo of the enrolled face, waved: failed', res == 'failed', f'{ms:.0f} ms')
    res, ms, st = verify('other-wink')
    check('wink: another face winking: failed', res == 'failed', f'{ms:.0f} ms')
    res, ms, st = verify('empty')
    check('nobody: no-face (not counted)', res == 'no-face', f'{ms:.0f} ms, status {st}')
    r = call('Available', GLib.Variant('(s)', (USER,)))
    check('3 failures: still ready', r.get('v') == ('ready',), r)
    res, ms, st = verify('live')
    check('wink: a head turn without a wink: failed', res == 'failed', f'{ms:.0f} ms')
    verify('photo')
    r = call('Available', GLib.Variant('(s)', (USER,)))
    check('5 failures: locked-out', r.get('v') == ('locked-out',), r)
    res, ms, st = verify('wink')
    check('locked out: even the winking face gets locked-out', res == 'locked-out', res)
    pin()
    res, ms, st = verify('wink')
    check('a new PIN resets the failures: ok', res == 'ok', f'{ms:.0f} ms')

    # LIVE=turn: the old head turn
    set_conf('LIVE=turn\n')
    res, ms, st = verify('live')
    check('turn: live enrolled face, turning a little: ok', res == 'ok', f'{ms:.0f} ms, status {st}')
    res, ms, st = verify('still')
    check('turn: enrolled face held still: failed, hint (key turn)',
          res == 'failed' and ('hint', 'turn') in st, f'{ms:.0f} ms, status {st}')
    res, ms, st = verify('photo')
    check('turn: photo of the enrolled face, waved: failed', res == 'failed', f'{ms:.0f} ms')
    res, ms, st = verify('other')
    check('turn: another live face: failed', res == 'failed', f'{ms:.0f} ms')
    pin()

    # LIVE=either: a wink or a turn
    set_conf('LIVE=either\n')
    res, ms, st = verify('live')
    check('either: a head turn: ok', res == 'ok', f'{ms:.0f} ms')
    res, ms, st = verify('wink')
    check('either: a wink: ok', res == 'ok', f'{ms:.0f} ms')
    res, ms, st = verify('photo')
    check('either: photo, waved: failed', res == 'failed', f'{ms:.0f} ms')
    set_conf('LIVE=wink\nWINK_SHUT=0.05\n')
    res, ms, st = verify('wink')
    check('a config line counts: WINK_SHUT=0.05 refuses the painted wink', res == 'failed', f'{ms:.0f} ms')
    set_conf()
    pin()

    # the screen's light (LIGHT): the stand-in Shell shows the stops, the
    # fake camera gives the frames lit by them
    lconf = 'LIVE=turn\nLIGHT_GLIDE_MS=100\n'
    set_conf(lconf + 'LIGHT=require\n')
    res, ms, st = verify('light-head')
    plans = [json.loads(x[1]) for x in st if x[0] == 'light']
    check('light: a head that answers the glow, turning: ok', res == 'ok' and len(plans) == 1,
          f'{ms:.0f} ms, plans {[p["stops"] for p in plans]}')
    nexts = [json.loads(x[1]) for x in st if x[0] == 'light-next']
    check('light: the band moved on when the camera had its frames (light-next for each stop)',
          plans and sorted(j['k'] for j in nexts if j['id'] == plans[0]['id']) == [0, 1, 2, 3, 4], nexts)
    check('light: the plan has 5 stops, both top and bottom, a fresh id',
          plans and len(plans[0]['stops']) == 5 and {'T', 'TL', 'TR'} & set(plans[0]['stops']) and
          {'B', 'BL', 'BR'} & set(plans[0]['stops']), plans)
    res, ms, st = verify('light-photo')
    check('light: a photo under the glow: failed', res == 'failed', f'{ms:.0f} ms')
    res, ms, st = verify('live')
    check('light: a face that does not answer the glow (a screen): failed', res == 'failed', f'{ms:.0f} ms')
    pin()
    shell['answer'] = False
    res, ms, st = verify('light-head')
    shell['answer'] = True
    check('light: the Shell never tells its times: failed after two sequences',
          res == 'failed' and sum(1 for x in st if x[0] == 'light') == 2, f'{ms:.0f} ms, status {[x[0] for x in st]}')
    set_conf(lconf + 'LIGHT=auto\nLIGHT_UNKNOWN=skip\n')
    res, ms, st = verify('live')
    check('light: auto with the room\'s light unknown, skip: no glow, the turn alone: ok',
          res == 'ok' and not any(x[0] == 'light' for x in st), f'{ms:.0f} ms')
    set_conf(lconf + 'LIGHT=auto\n')
    res, ms, st = verify('dark')
    check('light: a dark picture: the fill light comes (no face: no-face)',
          res == 'no-face' and any(x[0] == 'fill' for x in st), f'{ms:.0f} ms, status {[x[0] for x in st]}')
    set_conf()
    pin()

    # the fill light against the camera's exposure (light.FillJudge): frame
    # sets made here from 'live' (a dark picture: its pixels at a tenth),
    # with the exposure and gain the soft IPA would report per read (the
    # fake camera's 'ae' file)
    def ae_set(name, parts, ae):
        d = os.path.join(WORK, 'sets', name)
        os.makedirs(d, exist_ok=True)
        n = 0
        dim = bytes(v // 10 for v in range(256))
        for base, count, dark in parts:
            for fn in sorted(f for f in os.listdir(os.path.join(FRAMES, base)) if f.endswith('.ppm'))[:count]:
                src = os.path.join(FRAMES, base, fn)
                dst = os.path.join(d, f'{n:03d}.ppm')
                if dark:
                    with open(src, 'rb') as f:
                        magic, size, top, pixels = f.read().split(b'\n', 3)
                    with open(dst, 'wb') as f:
                        f.write(b'\n'.join((magic, size, top, pixels.translate(dim))))
                else:
                    os.symlink(src, dst)
                n += 1
        if ae:
            with open(os.path.join(d, 'ae'), 'w') as f:
                f.write('\n'.join(ae) + '\n')
        return d

    def fill_line():
        with open(f'{WORK}/daemon.log') as f:
            lines = [x for x in f if ': light ambient' in x]
        return lines[-1].strip() if lines else ''

    set_conf('LIVE=turn\n')
    res, ms, st = verify(ae_set('lit-down', [('live', 64, False)],
                                ['16.6 16', '16.6 8', '16.6 4', '16.6 2', '16.6 1']))
    check('fill: lit room, AE converging from max gain: no fill, unlocked',
          res == 'ok' and not any(x[0] == 'fill' for x in st) and 'fill off (lit:' in fill_line(),
          f'{res} in {ms:.0f} ms, {fill_line()[-160:]}')
    res, ms, st = verify(ae_set('lit-up', [('live', 3, True), ('live', 61, False)],
                                ['16.6 2.19', '16.6 2.19', '16.6 16']))
    check('fill: lit room, AE starting low (dark first frames): no fill once it stepped up, unlocked',
          res == 'ok' and not any(x[0] == 'fill' for x in st) and 'fill off (lit:' in fill_line(),
          f'{res} in {ms:.0f} ms, {fill_line()[-160:]}')
    res, ms, st = verify(ae_set('dark-limits', [('live', 64, True)], ['16.6 16']))
    m = re.search(r'fill on \(dark at the limits: .*?, frame (\d+) at (\d+) ms', fill_line())
    check('fill: dark room, AE stuck at the limits: fill at the second frame',
          any(x[0] == 'fill' for x in st) and m and m.group(1) == '2',
          f'{res} in {ms:.0f} ms, {fill_line()[-200:]}')
    res, ms, st = verify(ae_set('dark-none', [('live', 64, True)], None))
    m = re.search(r'fill on \(dark after the wait, no exposure numbers: .*?, frame \d+ at (\d+) ms', fill_line())
    check('fill: AE metadata missing, dark: fill after FILL_WAIT_MS (500 ms), not before',
          any(x[0] == 'fill' for x in st) and m and 500 <= int(m.group(1)) < 900,
          f'{res} in {ms:.0f} ms, {fill_line()[-200:]}')
    res, ms, st = verify('live')
    check('fill: AE metadata missing, lit: no fill, unlocked',
          res == 'ok' and not any(x[0] == 'fill' for x in st) and 'fill off (lit:' in fill_line(),
          f'{res} in {ms:.0f} ms, {fill_line()[-160:]}')
    set_conf('LIVE=turn\nFILL=no\n')
    res, ms, st = verify(os.path.join(WORK, 'sets', 'dark-limits'))
    check('fill: FILL=no: no fill in the dark either', not any(x[0] == 'fill' for x in st), f'{res}')
    set_conf()
    pin()

    with open('/proc/uptime') as f:
        up = float(f.read().split()[0])
    pin(stamp=up - 25 * 3600)
    r = call('Available', GLib.Variant('(s)', (USER,)))
    check('PIN 25 hours ago: pin-timeout', r.get('v') == ('pin-timeout',), r)
    pin()
    open(os.path.join(FRAMES, 'wink', 'busy'), 'w').close()
    try:
        res, ms, st = verify('wink')
    finally:
        os.unlink(os.path.join(FRAMES, 'wink', 'busy'))
    check('camera busy: camera', res == 'camera', f'{ms:.0f} ms')

    # the camera process in trouble (FakeCamera's marker files): the
    # service answers in time, lives on, and the next attempt works
    def trouble(marker, name='wink'):
        path = os.path.join(FRAMES, name, marker)
        open(path, 'w').close()
        try:
            return verify(name)
        finally:
            if os.path.exists(path):
                os.unlink(path)
    res, ms, st = trouble('stall')
    check('camera stalls (libcamera stuck): camera, well before the Shell\'s 15 s',
          res == 'camera' and ms < 6000 and daemon.poll() is None, f'{res} in {ms:.0f} ms')
    res, ms, st = trouble('die')
    check('camera process dies at every first frame (libcamera\'s abort): camera, the service lives on',
          res == 'camera' and ms < 6000 and daemon.poll() is None, f'{res} in {ms:.0f} ms')
    res, ms, st = trouble('die-once')
    check('camera process dies at its first frame once: a fresh one, ok', res == 'ok' and daemon.poll() is None,
          f'{res} in {ms:.0f} ms')
    res, ms, st = trouble('stall-close')
    check('camera never lets go: killed, the answer still comes (ok)', res == 'ok' and ms < 9000,
          f'{res} in {ms:.0f} ms')
    res, ms, st = verify('wink')
    check('after the troubles: ok', res == 'ok', f'{ms:.0f} ms')

    # cancel: Verify on the still face, Cancel after 0.5 s
    frames('still')
    out = {}

    def done(b, res):
        out['v'] = b.call_finish(res).unpack()
        loop.quit()
    bus.call('org.a13.Face', '/org/a13/Face', 'org.a13.Face1', 'Verify', GLib.Variant('(s)', (USER,)),
             GLib.VariantType('(s)'), Gio.DBusCallFlags.NONE, 20000, None, done)
    GLib.timeout_add(500, lambda: bus.call('org.a13.Face', '/org/a13/Face', 'org.a13.Face1', 'Cancel', None,
                                           None, Gio.DBusCallFlags.NONE, 5000, None, None) and False)
    t = time.monotonic()
    loop.run()
    check('Cancel stops an attempt', out.get('v') == ('cancelled',), f'{out} after {(time.monotonic() - t) * 1000:.0f} ms')

    # Presence (the smart screen timeout): any face looking, no identity
    def presence(name):
        frames(name)
        r = call('Presence', None)
        return r.get('v', (r.get('e'),))[0], r['ms']
    for name, want in (('live', 'yes'), ('other', 'yes'), ('still', 'yes'), ('empty', 'no'), ('dark', 'no')):
        res, ms = presence(name)
        check(f'presence: {name}: {want}', res == want, f'{res} in {ms:.0f} ms')
        if want == 'no':
            # nobody: the camera for PRESENCE_S (0.6) after its first frame,
            # PRESENCE_MAX_S (1.2) in all
            check(f'presence: {name}: within 1.2 s', ms < 1250, f'{ms:.0f} ms')
    # the old size for comparison (the default is 320x240, binned here)
    set_conf('PRESENCE_SIZE=640x480\n')
    for name, want in (('live', 'yes'), ('empty', 'no')):
        res, ms = presence(name)
        check(f'presence at 640x480: {name}: {want}', res == want, f'{res} in {ms:.0f} ms')
    set_conf()
    open(os.path.join(FRAMES, 'live', 'busy'), 'w').close()
    try:
        res, ms = presence('live')
    finally:
        os.unlink(os.path.join(FRAMES, 'live', 'busy'))
    check('presence: camera busy: camera', res == 'camera', f'{res} in {ms:.0f} ms')
    open(os.path.join(FRAMES, 'live', 'stall'), 'w').close()
    try:
        res, ms = presence('live')
    finally:
        os.unlink(os.path.join(FRAMES, 'live', 'stall'))
    check('presence: camera stalls: camera, before smartStay.js\'s 6 s', res == 'camera' and ms < 5500,
          f'{res} in {ms:.0f} ms')
    set_conf('PRESENCE=no\n')
    res, ms = presence('live')
    check('presence: PRESENCE=no: off', res == 'off', res)
    set_conf()
    # a Verify while a Presence runs: the Presence gives way at once, the
    # Verify gets the camera and its answer
    frames('empty')
    outs = {}

    def answered(key):
        def done(b, res):
            outs[key] = (b.call_finish(res).unpack()[0], time.monotonic())
            if len(outs) == 2:
                loop.quit()
        return done
    t = time.monotonic()
    bus.call('org.a13.Face', '/org/a13/Face', 'org.a13.Face1', 'Presence', None, GLib.VariantType('(s)'),
             Gio.DBusCallFlags.NONE, 20000, None, answered('presence'))

    def start_verify():
        bus.call('org.a13.Face', '/org/a13/Face', 'org.a13.Face1', 'Verify', GLib.Variant('(s)', (USER,)),
                 GLib.VariantType('(s)'), Gio.DBusCallFlags.NONE, 20000, None, answered('verify'))
        return False
    GLib.timeout_add(250, start_verify)
    loop.run()
    p_res, p_t = outs.get('presence', (None, t))
    # (nobody there: the Verify runs its whole time and says no-face)
    check('presence: a Verify comes first: the Presence gives way (busy) at once, the Verify runs',
          p_res == 'busy' and (p_t - t) < 0.8 and outs.get('verify', (None,))[0] == 'no-face',
          f'presence {p_res} after {(p_t - t) * 1000:.0f} ms, verify {outs.get("verify")}')
    # a Presence while a Verify runs: busy, the Verify goes on
    frames('wink')
    outs.clear()
    bus.call('org.a13.Face', '/org/a13/Face', 'org.a13.Face1', 'Verify', GLib.Variant('(s)', (USER,)),
             GLib.VariantType('(s)'), Gio.DBusCallFlags.NONE, 20000, None, answered('verify'))
    GLib.timeout_add(300, lambda: bus.call('org.a13.Face', '/org/a13/Face', 'org.a13.Face1', 'Presence', None,
                                           GLib.VariantType('(s)'), Gio.DBusCallFlags.NONE, 20000, None,
                                           answered('presence')) and False)
    loop.run()
    check('presence: while a Verify runs: busy, the Verify: ok',
          outs.get('presence', (None,))[0] == 'busy' and outs.get('verify', (None,))[0] == 'ok', outs)
    # a size the camera refuses: 'camera' once, then the service's SIZE
    set_conf('PRESENCE_SIZE=200x100\n')
    res1, _ = presence('live')
    res2, ms2 = presence('live')
    check('presence: a refused size: camera, then SIZE: yes', (res1, res2) == ('camera', 'yes'),
          f'{res1}, {res2} in {ms2:.0f} ms')
    set_conf()

    r = call('Remove', GLib.Variant('(si)', (USER, 1)), None)
    r = call('List', GLib.Variant('(s)', (USER,)), '(a(ix))')
    check('Remove empties the list', r.get('v') == ([],), r)
    r = call('Available', GLib.Variant('(s)', (USER,)))
    check('nothing enrolled again: none', r.get('v') == ('none',), r)

    daemon.terminate()
    daemon.wait()
    busd.terminate()
    log.close()
    text = open(f'{WORK}/daemon.log').read()
    verifies = [ln for ln in text.splitlines() if ': verify ' in ln]
    eyes = [ln for ln in text.splitlines() if ': eyes ' in ln]
    lights = [ln for ln in text.splitlines() if ': light ' in ln and ', verify ' in ln]
    check('the journal: a light line for every Verify, with the numbers when it ran',
          len(lights) == len(verifies) and any(' relief ' in ln and ' amp ' in ln and 'light live' in ln for ln in lights),
          f'{len(lights)} light lines, {len(verifies)} verifies')
    check('the journal: the photo failed as flat, the screen as no answer (light-flat, light-none)',
          any('light-flat' in ln for ln in verifies) and any('light-none' in ln for ln in verifies),
          [ln.split(', ')[-2] for ln in verifies if 'light-' in ln])
    # every face that was followed (not another person's, not nobody) has
    # its numbers
    bare = [ln for ln in eyes if ' 0 frames, ' in ln and float(re.search(r'match (-?[0-9.]+)', ln)[1]) >= 0.30]
    # (an attempt the light's answer ended before the eyes had their base
    # frames has none: WINK_BASE, 3)
    full = [ln for ln in eyes if int(re.search(r' ([0-9]+) frames, ', ln)[1]) >= 3]
    check('the journal: an eyes line for every Verify, with the numbers',
          len(eyes) == len(verifies) and not bare and all(' base ' in ln and ' low ' in ln for ln in full),
          f'{len(eyes)} eyes lines ({len(full)} with numbers), {len(verifies)} verifies')
    presences = [ln for ln in text.splitlines() if 'a13-faced: presence ' in ln]
    small = [ln for ln in presences if ln.startswith('a13-faced: presence yes') and ln.endswith(' 320x240)')]
    check('the journal: the default checks at 320x240', len(small) >= 3, small)
    check('the journal: a presence line per check, the answer and times only',
          len(presences) >= 7 and all(re.fullmatch(
              r'a13-faced: presence (yes|no|busy|camera) in [0-9]+ ms \(camera on [0-9]+ ms, first frame after '
              r'-?[0-9]+ ms, [0-9]+ frames, [0-9]+x[0-9]+\)', ln) for ln in presences),
          presences)
    print('daemon log:')
    print(text)
    print(f'{fails} failed')
    return 1 if fails else 0


if __name__ == '__main__':
    sys.exit(main())
