#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
"""End-to-end PC tests of a13-gnssd against tests/fake-dsp (a unix socket
standing in for /dev/stpgps) with a synthetic library and image region (no
vendor bytes; the hashes are injected), and a client standing in for
GeoClue's NMEA source. Short timings. Every test also checks the power
rule: each device open is closed exactly once.

Clean-room: written from SPEC.md (v1) and WRITER-BRIEF.md.
    python3 tools/gnssd/tests/test_e2e.py [BUILD_DIR]
"""
import hashlib
import os
import random
import re
import shutil
import signal
import socket
import stat
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
BUILD = sys.argv[1] if len(sys.argv) > 1 else os.path.join(REPO, 'out/gnssd/host')
DAEMON = os.path.join(BUILD, 'a13-gnssd')
FAKE = os.path.join(BUILD, 'fake-dsp')
WORK = os.path.join(REPO, 'out/gnssd/tmp', f'e2e-{os.getpid()}')
SIM_LLH = (10.5, 20.25, 300.0)          # a made-up place


def emulated(path):
    """The binary is arm64 on another machine: qemu-user runs it (binfmt)."""
    try:
        with open(os.path.realpath(path), 'rb') as f:
            head = f.read(20)
    except OSError:
        return False
    return head[:4] == b'\x7fELF' and head[18:20] == b'\xb7\x00' and os.uname().machine != 'aarch64'


# how long the daemon may take to listen: qemu-user on a loaded PC is slow
STARTUP = 20 if emulated(DAEMON) else 5
FAILS = []


def check(cond, what):
    print(('ok   ' if cond else 'FAIL ') + what, flush=True)
    if not cond:
        FAILS.append(what)


def slots_for(code):
    """SPEC 5.3, independently of the C code."""
    n, off = 0, 0
    while off < len(code):
        chunk = code[off:off + 1400]
        extra = chunk.count(0xAA) + chunk.count(0xDE)
        n += 2 if len(chunk) + extra > 1413 else 1
        off += len(chunk)
    return n


def write_meta(tp, sha, coclock):
    with open(tp + '.meta', 'w') as f:
        f.write(f'region_sha256 {sha}\ncoclock {coclock}\n')


def make_fixtures():
    os.makedirs(WORK, exist_ok=True)
    rnd = random.Random(4242)
    words = 31949                                       # 2*W + 8 = 63906
    code = bytes(rnd.randrange(256) for _ in range(2 * words))
    hdr = words.to_bytes(2, 'little') + (0x0100).to_bytes(2, 'little') + \
        (0x0104).to_bytes(2, 'little') + (0x5A5A).to_bytes(2, 'little')
    region = hdr + code
    off = 0x12345
    lib = bytes(rnd.randrange(256) for _ in range(off)) + region + bytes(5000)
    with open(os.path.join(WORK, 'libfake.so'), 'wb') as f:
        f.write(lib)
    with open(os.path.join(WORK, 'region.bin'), 'wb') as f:
        f.write(region)
    nslots = slots_for(code)
    t = bytearray(rnd.randrange(256) for _ in range(106))
    t[0:2] = (0x001A).to_bytes(2, 'little')
    t[2:4] = t[4:6] = b'\0\0'
    t[14:22] = hdr
    t[22:24] = (nslots - 1).to_bytes(2, 'little')
    t[24:28] = bytes(4)
    t[28:30] = (5).to_bytes(2, 'little')
    t[96:98] = (0x6768).to_bytes(2, 'little')
    t[100:102] = b'\0\0'
    t[102], t[103] = 1, 0
    t[104:106] = b'NO'
    tp = os.path.join(WORK, 'bootinfo')
    with open(tp, 'wb') as f:
        f.write(t)
    os.chmod(tp, 0o600)
    write_meta(tp, hashlib.sha256(region).hexdigest(), 1)
    with open(os.path.join(WORK, 'dpms'), 'w') as f:
        f.write('On\n')
    return {
        'A13_GNSSD_LIB': os.path.join(WORK, 'libfake.so'),
        'A13_GNSSD_LIB_SHA256': hashlib.sha256(lib).hexdigest(),
        'A13_GNSSD_REGION': f'{off:#x}:{len(region)}',
        'A13_GNSSD_REGION_SHA256': hashlib.sha256(region).hexdigest(),
        'A13_GNSSD_TEMPLATE': tp,
        'A13_GNSSD_STATE': os.path.join(WORK, 'state'),
        'A13_GNSSD_ACK_WAIT_MS': '50',
        'A13_GNSSD_SYNC_PAUSE_MS': '50',
        'A13_GNSSD_CHECK_LISTEN_S': '1',
        'A13_GNSSD_SIM_LLH': ','.join(map(str, SIM_LLH)),
        'A13_LOCATION_SCREEN_GLOB': os.path.join(WORK, 'dpms'),
        'A13_LOCATION_LINGER': '1',
        'A13_LOCATION_RETRY': '1',
        'A13_LOCATION_RETRY_MAX': '2',
        'ASAN_OPTIONS': 'detect_leaks=1',
    }, nslots


class Fake:
    def __init__(self, name, *args):
        self.sock = os.path.join(WORK, f'{name}.sock')
        self.log = os.path.join(WORK, f'{name}.fake.log')
        self.p = subprocess.Popen([FAKE, '--socket', self.sock, '--log', self.log, '--region',
                                   os.path.join(WORK, 'region.bin'), *args])
        wait(lambda: os.path.exists(self.sock), 5, 'fake-dsp listening')

    def events(self):
        try:
            return [l.split()[0] for l in open(self.log)]
        except FileNotFoundError:
            return []

    def text(self):
        try:
            return open(self.log).read()
        except FileNotFoundError:
            return ''

    def stop(self):
        self.p.kill()
        self.p.wait()


def wait(cond, secs, what):
    end = time.time() + secs
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.05)
    raise AssertionError(f'timed out: {what}')


def run_check(env, fake, *extra, timeout=30):
    log = os.path.join(WORK, 'check.log')
    with open(log, 'w') as f:
        rc = subprocess.run([DAEMON, '--check', '--device', fake.sock, *extra], env=env,
                            stderr=f, stdout=f, timeout=timeout).returncode
    return rc, open(log).read()


def power_ok(out, name):
    o, c = out.count('device open: '), out.count('device closed (')
    check(o == c, f'{name}: every device open closed exactly once ({o} opens, {c} closes)')


class Daemon:
    def __init__(self, name, env, fake, *extra):
        self.sock = os.path.join(WORK, f'{name}.nmea.sock')
        self.logp = os.path.join(WORK, f'{name}.daemon.log')
        self.logf = open(self.logp, 'w')
        self.p = subprocess.Popen([DAEMON, '--socket', self.sock, '--device', fake.sock, *extra],
                                  env=env, stderr=self.logf, stdout=self.logf)
        wait(lambda: os.path.exists(self.sock) or self.p.poll() is not None, STARTUP,
             'the daemon\'s socket')

    def log(self):
        return open(self.logp).read()

    def connect(self):
        """A client; the socket's file comes at bind(), before listen():
        refused until then, so tried again up to STARTUP s."""
        end = time.time() + STARTUP
        while True:
            c = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                c.connect(self.sock)
                break
            except (ConnectionRefusedError, FileNotFoundError) as e:
                c.close()
                if self.p.poll() is not None or time.time() >= end:
                    state = (f'exited {self.p.returncode}' if self.p.poll() is not None
                             else f'not listening after {STARTUP} s')
                    raise AssertionError(f'the daemon at {self.sock}: {state} ({e.strerror});'
                                         f' its log ends: {self.log()[-500:]!r}') from None
                time.sleep(0.05)
        c.settimeout(0.2)
        return c

    def end(self, secs=10):
        try:
            return self.p.wait(timeout=secs)
        finally:
            self.logf.close()


def read_lines(c, secs, until=None):
    buf, lines, end = b'', [], time.time() + secs
    while time.time() < end:
        try:
            d = c.recv(4096)
        except socket.timeout:
            continue
        if not d:
            break
        buf += d
        while b'\r\n' in buf:
            l, buf = buf.split(b'\r\n', 1)
            lines.append(l.decode())
            if until and until(lines):
                return lines
    return lines


def nmea_ok(line):
    m = re.fullmatch(r'\$([^*]*)\*([0-9A-F]{2})', line)
    if not m or len(line) > 120:
        return False
    c = 0
    for ch in m.group(1):
        c ^= ord(ch)
    return c == int(m.group(2), 16)


def gga_pos(line):
    f = line.split(',')
    lat = int(f[2][:2]) + float(f[2][2:]) / 60
    lon = int(f[4][:3]) + float(f[4][3:]) / 60
    return (-lat if f[3] == 'S' else lat, -lon if f[5] == 'W' else lon, float(f[9]), int(f[7]))


def main():
    env0, nslots = make_fixtures()
    env = dict(os.environ, **env0)
    try:
        # 1. --check: hashes, template, open, boot, close
        fk = Fake('check')
        rc, out = run_check(env, fk)
        t = fk.text()
        check(rc == 0, '--check passes')
        check(f'bootinfo slots={nslots} hdr=ok chip=6768 l1=1 trailer=NO' in t,
              f'boot-info: {nslots} slots, header, chip, L1, trailer')
        check('boot-done code=match' in t, 'the DSP got the code bytes unchanged')
        check(t.count('frag ') == nslots and 'unexpected' not in t, 'fragments 1..N in order')
        check('receiver speaks: boot ack word 0x1647' in out, 'first ack word logged (Q7)')
        check(t.index('stop') < t.rindex('close'), 'stop command before close')
        check(re.search(r'after the stop command: 1 frames', out),
              'read after the stop command, then close (A7)')
        check('ack 31 0' in t and t.count('ack 32 ') == nslots,
              'boot-info acked by 0x31, each fragment by 0x32')
        check('again' not in t and 'sync' not in t, 'no resends, no syncs when all is acked')
        power_ok(out, '--check')
        fk.stop()

        # 2. refusals: no device open at all
        for what, k, v in (('region hash', 'A13_GNSSD_REGION_SHA256', '0' * 64),
                           ('library hash', 'A13_GNSSD_LIB_SHA256', '1' * 64),
                           ('missing template', 'A13_GNSSD_TEMPLATE', os.path.join(WORK, 'nope')),
                           ('region self-check', 'A13_GNSSD_REGION', None)):
            e = dict(env)
            if v is None:           # one byte short: hash it so only 2W+8 catches it
                off, ln = env0['A13_GNSSD_REGION'].split(':')
                lib = open(env0['A13_GNSSD_LIB'], 'rb').read()
                reg = lib[int(off, 16):int(off, 16) + int(ln) - 1]
                e[k] = f'{off}:{int(ln) - 1}'
                e['A13_GNSSD_REGION_SHA256'] = hashlib.sha256(reg).hexdigest()
            else:
                e[k] = v
            fk = Fake('refuse')
            rc, out = run_check(e, fk)
            check(rc != 0 and 'refused' in out and 'open' not in fk.events(),
                  f'refused on a bad {what}, device never opened')
            fk.stop()
        # templates that must be refused before open (A9, A13)
        tp0 = env0['A13_GNSSD_TEMPLATE']
        rsha = env0['A13_GNSSD_REGION_SHA256']
        for what, byte, flip, sha, cc, msg in (
                ('a slot count from another image', 22, 1, rsha, 1, 'differs'),
                ('byte 103 not 0', 103, 1, rsha, 1, 'does not look like'),
                ('byte 102 not 1', 102, 2, rsha, 1, 'does not look like'),
                ('another image hash in .meta', None, 0, '0' * 64, 1, 'another image'),
                ('no .meta', None, 0, None, 1, 'missing')):
            bad = os.path.join(WORK, 'bootinfo-bad')
            t = bytearray(open(tp0, 'rb').read())
            if byte is not None:
                t[byte] ^= flip
            open(bad, 'wb').write(t)
            os.chmod(bad, 0o600)
            if os.path.exists(bad + '.meta'):
                os.unlink(bad + '.meta')
            if sha is not None:
                write_meta(bad, sha, cc)
            fk = Fake('refuse2')
            rc, out = run_check(dict(env, A13_GNSSD_TEMPLATE=bad), fk)
            check(rc != 0 and msg in out and 'open' not in fk.events(),
                  f'template refused: {what}, device never opened')
            fk.stop()
        # co-clock now differs from the template's record (A14): no boot
        fk = Fake('coclock')
        rc, out = run_check(dict(env, A13_GNSSD_FAKE_COCLOCK='0'), fk)
        check(rc != 0 and 'co-clock flag 0, the template was recorded with 1' in out and
              'bootinfo' not in fk.text(), 'refused on a co-clock mismatch, no boot')
        power_ok(out, 'co-clock')
        fk.stop()

        # 3. dropped acks (A2): boot-info gets syncs, a pause and a resend;
        # a fragment only a resend
        fk = Fake('drop', '--drop-ack', f'0,7,{nslots}')
        rc, out = run_check(env, fk)
        t = fk.text()
        check(rc == 0 and 'boot-done code=match' in t, 'boot survives dropped acks')
        check(t.count('sync') == 3, f'three syncs, for boot-info only ({t.count("sync")})')
        check(t.count('bootinfo again') == 1 and 'frag 7 again' in t and
              f'frag {nslots} again' in t and t.count('again') == 3,
              'boot-info and the two fragments sent again')
        ev = t.splitlines()
        i_sync = next(i for i, l in enumerate(ev) if l.startswith('sync'))
        check(ev[i_sync + 3].startswith('bootinfo again'), 'syncs, then boot-info again')
        check('3 frames sent again' in out, 'resends logged')
        power_ok(out, 'dropped acks')
        fk.stop()

        # 4. a silent DSP: 5 waits, then a clean failure
        fk = Fake('silent', '--silent')
        t0 = time.time()
        rc, out = run_check(dict(env, A13_GNSSD_ACK_WAIT_MS='20'), fk)
        took = time.time() - t0
        check(rc != 0 and 'no ack for frame 0 after 5 waits' in out, 'silent DSP: boot fails')
        check(fk.text().count('sync') == 12, f'12 syncs between 5 waits ({fk.text().count("sync")})')
        check(fk.text().count('bootinfo again') == 4, 'boot-info sent 5 times in all')
        check(1.1 <= took < 5, f'waits 20..320 ms plus pauses 50 ms x 1..4 ({took:.2f} s)')
        power_ok(out, 'silent DSP')
        fk.stop()
        # the total budget cuts it short
        fk = Fake('budget', '--silent')
        rc, out = run_check(dict(env, A13_GNSSD_ACK_WAIT_MS='200', A13_GNSSD_BOOT_BUDGET_MS='300'),
                            fk)
        check(rc != 0 and 'budget' in out, 'the boot budget ends a long boot')
        power_ok(out, 'boot budget')
        fk.stop()
        # the budget runs out during a pause after the syncs
        fk = Fake('budget2', '--silent')
        rc, out = run_check(dict(env, A13_GNSSD_SYNC_PAUSE_MS='500', A13_GNSSD_BOOT_BUDGET_MS='300'),
                            fk)
        check(rc != 0 and 'over the 300 ms budget' in out, 'the budget also ends a pause')
        power_ok(out, 'boot budget in a pause')
        fk.stop()

        # 5. junk, split writes, obfuscated runtime frames; the trace
        fk = Fake('junk', '--junk', '--runtime-ms', '50', '--obfuscate')
        tr = os.path.join(WORK, 'trace.txt')
        rc, out = run_check(env, fk, '--trace', tr)
        check(rc == 0 and 'boot-done code=match' in fk.text(), 'boot through junk and split writes')
        m = re.search(r'by type:(.*)', out)
        types = dict(x.split(':') for x in m.group(1).split()) if m else {}
        check(int(types.get('28', 0)) >= 10 and int(types.get('2b', 0)) >= 10,
              f'runtime frames counted by type ({m.group(1).strip() if m else "none"})')
        st = os.stat(tr)
        check(stat.S_IMODE(st.st_mode) == 0o600, 'trace file is 0600')
        lines = open(tr).read().splitlines()
        w = [l for l in lines if l.startswith('W ')]
        r = [l for l in lines if l.startswith('R ')]
        check(w and w[0].split()[3:5] == ['08', '106'], 'trace: first write is boot-info')
        check(sum(1 for l in w if l.split()[3] == '0c') == nslots, 'trace: every fragment')
        rt = [l.split()[3] for l in r]
        check('31' in rt and rt.count('32') == nslots and '28' in rt,
              'trace: the 0x31 ack, a 0x32 ack per fragment, ticks')
        check(w[-1].split()[3:] == ['05', '2', '0', '0000'], 'trace: the stop command last')
        check(r[-1].split()[3] == '2a' and lines.index(r[-1]) > lines.index(w[-1]),
              'trace: the frame read after the stop')
        check(all(int(l.split()[2]) > 0 for l in r), 'trace: CLOCK_BOOTTIME on every read')
        check(any(l.split()[5] == '5' for l in r) and
              all(l.split()[5] == '0' for l in r if l.split()[3] != '2b'),
              "trace: LEN's top bits kept as received")
        check(any('boottime_ns=' in l for l in lines), 'trace: the boot-time pair')
        power_ok(out, 'junk')
        fk.stop()

        # 6. a synthetic session: NMEA to the client, a fix, linger, exit
        fk = Fake('sess', '--runtime-ms', '200')
        d = Daemon('sess', env, fk, '--synthetic')
        c = d.connect()
        lines = read_lines(c, 8, lambda ls: sum(l.startswith('$GPGGA') and ',1,' in l
                                                for l in ls) >= 2)
        check(lines and all(nmea_ok(l) for l in lines), f'{len(lines)} sentences, checksums ok')
        ggas = [l for l in lines if l.startswith('$GPGGA') and l.split(',')[6] == '1']
        if ggas:
            lat, lon, alt, ns = gga_pos(ggas[-1])
            check(abs(lat - SIM_LLH[0]) < 1e-6 and abs(lon - SIM_LLH[1]) < 1e-6 and
                  abs(alt - SIM_LLH[2]) < 0.1 and ns >= 5,
                  f'GGA fix at the simulated place, {ns} satellites')
        else:
            check(False, 'a GGA fix arrived')
        kinds = {l[3:6] for l in lines}
        check({'GGA', 'RMC', 'GSA', 'GSV'} <= kinds, f'sentences {sorted(kinds)}')
        c.close()
        rc = d.end(10)
        out = d.log()
        check(rc == 0 and 'no app asks' in out and 'idle: exits' in out, 'linger, then exit')
        check('first fix after' in out, 'TTFF logged')
        check('1030.0' not in out and '02015.0' not in out and '10.5' not in out,
              'the daemon log has no position')
        check(fk.events().count('stop') == 1, 'stop command sent once')
        sp = env0['A13_GNSSD_STATE']
        check(os.path.exists(sp) and stat.S_IMODE(os.stat(sp).st_mode) == 0o600 and
              '\neph ' in open(sp).read(), 'state file written, 0600, with ephemerides')
        power_ok(out, 'session')
        fk.stop()

        # 7. two clients: the session lasts until the last one goes
        fk = Fake('two')
        d = Daemon('two', env, fk, '--synthetic')
        c1, c2 = d.connect(), d.connect()
        read_lines(c1, 3, lambda ls: len(ls) > 3)
        c1.close()
        time.sleep(2)
        check(fk.events().count('close') == 0, 'one client left: still on')
        got = read_lines(c2, 3, lambda ls: len(ls) > 3)
        check(len(got) > 3, 'the other client still gets sentences')
        c2.close()
        check(d.end(10) == 0, 'exit after the last client')
        power_ok(d.log(), 'two clients')
        fk.stop()

        # 8. screen off: off after the grace, on again with the screen
        fk = Fake('screen')
        e = dict(env, A13_LOCATION_SCREEN_OFF_GRACE='1')
        d = Daemon('screen', e, fk, '--synthetic')
        c = d.connect()
        wait(lambda: 'GNSS on' in d.log(), 10, 'session on')
        open(env0['A13_LOCATION_SCREEN_GLOB'], 'w').write('Off\n')
        wait(lambda: 'the screen is off' in d.log(), 6, 'off with the screen')
        check(fk.events().count('close') == 1, 'screen off: device closed')
        open(env0['A13_LOCATION_SCREEN_GLOB'], 'w').write('On\n')
        wait(lambda: d.log().count('GNSS on') == 2, 6, 'on again with the screen')
        check(True, 'screen on: session again')
        c.close()
        d.end(10)
        power_ok(d.log(), 'screen')
        fk.stop()

        # 9. search limit: no fix (no measurements yet: phase 1), pause, again
        fk = Fake('search')
        e = dict(env, A13_LOCATION_SEARCH_LIMIT='1', A13_LOCATION_PAUSE='2')
        d = Daemon('search', e, fk)
        c = d.connect()
        wait(lambda: 'no fix in 1 s' in d.log(), 8, 'search limit')
        t1 = time.time()
        wait(lambda: d.log().count('GNSS on') == 2, 8, 'again after the pause')
        check(time.time() - t1 > 1.0, 'the pause was kept')
        c.close()
        d.end(10)
        power_ok(d.log(), 'search limit')
        fk.stop()

        # 10. SIGTERM mid-session
        fk = Fake('term')
        d = Daemon('term', env, fk, '--synthetic')
        c = d.connect()
        wait(lambda: 'GNSS on' in d.log(), 10, 'session on')
        d.p.send_signal(signal.SIGTERM)
        rc = d.end(10)
        check(rc == 0 and 'GNSS off: stopping' in d.log(), 'SIGTERM: a clean stop')
        check(fk.events().count('stop') == 1, 'SIGTERM: stop command sent')
        power_ok(d.log(), 'SIGTERM')
        c.close()
        fk.stop()

        # 11. the device ends under us (EIO / reset): close, reopen later
        fk = Fake('eio', '--hangup-after-ms', '500')
        d = Daemon('eio', env, fk, '--synthetic')
        c = d.connect()
        wait(lambda: 'the device ended' in d.log(), 10, 'device end noticed')
        wait(lambda: d.log().count('GNSS on') == 2, 8, 'session again after the retry')
        check(True, 'device end: closed and reopened')
        c.close()
        d.end(10)
        power_ok(d.log(), 'device end')
        fk.stop()
    finally:
        if not FAILS:
            shutil.rmtree(WORK, ignore_errors=True)
    print(f'e2e: {len(FAILS)} failed' + (f'; work dir kept: {WORK}' if FAILS else ''))
    return 1 if FAILS else 0


if __name__ == '__main__':
    sys.exit(main())
