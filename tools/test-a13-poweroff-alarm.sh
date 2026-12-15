#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# The PC's test of image/overlay/usr/sbin/a13-poweroff-alarm, under
# dash as on the phone: a fake root (A13_PA_ROOT) with a plan written as
# a13-alarm-wake writes it (python's json.dump), wakealarm a plain file
# (what was written last), no /dev/kmsg (the messages go to stdout).
# Usage: sh tools/test-a13-poweroff-alarm.sh [WORK_DIR]
S=$(cd "$(dirname "$0")/.." && pwd)/image/overlay/usr/sbin/a13-poweroff-alarm
W=${1:-$(mktemp -d)}
export A13_PA_ROOT=$W/root
pass=0 fail=0
ok() { if [ "$2" = "$3" ]; then pass=$((pass + 1)); echo "  PASS $1: $2";
	else fail=$((fail + 1)); echo "  FAIL $1: got '$2', want '$3'"; fi; }

reset() {
	rm -rf "$W/root"
	mkdir -p "$W/root/run/user/1000" "$W/root/sys/class/rtc/rtc0"
	echo untouched > "$W/root/sys/class/rtc/rtc0/wakealarm"
}
# plan OFFSET... : alarms "at" now + OFFSET s (until 5 min later), a name
# that tries to look like one
plan() {
	python3 -I -c '
import json, sys, time
now = time.time()
al = [{"at": float(int(now) + int(o)), "until": float(int(now) + int(o) + 300),
       "name": "x {\"at\": 5, y"} for o in sys.argv[1:]]
json.dump({"lead": 45.0, "written": now, "alarms": al}, sys.stdout)' "$@" \
		> "$W/root/run/user/1000/a13-alarm-wake.json"
}
# "+N", N within a second (the plan and the script read the clock apart)
near() { g=${2#+}; w=${3#+}
	if [ "${2%"$g"}" = + ] && [ "$g" -ge $((w - 1)) ] && [ "$g" -le "$w" ]; then ok "$1" "$2" "$2"
	else ok "$1" "$2" "$3"; fi; }
rtc() { cat "$W/root/sys/class/rtc/rtc0/wakealarm"; }
arm() { dash "$S" arm "$1"; }

echo "== reboot, halt: nothing"
reset; plan 3600; dash "$S" save
arm reboot; ok reboot "$(rtc)" untouched
arm halt; ok halt "$(rtc)" untouched

echo "== no copy of a plan: the RTC is left alone"
reset
out=$(arm poweroff); ok no-plan "$(rtc)" untouched
echo "    $out"

echo "== save: copies; a plan gone keeps the copy"
reset; dash "$S" save; ok save-none "$(ls "$W/root/run/a13-poweroff-alarm" 2>/dev/null)" ""
plan 3600; dash "$S" save
ok save-copy "$(cmp -s "$W/root/run/user/1000/a13-alarm-wake.json" "$W/root/run/a13-poweroff-alarm/plan.json" && echo same)" same
rm "$W/root/run/user/1000/a13-alarm-wake.json"; dash "$S" save
ok save-gone "$(test -s "$W/root/run/a13-poweroff-alarm/plan.json" && echo kept)" kept

echo "== the next alarm ahead, 180 s before it (one past, one ringing)"
reset; plan -900 -60 7200 3600 86400; dash "$S" save
out=$(arm poweroff); near next "$(rtc)" "+3420"
echo "    $out"

echo "== an alarm 2 min ahead: 60 s from now"
reset; plan 120 3600; dash "$S" save
out=$(arm poweroff); near soon "$(rtc)" "+60"
echo "    $out"

echo "== an alarm 4 min ahead: 180 s before it (60 s from now)"
reset; plan 240; dash "$S" save
arm poweroff >/dev/null; near four-min "$(rtc)" "+60"
reset; plan 300; dash "$S" save
arm poweroff >/dev/null; near five-min "$(rtc)" "+120"

echo "== no alarm ahead (all off, or only a ringing one): cleared"
reset; plan; dash "$S" save
out=$(arm poweroff); ok none "$(rtc)" 0
echo "    $out"
reset; plan -30; dash "$S" save
arm poweroff >/dev/null; ok ringing "$(rtc)" 0

echo "passed $pass, failed $fail"
[ $fail = 0 ]
