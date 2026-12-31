#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The phone's logs on the PC by themselves (a13-phone-logs.timer, every 15
# minutes): whatever the phone's journal got since the last run, over the
# USB network or, without the cable, over Wi-Fi at home. A crash can then
# be looked at without the phone in hand.
#
#   tools/pc-phone-logs.sh            fetch now (quiet when the phone is away)
#   tools/pc-phone-logs.sh install    the timer for this PC's user
#                                     (A13_MDNS=name.local: the timer keeps it)
#   tools/pc-phone-logs.sh uninstall
#
# Where (out/phone-logs, never in git: out/ is ignored):
#   journal/<time>.export.zst   the entries as journalctl -o export gives
#                               them (every field; `systemd-journal-remote`
#                               makes a journal file of them if ever needed)
#   text/<day>.log              the same, one line each, for reading
#   errors.log                  only errors and worse (priority 0-3)
#   pstore/<file>               the kernel's last words before a crash or
#                               reset (ramoops, kept by systemd-pstore)
#   .cursor                     where the next run goes on
# Kept 60 days. The phone is only read.
#
# The phone over Wi-Fi: A13_HOST if set, else its mDNS name A13_MDNS
# (default a13.local, the image's host name), else the Wi-Fi address it had
# the last time the cable was in.
set -uo pipefail
# the project (its out/); the timer's copy is told by A13_PROJECT
T=${A13_PROJECT:-$(cd "$(dirname "$0")/.." && pwd)}
[ -x "$T/out/a13ssh" ] || T=$(git -C "$T" worktree list --porcelain | sed -n '1s/^worktree //p')
SSH="$T/out/a13ssh"
L="$T/out/phone-logs"
KEEP_DAYS=60
USB=172.16.42.1

install_timer() {
	local u=~/.config/systemd/user
	mkdir -p "$u"
	# its own copy: the timer keeps working whatever branch the checkout is on
	install -D -m 755 "$0" ~/.local/lib/a13/pc-phone-logs.sh
	cat > "$u/a13-phone-logs.service" <<EOF
[Unit]
Description=The A13 phone's logs to the PC (tools/pc-phone-logs.sh)

[Service]
Type=oneshot
Environment=A13_PROJECT=$T
${A13_MDNS:+Environment=A13_MDNS=$A13_MDNS}
ExecStart=%h/.local/lib/a13/pc-phone-logs.sh
Nice=10
EOF
	cat > "$u/a13-phone-logs.timer" <<EOF
[Unit]
Description=The A13 phone's logs to the PC every 15 minutes

[Timer]
OnBootSec=3min
OnUnitActiveSec=15min

[Install]
WantedBy=timers.target
EOF
	systemctl --user daemon-reload
	systemctl --user enable --now a13-phone-logs.timer
	echo "pc-phone-logs: timer on; logs in $L"
}

case "${1:-}" in
install) install_timer; exit ;;
uninstall)
	systemctl --user disable --now a13-phone-logs.timer 2>/dev/null
	rm -f ~/.config/systemd/user/a13-phone-logs.{service,timer} ~/.local/lib/a13/pc-phone-logs.sh
	systemctl --user daemon-reload
	echo "pc-phone-logs: timer off (the logs stay in $L)"
	exit ;;
"") ;;
*) echo "usage: pc-phone-logs.sh [install|uninstall]" >&2; exit 2 ;;
esac

mkdir -p "$L/journal" "$L/text" "$L/pstore"
exec 9> "$L/.lock"
flock -n 9 || exit 0		# a run is still going

# the phone: the cable first, then Wi-Fi
ph() { A13_HOST=$HOST timeout "$@"; }
HOST=$USB
if ! timeout 10 "$SSH" true 2>/dev/null; then
	HOST=
	for h in ${A13_HOST:-} $(getent ahostsv4 "${A13_MDNS:-a13.local}" 2>/dev/null | awk '{print $1}' | sort -u) \
		 $(cat "$L/.wifi" 2>/dev/null); do
		[ "$h" = "$USB" ] && continue
		if A13_HOST=$h timeout 10 "$SSH" true 2>/dev/null; then HOST=$h; break; fi
	done
	[ -n "$HOST" ] || exit 0	# away: nothing to do
else
	# (its Wi-Fi address, for the runs without the cable)
	w=$(timeout 10 "$SSH" "ip -4 -o addr show wlan0" 2>/dev/null | awk '{sub(/\/.*/, "", $4); print $4; exit}')
	[ -n "$w" ] && echo "$w" > "$L/.wifi"
fi

# the journal since the last run (the first run, or a cursor that is not a
# whole one: the last 3 days)
CURSOR_RE='^s=[0-9a-f]{32};i=[0-9a-f]+;b=[0-9a-f]{32};m=[0-9a-f]+;t=[0-9a-f]+;x=[0-9a-f]+$'
cursor=$(cat "$L/.cursor" 2>/dev/null)
if [ -n "$cursor" ] && grep -Eq "$CURSOR_RE" <<< "$cursor"; then
	since="--after-cursor='$cursor'"
else
	[ -n "$cursor" ] && echo "pc-phone-logs: .cursor is not a whole cursor; the last 3 days again" >&2
	since="--since=-3d"
fi
stamp=$(date +%Y%m%d-%H%M%S)
chunk="$L/journal/$stamp.export.zst"
ph 600 "$SSH" "journalctl -o export $since" | zstd -q -3 -o "$chunk.part"
fetch=${PIPESTATUS[0]}
# The next run goes on after the last entry that surely came whole. A fetch
# cut short (the link dropped, the timeout) may end inside an entry, even
# inside its __CURSOR= line: then the last whole cursor but one, so the
# entry that may be cut comes again next time. An empty fetch leaves the
# cursor where it was.
cursors=$(zstd -dc "$chunk.part" 2>/dev/null | grep -a '^__CURSOR=' | cut -d= -f2- | grep -E "$CURSOR_RE")
if [ "$fetch" -eq 0 ]; then
	last=$(tail -1 <<< "$cursors")
else
	last=$(tail -2 <<< "$cursors" | head -1)
	[ "$(grep -c . <<< "$cursors")" -ge 2 ] || last=
fi
if [ -z "$last" ]; then
	rm -f "$chunk.part"
else
	mv "$chunk.part" "$chunk"
	# readable copies: one line per entry, by day; errors also apart
	zstd -dc "$chunk" | python3 -I -c '
import sys, struct, time, os
L = sys.argv[1]
f = sys.stdin.buffer
out = {}
errs = open(os.path.join(L, "errors.log"), "a", encoding="utf-8")
def emit(e):
    ts = int(e.get(b"__REALTIME_TIMESTAMP", b"0") or 0) / 1e6
    day = time.strftime("%Y-%m-%d", time.localtime(ts))
    who = (e.get(b"SYSLOG_IDENTIFIER") or e.get(b"_COMM") or b"?").decode(errors="replace")
    pid = e.get(b"_PID", b"").decode(errors="replace")
    msg = e.get(b"MESSAGE", b"").decode(errors="replace").replace("\n", " | ")
    pri = int(e.get(b"PRIORITY", b"6") or 6)
    line = "%s.%03d %s%s: %s\n" % (time.strftime("%H:%M:%S", time.localtime(ts)), int(ts * 1000) % 1000,
                                  who, "[%s]" % pid if pid else "", msg)
    if day not in out:
        out[day] = open(os.path.join(L, "text", day + ".log"), "a", encoding="utf-8")
    out[day].write(line)
    if pri <= 3:
        errs.write(day + " " + line)
e = {}
while True:
    line = f.readline()
    if not line:
        break
    if line == b"\n":
        if e:
            emit(e)
        e = {}
        continue
    line = line[:-1]
    if b"=" in line:
        k, v = line.split(b"=", 1)
        e[k] = v
    else:	# a binary field: its length, the data, a newline
        n = struct.unpack("<Q", f.read(8))[0]
        e[line] = f.read(n)
        f.read(1)
if e:
    emit(e)
' "$L"
	printf '%s\n' "$last" > "$L/.cursor"
fi

# the kernel's crash records that systemd-pstore kept
ph 60 "$SSH" "cd /var/lib/systemd/pstore 2>/dev/null && tar -cf - . 2>/dev/null" |
	tar -x -C "$L/pstore" --skip-old-files 2>/dev/null || true

# 60 days
find "$L/journal" "$L/text" -type f -mtime +$KEEP_DAYS -delete 2>/dev/null
exit 0
