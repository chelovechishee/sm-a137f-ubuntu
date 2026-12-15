#!/usr/bin/python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Tests of image/overlay/usr/libexec/a13-gpu-top on a fake /proc and /sys:
the fdinfo parser, the scan of the processes' DRM files, the GPU's load
and its clients between two readings, the profiling switch, and the D-Bus
service on a private session bus (no polkit there):
    dbus-run-session -- python3 tools/test-a13-gpu-top.py"""
import importlib.machinery
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, '../image/overlay/usr/libexec/a13-gpu-top')
loader = importlib.machinery.SourceFileLoader('gputop', SRC)
spec = importlib.util.spec_from_loader('gputop', loader)
m = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
loader.exec_module(m)

FD = """pos:\t0
drm-driver:\tpanfrost
drm-client-id:\t{cid}
drm-engine-fragment:\t{frag} ns
drm-cycles-fragment:\t1
drm-maxfreq-fragment:\t950000000 Hz
drm-curfreq-fragment:\t299000000 Hz
drm-engine-vertex-tiler:\t{vt} ns
drm-total-memory:\t{mem} MiB
drm-shared-memory:\t0
drm-resident-memory:\t{mem} MiB
"""

# ---- the parser
p = m.parse_fdinfo(FD.format(cid=5, frag=100, vt=7, mem=3))
assert p == {'driver': 'panfrost', 'client': '5', 'engines': {'fragment': 100, 'vertex-tiler': 7},
             'memory': 3 * 1024 * 1024}, p
p = m.parse_fdinfo('drm-driver:\tpanfrost\ndrm-client-id:\t1\ndrm-total-memory:\t640 KiB\n')
assert p['memory'] == 640 * 1024 and p['engines'] == {}, p

root = tempfile.mkdtemp(prefix='a13-gpu-top-')
try:
    def proc(pid, comm, fds):
        """fds: {fd: (link target, fdinfo text)}"""
        d = os.path.join(root, 'proc', str(pid))
        os.makedirs(os.path.join(d, 'fd'), exist_ok=True)
        os.makedirs(os.path.join(d, 'fdinfo'), exist_ok=True)
        with open(os.path.join(d, 'comm'), 'w') as f:
            f.write(comm + '\n')
        for fd, (target, info) in fds.items():
            link = os.path.join(d, 'fd', str(fd))
            if os.path.lexists(link):
                os.unlink(link)
            os.symlink(target, link)
            with open(os.path.join(d, 'fdinfo', str(fd)), 'w') as f:
                f.write(info)

    def info(cid, frag, vt, mem):
        return FD.format(cid=cid, frag=frag, vt=vt, mem=mem)

    os.makedirs(os.path.join(root, 'proc', 'self'), exist_ok=True)
    proc(100, 'gnome-shell', {
        3: ('/dev/dri/renderD128', info(1, 0, 0, 64)),
        # the same client again (a dup'd fd): counted once
        4: ('/dev/dri/renderD128', info(1, 0, 0, 64)),
        # the display's card: another driver
        5: ('/dev/dri/card1', 'drm-driver:\tmediatek-drm\ndrm-client-id:\t2\n'),
        6: ('/dev/null', ''),
    })
    proc(200, 'org.gnome.Maps', {7: ('/dev/dri/renderD128', info(3, 0, 0, 120))})
    proc(300, 'bash', {0: ('/dev/pts/0', '')})

    s = m.Scanner(root)
    t0 = 1000.0
    procs = s.read(t0)
    assert set(procs) == {'100', '200'}, procs
    assert list(procs['100']['clients']) == ['1'], procs['100']
    load, clients, totals = m.summarise(procs, None, 0)
    assert load is None, load
    assert [c['name'] for c in clients] == ['org.gnome.Maps', 'gnome-shell'], clients
    assert clients[1]['memory'] == 64 * 1024 * 1024 and clients[1]['busy'] is None, clients

    # a second later: shell 0.3 s of fragment work, Maps 0.1 s of vertex-tiler
    proc(100, 'gnome-shell', {3: ('/dev/dri/renderD128', info(1, 300_000_000, 50_000_000, 64)),
                              4: ('/dev/dri/renderD128', info(1, 300_000_000, 50_000_000, 64))})
    proc(200, 'org.gnome.Maps', {7: ('/dev/dri/renderD128', info(3, 0, 100_000_000, 120))})
    # and a new process (found only by a rescan) with a long past: not counted yet
    proc(400, 'Xwayland', {9: ('/dev/dri/renderD128', info(8, 9_000_000_000, 0, 8))})
    procs = s.read(t0 + 1)
    assert '400' not in procs, 'no rescan within RESCAN_S'
    load, clients, totals2 = m.summarise(procs, totals, 1.0)
    # the busiest engine: fragment 0.3 s (vertex-tiler 0.05 + 0.1 = 0.15 s)
    assert abs(load - 0.3) < 1e-9, load
    assert clients[0]['name'] == 'gnome-shell' and abs(clients[0]['busy'] - 0.3) < 1e-9, clients
    assert abs(clients[1]['busy'] - 0.1) < 1e-9, clients

    procs = s.read(t0 + 1 + m.RESCAN_S)
    assert '400' in procs, 'the rescan finds new processes'
    load, clients, totals3 = m.summarise(procs, totals2, 1.0)
    assert load == 0.0, load
    assert all(c['name'] != 'Xwayland' or c['busy'] is None for c in clients), clients

    # a counter that jumps past the time (a job over two readings): at most 100 %
    proc(200, 'org.gnome.Maps', {7: ('/dev/dri/renderD128', info(3, 5_000_000_000, 100_000_000, 120))})
    load, clients, _ = m.summarise(s.read(t0 + 2 + m.RESCAN_S), totals3, 1.0)
    assert load == 1.0, load

    # a process gone: dropped
    shutil.rmtree(os.path.join(root, 'proc', '200'))
    procs = s.read(t0 + 3 + m.RESCAN_S)
    assert '200' not in procs and ('200', '7') not in s.fds, s.fds

    # ---- the GPU: the platform device bound to panfrost
    def platform(tree, name, driver, profiling=True):
        dev = os.path.join(tree, 'sys/bus/platform/devices', name)
        os.makedirs(dev, exist_ok=True)
        if profiling:
            with open(os.path.join(dev, 'profiling'), 'w') as f:
                f.write('0\n')
        drv = os.path.join(tree, 'sys/bus/platform/drivers', driver)
        os.makedirs(drv, exist_ok=True)
        os.symlink(os.path.join('../../devices', name), os.path.join(drv, name))
        return dev

    assert m.find_gpu(root) is None, 'no panfrost: no GPU'
    # the display's controller (another driver), then the phone's GPU
    platform(root, '14000000.syscon', 'mediatek-drm', profiling=False)
    gpu = platform(root, '13040000.gpu', 'panfrost')
    for f in ('bind', 'unbind', 'uevent'):
        open(os.path.join(root, 'sys/bus/platform/drivers/panfrost', f), 'w').close()
    assert m.find_gpu(root) == gpu, m.find_gpu(root)
    assert m.Profiling(root).path == os.path.join(root, 'sys/bus/platform/devices/13040000.gpu/profiling')
    # the tablet's: 11500000.gpu, next to its display controller
    tablet = os.path.join(root, 'tablet')
    platform(tablet, '14860000.display-controller', 'exynos7885-decon', profiling=False)
    tgpu = platform(tablet, '11500000.gpu', 'panfrost')
    assert m.find_gpu(tablet) == tgpu, m.find_gpu(tablet)
    pr = m.Profiling(tablet)
    pr.set(True)
    assert open(os.path.join(tgpu, 'profiling')).read() == '1' and pr.get()
    pr.set(False)
    assert open(os.path.join(tgpu, 'profiling')).read() == '0'

    # ---- profiling
    pr = m.Profiling(root)
    pr.set(True)
    assert open(os.path.join(gpu, 'profiling')).read() == '1' and pr.get()
    pr.set(False)
    assert open(os.path.join(gpu, 'profiling')).read() == '0'
    with open(os.path.join(gpu, 'profiling'), 'w') as f:
        f.write('1\n')
    pr = m.Profiling(root)
    pr.set(True)
    pr.set(False)
    assert pr.get(), 'profiling that was on before is left on'
    with open(os.path.join(gpu, 'profiling'), 'w') as f:
        f.write('0\n')

    # no profiling file (no Panfrost): said once, not at every sample
    said = []
    m.log = said.append
    pr = m.Profiling(os.path.join(root, 'nothing'))
    for _ in range(3):
        pr.set(True)
        pr.set(False)
    assert len(said) == 1 and not pr.get(), said

    # ---- the service, on the session bus of dbus-run-session
    if os.environ.get('DBUS_SESSION_BUS_ADDRESS'):
        from gi.repository import Gio, GLib
        env = dict(os.environ, PYTHONDONTWRITEBYTECODE='1')
        svc = subprocess.Popen([sys.executable, '-I', SRC, '--root', root, '--session'], env=env)
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)

        def call(method):
            r = bus.call_sync(m.BUS_NAME, m.OBJ, m.IFACE, method, None,
                              GLib.VariantType('(s)') if method == 'Sample' else None,
                              Gio.DBusCallFlags.NONE, 3000, None)
            return json.loads(r.unpack()[0]) if method == 'Sample' else None
        try:
            for _ in range(50):
                try:
                    first = call('Sample')
                    break
                except GLib.Error:
                    time.sleep(0.1)
            else:
                raise AssertionError('the service did not come up')
            assert first['profiling'] and first['load'] is None, first
            assert open(os.path.join(gpu, 'profiling')).read() == '1', 'on while asked'
            assert [c['name'] for c in first['clients']][0] == 'gnome-shell', first
            proc(100, 'gnome-shell', {3: ('/dev/dri/renderD128', info(1, 900_000_000, 0, 64))})
            time.sleep(1.0)
            second = call('Sample')
            assert second['load'] is not None and 0.5 < second['load'] <= 0.61, second
            call('Release')
            time.sleep(0.2)
            assert open(os.path.join(gpu, 'profiling')).read() == '0', 'off after Release'
            # a client that stops asking: off after PROFILE_HOLD_S
            call('Sample')
            assert open(os.path.join(gpu, 'profiling')).read() == '1'
            time.sleep(m.PROFILE_HOLD_S + 1.5)
            assert open(os.path.join(gpu, 'profiling')).read() == '0', 'off when nobody asks'
            print('service: ok')
        finally:
            svc.terminate()
            svc.wait(5)
    else:
        print('service: skipped (run under dbus-run-session)')
finally:
    shutil.rmtree(root)

print('test-a13-gpu-top: ok')
