#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# boot/initramfs/www/cgi-bin/part, closed and open, on the PC: in a user
# namespace of its own (a private /tmp and /dev/block, a small tmpfs as
# "userdata"), nothing of the PC's touched. The CGI runs under the PC's sh
# with its tools, as busybox httpd runs it on the phone.
#
#   boot/test-rescue-cgi.sh
set -u
CGI=$(realpath "$(dirname "$0")")/initramfs/www/cgi-bin/part
exec unshare --map-root-user --mount --fork bash -s "$CGI" <<'EOF'
set -u
CGI=$1
fails=0
ok() { echo "PASS $*"; }
bad() { echo "FAIL $*"; fails=$((fails + 1)); }
mount -t tmpfs -o size=16m tmpfs /tmp
# the CGI's sync: only the test's own tmpfs. The host's global sync can hang
# for minutes in D state on a busy PC disk (review 12-11: two FAILs)
mkdir -p /tmp/bin
printf '#!/bin/sh\nexec %s -f /tmp\n' "$(command -v sync)" > /tmp/bin/sync
chmod 755 /tmp/bin/sync
export PATH=/tmp/bin:$PATH
mkdir -p /tmp/blk && mount --bind /tmp/blk /dev/block 2>/dev/null || mount -t tmpfs tmpfs /dev/block
mkdir -p /dev/block/by-name /tmp/ud
# "userdata": a file in a 4 MiB tmpfs, so that the zero fill ends there
mount -t tmpfs -o size=4m tmpfs /tmp/ud
head -c 3145728 /dev/urandom > /tmp/ud/userdata
ln -s /tmp/ud/userdata /dev/block/by-name/userdata
cgi() { QUERY_STRING=$1 REQUEST_METHOD=${2:-GET} CONTENT_LENGTH=${3:-0} sh "$CGI" 2>/dev/null; }
body() { cgi "$@" | sed '1,/^\r\?$/d'; }
status() { cgi "$@" | sed -n 's/^Status: \([0-9]*\).*/\1/p' | head -1; }

echo "== open rescue (no /tmp/closed)"
touch /tmp/rescue
body state | grep -qx 'closed=no' && ok "state: closed=no" || bad "state open"
[ "$(status 'wipe=ask')" = 409 ] && ok "wipe refused in an open rescue" || bad "wipe in open rescue"
[ "$(status 'sha=userdata')" = "" ] && ok "reads allowed (open)" || bad "read refused (open)"

echo "== closed rescue"
touch /tmp/closed
echo "the last 2 boots stopped within two minutes" > /tmp/rescue-reason
body state | grep -qx 'closed=yes' && ok "state: closed=yes" || bad "state closed"
body state | grep -qx 'wipe=none' && ok "state: wipe=none" || bad "state wipe"
for q in userdata sha=userdata 'userdata@0+1' gpt_primary 'write=userdata@0'; do
	[ "$(status "$q")" = 403 ] && ok "$q refused" || bad "$q not refused"
done
[ "$(status list)" = "" ] && ok "list answered" || bad "list refused"
[ "$(status 'wipe=123456')" = 409 ] && ok "a code before wipe=ask refused" || bad "code before ask"
body 'wipe=ask' | grep -q 'code shown' && [ -s /tmp/wipe-code ] && ok "wipe=ask makes a code" || bad "wipe=ask"
grep -qx '[0-9]\{6\}' /tmp/wipe-code && ok "the code has 6 digits" || bad "code format"
code=$(cat /tmp/wipe-code)
wrong=$(printf '%06d' $(( (10#$code + 1) % 1000000 )))
[ "$(status "wipe=$wrong")" = 403 ] && ok "a wrong code refused" || bad "wrong code taken"
[ "$(status "wipe=12345")" = 400 ] && ok "not 6 digits: 400" || bad "short code"
body state | grep -qx 'tries=2' && ok "2 tries left" || bad "tries after one wrong"
[ -f /tmp/ud/userdata ] && [ "$(head -c 4096 /tmp/ud/userdata | tr -d '\000' | wc -c)" -gt 0 ] && ok "nothing erased yet" || bad "erased early"
[ "$(body "wipe=$code")" = erasing ] && ok "the right code: erasing" || bad "right code"
for i in $(seq 50); do [ "$(cat /tmp/wipe-state 2>/dev/null)" = running ] || break; sleep 0.2; done
body state | grep -qx 'wipe=done' && ok "state: wipe=done" || bad "wipe state $(cat /tmp/wipe-state 2>/dev/null)"
[ "$(tr -d '\000' < /tmp/ud/userdata | wc -c)" = 0 ] && ok "userdata all zeros" || bad "userdata not erased"
[ "$(status "wipe=ask")" = 409 ] && ok "no second wipe" || bad "second wipe"
[ "$(status 'sha=userdata')" = 403 ] && ok "reads still refused after the wipe" || bad "read after wipe"
[ "$(status 'write=userdata@0' POST 1 </dev/null)" != 403 ] && ok "writes past the gate after the wipe" || bad "write refused after wipe"

echo "== three wrong codes"
rm -f /tmp/wipe-state /tmp/wipe-bad /tmp/wipe-code
body 'wipe=ask' >/dev/null
for i in 1 2 3; do status "wipe=$(printf '%06d' $(( (10#$(cat /tmp/wipe-code 2>/dev/null || echo 0) + 1) % 1000000 )))" >/dev/null; done
[ "$(status 'wipe=ask')" = 403 ] && ok "after 3 wrong codes: no more" || bad "3 wrong codes"
[ ! -e /tmp/wipe-code ] && ok "the code is gone" || bad "code kept"

echo "== $fails failed"
[ $fails = 0 ]
EOF
