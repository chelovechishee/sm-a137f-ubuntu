#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# a13-boot-image against fake partitions (files, or block devices: loop
# devices on the twin): install, read-back faults, the restore, rollback,
# mark-ok, RECOVERY rules, no BOOT without a way back in RECOVERY, the lock. Needs two a13-kernel payloads and the images the
# fake partitions start with; nothing of the phone's.
#
#   STOCKREC=STOCK_RECOVERY.img test-boot-image.sh LIB V1 V2 BOOT.img RECOVERY.img [DEVDIR]
#     LIB: a directory with V1/ and V2/ (usr/lib/a13-kernel of two packages)
#     BOOT.img: a boot image of ours (header v2, our board) for the start
#     RECOVERY.img: an image of ours for recovery (with its recovery DTBO)
#     DEVDIR: where boot and recovery are (default: files in a temp dir);
#             with block devices there, they are written in place
#
#   test-boot-image.sh --deb A13-KERNEL.deb STOCK_BOOT.img STOCK_RECOVERY.img
#     the fixtures made from a built a13-kernel package (pkg/build-system.sh)
#     and a stock boot and recovery image (the maintainer's, never in the
#     repository): V1 is the package's payload, V2 and the hand-flashed
#     BOOT the same parts under other a13.build identities (as two other
#     builds would be); RECOVERY starts as a third one with the stock
#     recovery DTBO, STOCKREC is the stock recovery
set -u
if [ "${1:-}" = --deb ]; then
	DEB=${2:?a13-kernel.deb} SB=${3:?STOCK_BOOT.img} SR=${4:?STOCK_RECOVERY.img}
	ABI=${ABI:-$(realpath "$(dirname "$0")")/a13-boot-image}
	F=$(mktemp -d)
	trap 'rm -rf "$F"' EXIT
	dpkg-deb -x "$DEB" "$F/pkg"
	V=$(dpkg-deb -f "$DEB" Version)
	mkdir -p "$F/lib"
	cp -a "$F/pkg/usr/lib/a13-kernel/$V" "$F/lib/$V"
	cp -a "$F/pkg/usr/lib/a13-kernel/$V" "$F/lib/$V.b"
	cp -a "$F/pkg/usr/lib/a13-kernel/$V" "$F/hand"
	cp -a "$F/pkg/usr/lib/a13-kernel/$V" "$F/old"
	# another identity: the kernel part with a13.build= changed
	python3 -I - "$F/lib/$V.b" "$F/hand" "$F/old" <<-'EOF' || exit 1
	import gzip, hashlib, re, sys
	for n, d in enumerate(sys.argv[1:], 1):
	    k = gzip.decompress(open(d + '/kernel.gz', 'rb').read())
	    m = re.search(rb'a13\.build=([0-9a-f]{16})', k)
	    if not m:
	        sys.exit('no a13.build= in the kernel part')
	    new = hashlib.sha256(m.group(1) + bytes([n])).hexdigest()[:16].encode()
	    k = k.replace(m.group(0), b'a13.build=' + new)
	    z = gzip.compress(k, 9, mtime=0)
	    open(d + '/kernel.gz', 'wb').write(z)
	    c = open(d + '/boot.conf').read()
	    c = re.sub(r'(?m)^sha256_kernel=.*$', 'sha256_kernel=' + hashlib.sha256(z).hexdigest(), c)
	    open(d + '/boot.conf', 'w').write(c)
	EOF
	TOP=$(realpath "$(dirname "$0")/../..")
	"$TOP/mainline/assemble-boot.sh" "$F/hand/kernel.gz" "$F/hand/ramdisk.cpio.gz" "$SB" "$F/boot0.img"
	"$TOP/mainline/assemble-boot.sh" "$F/old/kernel.gz" "$F/old/ramdisk.cpio.gz" "$SB" "$F/old.img"
	python3 -I - "$ABI" "$F/old.img" "$SR" "$F/rec0.img" <<-'EOF' || exit 1
	import importlib.machinery as m, sys
	a = m.SourceFileLoader('a', sys.argv[1]).load_module()
	sr = a.read_image(sys.argv[3]) or open(sys.argv[3], 'rb').read()
	dtbo = a.unpack(sr)['sections']['recovery_dtbo']
	open(sys.argv[4], 'wb').write(a.with_dtbo(open(sys.argv[2], 'rb').read(), dtbo))
	EOF
	STOCKREC=$SR ABI=$ABI "$0" "$F/lib" "$V" "$V.b" "$F/boot0.img" "$F/rec0.img"
	exit
fi
LIB=$1 V1=$2 V2=$3 BOOT0=$4 REC0=$5
T=$(mktemp -d)
DEV=${6:-$T/dev}
ABI=${ABI:-$(dirname "$0")/a13-boot-image}
export A13_BOOT_DEFAULT=$T/no-default A13_BOOT_DEVDIR=$DEV A13_BOOT_STATE=$T/state A13_BOOT_LIB=$LIB A13_BOOT_TARGET=1 \
	A13_BOOT_PROC_VERSION=$T/version A13_BOOT_PROC_CMDLINE=$T/cmdline A13_BOOT_ATTEMPT=$T/attempt
fails=0
ok() { echo "PASS $*"; }
bad() { echo "FAIL $*"; fails=$((fails + 1)); }
put() {  # put IMAGE PART: the partition starts as a phone's would (32 MiB)
	if [ -b "$DEV/$2" ]; then
		dd if=/dev/zero of="$DEV/$2" bs=1M count=32 status=none
		dd if="$1" of="$DEV/$2" bs=1M conv=fsync,notrunc status=none
	else
		mkdir -p "$DEV"; truncate -s 0 "$DEV/$2"; cat "$1" > "$DEV/$2"; truncate -s 32M "$DEV/$2"
	fi
}
psha() { python3 -c "import importlib.machinery as m,sys,hashlib;a=m.SourceFileLoader('a','$ABI').load_module();i=a.read_image(sys.argv[1]);print(hashlib.sha256(i).hexdigest() if i else 'none')" "$DEV/$1"; }
fsha() { sha256sum < "$1" | cut -c1-64; }
id_of() { sed -n 's/^build_id=//p' "$LIB/$1/boot.conf"; }
running() {  # running IMAGE-FILE: /proc/version and /proc/cmdline of a boot of it
	python3 -c "import importlib.machinery as m,sys;a=m.SourceFileLoader('a','$ABI').load_module();d=open(sys.argv[1],'rb').read();print(a.banner(d))" "$1" > "$T/version"
	i=$(python3 -c "import importlib.machinery as m,sys;a=m.SourceFileLoader('a','$ABI').load_module();d=open(sys.argv[1],'rb').read();print(a.image_id(d) or '')" "$1")
	echo "console=tty0 quiet${i:+ a13.build=$i}" > "$T/cmdline"
}
abi() { "$ABI" "$@" > "$T/log" 2>&1; rc=$?; sed 's/^/    /' "$T/log"; return $rc; }

put "$BOOT0" boot; put "$REC0" recovery
running "$BOOT0"; rm -f "$T/attempt"

echo "== 1. install $V1 over a hand-flashed BOOT (running it, up)"
abi install "$V1" && ok "install rc 0" || bad "install rc"
A13_BOOT_STATE=$T/state "$ABI" build "$V1" "$T/v1.img" >/dev/null
[ "$(psha boot)" = "$(fsha "$T/v1.img")" ] && ok "BOOT = built $V1" || bad "BOOT != $V1"
grep -q '"hand-' "$T/state/state.json" && ok "hand image kept" || bad "hand image not kept"
cmp -s <(head -c "$(stat -c %s "$BOOT0")" "$T"/state/images/boot-hand-*.img) "$BOOT0" && ok "kept file = old BOOT" || bad "kept file differs"
grep -q 'RECOVERY (hand-' "$T/log" && ok "RECOVERY got the running (confirmed) hand image" || bad "RECOVERY not refreshed"
[ "$(psha recovery)" != "$(fsha "$REC0")" ] && ok "RECOVERY changed" || bad "RECOVERY unchanged"
"$ABI" info "$DEV/recovery" | grep -q 'recovery_dtbo *[1-9]' && ok "RECOVERY image has the recovery DTBO" || bad "no DTBO in RECOVERY"
REC1=$(psha recovery)

echo "== 2. the same again: nothing written"
abi install "$V1" && grep -q 'already holds' "$T/log" && ok "idempotent" || bad "not idempotent"

echo "== 3. mark-ok after a boot of $V1"
running "$T/v1.img"
abi mark-ok && grep -q "confirmed" "$T/log" && grep -q "$V1" "$T/log" && ok "$V1 confirmed" || bad "mark-ok"

echo "== 4. a boot from RECOVERY is not taken for BOOT's"
dd if="$DEV/recovery" of="$T/rec.img" bs=1M count=32 status=none
running "$T/rec.img"
abi mark-ok; grep -q 'runs the image in RECOVERY' "$T/log" && ok "recognised RECOVERY boot" || bad "RECOVERY boot not recognised"
running "$T/v1.img"

echo "== 5. update to $V2 with one failed read-back (retry)"
A13_BOOT_FAULT=readback abi install "$V2" && ok "rc 0 after retry" || bad "rc"
grep -q 'attempt 1' "$T/log" && ok "first read-back failed, retried" || bad "no retry seen"
A13_BOOT_STATE=$T/state "$ABI" build "$V2" "$T/v2.img" >/dev/null
[ "$(psha boot)" = "$(fsha "$T/v2.img")" ] && ok "BOOT = $V2" || bad "BOOT != $V2"
[ "$(psha recovery)" != "$REC1" ] && grep -q "RECOVERY ($V1)" "$T/log" && ok "RECOVERY = $V1 (the confirmed one)" || bad "RECOVERY not $V1"

echo "== 6. rollback to $V1"
abi rollback && [ "$(psha boot)" = "$(fsha "$T/v1.img")" ] && ok "BOOT = $V1 again" || bad "rollback"

echo "== 7. update with every read-back of BOOT failing: the old image goes back"
REC_BEFORE=$(psha recovery)
A13_BOOT_FAULT=readback-always abi install "$V2"; rc=$?
[ $rc = 1 ] && ok "rc 1 (dpkg sees the failure)" || bad "rc $rc"
grep -q 'NOT installed; BOOT holds' "$T/log" && ok "message: not installed, old back" || bad "message"
[ "$(psha boot)" = "$(fsha "$T/v1.img")" ] && ok "BOOT = $V1 (restored)" || bad "BOOT not restored"
python3 -c "import json;s=json.load(open('$T/state/state.json'));assert s['current']=='$V1' and 'pending' not in s" && ok "state: current $V1" || bad "state"

echo "== 8. the restore failing too: loud, and the file to write by hand"
A13_BOOT_FAULT=restore abi install "$V2"; rc=$?
[ $rc = 1 ] && grep -q 'DO NOT restart' "$T/log" && ok "rc 1, DO NOT restart + dd line" || bad "rc $rc"
abi rollback "$V1" && [ "$(psha boot)" = "$(fsha "$T/v1.img")" ] && ok "manual rollback works" || bad "rollback after double fault"

echo "== 9. a stock recovery in RECOVERY is kept on the phone, then replaced"
abi rollback "$V1" >/dev/null; put "$STOCKREC" recovery; rm -f "$T/state/stock/recovery_dtbo"
running "$T/v1.img"; abi install "$V2"
grep -q 'stock recovery kept' "$T/log" && cmp -s "$T/state/stock/recovery.img" <(head -c "$(stat -c %s "$T/state/stock/recovery.img")" "$STOCKREC") && ok "stock recovery kept" || bad "stock recovery not kept"
[ -f "$T/state/stock/recovery_dtbo" ] && ok "its DTBO kept" || bad "DTBO not kept"
grep -q "RECOVERY ($V1)" "$T/log" && ok "RECOVERY = $V1" || bad "RECOVERY not written over the stock one"

echo "== 9b. A13_KERNEL_RECOVERY=no: RECOVERY never written"
abi rollback "$V1" >/dev/null; running "$T/v1.img"; REC_BEFORE=$(psha recovery)
A13_KERNEL_RECOVERY=no abi install "$V2" && grep -q 'A13_KERNEL_RECOVERY=no' "$T/log" && ok "install rc 0, said so" || bad "install with RECOVERY off"
[ "$(psha recovery)" = "$REC_BEFORE" ] && ok "RECOVERY unchanged" || bad "RECOVERY written"
[ "$(psha boot)" = "$(fsha "$T/v2.img")" ] && ok "BOOT = $V2" || bad "BOOT != $V2"

echo "== 10. a DTB not of the MT6768 is refused"
mv "$T/state/stock/dtb" "$T/dtb.keep"; printf '\xd7\xb7\xab\x1ejunk' > "$T/state/stock/dtb"
abi build "$V1" "$T/x.img"; [ $? = 1 ] && grep -q "not the MT6768" "$T/log" && ok "a DTB not of the MT6768 refused" || bad "foreign DTB taken"
mv "$T/dtb.keep" "$T/state/stock/dtb"

echo "== 11. not the phone: staged only"
( unset A13_BOOT_TARGET; abi install "$V1" ); grep -q 'nothing written' "$T/log" && ok "staged only" || bad "wrote off the phone"

echo "== 13. the new kernel does not start: Volume Up + Power starts RECOVERY's, BOOT gets it back"
abi rollback "$V1" >/dev/null; running "$T/v1.img"; abi mark-ok >/dev/null
abi install "$V2" && grep -qF -e "RECOVERY ($V1)" -e "RECOVERY already holds $V1" "$T/log" && ok "RECOVERY = $V1 before $V2 goes to BOOT" || bad "RECOVERY not $V1"
dd if="$DEV/recovery" of="$T/rec.img" bs=1M count=32 status=none
running "$T/rec.img"
abi mark-ok && grep -q 'BOOT holds it again' "$T/log" && ok "mark-ok from RECOVERY: rollback" || bad "no rollback from RECOVERY"
[ "$(psha boot)" = "$(fsha "$T/v1.img")" ] && ok "BOOT = $V1, byte for byte as built" || bad "BOOT != $V1"
python3 -c "import json;s=json.load(open('$T/state/state.json'));assert s['current']=='$V1' and '$V2' in s['failed'] and 'pending' not in s" &&
	ok "state: current $V1, $V2 failed" || bad "state after the rollback"
abi mark-ok && grep -q 'runs the image in BOOT' "$T/log" && [ "$(psha boot)" = "$(fsha "$T/v1.img")" ] &&
	ok "the next mark-ok: the same kernel in both, BOOT confirmed and left as it is" || bad "second mark-ok"

echo "== 14. the first boot after install.sh: BOOT holds the package's own image"
put "$T/v1.img" boot; running "$T/v1.img"
A13_BOOT_STATE=$T/state14 abi mark-ok && grep -q "runs the image in BOOT ($V1)" "$T/log" &&
	ok "recognised as $V1, confirmed" || bad "not recognised as $V1"
python3 -c "import json;s=json.load(open('$T/state14/state.json'));assert s['current']=='$V1' and s['confirmed']==['$V1']" &&
	ok "state: current $V1" || bad "state14"

echo "== 15. the lock: mark-ok waits while another a13-boot-image runs"
rm -f "$T/held"
python3 -I -c 'import fcntl, os, sys, time
fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX)
open(sys.argv[2], "w").close()
time.sleep(3)' "$T/state/lock" "$T/held" &
holder=$!
for i in $(seq 50); do [ -e "$T/held" ] && break; sleep 0.1; done
A13_BOOT_LOCK_WAIT=0.5 abi mark-ok; rc=$?
[ $rc = 1 ] && grep -q 'another a13-boot-image holds' "$T/log" && ok "a short wait: rc 1, nothing done" || bad "lock not seen (rc $rc)"
abi mark-ok && grep -q 'waiting for another' "$T/log" && grep -q 'confirmed' "$T/log" && ok "the default wait: mark-ok ran after the other one" || bad "mark-ok under the lock"
wait $holder

echo "== 16. no way back in RECOVERY (Samsung's, the running kernel not yet confirmed): BOOT waits for mark-ok"
S16=$T/state16
put "$T/v1.img" boot; put "$STOCKREC" recovery; running "$T/v1.img"; touch "$T/attempt"
REC_S=$(psha recovery)
A13_BOOT_STATE=$S16 abi install "$V2"; rc=$?
[ $rc = 3 ] && grep -q 'BOOT NOT written' "$T/log" && ok "rc 3, BOOT NOT written, said why" || bad "install without a way back: rc $rc"
[ "$(psha boot)" = "$(fsha "$T/v1.img")" ] && [ "$(psha recovery)" = "$REC_S" ] && ok "BOOT and RECOVERY untouched" || bad "a partition written"
python3 -c "import json;s=json.load(open('$S16/state.json'));assert s['deferred']=='$V2'" && ok "state: $V2 deferred" || bad "not deferred"
rm -f "$T/attempt" "$T/reboot" "$T/reboot.pkgs"
A13_BOOT_STATE=$S16 A13_BOOT_REBOOT_FLAG=$T/reboot abi mark-ok && grep -q "installing the deferred $V2" "$T/log" &&
	grep -q "RECOVERY ($V1)" "$T/log" && ok "mark-ok: $V1 confirmed, to RECOVERY, then the deferred $V2" || bad "mark-ok did not install the deferred one"
[ "$(psha boot)" = "$(fsha "$T/v2.img")" ] && ok "BOOT = $V2" || bad "BOOT != $V2"
python3 -c "import json;s=json.load(open('$S16/state.json'));assert 'deferred' not in s and s['pending']=='$V2'" && ok "state: deferred gone, $V2 pending" || bad "state after the deferred install"
[ -e "$T/reboot" ] && grep -qx a13-kernel "$T/reboot.pkgs" && ok "a restart asked for" || bad "no reboot-required"

echo "== 17. BOOT holds a kernel not yet started, RECOVERY the confirmed one: the next update goes on"
A13_BOOT_STATE=$S16 abi install "$V1" && grep -q "the way back: RECOVERY holds $V1" "$T/log" && ok "rc 0, the way back found" || bad "install over a pending kernel"
[ "$(psha boot)" = "$(fsha "$T/v1.img")" ] && ok "BOOT = $V1" || bad "BOOT != $V1"

echo "== 12. BOOT without an image is never written"
if [ -b "$DEV/boot" ]; then dd if=/dev/zero of="$DEV/boot" bs=1M count=1 conv=fsync status=none; else truncate -s 0 "$DEV/boot"; truncate -s 32M "$DEV/boot"; fi
abi install "$V1"; [ $? = 1 ] && grep -q 'holds no boot image' "$T/log" && ok "refused" || bad "wrote over unknown BOOT"

rm -rf "$T"
echo "== $fails failed"
[ $fails = 0 ]
