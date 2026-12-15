#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The phone's boot image from the two parts a release carries and the
# stock DTB of the phone's own firmware, laid out as mainline/make-boot.sh
# lays it out (header v2, page 2048, Samsung's load addresses). LK reads
# and patches the stock DTB; our kernel never sees it (mainline/README.md,
# "The wrapper"). The release never carries that DTB: install.sh takes it
# from the person's stock boot image and puts the boot image together here.
#
#   mainline/assemble-boot.sh BOOT_KERNEL.gz BOOT_RAMDISK.cpio.gz STOCK OUT.img
#
# BOOT_KERNEL.gz: the wrapper with our kernel and DTB in it (make-boot.sh's
# wrapper.gz, saved as boot-kernel.gz by PARTS=DIR);
# BOOT_RAMDISK.cpio.gz: the initramfs (boot/initramfs, as make-boot.sh packs
# it); STOCK: the stock boot.img (or a dtb file already taken out of one).
#
# tools/make-release.sh checks that this gives, byte for byte, the image
# make-boot.sh made from the same parts: keep the two in step.
set -euo pipefail
KERNEL=${1:?BOOT_KERNEL.gz}
RAMDISK=${2:?BOOT_RAMDISK.cpio.gz}
STOCK=${3:?the stock boot.img or its dtb}
OUT=${4:?OUT.img}
for f in "$KERNEL" "$RAMDISK" "$STOCK"; do
	[ -f "$f" ] || { echo "assemble-boot: no $f" >&2; exit 1; }
done
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT
if [ "$(head -c 8 "$STOCK")" = "ANDROID!" ]; then
	unpack_bootimg --boot_img "$STOCK" --out "$W/stock" >/dev/null
	DTB=$W/stock/dtb
	[ -s "$DTB" ] || { echo "assemble-boot: $STOCK has no DTB" >&2; exit 1; }
else
	DTB=$STOCK
fi
# the stock DTB is Android's dt_table (magic d7b7ab1e) holding the
# MT6768's tree; LK refuses a boot image without it
[ "$(od -An -tx1 -N4 "$DTB" | tr -d ' \n')" = d7b7ab1e ] ||
	{ echo "assemble-boot: $DTB is not Android's dt_table (a stock boot.img of the SM-A137F?)" >&2; exit 1; }
grep -aq 'MT6768' "$DTB" ||
	{ echo "assemble-boot: the stock DTB is not the MT6768's: not an SM-A137F boot image" >&2; exit 1; }
# the same arguments as mainline/make-boot.sh (PART=boot: no recovery DTBO)
mkbootimg \
	--header_version 2 --pagesize 2048 \
	--base 0x40000000 --kernel_offset 0x00080000 --ramdisk_offset 0x07c80000 \
	--tags_offset 0x0bc80000 --dtb_offset 0x0bc80000 \
	--os_version 12.0.0 --os_patch_level 2026-02 --board SRPVD04A012 \
	--kernel "$KERNEL" --ramdisk "$RAMDISK" --dtb "$DTB" \
	--cmdline "bootopt=64S3,32N2,64N2" -o "$OUT"
