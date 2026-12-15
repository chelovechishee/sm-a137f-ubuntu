#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
"""PC test of the first run's installs and its one welcome, headless (no
window opens; the program is only imported):
  - each PackageKit transaction (Resolve, InstallPackages, RefreshCache)
    gets its hints first, interactive=true among them (without it polkit
    is asked not to ask the PIN, and the install fails at once: "failed to
    obtain authentication"), on a stand-in for the system bus;
  - PackageKit's "not authorized" and "cannot get lock" end in a plain
    sentence, other errors in PackageKit's own text;
  - gis-done writes the marks of Ubuntu's own first-login and upgrade
    flows, keeps one already there, and the user unit orders itself before
    those flows and after the copy of the first setup's settings.

    python3 -IB tools/test-a13-first-run.py
"""
import importlib.util
import os
import subprocess
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
REL = os.path.join(HERE, '..', 'image', 'overlay-release')
PROG = os.path.join(REL, 'usr/lib/a13-first-run/a13-first-run.py')
GISDONE = os.path.join(REL, 'usr/lib/a13-first-run/gis-done')
UNIT = os.path.join(REL, 'usr/lib/systemd/user/a13-first-run.service')
fails = 0


def check(cond, what):
    global fails
    if not cond:
        fails += 1
        print('FAIL', what)


spec = importlib.util.spec_from_file_location('a13_first_run', PROG)
fr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fr)
GLib = fr.GLib


class Bus:
    """The system bus as PackageKit answers it: a transaction path per
    CreateTransaction, every call recorded; signals sent by the test."""

    def __init__(self):
        self.calls, self.handlers, self.n = [], {}, 0

    def call_sync(self, name, path, iface, method, args, rtype, flags, timeout, cancel):
        self.calls.append((path, method, args.unpack() if args is not None else None))
        if method == 'CreateTransaction':
            self.n += 1
            return GLib.Variant('(o)', ('/%d' % self.n,))
        return None

    def call(self, name, path, iface, method, args, rtype, flags, timeout, cancel, cb):
        self.calls.append((path, method, args.unpack()))

    def signal_subscribe(self, sender, iface, member, path, arg0, flags, cb):
        self.handlers[path] = cb
        return len(self.handlers)

    def signal_unsubscribe(self, sig):
        pass

    def send(self, path, signal, value):
        self.handlers[path](self, fr.PK, path, fr.PK_TX, signal, value)


def install(signals):
    """A PackageKit install of a13-feature-x; signals: what PackageKit
    sends for each transaction. Returns the calls and done()'s values."""
    bus = Bus()
    got = []
    pk = fr.PackageKit.__new__(fr.PackageKit)
    pk.names, pk.progress, pk.done = ['a13-feature-x'], lambda p: None, lambda ok, e: got.append((ok, e))
    pk.ids, pk.error, pk.code, pk.sig, pk.bus = [], None, None, 0, bus
    pk._start('Resolve', GLib.Variant('(tas)', (0, pk.names)))
    for path, signal, value in signals:
        bus.send(path, signal, value)
    return bus.calls, got


def hinted_before(calls, method):
    """SetHints with interactive=true on the transaction of METHOD, before it."""
    i = [c[1] for c in calls].index(method)
    path = calls[i][0]
    hints = [c for c in calls[:i] if c[0] == path and c[1] == 'SetHints']
    return bool(hints) and 'interactive=true' in hints[0][2][0]


hints = fr.pk_hints().unpack()[0]
check('interactive=true' in hints and any(h.startswith('locale=') for h in hints),
      'the hints: %r' % hints)

ok_run = [('/1', 'Package', GLib.Variant('(uss)', (2, 'a13-feature-x;1;arm64;A13', 'x'))),
          ('/1', 'Finished', GLib.Variant('(uu)', (fr.PK_EXIT_SUCCESS, 10))),
          ('/2', 'Finished', GLib.Variant('(uu)', (fr.PK_EXIT_SUCCESS, 10)))]
calls, got = install(ok_run)
check(got == [(True, None)], 'installed: %r' % got)
check(hinted_before(calls, 'Resolve') and hinted_before(calls, 'InstallPackages'),
      'interactive before Resolve and InstallPackages: %r' % calls)
check(calls[-1][1] == 'InstallPackages' and calls[-1][2][1] == ['a13-feature-x;1;arm64;A13'],
      'installs what Resolve found: %r' % calls[-1:])

for code, want in ((fr.PK_ERROR_NOT_AUTHORIZED, 'PIN was not given'),
                   (fr.PK_ERROR_CANNOT_GET_LOCK, 'another install is running'),
                   (7, 'the network went away')):
    calls, got = install(ok_run[:2] + [
        ('/2', 'ErrorCode', GLib.Variant('(us)', (code, 'the network went away'))),
        ('/2', 'Finished', GLib.Variant('(uu)', (2, 10)))])
    check(len(got) == 1 and got[0][0] is False and want in (got[0][1] or ''),
          'PackageKit error %d: %r' % (code, got))

# refresh_lists: hinted too (its bus from Gio: the stand-in put there)
bus = Bus()
real = fr.Gio.bus_get_sync
fr.Gio.bus_get_sync = lambda *_a: bus
try:
    fr.refresh_lists(lambda: None)
finally:
    fr.Gio.bus_get_sync = real
check(hinted_before(bus.calls, 'RefreshCache'), 'interactive before RefreshCache: %r' % bus.calls)

# gis-done: the marks, an existing one kept
with tempfile.TemporaryDirectory() as d:
    env = dict(os.environ, HOME=d, XDG_CONFIG_HOME=os.path.join(d, 'cfg'))
    p = subprocess.run(['sh', GISDONE], env=env, capture_output=True, text=True, timeout=20)
    v = subprocess.run(['sh', '-c', '. /etc/os-release && echo "$VERSION_ID"'],
                       capture_output=True, text=True).stdout.strip()
    done = os.path.join(d, 'cfg/gnome-initial-setup-done')
    check(p.returncode == 0 and open(done).read() == 'yes', 'gis-done: the first-login mark')
    check(not v or os.path.exists(os.path.join(d, 'cfg/gnome-initial-setup/upgrade-%s-done' % v)),
          'gis-done: the upgrade mark of %s' % v)
    open(done, 'w').write('kept')
    p = subprocess.run(['sh', GISDONE], env=env, capture_output=True, text=True, timeout=20)
    check(p.returncode == 0 and open(done).read() == 'kept', 'gis-done: an existing mark kept')

unit = open(UNIT).read()
check('ExecStartPre=/usr/lib/a13-first-run/gis-done' in unit, 'the unit runs gis-done first')
check('Before=gnome-initial-setup-first-login.service gnome-initial-setup-upgrade-login.service'
      in unit, 'the unit starts before Ubuntu\'s welcome flows')
after = [ln for ln in unit.splitlines() if ln.startswith('After=')]
check(after and 'gnome-initial-setup-copy-worker.service' in after[0],
      'the unit starts after the copy worker')

print('test-a13-first-run: %s' % ('ok' if not fails else '%d failed' % fails))
raise SystemExit(1 if fails else 0)
