#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
"""PC test of a13-block (tools/a13-block): the list's matching (as
a13-ril's number_blocked()), adding, removing, comments kept.

    python3 -IB tools/test-a13-block.py
"""
import importlib.machinery
import importlib.util
import os
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
loader = importlib.machinery.SourceFileLoader('a13block', os.path.join(HERE, 'a13-block'))
spec = importlib.util.spec_from_loader('a13block', loader)
m = importlib.util.module_from_spec(spec)
loader.exec_module(m)

fails = 0


def check(cond, what):
    global fails
    if not cond:
        fails += 1
        print('FAIL', what)


lines = ['# mine', '  +7 (999) 000-11-22 ', '900 # a service', '']
check(m.blocked('89990001122', lines), 'national form')
check(m.blocked('+79990001122', lines), 'international form')
check(m.blocked('9990001122', lines), 'ten digits')
check(not m.blocked('89990001123', lines), 'another number')
check(m.blocked('900', lines), 'short number')
check(not m.blocked('9000', lines), 'short number, longer')
check(not m.blocked('', lines), 'hidden, not on the list')
check(m.blocked('', lines + ['hidden']), 'hidden, on the list')
l2 = m.add('8 999 000 11 22', lines)
check(l2 == lines, 'the same number twice')
l3 = m.add('+7 999 000-00-01', lines)
check(l3[-1] == '+7 999 000-00-01' and m.blocked('89990000001', l3), 'added')
l4 = m.remove('89990001122', l3)
check(not m.blocked('+79990001122', l4) and l4[0] == '# mine' and m.blocked('900', l4), 'removed, rest kept')
l5 = m.add('hidden', l4)
check(m.blocked('', l5) and m.add('hidden', l5) == l5, 'hidden on')
check(not m.blocked('', m.remove('hidden', l5)), 'hidden off')
with tempfile.TemporaryDirectory() as d:
    p = os.path.join(d, 'x/blocked-numbers')
    m.write(l3, p)
    check(m.read(p) == l3, 'written and read')
    check(os.stat(p).st_mode & 0o777 == 0o600, 'mode 600')
    check(m.read(os.path.join(d, 'none')) == [], 'no list')
print('test-a13-block: %s' % ('ok' if not fails else '%d failed' % fails))
raise SystemExit(1 if fails else 0)
