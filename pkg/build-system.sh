#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The phone's own system packages for our apt repository (tools/a13-repo),
# as the SM-T510 port's t510-support and t510-kernel:
#
#   a13-support   the release image's files of ours: image/overlay without
#                 the owner phone's files (image/owner-only.list) and the
#                 features' (image/features/*.list), image/overlay-release
#                 over it, the translations of image/locale*/, and the
#                 programs of tools/ that image/build-rootfs.sh builds or
#                 copies; the project version (CHANGELOG.md,
#                 tools/a13-version.sh: x.y.z or x.y.z~rcN). Units and
#                 system configuration under /usr/lib and /usr/share; every
#                 file under /etc (the person's settings, docs/maintenance.md
#                 "Conffiles") is a conffile. The apt source and the key are
#                 a13-archive-keyring's, not its; /etc/fstab, /etc/hostname
#                 and /etc/hosts are the image's only (IMAGE_ONLY).
#   a13-kernel    our two parts of the boot image (the wrapper with the
#                 kernel and our DTB, the initramfs: mainline/make-boot.sh
#                 PARTS=DIR) and a13-boot-image, which puts the image
#                 together on the phone with the phone's own stock DTB and
#                 writes BOOT; version KERNEL+PROJECT, 7.3.0+1.0.0~rc1. Nothing
#                 of Samsung's is in it.
#
#   pkg/build-system.sh [OUT]        # default out/a13-repo/debs
#
# Run after pkg/a13-features/build.sh (it empties OUT): tools/a13-repo/a13-repo
# build runs both. No root: dpkg-deb --root-owner-group; the programs are
# cross-built (aarch64-linux-gnu-gcc, static). Reproducible: the files get the
# last commit's time.
#
# Environment:
#   PARTS   boot-kernel.gz and boot-ramdisk.cpio.gz (default out/mainline/parts);
#           without them a13-kernel is left out, with a message
#   STOCK   a stock boot.img of the tested firmware (default
#           firmware/A137FXXSCEZB1/img/boot.img): when it is there,
#           a13-boot-image's assembly is checked against
#           mainline/assemble-boot.sh's (install.sh's), byte for byte
#   STOCK_RECOVERY  the stock recovery.img of the same firmware (default next
#           to STOCK): with both, pkg/a13-kernel/test-boot-image.sh runs on
#           the package (BOOT and RECOVERY as files; a FAIL stops the build)
set -euo pipefail
ROOT=$(realpath "$(dirname "$0")/..")
OUT=$(realpath -m "${1:-$ROOT/out/a13-repo/debs}")
WORK=$ROOT/out/a13-repo
PARTS=${PARTS:-$ROOT/out/mainline/parts}
MAIN=$(git -C "$ROOT" worktree list --porcelain | sed -n '1s/^worktree //p')
STOCK=${STOCK:-$ROOT/firmware/A137FXXSCEZB1/img/boot.img}
[ -f "$STOCK" ] || STOCK=$MAIN/firmware/A137FXXSCEZB1/img/boot.img
STOCK_RECOVERY=${STOCK_RECOVERY:-$(dirname "$STOCK")/recovery.img}
MAINTAINER=${MAINTAINER:-"chelovechishee <261262090+chelovechishee@users.noreply.github.com>"}
HOMEPAGE=${HOMEPAGE:-https://github.com/chelovechishee/sm-a137f-ubuntu}
CC=aarch64-linux-gnu-gcc
I=$ROOT/image

die() { echo "build-system: $*" >&2; exit 1; }
say() { echo "$*" >&2; }
. "$ROOT/tools/a13-version.sh"
VERSION=$(a13_version "$ROOT") || die "no version (CHANGELOG.md)"
command -v "$CC" >/dev/null || die "no $CC"
export SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-$(git -C "$ROOT" log -1 --format=%ct)}
export LC_ALL=C TZ=UTC
umask 022
mkdir -p "$OUT" "$WORK"
W=$(mktemp -d "$WORK/system.XXXXXX")
trap 'rm -rf "$W"' EXIT
rm -f "$OUT"/a13-support_*.deb "$OUT"/a13-kernel_*.deb

# a13-support's: ours, and the GNU C Library in the programs of tools/
# linked statically (STATIC: their paths in the package)
copyright_support() { # root
	install -d "$1/usr/share/doc/a13-support"
	cat > "$1/usr/share/doc/a13-support/copyright" <<-EOF
	Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/
	Upstream-Name: a13-support
	Source: $HOMEPAGE

	Files: *
	Copyright: 2026 $MAINTAINER
	License: GPL-2.0-or-later

	Files: $STATIC
	Copyright: 2026 $MAINTAINER
	 The GNU C Library: Free Software Foundation, Inc. and others
	License: GPL-2.0-or-later and LGPL-2.1-or-later
	Comment: Our programs (tools/), linked statically with the GNU C Library
	 (glibc of Ubuntu's libc6-dev-arm64-cross; LGPL-2.1-or-later) and libgcc
	 (GPL with the GCC Runtime Library Exception). Their sources and how they
	 are built (pkg/build-system.sh, tools/gnssd/build.sh) are in the
	 repository, so each can be linked again with a changed C library;
	 glibc's source is Ubuntu's source package glibc.

	License: GPL-2.0-or-later
	 This program is free software; you can redistribute it and/or modify
	 it under the terms of the GNU General Public License as published by
	 the Free Software Foundation; either version 2 of the License, or (at
	 your option) any later version.
	 .
	 On Debian and Ubuntu systems the full text of the GNU General Public
	 License version 2 is in /usr/share/common-licenses/GPL-2.

	License: LGPL-2.1-or-later
	 The GNU C Library is free software; you can redistribute it and/or
	 modify it under the terms of the GNU Lesser General Public License as
	 published by the Free Software Foundation; either version 2.1 of the
	 License, or (at your option) any later version.
	 .
	 On Debian and Ubuntu systems the full text of the GNU Lesser General
	 Public License version 2.1 is in /usr/share/common-licenses/LGPL-2.1.
	EOF
}

# DIR PKG CONTROL-TEMPLATE [sed expressions]: control, conffiles, md5sums,
# then the .deb; modes as the tree has them, nothing group- or
# world-writable
pack() {
	local d=$1 pkg=$2 tmpl=$3 size ver arch
	shift 3
	install -d "$d/DEBIAN"
	find "$d" -path "$d/DEBIAN" -prune -o ! -type l -exec chmod go-w {} +
	size=$(cd "$d" && find . -path ./DEBIAN -prune -o -type f -printf '%s\n' -o -printf '1024\n' |
		awk '{ s += int(($1 + 1023) / 1024) } END { print s + 0 }')
	{
		sed -e '/^#/d' "$@" "$tmpl" | sed '/^Description:/,$d'
		echo "Maintainer: $MAINTAINER"
		grep -q '^Section:' "$tmpl" || echo "Section: misc"
		echo "Priority: optional"
		echo "Homepage: $HOMEPAGE"
		echo "Installed-Size: $size"
		sed -e '/^#/d' "$@" "$tmpl" | sed -n '/^Description:/,$p'
	} > "$d/DEBIAN/control"
	(cd "$d" && find etc -type f 2>/dev/null | sort | sed 's|^|/|') > "$d/DEBIAN/conffiles" || true
	# NOCONF: files under /etc that stay plain files (pkg/a13-support/diverts)
	for f in ${NOCONF:-}; do sed -i "\\|^$f\$|d" "$d/DEBIAN/conffiles"; done
	[ -s "$d/DEBIAN/conffiles" ] || rm -f "$d/DEBIAN/conffiles"
	(cd "$d" && find . -path ./DEBIAN -prune -o -type f -printf '%P\0' | sort -z | xargs -0r md5sum) > "$d/DEBIAN/md5sums"
	chmod 644 "$d/DEBIAN/control" "$d/DEBIAN/md5sums"
	find "$d" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
	ver=$(sed -n 's/^Version: //p' "$d/DEBIAN/control")
	arch=$(sed -n 's/^Architecture: //p' "$d/DEBIAN/control")
	dpkg-deb --root-owner-group -Zxz --build "$d" "$OUT/${pkg}_${ver}_$arch.deb" >/dev/null
	say "   ${pkg}_${ver}_$arch.deb"
}

# --- a13-support -------------------------------------------------------------
say "== a13-support $VERSION"
S=$W/a13-support/root
mkdir -p "$S"
cp -a "$I/overlay/." "$S/"
for p in $(awk '/^\// { print $1 }' "$I/owner-only.list" "$I"/features/*.list); do
	case $p in /etc/?*|/usr/?*|/var/?*) rm -rf "${S:?}$p" ;; *) die "not a path of the image: $p" ;; esac
done
cp -a "$I/overlay-release/." "$S/"
# a13-archive-keyring's
rm -f "$S/etc/apt/sources.list.d/a13.sources" "$S/usr/share/keyrings/a13-archive-keyring.asc"
# the image's only, never a package's: as conffiles of a13-support, a purge
# (or a later version without them) would delete them, and the next boot
# would find no root in fstab and no localhost
IMAGE_ONLY=(etc/fstab etc/hostname etc/hosts)
for f in "${IMAGE_ONLY[@]}"; do rm -f "${S:?}/$f"; done
find "$S" -name __pycache__ -prune -exec rm -rf {} +
# as build-rootfs.sh sets them
chmod 700 "$S/etc/skel/.config" "$S/etc/skel/.local" "$S/etc/skel/.local/state" \
	"$S/etc/skel/.local/state/wireplumber"
install -D -m 644 "$ROOT/LICENSE" "$S/usr/share/doc/a13/LICENSE"
install -D -m 644 "$ROOT/NOTICE" "$S/usr/share/doc/a13/NOTICE"
for po in "$I"/locale-release/*/*.po "$I"/locale/*/*.po; do
	lang=$(basename "$(dirname "$po")")
	install -d "$S/usr/share/locale/$lang/LC_MESSAGES"
	msgfmt -c -o "$S/usr/share/locale/$lang/LC_MESSAGES/$(basename "$po" .po).mo" "$po"
done
# the programs of tools/, as build-rootfs.sh builds them for the mainline
# kernel (a13-still, which needs the archive's libjpeg, stays the image's;
# the keyboard's word engine is a13-words-ru's, with its word list)
install -d "$S/usr/bin" "$S/usr/sbin" "$S/usr/lib/ladspa"
for t in fb-test fb-pan touch-paint a13-lpmap a13-mdinit a13-ril a13-speechd a13-mm a13-callaudio; do
	"$CC" -static -O2 -s -w -o "$S/usr/bin/$t" "$ROOT/tools/$t.c"
done
"$CC" -shared -fPIC -O2 -s -o "$S/usr/lib/ladspa/a13-speaker-dsp.so" "$ROOT/tools/a13-speaker-dsp.c" -lm
chmod 644 "$S/usr/lib/ladspa/a13-speaker-dsp.so"
install -m 755 "$ROOT"/tools/{a13-dial,a13-ringtone,a13-sphparam,a13-find-phone,a13-block,a13-sos} "$S/usr/bin/"
# the lock screen's backgrounds, as build-rootfs.sh makes them: our loops
# Mist and Ripples and the still (/usr/share/a13-wallpaper, which
# wallpaper.js and Settings' «Экран блокировки» read; python3-numpy on the
# build machine, the same files every run) and a13-wallpaper-import (the
# person's video or picture, on the phone)
python3 -I "$ROOT/tools/a13-wallpaper-loops" "$S/usr/share/a13-wallpaper" >/dev/null ||
	die "tools/a13-wallpaper-loops (python3-numpy on this PC?)"
chmod 755 "$S/usr/share/a13-wallpaper"
chmod 644 "$S"/usr/share/a13-wallpaper/*.a13f
install -m 755 "$ROOT/tools/a13-wallpaper-import" "$S/usr/bin/"
"$ROOT/tools/gnssd/build.sh" arm64 "$W/gnssd" >/dev/null
install -m 755 "$W/gnssd/arm64/a13-gnssd" "$S/usr/sbin/a13-gnssd"
# no file of another package of ours (a13-feature-*, a13-asr, the keyring)
for deb in "$OUT"/*.deb; do
	[ -f "$deb" ] || continue
	dpkg-deb -c "$deb" | awk '$1 !~ /^d/ { sub(/^\./, "", $6); print $6 }' | while read -r f; do
		[ ! -e "$S$f" ] || [ -d "$S$f" ] || die "a13-support and $(basename "$deb") both carry $f"
	done
done
STATIC=$(cd "$S" && find usr -type f -exec file {} + | sed -n 's/:.*statically linked.*//p' | sort | paste -sd' ')
[ -n "$STATIC" ] || die "a13-support: no statically linked program found (the copyright names them)"
copyright_support "$S"
for f in "${IMAGE_ONLY[@]}"; do [ ! -e "$S/$f" ] || die "a13-support carries /$f"; done
# no file of ours under /usr/local (Debian Policy 9.1.2), no unit or drop-in
# under /etc/systemd: units in /usr/lib/systemd, /etc for the person's
# settings only (docs/maintenance.md, "Conffiles")
[ ! -e "$S/usr/local" ] || die "a13-support carries /usr/local: $(cd "$S" && find usr/local -type f | head -3)"
[ -z "$(cd "$S" && find etc/systemd -type f 2>/dev/null)" ] ||
	die "a13-support carries under /etc/systemd: $(cd "$S" && find etc/systemd -type f | head -3)"
units=$(grep -vE '^(#|$)' "$ROOT/pkg/a13-support/units")
sysu='' useru=''
while read -r kind unit; do
	case $kind in
	system) [ -f "$S/usr/lib/systemd/system/$unit" ] ||
		die "pkg/a13-support/units: no system unit $unit in the package"
		sysu+=" $unit" ;;
	user) [ -f "$S/usr/lib/systemd/user/$unit" ] ||
		die "pkg/a13-support/units: no user unit $unit in the package"
		useru+=" $unit" ;;
	*) die "pkg/a13-support/units: $kind $unit" ;;
	esac
done <<<"$units"
# the conffiles of 0.1.0 that this package now carries under /usr
moved=$(awk '/^\// { print $1, $2 }' "$ROOT/pkg/conffiles-moved.list" | while read -r old new; do
	[ ! -e "$S$new" ] || printf '%s ' "$old"; done)
install -d "$S/DEBIAN"
# Ubuntu's files a13-support replaces: diverted (preinst), put back (postrm)
diverts=$(grep -vE '^(#|$)' "$ROOT/pkg/a13-support/diverts" | tr '\n' ' ')
for f in $diverts; do
	[ -f "$S$f" ] || die "pkg/a13-support/diverts: $f is not in the package"
done
for s in preinst postinst postrm; do
	sed -e "s|@DIVERTS@|${diverts% }|" -e "s|@MOVED@|${moved% }|g" \
		-e "s|@SYSTEM_UNITS@|${sysu# }|" -e "s|@USER_UNITS@|${useru# }|" \
		"$ROOT/pkg/a13-support/$s" > "$S/DEBIAN/$s"
	! grep -n '@[A-Z_]*@' "$S/DEBIAN/$s" || die "pkg/a13-support/$s: a placeholder left"
done
chmod 755 "$S/DEBIAN/postinst" "$S/DEBIAN/preinst" "$S/DEBIAN/postrm"
NOCONF=$diverts pack "$S" a13-support "$ROOT/pkg/a13-support/control" -e "/^Package:/a Version: $VERSION"

# --- a13-kernel --------------------------------------------------------------
K=$PARTS/boot-kernel.gz RD=$PARTS/boot-ramdisk.cpio.gz
if [ ! -f "$K" ] || [ ! -f "$RD" ]; then
	say "-- a13-kernel: left out (no $K and $RD: PART=boot PARTS=out/mainline/parts mainline/make-boot.sh boot/initramfs out/mainline/boot.img)"
	exit 0
fi
say "== a13-kernel"
# the initramfs must start Ubuntu (boot/initramfs), not a bring-up one
zcat "$RD" | cpio -i --to-stdout --quiet init 2>/dev/null > "$W/init"
grep -q 'exec switch_root /newroot /sbin/init' "$W/init" ||
	die "$RD: its init does not start Ubuntu (boot/initramfs)"
# (zcat ends early under grep -m1: no pipefail there)
KBAN=$( (zcat "$K" 2>/dev/null || true) | LC_ALL=C grep -a -o -m1 'Linux version [0-9][^ ]*' || true)
KVER=${KBAN#Linux version }
KVER=${KVER%%-*}
[[ $KVER =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]] || die "no kernel version in $K ($KBAN)"
KV=$KVER+$VERSION
D=$W/a13-kernel/root
L=$D/usr/lib/a13-kernel/$KV
install -D -m 644 "$K" "$L/kernel.gz"
install -D -m 644 "$RD" "$L/ramdisk.cpio.gz"
# the layout of mainline/assemble-boot.sh (install.sh), keep in step
cat > "$L/boot.conf" <<EOF
# the boot image's header, as mainline/assemble-boot.sh makes it
pagesize=2048
base=0x40000000
kernel_offset=0x00080000
ramdisk_offset=0x07c80000
tags_offset=0x0bc80000
dtb_offset=0x0bc80000
os_version=12.0.0
os_patch_level=2026-02
board=SRPVD04A012
cmdline=bootopt=64S3,32N2,64N2
sha256_kernel=$(sha256sum < "$K" | cut -d' ' -f1)
sha256_ramdisk=$(sha256sum < "$RD" | cut -d' ' -f1)
EOF
grep -q -- "--os_patch_level 2026-02 --board SRPVD04A012" "$ROOT/mainline/assemble-boot.sh" &&
	grep -q -- '--cmdline "bootopt=64S3,32N2,64N2"' "$ROOT/mainline/assemble-boot.sh" ||
	die "mainline/assemble-boot.sh changed its header: change boot.conf here too"
install -D -m 755 "$ROOT/pkg/a13-kernel/a13-boot-image" "$D/usr/sbin/a13-boot-image"
install -D -m 644 "$ROOT/pkg/a13-kernel/default" "$D/etc/default/a13-kernel"
install -D -m 644 "$ROOT/pkg/a13-kernel/a13-boot-up.conf" \
	"$D/usr/lib/systemd/system/a13-boot-up.service.d/a13-kernel.conf"
# the assembly on the phone gives what install.sh gives, byte for byte
if [ -f "$STOCK" ]; then
	"$ROOT/mainline/assemble-boot.sh" "$K" "$RD" "$STOCK" "$W/assembled.img"
	unpack_bootimg --boot_img "$STOCK" --out "$W/stock" >/dev/null
	mkdir -p "$W/state/stock"
	cp "$W/stock/dtb" "$W/state/stock/dtb"
	A13_BOOT_LIB=$D/usr/lib/a13-kernel A13_BOOT_STATE=$W/state \
		python3 -I "$D/usr/sbin/a13-boot-image" build "$KV" "$W/phone.img" >/dev/null
	cmp -s "$W/assembled.img" "$W/phone.img" ||
		die "a13-boot-image's image differs from mainline/assemble-boot.sh's: keep the two in step"
	say "   a13-boot-image = assemble-boot.sh with the stock DTB of $STOCK"
else
	say "   (no $STOCK: the assembly not compared with assemble-boot.sh)"
fi
install -d "$D/usr/share/doc/a13-kernel"
sed -e '/^#/d' -e "s|@SOURCE@|$HOMEPAGE|" -e "s|@MAINTAINER@|$MAINTAINER|" \
	"$ROOT/pkg/a13-kernel/copyright" > "$D/usr/share/doc/a13-kernel/copyright"
# what the copyright names is what the initramfs holds
zcat "$RD" | cpio -t --quiet 2>/dev/null | sed -n 's|^bin/||p' | sort | paste -sd' ' > "$W/rd-bin"
[ "$(cat "$W/rd-bin")" = "a13-charger a13-crng a13-reboot busybox" ] ||
	die "$RD: bin/ holds $(cat "$W/rd-bin"); pkg/a13-kernel/copyright names a13-charger a13-crng a13-reboot busybox"
(zcat "$RD" | cpio -i --to-stdout --quiet bin/busybox 2>/dev/null || true) |
	LC_ALL=C grep -a -q 'BusyBox v1.37.0 (Ubuntu 1:1.37.0-7ubuntu1)' ||
	die "$RD: its busybox is not 1:1.37.0-7ubuntu1: change pkg/a13-kernel/copyright and NOTICE"
install -d "$D/DEBIAN"
sed "s/@VERSION@/$KV/g" "$ROOT/pkg/a13-kernel/postinst" > "$D/DEBIAN/postinst"
install -m 755 "$ROOT/pkg/a13-kernel/postrm" "$D/DEBIAN/postrm"
chmod 755 "$D/DEBIAN/postinst"
pack "$D" a13-kernel "$ROOT/pkg/a13-kernel/control" -e "/^Package:/a Version: $KV" -e "s/@KERNEL@/$KVER/"
# the package's a13-boot-image against BOOT and RECOVERY as files
if [ -f "$STOCK" ] && [ -f "$STOCK_RECOVERY" ]; then
	TMPDIR=$W "$ROOT/pkg/a13-kernel/test-boot-image.sh" --deb "$OUT/a13-kernel_${KV}_arm64.deb" \
		"$STOCK" "$STOCK_RECOVERY" > "$W/test.log" 2>&1 ||
		{ grep -E '^(FAIL|==)' "$W/test.log" >&2; die "pkg/a13-kernel/test-boot-image.sh failed"; }
	say "   test-boot-image.sh: $(grep -c '^PASS' "$W/test.log") passed, none failed"
else
	say "   (no $STOCK and $STOCK_RECOVERY: test-boot-image.sh not run)"
fi
