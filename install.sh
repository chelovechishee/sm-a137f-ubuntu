#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Ubuntu on a Samsung Galaxy A13 (SM-A137F), installed from a Linux PC over
# a USB cable. It replaces Android: everything on the phone is erased.
#
#   ./install.sh --stock FIRMWARE              install
#   ./install.sh --stock FIRMWARE --dry-run    every step that does not touch
#                                              the phone, then what would be done
#   ./install.sh --stock FIRMWARE --boot-only  only a new boot image (the kernel
#                                              of a newer release); the phone's
#                                              system and files stay
#   ./install.sh --stock FIRMWARE --from-rescue
#                                              the phone shows the rescue screen
#                                              already (an install that stopped
#                                              while writing, or a new install
#                                              over Ubuntu: README.md, "Install
#                                              again"): write the system,
#                                              then this release's kernel
#                                              to the boot partition
#   ./install.sh --logs                        the installed phone's problem
#                                              report (a13-report) copied to
#                                              logs/ here over the USB cable,
#                                              when the phone's developer
#                                              access is on; nothing changes
#                                              on the phone
#
# FIRMWARE is Samsung's stock firmware for this very phone, the version its
# Android runs now (Settings > About phone > Software information > Build
# number), or over Ubuntu the firmware the phone had before Ubuntu (the
# file of the first install): the zip as downloaded, the AP_*.tar.md5
# inside it, or a directory holding boot.img, recovery.img and vbmeta.img
# (.lz4 too). Three files are read from it. boot.img gives the device tree the phone's boot loader
# wants to see and the touchscreen's firmware; recovery.img the recovery
# device tree overlay the boot loader wants in RECOVERY (a13-kernel puts
# the last kernel that started there); vbmeta.img is copied with Android's
# verified boot turned off. Nothing of Samsung's is part of this project or
# of its release: the firmware stays with the person who owns the phone,
# and the two device trees go only into the system image written to this
# very phone (/var/lib/a13-kernel/stock, root's only), from which the
# kernel updates of a13-kernel build their boot images.
#
# The steps:
#   1. the PC: the programs it needs, free space;
#   2. the release: the system image, the parts of the boot image, their
#      SHA-256 sums (SHA256SUMS), downloaded and checked;
#   3. the stock firmware: boot.img, recovery.img and vbmeta.img; our boot
#      image put together with the stock device tree, vbmeta with
#      verification off;
#      both compared with what the release was tested with (EXPECTED);
#   4. the system image unpacked, the touchscreen firmware and the stock
#      device trees written into it, and Wi-Fi if wanted (the account and
#      PIN are made on the phone);
#   5. Download mode: heimdall writes the boot and vbmeta partitions; the
#      phone restarts into our small rescue system (it finds no Ubuntu yet);
#   6. over the USB network the system image goes onto the userdata
#      partition in pieces, each read back and checked by the phone; then
#      the phone restarts into Ubuntu.
# The first boot asks for the language, Wi-Fi, the time zone, a name and a
# PIN; the rest (updates, more apps) comes over the internet.
#
# A13_RELEASE_URL: where the release files are (default: this release on
# GitHub); a mirror, or file:///DIR for a test. A13_DL: where they are
# downloaded to (default dl/ beside this script; about 6 GB free needed).
# START=N with --from-rescue: go on from piece N (the number it printed);
# ignored when the phone has to erase userdata first (all pieces again).
# A13_USER with --logs: the account on the phone (asked otherwise).
#
# A release built on this PC (A13_RELEASE_URL=file://… inside this
# checkout's out/, tools/make-release.sh) is checked against its sources:
# a system image or kernel older than a file of image/, pkg/, tools/ or
# mainline/ is named, and the install asks before it goes on.
set -euo pipefail
# A13_APT_URL: the maintainer's test install only (docs/publishing.md, "A
# test install from a local mirror"): the address of a copy of our apt
# repository, such as http://192.0.2.10:8000/sm-a137f-ubuntu-apt (the PC's
# address in place of 192.0.2.10), written
# into the phone's apt source in place of GitHub Pages. Never for a real
# install: the phone would get its updates from there.
# RELEASE: the version this install.sh installs, as CHANGELOG.md's heading
# and the packages have it (x.y.z, or x.y.z~rcN for a release candidate);
# the release's tag and its files hold "-" for "~" (v1.0.0-rc1,
# rootfs-1.0.0-rc1.img.zst: docs/maintenance.md, "Version numbers")
RELEASE=1.0.0
TAG=${RELEASE/\~/-}
REPO=chelovechishee/sm-a137f-ubuntu
APT_URL=https://chelovechishee.github.io/sm-a137f-ubuntu-apt
TOP=$(cd "$(dirname "$0")" && pwd)
URL=${A13_RELEASE_URL:-https://github.com/$REPO/releases/download/v$TAG}
TEST_APT=${A13_APT_URL:-}
DL=${A13_DL:-$TOP/dl}/$TAG
W=$DL/work
PHONE=172.16.42.1
PART=http://$PHONE/cgi-bin/part
PIECE=64	# MiB, as the rescue system takes them

say() { printf '\n== %s\n' "$*"; }
note() { printf '   %s\n' "$@"; }
die() { printf '\ninstall.sh: %s\n' "$*" >&2; exit 1; }
usage() { sed -n '3,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit "${1:-0}"; }
yes_or_stop() {
	local a
	read -r -p "   $1 Type YES to go on: " a
	[ "$a" = YES ] || die "stopped; nothing more was done"
}
y_or_n() {
	local a
	read -r -p "   $1 [y/N] " a
	case $a in [yY]|[yY][eE][sS]) return 0 ;; esac
	return 1
}

MODE=install DRY=0 STOCK=
while [ $# -gt 0 ]; do
	case $1 in
		--stock) STOCK=${2:?--stock FIRMWARE}; shift ;;
		--stock=*) STOCK=${1#*=} ;;
		--dry-run) DRY=1 ;;
		--boot-only) MODE=boot ;;
		--from-rescue) MODE=rescue ;;
		--logs) MODE=logs ;;
		-h|--help) usage ;;
		*) echo "unknown: $1" >&2; usage 1 ;;
	esac
	shift
done

# --- the installed phone's report (--logs) -----------------------------------
# Ubuntu on the phone keeps the USB network up (172.16.42.1); ssh answers
# there only with developer access on (a13-dev-access: the account's
# password over the cable). Read only: a13-report --stdout, or the journal
# of a phone whose a13-support has no a13-report yet.
if [ "$MODE" = logs ]; then
	no_access() {
		printf '%s\n' "" "install.sh: the phone does not let this PC in: $1." \
			"That is how it should be: developer access is off unless you turn it on." \
			"Make the report on the phone instead: app grid > Utilities > Problem report." \
			"It is saved in Documents (a13-report-<date>.txt) without contacts, messages," \
			"places or passwords; copy it to this PC (the USB cable's file transfer) or" \
			"send it. Or turn on Settings > Privacy > For developers on the phone and run" \
			"./install.sh --logs again." >&2
		exit 1
	}
	say "The phone's report over the USB cable"
	command -v ssh >/dev/null || no_access "this PC has no ssh (sudo apt install openssh-client)"
	timeout 5 bash -c "exec 3<>/dev/tcp/$PHONE/22" 2>/dev/null ||
		no_access "no answer at $PHONE port 22 (the cable, Ubuntu not started, or developer access off)"
	USER_ON_PHONE=${A13_USER:-}
	[ -n "$USER_ON_PHONE" ] || read -r -p "   Your account name on the phone: " USER_ON_PHONE || true
	[[ $USER_ON_PHONE =~ ^[a-z_][a-z0-9_-]*$ ]] || die "not an account name: $USER_ON_PHONE"
	LOGS=$TOP/logs
	mkdir -p "$LOGS"
	out=$LOGS/a13-report-$(date +%Y%m%d-%H%M%S).txt
	# the phone's host keys change with each install: a file of their own
	KNOWN=${A13_DL:-$TOP/dl}/known_hosts
	mkdir -p "$(dirname "$KNOWN")"
	note "ssh asks for the password of $USER_ON_PHONE on the phone."
	if ! ssh -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new \
		-o UserKnownHostsFile="$KNOWN" \
		"$USER_ON_PHONE@$PHONE" \
		'if command -v a13-report >/dev/null; then a13-report --stdout; else uname -a; dpkg -l "a13-*"; journalctl -b -o short-iso-precise --no-pager -q; fi' \
		> "$out.part"; then
		rm -f "$out.part"
		note "If the phone was installed again since the last --logs, its key is new:" \
			"  ssh-keygen -R $PHONE -f $KNOWN"
		no_access "ssh did not log in or the report failed"
	fi
	mv "$out.part" "$out"
	note "saved: $out ($(du -h "$out" | cut -f1))" \
		"Attach it to the issue (README.md, \"Reporting a problem\")."
	exit 0
fi

[ -n "$STOCK" ] || { echo "install.sh needs --stock FIRMWARE (the phone's own stock firmware)" >&2; usage 1; }
[ -e "$STOCK" ] || die "no $STOCK"
STOCK=$(realpath "$STOCK")
# what it does and how long, before any question
case $MODE in
install) printf '%s\n' "Ubuntu for the Samsung Galaxy A13 (SM-A137F) replaces Android." \
	"EVERYTHING ON THE PHONE IS ERASED: apps, photos, messages, accounts." \
	"It takes about 30-60 minutes: the download (about 650 MB), 10-20 minutes" \
	"of writing over the USB cable, up to 10 minutes of the phone's first start." ;;
rescue) printf '%s\n' "The system is written onto the phone in its rescue mode: what was on its" \
	"userdata is replaced. About 20-30 minutes, the first start included." ;;
boot) printf '%s\n' "Only the boot partition (the kernel) is written; Ubuntu and your files" \
	"stay. A few minutes." ;;
esac
[ "$DRY" = 1 ] && echo "Dry run: the phone is not touched; nothing is written to it."
# over Ubuntu: after Download mode the phone starts its Ubuntu again, and
# only its rescue system takes a new system
over_ubuntu() {
	note "Over Ubuntu, install again from the phone's rescue system (README.md," \
		"\"Install again\"):" \
		"  1. copy what you want to keep from the phone;" \
		"  2. start the rescue: in a terminal on the phone" \
		"       sudo touch /rescue && sudo reboot" \
		"     (it also comes by itself after two failed starts of Ubuntu);" \
		"  3. with the cable in: ./install.sh --stock $STOCK --from-rescue"
}
if [ "$MODE" = install ]; then
	if y_or_n "Does the phone run Ubuntu now (installed with this project before)?"; then
		note "" "Then Download mode does not help: after it the phone starts its Ubuntu" \
			"again, not the rescue system that writes a new one."
		over_ubuntu
		exit 0
	fi
fi
test_apt_banner() {
	printf '\n!! TEST INSTALL: A13_APT_URL is set. The phone will take our packages and\n'
	printf '!! its updates from %s\n' "$TEST_APT"
	printf '!! instead of %s.\n' "$APT_URL"
	printf '!! For the maintainer'"'"'s test only. Back to the release source, on the phone:\n'
	printf '!!   sudo sed -i "s|^URIs: .*|URIs: %s|" /etc/apt/sources.list.d/a13.sources\n' "$APT_URL"
}
if [ -n "$TEST_APT" ]; then
	[[ $TEST_APT =~ ^https?://[A-Za-z0-9._:/@%+~-]+$ ]] ||
		die "A13_APT_URL: an http:// or https:// address, such as http://PC-ADDRESS:8000/sm-a137f-ubuntu-apt"
	TEST_APT=${TEST_APT%/}
	[ "$MODE" != boot ] || die "A13_APT_URL: not with --boot-only (no system image is written)"
	test_apt_banner
fi

# --- 1. the PC ---------------------------------------------------------------
say "1/6 The PC"
# debugfs, e2fsck, tune2fs, dumpe2fs and ip live in /usr/sbin, which Debian
# leaves out of a normal user's PATH
PATH=$PATH:/usr/sbin:/sbin
NEED=(curl sha256sum zstd lz4 mkbootimg unpack_bootimg debugfs e2fsck tune2fs dumpe2fs python3 ip od)
[ "$DRY" = 1 ] || [ "$MODE" = rescue ] || NEED+=(heimdall)
missing=()
for t in "${NEED[@]}"; do command -v "$t" >/dev/null || missing+=("$t"); done
if [ ${#missing[@]} -gt 0 ]; then
	note "missing: ${missing[*]}" "On Ubuntu or Debian:" \
		"  sudo apt install heimdall-flash mkbootimg lz4 zstd curl e2fsprogs python3 iproute2"
	exit 1
fi
[ "$DRY" = 0 ] || command -v heimdall >/dev/null || note "heimdall is not installed (needed for a real install: heimdall-flash)"
# heimdall reaches the phone in Download mode (USB 04e8:685d) only through
# a udev rule that gives it to the user at the PC (heimdall-flash has one)
if [ "$MODE" != rescue ]; then
	if ! grep -qs '685d' /etc/udev/rules.d/*.rules /usr/lib/udev/rules.d/*.rules /lib/udev/rules.d/*.rules; then
		note "heimdall could not reach the phone: no udev rule for Samsung's Download mode." \
			"Add one, then run install.sh again:" \
			"  echo 'SUBSYSTEM==\"usb\", ATTR{idVendor}==\"04e8\", ATTR{idProduct}==\"685d\", TAG+=\"uaccess\"' |" \
			"    sudo tee /etc/udev/rules.d/60-a13-heimdall.rules && sudo udevadm control --reload"
		[ "$DRY" = 1 ] || exit 1
	elif [ -n "${SSH_CONNECTION:-}" ] && [ -z "$(loginctl show-user "$(id -u)" -p Display --value 2>/dev/null)" ]; then
		note "Logged in over SSH only: the udev rule gives the phone to the user at the" \
			"PC's own screen. Run install.sh in a terminal there (or stay logged in there)."
	fi
fi
[ "$(id -u)" != 0 ] || die "run it as your normal user, not as root"
mkdir -p "$DL" "$W"
free=$(df -Pk "$DL" | awk 'NR == 2 {print int($4 / 1048576)}')
want=6; [ "$MODE" = boot ] && want=1
[ "$free" -ge "$want" ] || die "$DL: ${free} GB free, $want GB needed (A13_DL=elsewhere)"
note "programs found; ${free} GB free in $DL"

# --- 2. the release ----------------------------------------------------------
say "2/6 Release $RELEASE"
fetch() {  # NAME: into $DL, resumed when a part is there
	local f=$1 c=(curl -fL --retry 3 --retry-delay 3 --connect-timeout 20)
	case $f in rootfs-*) c+=(--progress-bar) ;; *) c+=(-sS) ;; esac
	case $URL in http*) c+=(-C -) ;; *) rm -f "$DL/$f.part" ;; esac
	"${c[@]}" -o "$DL/$f.part" "$URL/$f" || { rm -f "$DL/$f.part"; die "could not download $URL/$f"; }
	mv "$DL/$f.part" "$DL/$f"
}
fetch SHA256SUMS
ROOTFS=$(awk '$2 ~ /^rootfs-.*\.img\.zst$/ {print $2}' "$DL/SHA256SUMS")
# the files of this release, not of another one at the same address
[ -z "$ROOTFS" ] || [ "$ROOTFS" = "rootfs-$TAG.img.zst" ] ||
	die "SHA256SUMS of $URL names $ROOTFS, not rootfs-$TAG.img.zst: another release (A13_RELEASE_URL)?"
FILES=(boot-kernel.gz boot-ramdisk.cpio.gz EXPECTED)
[ "$MODE" = boot ] || FILES+=("$ROOTFS")
[ "$MODE" = boot ] || [ -n "$ROOTFS" ] || die "SHA256SUMS names no system image"
for f in "${FILES[@]}"; do
	grep -q " $f\$" "$DL/SHA256SUMS" || die "SHA256SUMS has no line for $f"
	if [ -f "$DL/$f" ] && (cd "$DL" && grep " $f\$" SHA256SUMS | sha256sum -c --quiet --strict 2>/dev/null); then
		note "$f: already here, checked"
		continue
	fi
	note "$f: downloading"
	fetch "$f"
	(cd "$DL" && grep " $f\$" SHA256SUMS | sha256sum -c --quiet --strict) ||
		{ rm -f "$DL/$f"; die "$f: wrong SHA-256 (a damaged download?); run install.sh again"; }
	note "$f: checked"
done

# a release built on this PC: older than its sources?
own_build_stale() {
	local d=${URL#file://} out when newer what
	[ "$d" != "$URL" ] && d=$(realpath -q "$d") && out=$(realpath -q "$TOP/out") || return 0
	case $d/ in "$out"/*) ;; *) return 0 ;; esac
	stale_since() {  # WHAT WHEN DIR...: the first source file newer than WHEN
		local what=$1 when=$2 f
		shift 2
		[ -n "$when" ] && touch -d "$when" "$W/stale.ref" 2>/dev/null || return 0
		f=$(cd "$TOP" && find "$@" \( -name out -o -name src -o -name __pycache__ \) -prune -o \
			-type f ! -name '*.md' -newer "$W/stale.ref" -print -quit 2>/dev/null)
		[ -z "$f" ] || { note "$what ($when) is older than $f"; return 1; }
	}
	local old=0
	# the image's build time is in its manifest, the kernel's in its banner
	if [ "$MODE" != boot ]; then
		when=$(sed -n 's/^# built //p' "$d/rootfs-$TAG.manifest" 2>/dev/null)
		stale_since "the system image" "$when" image pkg tools || old=1
	fi
	when=$(zcat "$d/boot-kernel.gz" 2>/dev/null | strings -a | grep -m1 -E '^Linux version [0-9]' |
		awk '{print $(NF-5), $(NF-4), $(NF-3), $(NF-2), $(NF-1), $NF}' || true)
	stale_since "the kernel" "$when" mainline || old=1
	rm -f "$W/stale.ref"
	[ "$old" = 1 ] || { note "built here, newer than its sources"; return 0; }
	note "This release was built on this PC from older sources: build it again" \
		"(README.md, \"Building\"; tools/make-release.sh) to install what the sources say."
	[ "$DRY" = 1 ] || y_or_n "Install the older build anyway?" || die "stopped; nothing was written to the phone"
}
own_build_stale

# --- 3. the stock firmware ---------------------------------------------------
say "3/6 The stock firmware: $STOCK"
rm -rf "$W/stock"
mkdir -p "$W/stock"
# boot.img, recovery.img and vbmeta.img (or their .lz4) out of a directory,
# an AP tar or the firmware zip, read as a stream: the multi-GB rest is
# never unpacked
python3 -I - "$STOCK" "$W/stock" <<'EOF' || die "boot.img, recovery.img and vbmeta.img were not found in $STOCK"
import os, shutil, sys, tarfile, zipfile
src, out = sys.argv[1:3]
want = {n + x for n in ('boot.img', 'recovery.img', 'vbmeta.img') for x in ('', '.lz4')}
got = set()
def from_tar(fileobj=None, name=None):
    with tarfile.open(name=name, fileobj=fileobj, mode='r|*') as t:
        for m in t:
            base = os.path.basename(m.name)
            if m.isfile() and base in want:
                with t.extractfile(m) as f, open(os.path.join(out, base), 'wb') as o:
                    shutil.copyfileobj(f, o, 1 << 20)
                got.add(base.split('.')[0])
            if len(got) == 3:
                return
if os.path.isdir(src):
    for base in sorted(want):
        p = os.path.join(src, base)
        if os.path.isfile(p) and base.split('.')[0] not in got:
            shutil.copyfile(p, os.path.join(out, base))
            got.add(base.split('.')[0])
elif zipfile.is_zipfile(src):
    with zipfile.ZipFile(src) as z:
        aps = [n for n in z.namelist() if os.path.basename(n).startswith('AP_')]
        if len(aps) != 1:
            sys.exit(f'{len(aps)} AP_ files in the zip, not one')
        with z.open(aps[0]) as f:
            from_tar(fileobj=f)
else:
    from_tar(name=src)
sys.exit(0 if got == {'boot', 'recovery', 'vbmeta'} else 1)
EOF
for f in boot recovery vbmeta; do
	if [ -f "$W/stock/$f.img.lz4" ] && [ ! -f "$W/stock/$f.img" ]; then
		lz4 -dqf "$W/stock/$f.img.lz4" "$W/stock/$f.img"
	fi
	rm -f "$W/stock/$f.img.lz4"
done
grep -aq 'SM-A137F' "$W/stock/vbmeta.img" || die "$STOCK is not firmware of the SM-A137F"
FW=$(grep -aoE 'A137F[A-Z0-9]{8}' "$W/stock/vbmeta.img" | head -n1)
[ -n "$FW" ] || die "no build number found in the firmware's vbmeta.img"
TESTED=$(awk '!/^#/ && $2 == "boot.img" {print $1; exit}' "$DL/EXPECTED")
note "the firmware's build number: $FW (this release was tested with $TESTED)"
if [ "$MODE" = install ]; then
	note "The phone must run this firmware: in Android, Settings > About phone >" \
		"Software information > Build number ends with $FW. A phone with Ubuntu" \
		"on it has no Android to look in: then the firmware it had before Ubuntu" \
		"(the file of the first install) counts."
	y_or_n "Does the phone's build number (or its firmware before Ubuntu) end with $FW?" ||
		die "get the firmware that matches the phone's build number, then run install.sh again"
elif [ "$MODE" = boot ]; then
	y_or_n "Is $FW the firmware Ubuntu was installed with on this phone?" ||
		die "use the firmware file of the first install"
fi
"$TOP/mainline/assemble-boot.sh" "$DL/boot-kernel.gz" "$DL/boot-ramdisk.cpio.gz" \
	"$W/stock/boot.img" "$W/boot.img"
python3 -I "$TOP/boot/vbmeta-disable.py" "$W/stock/vbmeta.img" "$W/vbmeta.img" >/dev/null
# the two device trees a13-kernel needs on the phone: LK's DTB (boot.img)
# and the recovery DTBO (recovery.img)
rm -rf "$W/stock/b" "$W/stock/r"
unpack_bootimg --boot_img "$W/stock/boot.img" --out "$W/stock/b" >/dev/null
unpack_bootimg --boot_img "$W/stock/recovery.img" --out "$W/stock/r" >/dev/null
[ -s "$W/stock/b/dtb" ] || die "the firmware's boot.img has no device tree"
[ -s "$W/stock/r/recovery_dtbo" ] || die "the firmware's recovery.img has no recovery DTBO"
same=1
for f in boot.img vbmeta.img; do
	sum=$(sha256sum "$W/$f" | cut -d' ' -f1)
	exp=$(awk -v fw="$FW" -v f="$f" '$1 == fw && $2 == f {print $3}' "$DL/EXPECTED")
	if [ -z "$exp" ]; then
		same=0
	elif [ "$sum" = "$exp" ]; then
		note "$f: identical to the tested one"
	else
		die "$f differs from the tested one made from the same firmware $FW: the firmware file is damaged or not Samsung's"
	fi
done
if [ "$same" = 0 ]; then
	note "" "This release was tested with the firmware $TESTED; this phone runs $FW." \
		"Our kernel does not use the firmware's device tree, so it should start;" \
		"if it does not, the phone can go back to Android (README.md, \"Back to Android\")." \
		"Please report the result either way (README.md, \"Reporting a problem\")."
	y_or_n "Go on with $FW?" || die "stopped; nothing was written to the phone"
fi

# --- 4. the system image -----------------------------------------------------
IMG=$W/rootfs.img
if [ "$MODE" = boot ]; then
	say "4/6 The system image: not needed (--boot-only)"
else
	say "4/6 The system image"
	trap 'rm -f "$IMG" "$W/piece"' EXIT
	note "unpacking $ROOTFS"
	zstd -dqf "$DL/$ROOTFS" -o "$IMG"
	e2fsck -fn "$IMG" >/dev/null 2>&1 || die "$ROOTFS: the file system is not clean"
	# a fresh image: no machine id yet (each phone gets its own at the first
	# boot), and the release's first run
	[ -z "$(debugfs -R 'cat /etc/machine-id' "$IMG" 2>/dev/null)" ] ||
		die "$ROOTFS is not a fresh image (it has a machine id)"
	debugfs -R 'stat /etc/gnome-initial-setup/vendor.conf' "$IMG" 2>&1 | grep -q '^Inode:' ||
		die "$ROOTFS is not a release image (no first run)"
	# a file system of its own: a new UUID and directory hash seed, not the
	# ones of the release's image, which every install would share; e2fsck
	# -D then indexes the directories again for the new seed. The boot finds
	# the root by its partition and label (a13root), never by its UUID
	fsid() { LC_ALL=C dumpe2fs -h "$IMG" 2>/dev/null | awk -F': *' '/^Filesystem UUID/ {u = $2} /^Directory Hash Seed/ {h = $2} END {print u, h}'; }
	old=$(fsid)
	tune2fs -U random "$IMG" >/dev/null 2>&1 && debugfs -w -R 'ssv hash_seed random' "$IMG" >/dev/null 2>&1 ||
		die "could not give the image a file system UUID of its own"
	rc=0; e2fsck -fyD "$IMG" >/dev/null 2>&1 || rc=$?
	[ "$rc" -le 1 ] && e2fsck -fn "$IMG" >/dev/null 2>&1 || die "e2fsck after the new UUID failed ($rc)"
	new=$(fsid)
	[ "${new% *}" != "${old% *}" ] && [ "${new#* }" != "${old#* }" ] && [ -n "${new% *}" ] ||
		die "the image's file system UUID or hash seed did not change"
	note "a file system UUID and directory hash seed of its own (tune2fs, debugfs, e2fsck -D)"
	python3 -I "$TOP/tools/a13-touch-fw" "$W/stock/boot.img" --rootfs "$IMG" | sed 's/^/   /'
	# the stock device trees for a13-kernel: its kernel updates build the
	# boot image on the phone with them (root's only)
	S=/var/lib/a13-kernel/stock
	{
		printf '%s\n' "mkdir /var/lib/a13-kernel" "mkdir $S" \
			"rm $S/dtb" "write $W/stock/b/dtb $S/dtb" \
			"rm $S/recovery_dtbo" "write $W/stock/r/recovery_dtbo $S/recovery_dtbo" \
			"sif /var/lib/a13-kernel mode 040700" "sif $S mode 040700" \
			"sif $S/dtb mode 0100600" "sif $S/recovery_dtbo mode 0100600"
		for p in /var/lib/a13-kernel $S $S/dtb $S/recovery_dtbo; do
			printf 'sif %s uid 0\nsif %s gid 0\n' "$p" "$p"
		done
	} | debugfs -w -f - "$IMG" >/dev/null 2>&1
	[ "$(debugfs -R "cat $S/dtb" "$IMG" 2>/dev/null | sha256sum)" = "$(sha256sum < "$W/stock/b/dtb")" ] &&
		[ "$(debugfs -R "cat $S/recovery_dtbo" "$IMG" 2>/dev/null | sha256sum)" = "$(sha256sum < "$W/stock/r/recovery_dtbo")" ] ||
		die "could not write the stock device trees into the image"
	note "the stock device trees written into the image ($S, root's only)"
	# the maintainer's test: our apt source pointed at a local mirror
	if [ -n "$TEST_APT" ]; then
		SRCF=/etc/apt/sources.list.d/a13.sources
		debugfs -R "cat $SRCF" "$IMG" 2>/dev/null > "$W/a13.sources"
		grep -qx "URIs: $APT_URL" "$W/a13.sources" ||
			die "A13_APT_URL: $ROOTFS has no $SRCF with URIs: $APT_URL"
		sed -i "s|^URIs: .*|URIs: $TEST_APT|" "$W/a13.sources"
		printf '%s\n' "rm $SRCF" "write $W/a13.sources $SRCF" "sif $SRCF mode 0100644" \
			"sif $SRCF uid 0" "sif $SRCF gid 0" | debugfs -w -f - "$IMG" >/dev/null 2>&1
		[ "$(debugfs -R "cat $SRCF" "$IMG" 2>/dev/null | sha256sum)" = "$(sha256sum < "$W/a13.sources")" ] ||
			die "A13_APT_URL: could not write $SRCF into the image"
		rm -f "$W/a13.sources"
		note "!! TEST: the image's apt source ($SRCF) now says URIs: $TEST_APT"
	fi
	# Wi-Fi, if wanted: the phone's first run then finds it connected. The
	# account and its PIN are made on the phone itself (gnome-initial-setup),
	# never on the PC
	note "" "Wi-Fi can be set up now, so that the phone is online at its first start" \
		"(else choose the network on the phone)."
	read -r -p "   Wi-Fi network name (empty: on the phone): " SSID
	if [ -n "$SSID" ]; then
		while :; do
			read -r -s -p "   Wi-Fi password (empty: an open network): " PSK; echo
			[ -z "$PSK" ] || [ ${#PSK} -ge 8 ] && [ ${#PSK} -le 63 ] && break
			note "a WPA password has 8 to 63 characters"
		done
		[[ $SSID != *$'\n'* && $PSK != *$'\n'* ]] || die "no line breaks in the Wi-Fi name or password"
		NMC=/etc/NetworkManager/system-connections/a13-first-wifi.nmconnection
		(
			umask 077
			printf '%s\n' '[connection]' "id=$SSID" type=wifi autoconnect=true '' \
				'[wifi]' mode=infrastructure "ssid=$SSID" ''
			[ -z "$PSK" ] || printf '%s\n' '[wifi-security]' key-mgmt=wpa-psk "psk=$PSK" ''
			printf '%s\n' '[ipv4]' method=auto '' '[ipv6]' method=auto
		) > "$W/wifi"
		unset PSK
		printf '%s\n' "mkdir /etc/NetworkManager" "mkdir /etc/NetworkManager/system-connections" \
			"rm $NMC" "write $W/wifi $NMC" "sif $NMC mode 0100600" "sif $NMC uid 0" "sif $NMC gid 0" |
			debugfs -w -f - "$IMG" >/dev/null 2>&1
		rm -f "$W/wifi"
		debugfs -R "stat $NMC" "$IMG" 2>&1 | grep -q '^Inode:' || die "Wi-Fi: could not write it into the image"
		note "Wi-Fi \"$SSID\" written into the image (root's only, as NetworkManager keeps it)"
	fi
	note "$(( $(stat -c %s "$IMG") / 1048576 )) MiB to write; it grows to the whole partition at the first boot"
fi

# --- 5. Download mode: boot and vbmeta ---------------------------------------
if [ "$MODE" = rescue ]; then
	say "5/6 Download mode: skipped (--from-rescue)"
	note "The boot partition (this release's kernel) is written over the cable" \
		"after the system, so that the kernel matches the system."
else
	say "5/6 Download mode: the boot partitions"
	if [ "$MODE" = install ]; then
		note "This erases the phone: Android, its apps, photos, messages. Copy what you" \
			"want to keep first. The bootloader must be unlocked already (README.md," \
			"\"Before you start\"). Charge the battery above 50 %."
	else
		note "Only the boot partition is written; Ubuntu and your files stay."
	fi
	note "" "Put the phone into Download mode:" \
		"  1. switch it off (keep the USB cable unplugged from the phone);" \
		"  2. hold Volume Up and Volume Down together and plug the cable in;" \
		"  3. at the warning, press Volume Up once, briefly. Never hold it: a long" \
		"     press opens the menu that locks or unlocks the bootloader. If that menu" \
		"     appears, press nothing there: unplug the cable, hold Volume Down and" \
		"     Power until the phone restarts, and begin again." \
		"On the Download mode screen check three lines:" \
		"  OEM LOCK: OFF (U)  the bootloader is unlocked, so it starts our kernel;" \
		"  FRP LOCK: OFF      no Google account lock (Factory Reset Protection);" \
		"  KG STATE           Samsung's remote lock (KnoxGuard) must not say" \
		"                     Prenormal (wait: use the phone online for a week)," \
		"                     Locked or Broken." \
		"If one of them differs, stop here: README.md, \"Before you start\"."
	if [ "$MODE" = install ]; then
		FLASH=(heimdall flash --vbmeta "$W/vbmeta.img" --boot "$W/boot.img")
	else
		FLASH=(heimdall flash --boot "$W/boot.img")
	fi
	if [ "$DRY" = 1 ]; then
		note "" "[dry run] would ask for YES, wait for the phone (heimdall detect), then run:" \
			"  ${FLASH[*]}"
	else
		yes_or_stop "The phone is in Download mode and the checks are fine."
		for i in $(seq 30); do
			timeout 10 heimdall detect >/dev/null 2>&1 && break
			[ "$i" = 1 ] && note "waiting for the phone in Download mode..."
			[ "$i" = 30 ] && die "no phone in Download mode (another cable or USB port? \"heimdall detect\" should find it)"
			sleep 2
		done
		"${FLASH[@]}" || die "heimdall could not write the phone. If it said it cannot access the device: the heimdall-flash package's udev rule, or run that heimdall command with sudo. Then run install.sh again."
		note "written; the phone restarts"
	fi
fi
if [ "$MODE" = boot ]; then
	say "6/6 Done"
	note "The phone starts Ubuntu with the new kernel. If it does not, flash the" \
		"previous release's boot image the same way (install.sh of that release)."
	exit 0
fi

# --- 6. the system, over the USB network -------------------------------------
say "6/6 The system onto the phone"
if [ "$MODE" = rescue ]; then
	note "The phone shows its rescue screen (\"RESCUE MODE\" and the reason). With" \
		"the cable in, the PC gets a wired network connection to it."
else
	note "The phone shows a warning that its bootloader is unlocked (it goes on by" \
		"itself), then a text screen: \"rescue\", no Ubuntu on userdata yet. That is" \
		"expected. The PC gets a wired network connection over the cable."
fi
if [ "$DRY" = 1 ]; then
	n=$(( ($(stat -c %s "$IMG") + PIECE * 1048576 - 1) / (PIECE * 1048576) ))
	note "" "[dry run] would wait for $PART, write $n pieces of $PIECE MiB" \
		"  to userdata (each read back by the phone and compared), then restart" \
		"  the phone (its rescue's reboot). A phone with Ubuntu on it before" \
		"  (a closed rescue) is erased first, with the code its screen shows."
	[ "$MODE" != rescue ] || note "  After the system: the boot partition ($W/boot.img), read back the same way."
	note "" "Dry run done: the downloads, the firmware, the images are fine." \
		"  boot.img and vbmeta.img: $W"
	[ -z "$TEST_APT" ] || test_apt_banner
	exit 0
fi
IF=$(ip -o route get $PHONE 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p')
CURL=(curl -sf --connect-timeout 5 --speed-limit 100000 --speed-time 30)
[ -n "$IF" ] && CURL+=(--interface "$IF")
# Ubuntu, not the rescue, at $PHONE (both are 172.16.42.1 on the same USB
# gadget): ssh answers (the rescue has none; Ubuntu's with developer access
# on), or the PC's address on the cable was leased by Ubuntu's DHCP server
# (systemd-networkd: an hour; the rescue's udhcpd: ten days). Only over
# the cable: a route without a gateway from an address the phone gave
# (a VPN's catch-all device would accept any connection itself)
phone_runs_ubuntu() {
	local dev t
	dev=$(ip -o route get $PHONE 2>/dev/null | grep -v ' via ' | grep ' src 172\.16\.42\.' |
		sed -n 's/.* dev \([^ ]*\).*/\1/p') || true
	[ -n "$dev" ] || return 1
	timeout 3 bash -c "exec 3<>/dev/tcp/$PHONE/22" 2>/dev/null && return 0
	# the lease's time left on the PC's address (a fixed address: forever)
	t=$(ip -o -4 addr show dev "$dev" 2>/dev/null | grep ' inet 172\.16\.42\.' |
		sed -n 's/.* valid_lft \([0-9]*\)sec.*/\1/p' | head -n1) || true
	[ -n "$t" ] && [ "$t" -le 43200 ]
}
for i in $(seq 90); do
	list=$("${CURL[@]}" --max-time 20 "$PART?list" 2>/dev/null) && break
	[ "$i" = 1 ] && note "waiting for the phone at $PHONE (up to 3 minutes)..."
	if phone_runs_ubuntu; then
		note "" "The phone started Ubuntu, not its rescue system: Ubuntu is on it already."
		[ "$MODE" = rescue ] || note "Download mode wrote only boot (this release's kernel) and vbmeta;" \
			"the phone's system and files are as they were."
		over_ubuntu
		exit 1
	fi
	[ "$i" = 90 ] && die "the phone does not answer at $PHONE. Is the cable in? Does the PC show a new wired connection (ip addr)? The rescue screen shows the reason it started. If the phone started Ubuntu instead, Ubuntu is on it already: to install afresh see README.md, \"Install again\". When the rescue answers: ./install.sh --stock $STOCK --from-rescue"
	sleep 2
	IF=$(ip -o route get $PHONE 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p')
	CURL=(curl -sf --connect-timeout 5 --speed-limit 100000 --speed-time 30)
	[ -n "$IF" ] && CURL+=(--interface "$IF")
done
# a closed rescue (Ubuntu was installed on this phone): userdata is erased
# first, confirmed with the code the phone shows on its screen
state=$("${CURL[@]}" --max-time 20 "$PART?state" 2>/dev/null || true)
if grep -qx 'closed=yes' <<<"$state" && ! grep -qx 'wipe=done' <<<"$state"; then
	note "" "Ubuntu was installed on this phone before: its rescue writes nothing" \
		"until userdata is erased. That erases EVERYTHING on the phone (photos," \
		"files, accounts, messages). Copy what you want to keep first."
	yes_or_stop "Erase this phone and install it afresh?"
	if ! grep -qx 'wipe=running' <<<"$state"; then
		for try in 1 2 3; do
			ans=$(curl -s --max-time 20 ${IF:+--interface "$IF"} "$PART?wipe=ask") || die "the phone did not answer the erase request"
			note "$ans"
			read -r -p "   The 6-digit erase code on the phone's screen: " code
			ans=$(curl -s --max-time 20 ${IF:+--interface "$IF"} "$PART?wipe=$code") || die "the phone did not answer"
			[ "$ans" = erasing ] && break
			note "the phone says: $ans"
			[ "$try" = 3 ] && die "no erase: restart the phone (hold Volume Down + Power), wait for its rescue screen, then run ./install.sh --stock $STOCK --from-rescue again"
		done
	fi
	note "erasing userdata on the phone (a few minutes; up to 30 for a large one)..."
	for i in $(seq 900); do
		state=$("${CURL[@]}" --max-time 20 "$PART?state" 2>/dev/null || true)
		grep -qx 'wipe=done' <<<"$state" && break
		grep -qx 'wipe=failed' <<<"$state" && die "the phone could not erase userdata (see its screen)"
		[ "$i" = 900 ] && die "the erase did not end in 30 minutes; see the phone's screen"
		sleep 2
	done
	note "userdata erased"
	# nothing of an earlier run is left on userdata: every piece again
	[ "${START:-0}" = 0 ] || note "START=$START is ignored: userdata was erased, so every piece is written again"
	START=0
fi
psize=$(awk '$1 == "userdata" {print $3}' <<<"$list")
size=$(stat -c %s "$IMG")
[ -n "$psize" ] || die "the phone lists no userdata partition"
[ "$size" -le "$psize" ] || die "the image ($size bytes) is larger than userdata ($psize)"
n=$(( (size + PIECE * 1048576 - 1) / (PIECE * 1048576) ))
note "writing $(( size / 1048576 )) MiB in $n pieces; about 10-20 minutes. Leave the cable in."
for ((i = ${START:-0}; i < n; i++)); do
	dd if="$IMG" of="$W/piece" bs=1048576 skip=$((i * PIECE)) count=$PIECE status=none
	want=$(sha256sum "$W/piece" | cut -d' ' -f1)
	got=
	for try in 1 2 3 4 5 6 7 8; do
		got=$("${CURL[@]}" --max-time 180 -H 'Content-Type: application/octet-stream' \
			--data-binary @"$W/piece" "$PART?write=userdata@$((i * PIECE))") && [ "$got" = "$want" ] && break
		printf '\n   piece %d/%d, try %d failed, again\n' $((i + 1)) "$n" "$try"
		sleep 3
	done
	[ "$got" = "$want" ] || die "piece $((i + 1)) could not be written. Leave the phone on as it is, check the cable, then go on from this piece: START=$i ./install.sh --stock $STOCK --from-rescue (if the phone restarted meanwhile and asks to be erased again, it starts from the first piece by itself)"
	printf '\r   %d/%d' $((i + 1)) "$n"
done
echo
note "the system is written and checked"
# --from-rescue: the phone may run any kernel (an older one, one of an
# earlier install): this release's goes to boot too, the one its system's
# a13-kernel package names. A first install has it there already (heimdall)
if [ "$MODE" = rescue ]; then
	want=$(sha256sum "$W/boot.img" | cut -d' ' -f1)
	got=
	for try in 1 2 3 4 5 6 7 8; do
		got=$("${CURL[@]}" --max-time 180 -H 'Content-Type: application/octet-stream' \
			--data-binary @"$W/boot.img" "$PART?write=boot@0") && [ "$got" = "$want" ] && break
		note "the boot partition, try $try failed, again"
		sleep 3
	done
	[ "$got" = "$want" ] || die "the system is written, but the boot partition could not be: do not restart the phone. Check the cable, then: START=$n ./install.sh --stock $STOCK --from-rescue (it then writes only the boot partition). If the phone was restarted and no longer starts, install from the beginning in Download mode: ./install.sh --stock $STOCK"
	note "the boot partition written and checked (this release's kernel)"
fi
note "the phone restarts into Ubuntu"
# the rescue's own restart; a rescue of an older release has only its shell
"${CURL[@]}" --max-time 20 "$PART?reboot" >/dev/null 2>&1 ||
	timeout 15 python3 -I "$TOP/tools/tn.py" 'sync; (sleep 1; reboot -f) >/dev/null 2>&1 &' 5 >/dev/null 2>&1 || true

say "Done"
note "The first start takes up to 10 minutes: the file system grows to the whole" \
	"partition and the system sets itself up. If the screen has not changed after" \
	"15 minutes, hold Volume Down and Power until it restarts; after two starts" \
	"that do not finish it shows its rescue screen with the reason (README.md," \
	"\"Access and rescue mode\"). Then the phone asks for:" \
	"  the language, Wi-Fi, the time zone, your name and a PIN (6 digits)" \
	"  (the PIN unlocks the phone and approves changes to the system)." \
	"After that: text size, the mobile network, and \"Get more apps\", the" \
	"optional parts (Office, Maps, the assistant...), downloaded over Wi-Fi." \
	"The first time the phone is online (Wi-Fi, the battery at half or more)" \
	"it installs the updates published since this release, once. Later updates" \
	"install by themselves while the phone charges on Wi-Fi: Ubuntu's security" \
	"updates and every update of this project, the kernel too (it starts with" \
	"the next restart). Ubuntu's other updates, in a terminal:" \
	"  sudo apt update && sudo apt full-upgrade" \
	"The cable can be unplugged now."
[ -z "$TEST_APT" ] || test_apt_banner
