#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
"""PC test of a13-report (image/overlay/usr/bin): what redact() takes out
of journal lines, and a report of a test tree (--root: /sys, /run, /etc,
/var and /proc of a directory; no program is run) with its sections, the
state files that hold nothing private, and the file's mode 600.

    python3 -IB tools/test-a13-report.py [--keep DIR]

--keep DIR leaves the sample report in DIR (for tools/a13-leak-check).
"""
import importlib.machinery
import importlib.util
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
loader = importlib.machinery.SourceFileLoader(
    'a13report', os.path.join(HERE, '..', 'image/overlay/usr/bin/a13-report'))
spec = importlib.util.spec_from_loader('a13report', loader)
m = importlib.util.module_from_spec(spec)
loader.exec_module(m)

fails = 0


def check(cond, what):
    global fails
    if not cond:
        fails += 1
        print('FAIL', what)


def gone(line, secret, me='anna'):
    out = m.redact(line, me)
    check(secret not in out, 'redact %r -> %r' % (line, out))
    return out


# all made up
gone('a13-ril: call from +7 999 000-00-01 ended', '000-00-01')
gone('sms to +79990000001 sent', '9990000001')
gone('dialing 89990000001', '89990000001')
gone('modem: IMEI 350000000000001', '350000000000001')
gone('IMSI=001010000000001', '001010000000001')
gone('ICCID 8900100000000000001', '8900100000000000001')
gone('fix at 45.12340, 12.56780 acc 12', '45.12340')
gone('lat=45.1234 lon=12.5678', '45.1234')
gone('gnss: latitude: 45.1234', '45.1234')
gone('$GPGGA,123519,4507.404,N,01234.068,E,1,08,0.9,545.4,M,46.9,M,,*49', '4507.404')
gone('wpa_supplicant: psk=hunter2-made-up', 'hunter2')
gone('password: "made up secret"', 'made up secret')
gone('mail for someone@example.org', 'someone@example.org')
gone('wlan0: associated with 12:34:56:78:9a:bc', '12:34:56:78:9a:bc')
gone('file /home/%s/Photos/x.jpg' % 'boris', 'boris')   # %s: no home path in the tree
gone('Accepted publickey from 203.0.113.7 port 50000', '203.0.113.7')
gone('wlan0: 192.0.2.20/24', '192.0.2.20')
m.names = lambda me: [me, 'Anna Example']
gone('session opened for user anna(uid=1000)', 'anna')
gone('accounts: Anna Example logged in', 'Anna Example')
check(m.redact('Session of user annabel', 'anna') == 'Session of user annabel', 'a longer name stays')
gone('home-anna-x.mount: Deactivated', 'anna')
gone('with address 192.0.2.20.', '192.0.2')
gone('address 2001:db8:1234::1 on wlan0', '2001:db8:1234::1')
check(m.redact('/home/%s/Documents/r.txt' % 'anna', 'anna') == '~/Documents/r.txt', 'own home: ~')
keep = [
    '2026-12-12T01:02:03.123456+00:00 phone kernel: mt6768 thermal 45000',
    '[   12.345678] sm5714-battery: capacity 80',
    'a13-kernel 7.3.0-a13.4 linux-image-7.3.0 ffff000012345678',
    'python3[1234567]: started',
    'usb0: 172.16.42.1/24, lo: 127.0.0.1, fe80::1',
    'pam_unix(gdm-password:session): session opened',
    'Started a13-ril.service - modem (pid 1234).',
]
for line in keep:
    check(m.redact(line, 'anna') == line, 'kept as it is: %r -> %r' % (line, m.redact(line, 'anna')))

m.run = lambda argv, timeout=60: '\n'.join([
    '2026-12-12T01:00:00.000000+00:00 phone chatty[900]: message from Anna Example: hello',
    '2026-12-12T01:00:01.000000+00:00 phone a13-gnssd[901]: fix 45.12 12.56',
    '2026-12-12T01:00:02.000000+00:00 phone NetworkManager[902]: <info> wlan0: up'])
j = m.journal(['-b', '0'])
check('chatty' not in j.split('(left out')[0] and 'Anna' not in j and '45.12' not in j, 'left out: %r' % j)
check('NetworkManager[902]: <info> wlan0: up' in j and '1 lines of a13-gnssd, 1 lines of chatty' in j,
      'the rest kept, the count said: %r' % j)

# Wi-Fi network names (all made up): plain, with spaces, quotes, non-ASCII
# (wpa_supplicant writes those bytes as \xNN), short


def wpa(name):
    """wpa_supplicant's printf_encode()"""
    out = ''
    for b in name.encode():
        c = chr(b)
        out += ('\\' + c if c in '"\\' else c) if 32 <= b < 127 else '\\x%02x' % b
    return out


loader.exec_module(m)
m.names = lambda me: [me]
for ssid in ('MadeUpNet', 'Made Up Net 5G', 'Kitchen "Cafe" 2', "it's mine", 'Кафе Ромашка', 'Zx'):
    lines = '\n'.join([
        "wpa_supplicant[523]: wlan0: SME: Trying to authenticate with 12:34:56:78:9a:bc (SSID='%s' freq=2412 MHz)"
        % wpa(ssid),
        "wpa_supplicant[523]: wlan0: Trying to associate with 12:34:56:78:9a:bc (SSID='%s' freq=2412 MHz)"
        % wpa(ssid),
        'wpa_supplicant[523]: wlan0: CTRL-EVENT-SSID-TEMP-DISABLED id=0 ssid="%s" auth_failures=1 duration=10'
        % wpa(ssid),
        "NetworkManager[692]: <info>  [1.1] device (wlan0): Activation: starting connection '%s' "
        "(4862cc36-0563-4621-8f32-000000000000)" % ssid,
        "NetworkManager[692]: <info>  [1.2] device (wlan0): Activation: (wifi) connection '%s' has security, "
        "and secrets exist.  No new secrets needed." % ssid,
        "NetworkManager[692]: <info>  [1.3] Config: added 'ssid' value '%s'" % ssid,
        'NetworkManager[692]: <info>  [1.4] device (wlan0): Activation: (wifi) Stage 2 of 5 (Device Configure) '
        'successful. Connected to wireless network "%s"' % ssid,
        "NetworkManager[692]: <info>  [1.5] policy: set '%s' (wlan0) as default for IPv4 routing and DNS" % ssid,
        'a13-wifi: SSID: %s' % ssid,
    ])
    # the audit line has no device: masked as a name found in the other lines
    audit = ('NetworkManager[692]: <info>  [1.0] audit: op="connection-add-activate" '
             'uuid="4862cc36-0563-4621-8f32-000000000000" name="%s" pid=1482 uid=1000' % ssid)
    for text, wifi in ((lines + '\n' + audit, ()), (audit, m.wifi_names(lines))):
        out = m.redact(text, 'anna', wifi)
        check(ssid not in out and wpa(ssid) not in out, 'SSID %r left in %r' % (ssid, out))
    check(m.redact(lines, 'anna').count('<wifi-network>') == 9, 'every SSID line masked: %r' % ssid)
for line in ("NetworkManager[692]: <info>  [1.6] device (lo): Activation: starting connection 'lo' (ec42)",
             "NetworkManager[692]: <info>  [1.7] Config: added 'scan_ssid' value '1'",
             'wpa_supplicant[558]: wlan0: CTRL-EVENT-DISCONNECTED bssid=<hw-address> reason=3',
             'systemd[2558]: Starting a13-battery-sample@app.service - Battery use by app...'):
    check(m.redact(line, 'anna') == line, 'kept as it is: %r -> %r' % (line, m.redact(line, 'anna')))

# the whole report: a name of one section masked in another; a program that
# would only crash on root's file is not run
journal_text = '\n'.join([
    "2026-12-12T01:00:00.000000+00:00 phone wpa_supplicant[1]: wlan0: Trying to associate with "
    "12:34:56:78:9a:bc (SSID='Made Up Net 5G' freq=2412 MHz)",
    '2026-12-12T01:00:01.000000+00:00 phone a13-x[2]: remembered "Made Up Net 5G"'])
ran = []


def fake_run(argv, timeout=60):
    ran.append(argv[0])
    return journal_text if argv[0] == 'journalctl' else 'ok'


m.run = fake_run
m.FAKE = False
saved_access = m.os.access
m.os.access = lambda p, mode: p != '/var/lib/a13-kernel/state.json'
_now, text = m.report('anna')
m.os.access = saved_access
check('Made Up Net' not in text and '<wifi-network>' in text, 'report: SSID masked everywhere')
check('a13-boot-image' not in ran and 'a13-boot-image status: (not run' in text,
      'a13-boot-image status not run without its state file')
m.FAKE = True
loader.exec_module(m)
out_dir = None
if sys.argv[1:2] == ['--keep'] and len(sys.argv) > 2:
    out_dir = sys.argv[2]
with tempfile.TemporaryDirectory() as root:
    def put(p, text):
        f = os.path.join(root, p.lstrip('/'))
        os.makedirs(os.path.dirname(f), exist_ok=True)
        with open(f, 'w') as fh:
            fh.write(text)
    for a, v in (('type', 'Battery'), ('status', 'Discharging'), ('capacity', '64'),
                 ('voltage_now', '3912000'), ('temp', '301')):
        put('/sys/class/power_supply/sm5714-battery/' + a, v + '\n')
    put('/sys/class/power_supply/sm5714-charger/type', 'Mains\n')
    put('/sys/class/power_supply/sm5714-charger/online', '0\n')
    put('/run/a13-ril.state', 'idle\n')
    put('/run/a13-sleepd.stats', '{"suspends": 12, "wakes": {"rtc": 3}}\n')
    put('/etc/a13/rescue.conf', 'RESCUE=closed\n')
    put('/etc/os-release', 'PRETTY_NAME="Ubuntu 26.04 LTS"\n')
    put('/proc/meminfo', 'MemTotal: 3800000 kB\nMemAvailable: 2100000 kB\nCached: 1 kB\n')
    put('/proc/uptime', '1234.56 2345.67\n')
    put('/proc/loadavg', '0.50 0.40 0.30 1/300 4000\n')
    # private files a13-report never reads
    put('/var/lib/a13-sms/inbox', '+79990000001 secret text\n')
    put('/run/a13-location', '45.1234 12.5678\n')
    os.makedirs(os.path.join(root, 'home'), exist_ok=True)
    out = os.path.join(out_dir or root, 'a13-report-sample.txt')
    rc = m.main(['--root', root, '--out', out])
    check(rc == 0, 'report written')
    text = open(out).read()
    check(os.stat(out).st_mode & 0o777 == 0o600, 'mode 600')
    for want in ('==== a13-report', '==== our packages and the kernel', '==== state',
                 '/run/a13-ril.state: idle', 'RESCUE=closed', '==== battery',
                 'sm5714-battery: status=Discharging capacity=64', 'MemAvailable',
                 '==== journal, this boot', '==== journal, the boot before', '==== kernel, this boot'):
        check(want in text, 'report has %r' % want)
    for never in ('secret text', '9990000001', '45.1234', 'a13-sms'):
        check(never not in text, 'report has not %r' % never)
print('test-a13-report: %s' % ('ok' if not fails else '%d failed' % fails))
raise SystemExit(1 if fails else 0)
