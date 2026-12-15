# SPDX-License-Identifier: GPL-2.0-or-later
# shellcheck shell=sh
# The package database before an install of a13-first-update and
# a13-lang-pack (as root; read with ".", the caller's say() prints):
#   apt_lock_holder    who holds a lock of apt or dpkg now ("packagekitd,
#                      pid 812"), nothing when they are free;
#   apt_wait_free      waits for that, up to APT_WAIT seconds, and says
#                      what it waits for; 1 when the time is over;
#   dpkg_interrupted   true when an install stopped half way (its journal
#                      in /var/lib/dpkg/updates, or a package dpkg --audit
#                      names): every later apt run refuses to install;
#   dpkg_repair        then finishes it (dpkg --configure -a, the files
#                      changed by the person kept) and says so.
APT_WAIT=${APT_WAIT:-1800}
DPKG_DIR=/var/lib/dpkg
APT_LOCKS="$DPKG_DIR/lock-frontend $DPKG_DIR/lock /var/lib/apt/lists/lock /var/cache/apt/archives/lock"

apt_lock_holder() {
	for f in $APT_LOCKS; do
		[ -e "$f" ] || continue
		ino=$(stat -c %i "$f" 2>/dev/null) || continue
		# /proc/locks: "1: POSIX  ADVISORY  WRITE 812 b3:2f:5012 0 EOF"
		# (a waiter's line has "->" after the number); the pid stands
		# before major:minor:inode, -1 for a lock of an open file
		pid=$(awk -v ino="$ino" '{
			for (n = 2; n <= NF; n++)
				if (split($n, p, ":") == 3 && p[3] == ino) { print $(n - 1); exit }
		}' /proc/locks 2>/dev/null)
		[ -n "$pid" ] || continue
		comm=$(cat "/proc/$pid/comm" 2>/dev/null)
		if [ -n "$comm" ]; then
			echo "$comm, pid $pid"
		else
			echo "another program"
		fi
		return
	done
}

apt_wait_free() {
	waited=0
	said=""
	while h=$(apt_lock_holder); [ -n "$h" ]; do
		if [ "$h" != "$said" ]; then
			say "waiting for the package database: $h is using it"
			said=$h
		fi
		if [ "$waited" -ge "$APT_WAIT" ]; then
			say "the package database is still busy after $waited s ($h)"
			return 1
		fi
		sleep 5
		waited=$((waited + 5))
	done
	[ -z "$said" ] || say "the package database is free (after $waited s)"
	return 0
}

dpkg_interrupted() {
	for j in "$DPKG_DIR"/updates/[0-9]*; do
		[ -e "$j" ] && return 0
	done
	[ -n "$(dpkg --audit 2>/dev/null)" ]
}

dpkg_repair() {
	dpkg_interrupted || return 0
	say "an install stopped half way (dpkg was interrupted): finishing it with dpkg --configure -a"
	tries=0
	rc=0
	while [ $tries -lt 3 ]; do
		apt_wait_free || return 1
		DEBIAN_FRONTEND=noninteractive dpkg --force-confold --configure -a
		rc=$?
		if [ $rc = 0 ]; then
			say "dpkg --configure -a: done, installs work again"
			return 0
		fi
		tries=$((tries + 1))
		# exit 2: another program took the lock in between, else a
		# package failed to set itself up
		[ $rc = 2 ] && [ -n "$(apt_lock_holder)" ] && continue
		break
	done
	say "dpkg --configure -a failed (exit $rc): no install works until it is fixed (sudo dpkg --configure -a)"
	return 1
}
