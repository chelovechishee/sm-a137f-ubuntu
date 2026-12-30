#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
"""Wi-Fi on the phone, connected to a network of yours: do other devices'
broadcasts arrive (patch 0183), and does sending go on after bursts of
frames?

    sudo ./test-wifi-phone.py [--host IP] [--seconds 10] [--ht-off N]

--host: who gets the bursts (UDP to port 9, "discard") and the pings; the
gateway otherwise. --ht-off: with this mt6768_ht_off (1 the driver's own,
9 without 40 and 80 MHz too); Wi-Fi is made again for it, and once more with
the old value at the end, also after Ctrl-C. Then be on the phone by the
USB cable, not over Wi-Fi, or run it with systemd-run. Judge no phone by a
weak link (below about -75 dBm). No name or address of the network is printed.
"""
import argparse
import glob
import os
import re
import signal
import socket
import subprocess
import sys
import time

IF = 'wlan0'
HT_OFF = '/sys/module/mt7615e/parameters/mt6768_ht_off'
WATCHERS = ('a13-wifi-watchdog.service', 'a13-wifi-rescue.timer')
BURSTS = ((20, 100), (64, 1400), (200, 1400))   # frames at once, bytes each
ROUNDS = 15
failed = 0


def run(*cmd):
    return subprocess.run(cmd, capture_output=True, text=True, check=False).stdout


def check(good, text):
    global failed
    failed += not good
    print(('ok    ' if good else 'FAIL  ') + text, flush=True)


def gateway():
    m = re.search(r'default via ([\d.]+)', run('ip', '-4', 'route', 'show', 'default', 'dev', IF))
    return m and m[1]


def pings(host, n=5):
    m = re.search(r'(\d+) received', run('ping', '-I', IF, '-c', str(n), '-i', '0.2', '-W', '1', host))
    return int(m[1]) if m else 0


def stalls():
    return run('dmesg').count('TX-free events missing')


def tokens():
    for f in glob.glob('/sys/kernel/debug/ieee80211/phy*/mt76/mt6768_dp'):
        with open(f, encoding='ascii') as d:
            return d.readline().strip()
    return 'no debugfs'


def groups(seconds):
    """Frames from others that reached the network stack: [broadcast, multicast, to us]"""
    n = [0, 0, 0]
    with socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(3)) as s:
        s.bind((IF, 0))
        s.settimeout(0.5)
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            try:
                d, a = s.recvfrom(64)
            except TimeoutError:
                continue
            if a[2] != socket.PACKET_OUTGOING:
                n[0 if d[:6] == b'\xff' * 6 else 1 if d[0] & 1 else 2] += 1
    return n


def burst(host, frames, size):
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, IF.encode())
        s.connect((host, 9))
        for _ in range(ROUNDS):
            for _ in range(frames):
                try:
                    s.send(bytes(size))
                except OSError:     # the queue is full, or "port unreachable"
                    pass
            time.sleep(0.3)


def remake(value):
    with open(HT_OFF, 'w', encoding='ascii') as f:
        f.write(str(value))
    run('systemctl', 'restart', 'a13-wifi-mainline')
    for _ in range(60):
        gw = gateway()
        if gw and pings(gw, 1):
            return
        time.sleep(0.5)
    sys.exit('no connection after Wi-Fi was made again')


def tests(a):
    host = a.host or gateway()
    if not host or not pings(host, 3):
        sys.exit(f'{IF}: not connected, or no answer to a ping')
    link = run('iw', 'dev', IF, 'link')
    print('link: ' + ', '.join(re.findall(r'(?:freq|signal|tx bitrate): .*', link)))
    b, m, u = groups(a.seconds)
    check(b > 0, f'{a.seconds} s: {b} broadcast, {m} multicast, {u} frames to us'
          + ('' if b else ' (or nobody sent any: ping an unused address from another device)'))
    before = stalls()
    for frames, size in BURSTS:
        burst(host, frames, size)
        time.sleep(0.5)
        n = pings(host)
        # a stall lets nothing through any more; a weak link loses some
        check(n > 0, f'{ROUNDS} bursts of {frames} frames of {size} bytes, then {n} of 5 pings; {tokens()}')
    time.sleep(11)      # the driver tells of a stall after 10 s
    n = stalls() - before
    check(n == 0, f'{n} times "TX-free events missing" in the kernel log')


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--host')
    p.add_argument('--seconds', type=int, default=10)
    p.add_argument('--ht-off', type=int)
    a = p.parse_args()
    if os.geteuid():
        sys.exit('needs root')
    if 'A13_AWAKE' not in os.environ:   # on the battery the phone sleeps soon
        os.environ['A13_AWAKE'] = '1'
        os.execvp('systemd-inhibit', ['systemd-inhibit', '--what=sleep', '--who=test-wifi-phone', '--why=a test',
                                      sys.executable, '-I', os.path.abspath(__file__), *sys.argv[1:]])
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
    signal.signal(signal.SIGHUP, lambda *_: sys.exit(1))
    if a.ht_off is None:
        tests(a)
    else:
        with open(HT_OFF, encoding='ascii') as f:
            old = f.read().strip()
        on = [w for w in WATCHERS if run('systemctl', 'is-active', w).strip() == 'active']
        try:
            run('systemctl', 'stop', *WATCHERS)
            remake(a.ht_off)
            print(f'mt6768_ht_off={a.ht_off} (was {old})')
            tests(a)
        finally:
            try:
                remake(old)
            finally:        # they mend the connection if it did not come back
                if on:
                    run('systemctl', 'start', *on)
    print(f'RESULT {failed} failed')
    sys.exit(failed > 0)


main()
