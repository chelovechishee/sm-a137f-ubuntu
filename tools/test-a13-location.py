#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
"""PC test of a13-location (image/overlay/usr/sbin/a13-location) with
tools/gnss/fake-gnss-run (a made-up track) in place of a13-gnss-run and a
client standing in for GeoClue's NMEA source. Short timings. Checks:
  1. a connection starts the session; sentences arrive whole, \\r\\n ended;
     a fix comes after the fake's search time;
  2. the daemon logs no sentence;
  3. the client gone: the session ends after LINGER, the daemon exits;
  4. two clients: the session lasts until the last one goes;
  5. the screen off for SCREEN_OFF_GRACE: the session ends, the client
     stays; the screen on: it starts again;
  6. no fix in SEARCH_LIMIT: off for PAUSE, then on again.
    python3 tools/test-a13-location.py
"""
import os
import socket
import subprocess
import sys
import tempfile
import time

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DAEMON = os.path.join(REPO, 'image/overlay/usr/sbin/a13-location')
FAKE = os.path.join(REPO, 'tools/gnss/fake-gnss-run')


def events(d):
    try:
        return [l.split()[1] for l in open(os.path.join(d, 'events'))]
    except FileNotFoundError:
        return []


def wait(cond, secs, what):
    end = time.time() + secs
    while time.time() < end:
        if cond():
            return
        time.sleep(0.2)
    raise AssertionError(f'timed out: {what}')


class Run:
    def __init__(self, tmp, **env):
        self.tmp = tmp
        self.sock = os.path.join(tmp, 'nmea.sock')
        self.fake = os.path.join(tmp, 'fake')
        self.screen = os.path.join(tmp, 'dpms')
        open(self.screen, 'w').write('On\n')
        e = dict(os.environ, A13_LOCATION_RUN=FAKE, A13_LOCATION_DIR=os.path.join(tmp, 'run'),
                 A13_LOCATION_SCREEN_GLOB=self.screen, A13_LOCATION_LINGER='2',
                 FAKE_DIR=self.fake, FAKE_SEARCH='2')
        e.update(env)
        self.log = open(os.path.join(tmp, 'daemon.log'), 'w+')
        self.p = subprocess.Popen([sys.executable, '-I', DAEMON, '--socket', self.sock],
                                  env=e, stdout=self.log, stderr=subprocess.STDOUT)
        wait(lambda: os.path.exists(self.sock), 5, 'socket')

    def connect(self):
        c = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        c.connect(self.sock)
        c.settimeout(10)
        return c

    def output(self):
        self.log.seek(0)
        return self.log.read()


def read_lines(c, n):
    buf = b''
    while buf.count(b'\r\n') < n:
        buf += c.recv(4096)
    return buf.split(b'\r\n')[:n]


def main():
    with tempfile.TemporaryDirectory() as tmp:
        r = Run(tmp)
        c = r.connect()
        wait(lambda: 'on' in events(r.fake), 5, 'session on')
        lines = read_lines(c, 12)
        assert all(l.startswith(b'$GP') and b'*' in l for l in lines), lines
        wait(lambda: 'fix' in events(r.fake), 8, 'fix')
        got = b''.join(read_lines(c, 6))
        assert b'GPGGA' in got and b',1,08,' in got, got
        print('1 ok: on at connect, whole sentences, a fix')
        c.close()
        wait(lambda: events(r.fake)[-1] == 'off', 10, 'session off after linger')
        r.p.wait(timeout=10)
        out = r.output()
        assert '$GP' not in out and 'GGA' not in out, out
        assert 'first fix after' in out, out
        print('2 ok: no sentence in the log; 3 ok: off after linger, exited')

    with tempfile.TemporaryDirectory() as tmp:
        r = Run(tmp)
        a, b = r.connect(), r.connect()
        wait(lambda: 'on' in events(r.fake), 5, 'on')
        a.close()
        time.sleep(4)
        assert 'off' not in events(r.fake), events(r.fake)
        b.close()
        wait(lambda: events(r.fake)[-1] == 'off', 10, 'off')
        r.p.wait(timeout=10)
        print('4 ok: two clients, on until the last went')

    with tempfile.TemporaryDirectory() as tmp:
        r = Run(tmp, A13_LOCATION_SCREEN_OFF_GRACE='2')
        c = r.connect()
        wait(lambda: 'on' in events(r.fake), 5, 'on')
        open(r.screen, 'w').write('Off\n')
        wait(lambda: events(r.fake)[-1] == 'off', 10, 'off with the screen')
        assert r.p.poll() is None
        open(r.screen, 'w').write('On\n')
        wait(lambda: events(r.fake).count('on') == 2, 10, 'on again with the screen')
        c.close()
        wait(lambda: events(r.fake)[-1] == 'off', 10, 'off')
        r.p.wait(timeout=10)
        print('5 ok: off with the screen, on again')

    with tempfile.TemporaryDirectory() as tmp:
        r = Run(tmp, FAKE_SEARCH='1000', A13_LOCATION_SEARCH_LIMIT='3', A13_LOCATION_PAUSE='3')
        c = r.connect()
        wait(lambda: 'on' in events(r.fake), 5, 'on')
        wait(lambda: events(r.fake)[-1] == 'off', 10, 'off after the search limit')
        wait(lambda: events(r.fake).count('on') == 2, 10, 'on after the pause')
        c.close()
        wait(lambda: events(r.fake)[-1] == 'off', 10, 'off')
        r.p.wait(timeout=10)
        assert 'no fix in 3 s' in r.output()
        print('6 ok: paused after no fix, tried again')
    print('all ok')


if __name__ == '__main__':
    main()
