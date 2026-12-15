#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
"""PC test of a13-first-update (image/overlay-release/usr/sbin): when it
waits (offline, metered, low battery, the usual updates running), when it
runs unattended-upgrades and with which APT_CONFIG, the done mark and the
unit turned off after a success only; the language package first only
when one is pending (an empty list is no wait); an interrupted dpkg
finished first (dpkg --configure -a), said in the log; a busy package
database waited for, its holder named (dpkg-state.sh, with a fake
/proc/locks); and that its APT_CONFIG makes apt read OnlyOnACPower
"false" over 52a13-unattended-upgrades' "true" and wait for the lock.
Stand-ins for nmcli, busctl, on_ac_power, systemctl, apt-get, dpkg and
unattended-upgrade; nothing of the PC is changed.

    python3 -IB tools/test-a13-first-update.py
"""
import os
import shutil
import subprocess
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
REL = os.path.join(HERE, '..', 'image', 'overlay-release')
SCRIPT = os.path.join(REL, 'usr/sbin/a13-first-update')
LIB = os.path.join(REL, 'usr/lib/a13-first-update/dpkg-state.sh')
fails = 0


def check(cond, what):
    global fails
    if not cond:
        fails += 1
        print('FAIL', what)


STUBS = {
    'nmcli': 'echo "$T_NM"',
    'busctl': 'echo "u $T_METERED"',
    'on_ac_power': 'exit "$T_AC"',
    'systemctl': 'echo "systemctl $*" >> "$T/log"\n'
                 '[ "$*" = "start a13-lang-pack.service" ] && rm -f "$T/run/a13-lang-pack/pending"\n'
                 '[ "$1 $2" = "-q is-active" ] && exit "$T_UPGRADE_ACTIVE"\nexit 0',
    'apt-get': 'echo "apt-get $*" >> "$T/log"\n'
               '[ "$T_APTGET" = 0 ] && case " $* " in *" install "*)\n'
               '  for p; do case $p in a13-lang-*) : > "$T/installed-$p" ;; esac; done ;; esac\n'
               'exit "$T_APTGET"',
    'apt-cache': 'exit 0',
    'dpkg-query': 'for p; do :; done\n[ -e "$T/installed-$p" ] && echo "install ok installed"; exit 0',
    'unattended-upgrade': 'echo "u-u APT_CONFIG=$APT_CONFIG" >> "$T/log"\nexit "$T_UU"',
    'a13-update-snapshot': 'echo snapshot >> "$T/log"',
    'logger': 'exit 0',
    'id': 'echo 0',
    # --audit: $T_AUDIT; --configure -a: $T_DPKG, the journal gone after a success
    'dpkg': 'case "$*" in\n'
            '--audit) [ -n "${T_AUDIT:-}" ] && echo "$T_AUDIT"; exit 0 ;;\n'
            '*--configure*) echo "dpkg $*" >> "$T/log"\n'
            '  [ "$T_DPKG" = 0 ] && rm -f "$T"/var/lib/dpkg/updates/*\n  exit "$T_DPKG" ;;\n'
            'esac\nexit 0',
    # a wait: the lock comes free after T_FREE_AFTER of them (0: never)
    'sleep': 'echo "sleep $*" >> "$T/log"\n'
             'n=$(grep -c "^sleep" "$T/log")\n'
             '[ "${T_FREE_AFTER:-0}" != 0 ] && [ "$n" -ge "$T_FREE_AFTER" ] && : > "$T/proc-locks"\n'
             'exit 0',
}


def setup(d):
    b = os.path.join(d, 'bin')
    os.makedirs(b)
    for name, body in STUBS.items():
        with open(os.path.join(b, name), 'w') as f:
            f.write('#!/bin/sh\n' + body + '\n')
        os.chmod(os.path.join(b, name), 0o755)
    for p in ('var/lib/apt/periodic', 'var/lib/apt/lists', 'var/lib/dpkg/updates',
              'var/cache/apt/archives', 'run/a13-lang-pack', 'ps/battery', 'ps/ac'):
        os.makedirs(os.path.join(d, p))
    for p in ('var/lib/dpkg/lock-frontend', 'var/lib/dpkg/lock', 'var/lib/apt/lists/lock',
              'var/cache/apt/archives/lock', 'proc-locks'):
        open(os.path.join(d, p), 'w').close()
    with open(os.path.join(d, 'ps/battery/type'), 'w') as f:
        f.write('Battery\n')
    with open(os.path.join(d, 'ps/ac/type'), 'w') as f:
        f.write('Mains\n')
    lib = open(LIB).read()
    for a, b2 in (('/var/lib/', d + '/var/lib/'), ('/var/cache/', d + '/var/cache/'),
                  ('/proc/locks', d + '/proc-locks')):
        check(a in lib, 'dpkg-state.sh has %s' % a)
        lib = lib.replace(a, b2)
    with open(os.path.join(d, 'dpkg-state.sh'), 'w') as f:
        f.write(lib)
    src = open(SCRIPT).read()
    for a, b2 in (('PATH=/usr/sbin:/usr/bin:/sbin:/bin', 'PATH=%s:/usr/bin:/bin' % b),
                  ('/usr/lib/a13-first-update/dpkg-state.sh', d + '/dpkg-state.sh'),
                  ('/var/lib/', d + '/var/lib/'), ('/run/a13-lang-pack', d + '/run/a13-lang-pack'),
                  ('/sys/class/power_supply', d + '/ps'),
                  ('/usr/sbin/a13-update-snapshot', b + '/a13-update-snapshot')):
        check(a in src, 'script has %s' % a)
        src = src.replace(a, b2)
    with open(os.path.join(d, 'a13-first-update'), 'w') as f:
        f.write(src)
    os.chmod(os.path.join(d, 'a13-first-update'), 0o755)


def hold_lock(d, path='var/lib/dpkg/lock-frontend', pid=None):
    """A fake /proc/locks line: PID (this test, by default) holds PATH."""
    ino = os.stat(os.path.join(d, path)).st_ino
    with open(os.path.join(d, 'proc-locks'), 'w') as f:
        f.write('1: POSIX  ADVISORY  WRITE 4242 b3:02:999 0 EOF\n')
        f.write('2: POSIX  ADVISORY  WRITE %d b3:02:%d 0 EOF\n' % (pid or os.getpid(), ino))
        f.write('2: -> POSIX  ADVISORY  WRITE 4343 b3:02:%d 0 EOF\n' % ino)


def run(d, *args, nm='connected', metered=2, ac=1, battery=80, upgrade_active=1,
        aptget=0, uu=0, audit='', dpkg=0, free_after=0):
    with open(os.path.join(d, 'ps/battery/capacity'), 'w') as f:
        f.write('%d\n' % battery)
    log = os.path.join(d, 'log')
    if os.path.exists(log):
        os.unlink(log)
    env = dict(os.environ, T=d, T_NM=nm, T_METERED=str(metered), T_AC=str(ac),
               T_UPGRADE_ACTIVE=str(upgrade_active), T_APTGET=str(aptget), T_UU=str(uu),
               T_AUDIT=audit, T_DPKG=str(dpkg), T_FREE_AFTER=str(free_after))
    p = subprocess.run([os.path.join(d, 'a13-first-update')] + list(args), env=env,
                       capture_output=True, text=True)
    calls = open(log).read() if os.path.exists(log) else ''
    return p.returncode, p.stdout + p.stderr, calls


def done(d):
    return os.path.exists(os.path.join(d, 'var/lib/a13-first-update/done'))


def fresh():
    d = tempfile.mkdtemp(prefix='a13-first-update.')
    setup(d)
    return d


d = fresh()
try:
    rc, out, calls = run(d, nm='disconnected')
    check(rc == 0 and 'offline' in out and 'u-u' not in calls and not done(d), 'offline: waits')
    rc, out, calls = run(d, 'status', nm='disconnected')
    check(out.strip() == 'pending: waiting for offline', 'status offline: %r' % out)
    rc, out, calls = run(d, metered=3)
    check(rc == 0 and 'metered' in out and 'apt-get' not in calls, 'guessed metered: waits')
    rc, out, calls = run(d, metered=1)
    check('apt-get' not in calls, 'metered: waits')
    rc, out, calls = run(d, battery=30)
    check(rc == 0 and '50 %' in out and 'apt-get' not in calls, 'battery 30 %% off the charger: waits')
    rc, out, calls = run(d, upgrade_active=0)
    check(rc == 0 and 'apt-get' not in calls, 'apt-daily-upgrade running: leaves it alone')
    rc, out, calls = run(d, aptget=100)
    check(rc == 1 and 'u-u' not in calls and not done(d), 'no lists: fails, not done')
    rc, out, calls = run(d, uu=1)
    check(rc == 1 and 'u-u APT_CONFIG=/usr/lib/a13-first-update/apt.conf' in calls and not done(d),
          'u-u stopped: fails, not done')
    check('disable' not in calls, 'not turned off after a failure')
    check(calls.index('snapshot') < calls.index('apt-get') < calls.index('u-u'),
          'snapshot, lists, then u-u: %r' % calls)
    # an empty list (a13-lang-pack wrote one before with a blank line):
    # no language wait at all
    open(os.path.join(d, 'run/a13-lang-pack/pending'), 'w').write('\n')
    rc, out, calls = run(d, uu=1)
    check('a13-lang-pack' not in calls and 'sleep' not in calls and 'language' not in out,
          'empty pending list: no wait: %r %r' % (out, calls))
    # the busy database: waits for it, names the holder, then goes on
    hold_lock(d)
    rc, out, calls = run(d, uu=1, free_after=3)
    check('waiting for the package database: python3, pid %d is using it' % os.getpid() in out
          and 'the package database is free (after 15 s)' in out
          and out.count('waiting for the package database') == 1
          and calls.index('sleep 5') < calls.index('apt-get') and 'u-u' in calls,
          'busy package database: waits, names the holder once: %r %r' % (out, calls))
    # the holder gone without its process (a stale pid): "another program"
    hold_lock(d, 'var/lib/apt/lists/lock', pid=999999999)
    rc, out, calls = run(d, uu=1, free_after=1)
    check('another program is using it' in out, 'unknown holder: %r' % out)
    # never free: gives up after APT_WAIT, says so, no u-u
    hold_lock(d)
    src = open(os.path.join(d, 'a13-first-update')).read()
    open(os.path.join(d, 'a13-first-update'), 'w').write(src.replace('APT_WAIT=1800', 'APT_WAIT=20'))
    rc, out, calls = run(d)
    check(rc == 1 and 'still busy after 20 s' in out and 'u-u' not in calls and not done(d),
          'database busy for good: gives up, tried again: %r %r' % (out, calls))
    open(os.path.join(d, 'a13-first-update'), 'w').write(src)
    open(os.path.join(d, 'proc-locks'), 'w').close()
    # dpkg interrupted (a journal in updates/): finished first, said plainly
    open(os.path.join(d, 'var/lib/dpkg/updates/0001'), 'w').close()
    rc, out, calls = run(d, uu=1)
    check('dpkg was interrupted' in out and 'installs work again' in out
          and 'dpkg --force-confold --configure -a' in calls
          and calls.index('dpkg --force') < calls.index('snapshot') < calls.index('u-u'),
          'interrupted dpkg: --configure -a before the run: %r %r' % (out, calls))
    # dpkg --audit names a half-installed package, the repair fails: no run
    rc, out, calls = run(d, audit='language-pack-en-base: half configured', dpkg=1)
    check(rc == 1 and 'dpkg --configure -a failed (exit 1)' in out and 'apt-get' not in calls
          and 'u-u' not in calls and not done(d),
          'repair failed: stops, tried again: %r %r' % (out, calls))
    # nothing interrupted: dpkg not run
    rc, out, calls = run(d, uu=1)
    check('dpkg' not in calls, 'dpkg fine: no repair: %r' % calls)
    # the language package first (its service), then the run
    open(os.path.join(d, 'run/a13-lang-pack/pending'), 'w').write('a13-lang-ru\n')
    rc, out, calls = run(d, battery=30, ac=0)
    check(rc == 0 and 'the language package first: a13-lang-ru' in out
          and calls.index('systemctl start a13-lang-pack.service') < calls.index('u-u') and done(d),
          'on the charger at 30 %%, after the language package: runs: %r %r' % (out, calls))
    check('systemctl disable a13-first-update.service' in calls, 'turned off after the success')
    rc, out, calls = run(d)
    check(rc == 0 and calls == '', 'done: nothing more')
    rc, out, calls = run(d, 'status')
    check(out.startswith('done '), 'status done: %r' % out)
finally:
    shutil.rmtree(d)

d = fresh()
try:
    open(os.path.join(d, 'var/lib/apt/periodic/unattended-upgrades-stamp'), 'w').close()
    rc, out, calls = run(d)
    check(rc == 0 and 'u-u' not in calls and done(d) and 'disable' in calls,
          'unattended-upgrades ran before: done without a run')
finally:
    shutil.rmtree(d)

# a13-lang-pack: its list of what waits is empty when nothing does (a
# blank line made a13-first-update wait 10 minutes for nothing); the
# install after an interrupted dpkg is repaired, and the list emptied
LANGPACK = os.path.join(REL, 'usr/sbin/a13-lang-pack')
d = fresh()
try:
    os.makedirs(os.path.join(d, 'var/lib/AccountsService/users'))
    src = open(LANGPACK).read()
    for a, b2 in (('PATH=/usr/sbin:/usr/bin:/sbin:/bin', 'PATH=%s/bin:/usr/bin:/bin' % d),
                  ('/usr/lib/a13-first-update/dpkg-state.sh', d + '/dpkg-state.sh'),
                  ('/var/lib/', d + '/var/lib/'), ('/run/a13-lang-pack', d + '/run/a13-lang-pack')):
        check(a in src, 'a13-lang-pack has %s' % a)
        src = src.replace(a, b2)
    open(os.path.join(d, 'a13-lang-pack'), 'w').write(src)
    os.chmod(os.path.join(d, 'a13-lang-pack'), 0o755)
    pending = os.path.join(d, 'run/a13-lang-pack/pending')

    def lang(user, language, **kw):
        if user:
            open(os.path.join(d, 'var/lib/AccountsService/users', user), 'w').write(
                '[User]\nLanguage=%s\n' % language)
        log = os.path.join(d, 'log')
        if os.path.exists(log):
            os.unlink(log)
        env = dict(os.environ, T=d, T_NM=kw.get('nm', 'connected'), T_APTGET='0',
                   T_AUDIT='', T_DPKG='0', T_FREE_AFTER='0')
        p = subprocess.run([os.path.join(d, 'a13-lang-pack')], env=env, capture_output=True, text=True)
        calls = open(log).read() if os.path.exists(log) else ''
        return p.returncode, p.stdout + p.stderr, calls

    rc, out, calls = lang('one', 'en_US.UTF-8')
    check(rc == 0 and os.path.getsize(pending) == 0 and calls == '',
          'English: nothing pending, an empty file: %r' % open(pending).read())
    rc, out, calls = lang('one', 'ru_RU.UTF-8', nm='disconnected')
    check(rc == 0 and open(pending).read() == 'a13-lang-ru\n' and 'offline' in out,
          'Russian offline: one name a line: %r' % open(pending).read())
    open(os.path.join(d, 'var/lib/dpkg/updates/0007'), 'w').close()
    rc, out, calls = lang(None, None)
    check(rc == 0 and 'dpkg was interrupted' in out
          and calls.index('dpkg --force-confold --configure -a') < calls.index('apt-get -y')
          and 'install a13-lang-ru' in calls and os.path.getsize(pending) == 0,
          'online: repaired, installed, list empty: %r %r %r' % (out, calls, open(pending).read()))
finally:
    shutil.rmtree(d)

# the APT_CONFIG: apt reads it, then the parts, then its main file last
if shutil.which('apt-config'):
    with tempfile.TemporaryDirectory() as d:
        parts = os.path.join(d, 'apt.conf.d')
        os.makedirs(parts)
        shutil.copy(os.path.join(HERE, '..', 'image/overlay/etc/apt/apt.conf.d/52a13-unattended-upgrades'), parts)
        conf = open(os.path.join(REL, 'usr/lib/a13-first-update/apt.conf')).read()
        main = '/usr/lib/a13-first-update/last.conf'
        check('Dir::Etc::main "%s";' % main in conf, 'apt.conf names last.conf')
        conf = conf.replace(main, os.path.join(REL, main.lstrip('/')))
        conf = 'Dir::Etc::parts "%s";\n' % parts + conf
        open(os.path.join(d, 'apt.conf'), 'w').write(conf)
        env = dict(os.environ, APT_CONFIG=os.path.join(d, 'apt.conf'), LC_ALL='C')
        dump = subprocess.run(['apt-config', 'dump'], env=env, capture_output=True, text=True).stdout
        check('Unattended-Upgrade::OnlyOnACPower "false";' in dump, 'OnlyOnACPower false wins')
        check('Unattended-Upgrade::Automatic-Reboot "false";' in dump, 'never a restart')
        check('DPkg::Lock::Timeout "1800";' in dump, 'u-u waits for the package database')
        check('Allowed-Origins:: "A13:resolute";' in dump, 'the phone\'s settings still read')
        env['APT_CONFIG'] = os.path.join(d, 'none')
        plain = 'Dir::Etc::parts "%s";\n' % parts
        open(os.path.join(d, 'none'), 'w').write(plain)
        dump = subprocess.run(['apt-config', 'dump'], env=env, capture_output=True, text=True).stdout
        check('Unattended-Upgrade::OnlyOnACPower "true";' in dump, 'without it: true')
else:
    print('test-a13-first-update: no apt-config here, the APT_CONFIG part skipped')

print('test-a13-first-update: %s' % ('ok' if not fails else '%d failed' % fails))
raise SystemExit(1 if fails else 0)
