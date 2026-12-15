#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
"""PC test of a13-sos (tools/a13-sos): the SOS's order of things with a
fake phone and a fake clock (SMS first, then the numbers called in turn,
retries, hangup, stop, no network, a call already on), the emergency
dialer's numbers and call, the message (in English, and in Russian with
image/locale/ru/a13-phone.po compiled into a temporary A13_LOCALEDIR), the
settings. Loads tools/a13-find-phone as a13-sos does.

    python3 -IB tools/test-a13-sos.py
"""
import importlib.machinery
import importlib.util
import os
import shutil
import subprocess
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
PO = os.path.join(HERE, '..', 'image', 'locale', 'ru', 'a13-phone.po')
LOCALEDIR = tempfile.mkdtemp(prefix='test-a13-sos-')
if shutil.which('msgfmt'):
    os.makedirs(os.path.join(LOCALEDIR, 'ru', 'LC_MESSAGES'))
    subprocess.run(['msgfmt', '-c', '-o', os.path.join(LOCALEDIR, 'ru', 'LC_MESSAGES', 'a13-phone.mo'),
                    PO], check=True)


def load(lang):
    """a13-sos (and its a13-find-phone) as a session in LANG would run it"""
    os.environ['LANGUAGE'] = lang
    os.environ['A13_LOCALEDIR'] = LOCALEDIR
    loader = importlib.machinery.SourceFileLoader('a13sos', os.path.join(HERE, 'a13-sos'))
    spec = importlib.util.spec_from_loader('a13sos', loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


m = load('en')

fails = 0


def check(cond, what):
    global fails
    if not cond:
        fails += 1
        print('FAIL', what)


class FakePhone:
    def __init__(self, net=(True, ''), in_call=False):
        self.net = net
        self.busy = in_call
        self.now = 0.0
        self.timers = {}
        self.tid = 0
        self.sms = []		# [number, done]
        self.calls = []		# [number, on_state, path]
        self.hungup = []
        self.speaker_on = []
        self.forgotten = []
        self.fail_calls = set()

    def network(self):
        return self.net

    def battery(self):
        return 'Заряд 54 %.'

    def in_call(self):
        return self.busy

    def send_sms(self, number, text, done):
        self.sms.append([number, done, text])

    def call(self, number, on_state):
        if number in self.fail_calls:
            return None
        path = '/call/%d' % len(self.calls)
        self.calls.append([number, on_state, path])
        return path

    def forget(self, path):
        self.forgotten.append(path)

    def hangup(self, path):
        self.hungup.append(path)

    def speaker(self, on):
        self.speaker_on.append(on)

    def timer(self, seconds, fn):
        self.tid += 1
        self.timers[self.tid] = (self.now + seconds, fn)
        return self.tid

    def cancel(self, tid):
        self.timers.pop(tid, None)

    def advance(self, seconds):
        end = self.now + seconds
        while True:
            due = [(t, k) for k, (t, f) in self.timers.items() if t <= end]
            if not due:
                break
            t, k = min(due)
            self.now = t
            fn = self.timers.pop(k)[1]
            fn()
        self.now = end


def run(conf, **kw):
    phone = FakePhone(**kw)
    events = []
    quits = []
    sos = m.Sos(phone, conf, events.append, lambda: quits.append(1))
    sos.start()
    return phone, sos, events, quits


def evs(events, ev):
    return [e for e in events if e['ev'] == ev]


A, B = '+7 900 000-00-01', '8 900 000 00 02'

# 1. two numbers: SMS to both, then A called on the loudspeaker; A answers, the call ends: done
ph, sos, ev, q = run({'numbers': [A, B], 'call': True})
check(ev[0] == {'ev': 'start', 'numbers': 2, 'call': True}, 'start %r' % ev[:1])
check([s[0] for s in ph.sms] == [A, B] and not ph.calls, 'SMS first, no call yet')
ph.sms[0][1](True)
check(not ph.calls, 'the call waits for every SMS')
ph.sms[1][1](True)
check(len(ph.calls) == 1 and ph.calls[0][0] == A and ph.speaker_on == [True], 'A called on the speaker')
ph.calls[0][1](m.CS_RINGING_OUT)
ph.calls[0][1](m.CS_ACTIVE)
ph.advance(100)
check(not ph.hungup, 'an answered call is never cut')
ph.calls[0][1](m.CS_TERMINATED)
check(len(ph.calls) == 1, 'no one else called after an answer')
check(ev[-1] == {'ev': 'done', 'sent': 2, 'answered': True} and q == [1], 'done %r' % ev[-1:])
check([e['state'] for e in evs(ev, 'call')] == ['dialing', 'ringing', 'active', 'ended'], 'call states')
check(all('900' not in str(e) for e in ev), 'no number in the events')

# 2. A does not answer in RING_S: hung up, B called; B ends unanswered: nobody, done
ph, sos, ev, q = run({'numbers': [A, B], 'call': True})
ph.advance(m.SMS_WAIT_S)
check(len(ph.calls) == 1, 'called after SMS_WAIT_S without SMS answers')
for s in ph.sms:
    s[1](True)
check(len(ph.calls) == 1, 'SMS answers after the wait call no one more')
ph.advance(m.RING_S)
check(ph.hungup == ['/call/0'], 'A hung up after RING_S')
ph.calls[0][1](m.CS_TERMINATED)
check(len(ph.calls) == 2 and ph.calls[1][0] == B, 'then B')
ph.calls[1][1](m.CS_TERMINATED)
check({'ev': 'call', 'state': 'nobody'} in ev and ev[-1]['ev'] == 'done' and not ev[-1]['answered'],
      'nobody answered %r' % ev[-2:])

# 3. a failed SMS is sent again every RETRY_S; the process lives until it goes
ph, sos, ev, q = run({'numbers': [A], 'call': False})
ph.sms[0][1](False)
check(evs(ev, 'sms-retry') and not q, 'retry announced, not done')
ph.advance(m.RETRY_S)
check(len(ph.sms) == 2, 'sent again')
ph.sms[1][1](True)
check(q == [1] and ev[-1] == {'ev': 'done', 'sent': 1, 'answered': False}, 'done after the retry')

# 4. retries end after RETRIES
ph, sos, ev, q = run({'numbers': [A], 'call': False})
for k in range(m.RETRIES + 1):
    ph.sms[-1][1](False)
    ph.advance(m.RETRY_S)
check(len(ph.sms) == m.RETRIES + 1 and q == [1], 'gave up after %d: %d sent, done %r' % (
    m.RETRIES, len(ph.sms), q))

# 5. no network: said, SMS still tried; hangup during the ring: no one else
ph, sos, ev, q = run({'numbers': [A, B], 'call': True}, net=(False, 'no-service'))
check(ev[1] == {'ev': 'network', 'ok': False, 'why': 'no-service'}, 'no network said')
for s in ph.sms:
    s[1](True)
sos.command('hangup')
check(ph.hungup == ['/call/0'], 'hangup')
ph.calls[0][1](m.CS_TERMINATED)
check(len(ph.calls) == 1 and q == [1], 'no one else after hangup')

# 6. a call is on: SMS only
ph, sos, ev, q = run({'numbers': [A], 'call': True}, in_call=True)
ph.sms[0][1](True)
check({'ev': 'call', 'state': 'busy'} in ev and not ph.calls and q == [1], 'busy: SMS only')

# 7. no numbers: start and done at once
ph, sos, ev, q = run({'numbers': [], 'call': True})
check(ev == [{'ev': 'start', 'numbers': 0, 'call': True},
             {'ev': 'done', 'sent': 0, 'answered': False}] and q == [1] and not ph.sms, 'no numbers')

# 8. stop: everything given up
ph, sos, ev, q = run({'numbers': [A], 'call': True})
ph.sms[0][1](False)
sos.command('stop')
ph.advance(1000)
check(q == [1] and len(ph.sms) == 1 and len(ph.calls) == 1 and ph.hungup == ['/call/0'], 'stop')

# 9. a number whose call cannot be made: the next one
ph, sos, ev, q = run({'numbers': [A, B], 'call': True})
ph.fail_calls.add(A)
for s in ph.sms:
    s[1](True)
ph.advance(0)
check(len(ph.calls) == 1 and ph.calls[0][0] == B, 'B after A failed')

# the lock screen's emergency dialer: 112 and the SOS numbers only
conf = {'numbers': [A, B], 'call': True}
check(m.dial_target(conf, '112') == ('112', -1), '112')
check(m.dial_target(conf, '1 1 2') == ('112', -1), '112 with spaces')
check(m.dial_target(conf, '89000000001') == (A, 0), 'A as 8 900...')
check(m.dial_target(conf, '+79000000002') == (B, 1), 'B as +7 900...')
check(m.dial_target(conf, '+79000000003') is None, 'another number refused')
check(m.dial_target(conf, '11') is None and m.dial_target(conf, '') is None, 'short refused')
check(m.dial_target(conf, '1120') is None, '1120 refused')
check(m.dial_target({'numbers': []}, '89000000001') is None, 'no SOS numbers: refused')
# a call: its states as lines, hangup and the speaker from the Shell
phone = FakePhone()
events, quits = [], []
call = m.Call(phone, A, 0, events.append, lambda: quits.append(1))
check(call.start(False), 'call started')
check(phone.calls[0][0] == A and phone.speaker_on == [], 'on the earpiece')
on_state = phone.calls[0][1]
on_state(m.CS_RINGING_OUT)
on_state(m.CS_ACTIVE)
check(call.command('speaker on') and phone.speaker_on == [True], 'speaker on')
check(call.command('hangup') and phone.hungup == ['/call/0'], 'hangup')
on_state(m.CS_TERMINATED)
check([e['state'] for e in events] == ['dialing', 'ringing', 'active', 'ended'], 'states %r' % events)
check(all(e['i'] == 0 for e in events) and quits == [1], 'i and quit')
check(not call.command('hangup') and phone.hungup == ['/call/0'], 'nothing after the end')
phone = FakePhone()
phone.fail_calls = {'112'}
events, quits = [], []
check(not m.Call(phone, '112', -1, events.append, lambda: quits.append(1)).start(True),
      'a call that cannot be made')
check([e['state'] for e in events] == ['dialing', 'failed'] and quits == [1], 'failed %r' % events)

# the message, in English
t = m.sms_text('Battery 54 %.', None)
check(t == 'SOS! I need help, call me. Battery 54 %. Where I am, the phone cannot tell yet.',
      'text %s' % t)
t = m.sms_text('', {'lat': 45.1234, 'lon': 12.5678, 'acc': 19.6, 'when': 0})
check('(±20 m, ' in t and 'pt=12.567800,45.123400' in t, 'text with a place %s' % t)
t = m.sms_text('', {'lat': 45.1234, 'lon': 12.5678, 'when': 0})
check('Where I am (' in t and '±' not in t, 'text with a place, no accuracy %s' % t)
check(m.fp._('Battery %d %%, charging.') % 54 == 'Battery 54 %, charging.', 'battery line')
# and in Russian, word for word as before
if shutil.which('msgfmt'):
    ru = load('ru')
    t = ru.sms_text(ru.fp._('Battery %d %%.') % 54, None)
    check(t == 'SOS! Мне нужна помощь, позвоните мне. Заряд 54 %. '
          'Где я, телефон пока определить не может.', 'Russian text %s' % t)
    t = ru.sms_text('', {'lat': 45.1234, 'lon': 12.5678, 'acc': 19.6, 'when': 0})
    check('Где я (±20 м, ' in t and 'pt=12.567800,45.123400' in t, 'Russian with a place %s' % t)
    check(ru.fp._('Battery %d %%, charging.') % 54 == 'Заряд 54 %, на зарядке.',
          'Russian battery line')
    check(ru.fp._('The phone rings loudly for 2 minutes.') == 'Телефон звонит громко 2 минуты.',
          'Russian find-phone answer')
else:
    print('test-a13-sos: no msgfmt, the Russian run skipped')
shutil.rmtree(LOCALEDIR)

# the settings
with tempfile.TemporaryDirectory() as d:
    p = os.path.join(d, 'a13/sos.conf')
    c = m.load_conf(p)
    check(c == {'numbers': [], 'call': True}, 'no settings %r' % c)
    m.save_conf({'numbers': [A], 'call': False}, p)
    check(m.load_conf(p) == {'numbers': [A], 'call': False}, 'saved')
    check(os.stat(p).st_mode & 0o777 == 0o600, 'mode 600')
    with open(p, 'w') as f:
        f.write('{"numbers": "x", "call": 0}')
    check(m.load_conf(p) == {'numbers': [], 'call': True}, 'odd settings')

# the network's states
check(m.network_state({'State': -1, 'StateFailedReason': 2}) == (False, 'no-sim'), 'no sim')
check(m.network_state({'State': 3, 'PowerState': 2}) == (False, 'airplane'), 'airplane')
check(m.network_state({'State': 7, 'PowerState': 3}) == (False, 'no-service'), 'searching')
check(m.network_state({'State': 8, 'PowerState': 3}) == (True, ''), 'registered')

print('test-a13-sos: %s' % ('ok' if not fails else '%d failed' % fails))
raise SystemExit(1 if fails else 0)
