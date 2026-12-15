#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Pack a kernel and an initramfs into a boot.img the SM-A137F's LK starts,
# laid out like Samsung's own (header v2, page 2048, the same load addresses
# and the stock DTB in Android's dt_table form).
#
#   boot/make-boot.sh IMAGE.gz INITRAMFS_DIR OUT.img [EXTRA CMDLINE]
#   boot/make-boot.sh --ramdisk RAMDISK.cpio.gz IMAGE.gz OUT.img      # a ready ramdisk
#
# BUSYBOX: a static arm64 busybox for the initramfs (default out/busybox).
# DTB: the dt_table blob (default: the one of the stock boot.img).
set -eu
ROOT=$(realpath "$(dirname "$0")/..")
FW=$ROOT/firmware/A137FXXSCEZB1/img
DTB=${DTB:-$FW/boot/dtb}
BUSYBOX=${BUSYBOX:-$ROOT/out/busybox}
# LK needs bootopt (a 64-bit kernel); the rest of its command line it adds
# itself (lcdtype, serials, the DTB's bootargs).
CMDLINE="bootopt=64S3,32N2,64N2 loop.max_part=7"

if [ "${1:-}" = --ramdisk ]; then
  RD=$(realpath "$2"); KERNEL=$3; OUT=$4
else
  KERNEL=$1; SRC=$(realpath "$2"); OUT=$3
  [ -n "${4:-}" ] && CMDLINE="$CMDLINE $4"
  [ -x "$BUSYBOX" ] || { echo "no static arm64 busybox: $BUSYBOX"; exit 1; }
  file -L "$BUSYBOX" | grep -q 'ARM aarch64.*statically linked' || { echo "$BUSYBOX is not a static arm64 binary"; exit 1; }
  I=$(mktemp -d)
  trap 'rm -rf "$I"' EXIT
  mkdir -p "$I/bin" "$I/dev" "$I/proc" "$I/sys" "$I/tmp"
  cp -a "$SRC/." "$I/"
  cp "$BUSYBOX" "$I/bin/busybox"
  # a13-reboot download|recovery: restart into Samsung's boot modes
  # a13-crng: wait for the kernel's random generator, log when it is ready
  for t in a13-reboot a13-crng; do
    ${CROSS_COMPILE:-aarch64-linux-gnu-}gcc -static -nostdlib -Os -s -fno-stack-protector \
      -o "$I/bin/$t" "$ROOT/tools/$t.c"
  done
  chmod 755 "$I/init"
  find "$I/www/cgi-bin" -type f -exec chmod 755 {} + 2>/dev/null || true
  RD=$I/ramdisk.cpio.gz
  (cd "$I" && find . ! -name ramdisk.cpio.gz | LC_ALL=C sort | cpio -o -H newc -R 0:0 --quiet | gzip -9n) > "$RD"
fi
[ -f "$DTB" ] || { echo "no DTB: $DTB (unpack the stock boot.img or set DTB=)"; exit 1; }

mkbootimg \
  --header_version 2 --pagesize 2048 \
  --base 0x40000000 --kernel_offset 0x00080000 --ramdisk_offset 0x07c80000 \
  --tags_offset 0x0bc80000 --dtb_offset 0x0bc80000 \
  --os_version 12.0.0 --os_patch_level 2026-02 --board SRPVD04A012 \
  --kernel "$KERNEL" --ramdisk "$RD" --dtb "$DTB" \
  --cmdline "$CMDLINE" -o "$OUT"
echo "$OUT: $(stat -c %s "$OUT") bytes, ramdisk $(stat -c %s "$RD"), cmdline: $CMDLINE"
