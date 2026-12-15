#!/usr/bin/python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""Tests of image/overlay/usr/bin/a13-alarm-wake's planning, without a
session: Clocks' alarms as its settings hold them, what is due, when Clocks
is started next, the plan for a13-sleepd."""
import importlib.machinery
import importlib.util
import os
import time

from gi.repository import GLib

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, '../image/overlay/usr/bin/a13-alarm-wake')
loader = importlib.machinery.SourceFileLoader('alarmwake', SRC)
spec = importlib.util.spec_from_loader('alarmwake', loader)
m = importlib.util.module_from_spec(spec)
loader.exec_module(m)

tz = GLib.TimeZone.new_identifier('-04:00')     # a zone four hours west of UTC
now = GLib.DateTime.new(tz, 2026, 12, 7, 6, 30, 0)     # a Monday
items = [
    # as Clocks writes it: the next ring with its offset
    {'name': 'A', 'id': '1', 'hour': 7, 'minute': 0, 'ring_time': '2026-12-07T07:00:00-04',
     'days': [], 'snooze_minutes': 10, 'ring_minutes': 5},
    # as the assistant writes it: on, no ring_time, Saturday and Sunday (6, 7)
    {'name': '', 'id': '2', 'hour': 6, 'minute': 15, 'days': [6, 7], 'ring_minutes': 3,
     'active': True},
    # off (no ring_time, no active)
    {'name': '', 'id': '3', 'hour': 8, 'minute': 0, 'days': [], 'ring_minutes': 5},
    # a snoozed one (ring_time not on its hour), with microseconds and Z
    {'name': 'S', 'id': '4', 'hour': 6, 'minute': 0, 'ring_time': '2026-12-07T10:40:00.250000Z'},
    'junk',
]
got = m.parse_alarms(items, now)
at7 = GLib.DateTime.new_from_iso8601('2026-12-07T07:00:00-04', None).to_unix()
assert len(got) == 3, got
assert got[0][2] == '4' and got[0][1] - got[0][0] == 300, got[0]     # 06:40 (-04), 5 min default
assert got[1] == (float(at7), float(at7 + 300), '1', 'A'), got[1]
sat = GLib.DateTime.new_from_unix_local(int(got[2][0])).to_timezone(tz)
assert (sat.get_day_of_week(), sat.get_hour(), sat.get_minute()) == (6, 6, 15), sat.format('%c')
assert got[2][1] - got[2][0] == 180
# 06:00 has passed today: tomorrow
assert m.next_ring(6, 0, set(), now).get_day_of_month() == 8
# Monday only (1) at 06:00, now Monday 06:30: next Monday
assert m.next_ring(6, 0, {1}, now).get_day_of_month() == 14
assert m.parse_alarms([], now) == [] and m.parse_alarms(None, now) == []

# what is due and when Clocks is started
t = 1_000_000.0
al = [(t, t + 300, '1', 'A'), (t + 3600, t + 3900, '2', 'B')]
assert m.due(al, t - 46, 45) == []
assert m.due(al, t - 45, 45) == [al[0]]
assert m.due(al, t + 299, 45) == [al[0]]                 # still ringing
assert m.due(al, t + 300, 45) == []                      # over by itself
assert m.next_start(al, t - 100, 45) == t - 45
assert m.next_start(al, t - 45, 45) == t + 3600 - 45
assert m.next_start(al, t + 4000, 45) is None
p = m.plan_json(al, t + 10, 45)
assert p['lead'] == 45 and [a['name'] for a in p['alarms']] == ['A', 'B'], p
assert [a['name'] for a in m.plan_json(al, t + 300, 45)['alarms']] == ['B']

# the clock set or a resume (the kernel cancels the timer for both)
o = m.clock_offset()
assert abs(o - (time.time() - time.clock_gettime(time.CLOCK_BOOTTIME))) < 0.1
assert not m.clock_was_set(o, o + 0.002)                 # a resume: CLOCK_BOOTTIME went on too
assert not m.clock_was_set(o, o - 0.4)                   # NTP's small step
assert m.clock_was_set(o, o + 3600)                      # the network's time, by hand
assert m.clock_was_set(o, o - 1.0)
print('PASS')
