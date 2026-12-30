#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The SM-A137F's mainline boot image: LK starts mainline/wrapper, which
# starts the kernel of mainline/build-kernel.sh with its own DTB. Laid out
# like Samsung's boot and recovery images (header v2, page 2048, the same
# load addresses); LK still gets the stock DTB and, for the recovery
# partition, the stock recovery DTBO, which it wants and our kernel never
# sees. Both come from the phone's own images, never from this repository.
#
#   mainline/make-boot.sh [INITRAMFS_DIR] [OUT.img]
#     INITRAMFS_DIR: mainline/initramfs-phase0 by default; boot/initramfs
#          boots Ubuntu from userdata as Samsung's kernel does
#     OUT: out/mainline/recovery.img (flash to recovery: Vol Up + Power
#          boots it, a plain restart boots Samsung's kernel from boot)
#
# PART: the partition the image is for, recovery (default) or boot. For
# boot it has no recovery DTBO, as Samsung's boot image (LK takes the
# overlays of the dtbo partition then), and boots at every plain start.
#
# BUSYBOX: a static arm64 busybox (out/busybox). STOCK_BOOT, STOCK_RECOVERY:
# the stock boot and recovery images of the tested firmware
# (firmware/A137FXXSCEZB1/img/, the ones mainline/assemble-boot.sh and
# tools/make-release.sh check against). A worktree without out/ or
# firmware/ of its own takes the main checkout's; a missing one stops the
# build with its name.
#
# The charging screen (tools/a13-charger.c, run by boot/initramfs on LK's
# charger boot) draws text in the image's own font: FONT, Adwaita Sans of
# out/rootfs by default (the main checkout's in a worktree without one;
# never the PC's unless FONT names it), rasterised on the PC by
# tools/a13-charger-font.c (needs freetype2's headers, libfreetype-dev).
# CHARGER=0 builds an image without it.
#
# PARTS=DIR (PART=boot): also boot-kernel.gz and boot-ramdisk.cpio.gz in
# DIR, the parts of a release (mainline/assemble-boot.sh).
#
# LCD: auto (default), the phone's panel read from LK's device tree at
# every start (mainline/wrapper/lcd.c); boe or csot, that panel's DTB
# whatever LK says.
#
# CMDLINE_EXTRA: more kernel parameters, such as
# initcall_blacklist=mtk_drm_init (the screen as LK left it: simpledrm).
#
# DEBUG=1: the development command line (every kernel message on the
# screen and in ramoops, an oops leaves the phone running for a look).
# By default the daily one: quieter, and an oops reboots the phone.
set -euo pipefail
M=$(cd "$(dirname "$0")" && pwd)
T=$(dirname "$M")
PART=${PART:-recovery}
SRC=${1:-$M/initramfs-phase0}
OUT=${2:-$T/out/mainline/$PART.img}
# a worktree has no out/ or firmware/ of its own: the main checkout's
MAIN=$(git -C "$T" worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p')
mine() { # PATH under the checkout: its own, else the main checkout's
	if [ -e "$T/$1" ] || [ -z "$MAIN" ]; then echo "$T/$1"; else echo "$MAIN/$1"; fi
}
FW=firmware/A137FXXSCEZB1/img
K=${KERNEL_SRC:-$(mine src/linux-7.3)}
BUSYBOX=${BUSYBOX:-$(mine out/busybox)}
STOCK_BOOT=${STOCK_BOOT:-$(mine $FW/boot.img)}
STOCK_RECOVERY=${STOCK_RECOVERY:-$(mine $FW/recovery.img)}
CC=${CROSS_COMPILE:-aarch64-linux-gnu-}

# where LK puts things (Samsung's header), where the wrapper puts the rest
WRAPPER_BASE=0x40080000
RAMDISK=0x47c80000
KERNEL_LOAD=0x50000000
DTB_LOAD=0x4fe00000
# LK's DTB (its efuse copy): reserved in our DTB as lk-dtb@4fd00000
LKDTB_LOAD=0x4fd00000
LKDTB_SIZE=0x100000
# Samsung's kernel keeps its console in ramoops here, with these sizes (and
# the default record size): the same layout lets it read ours. The region
# comes back from a warm reset with bits flipped now and then (a header's
# start or size off by one bit: "found existing invalid buffer"), and a
# record with a flipped header is lost: 16 bytes of Reed-Solomon code per
# 128-byte block (and for each header) mend that. The zones keep their
# places and sizes; their data shrinks by the code (the console's to
# 228 KiB). Samsung's kernel, without ECC, still reads the text
RAMOOPS="ramoops.mem_address=0x4d010000 ramoops.mem_size=0xe0000 ramoops.console_size=0x40000 ramoops.pmsg_size=0x10000 ramoops.ecc=16"
# suspend to idle: ATF's PSCI SYSTEM_SUSPEND ("deep") is untried here;
# firmware also from Samsung's vendor partition (CONNSYS), never copied.
# A CPU stuck on a hung bus (hard lockup) panics (nmi_watchdog=panic;
# hardlockup_panic= is no parameter) and the phone restarts, rather than
# hang while the other CPUs keep the hardware watchdog fed. The root is
# checked at every boot (boot/initramfs hands it over read-only): with no
# keyboard to answer e2fsck, it repairs what it finds, as Android's does.
# e2fsck opens the read-only root for writing, which the kernel refuses
# (EBUSY) for a mounted device without BLK_DEV_WRITE_MOUNTED, unset in
# a13.fragment: bdev_allow_write_mounted=1 allows it
BOOTARGS="rdinit=/init clk_ignore_unused pd_ignore_unused fbcon=font:TER16x32 mem_sleep_default=s2idle firmware_class.path=/vendor/firmware nmi_watchdog=panic fsck.repair=yes bdev_allow_write_mounted=1 $RAMOOPS"
if [ "${DEBUG:-0}" = 1 ]; then
	BOOTARGS="console=tty0 loglevel=8 $BOOTARGS"
else
	# daily: the boot splash (Plymouth, started from the root by "splash")
	# instead of text; "quiet" leaves only errors on the console (and in
	# the ramoops console record; a panic's dmesg dump is complete), and
	# the console cursor stays hidden. An oops (a driver gone wrong)
	# panics too, and every panic restarts the phone in 10 s, its trace
	# kept in ramoops. boot/initramfs falls back to the rescue system
	# after two boots in a row that never got up; its message still shows
	BOOTARGS="console=tty0 quiet splash vt.global_cursor_default=0 oops=panic panic=10 $BOOTARGS"
fi
BOOTARGS="$BOOTARGS${CMDLINE_EXTRA:+ $CMDLINE_EXTRA}"
case ${LCD:=auto} in
	auto) LCD_FORCE=() ;;
	boe) LCD_FORCE=(-DLCD_FORCE=0) ;;
	csot) LCD_FORCE=(-DLCD_FORCE=1) ;;
	*) echo "LCD: auto, boe or csot"; exit 1 ;;
esac

IMAGE=$K/arch/arm64/boot/Image
DTB=$K/arch/arm64/boot/dts/mediatek/mt6768-samsung-a13ve.dtb
DTB_CSOT=$K/arch/arm64/boot/dts/mediatek/mt6768-samsung-a13ve-csot.dtb
for v in IMAGE DTB DTB_CSOT BUSYBOX STOCK_BOOT STOCK_RECOVERY; do
	h=$v; case $v in IMAGE|DTB|DTB_CSOT) h=KERNEL_SRC ;; esac
	[ -f "${!v}" ] || { echo "no $v: ${!v} (set $h=...)"; exit 1; }
done
file -L "$BUSYBOX" | grep -q 'ARM aarch64.*statically linked' || { echo "$BUSYBOX is not a static arm64 binary"; exit 1; }
# the kernel's banner (uname -v) is public: its build time in UTC
# (mainline/build-kernel.sh); make-release.sh refuses any other zone
banner=$(strings -a "$IMAGE" | grep -m1 -E '^Linux version [0-9].* #[0-9]+ ' || true)
case $banner in *" UTC "[0-9][0-9][0-9][0-9]*) ;; *) echo "warning: the kernel's build time is not in UTC: rebuild it with mainline/build-kernel.sh" >&2 ;; esac

W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT
mkdir -p "$(dirname "$OUT")"

# the stock images: LK's DTB and the recovery DTBO
unpack_bootimg --boot_img "$STOCK_BOOT" --out "$W/boot" >/dev/null
unpack_bootimg --boot_img "$STOCK_RECOVERY" --out "$W/recovery" >/dev/null

# the initramfs
mkdir -p "$W/rd/bin" "$W/rd/dev" "$W/rd/proc" "$W/rd/sys" "$W/rd/tmp"
cp -a "$SRC/." "$W/rd/"
cp "$BUSYBOX" "$W/rd/bin/busybox"
# the helpers boot/initramfs uses (as boot/make-boot.sh builds them)
for t in a13-reboot a13-crng; do
	"${CC}gcc" -static -nostdlib -Os -s -fno-stack-protector -o "$W/rd/bin/$t" "$T/tools/$t.c"
done
# the charging screen, static, with its glyphs
if [ "${CHARGER:-1}" = 1 ]; then
	FONT=${FONT:-$(mine out/rootfs/usr/share/fonts/truetype/adwaita/AdwaitaSans-Regular.ttf)}
	[ -f "$FONT" ] || { echo "no font for a13-charger: $FONT (FONT=... the image's Adwaita Sans, or CHARGER=0)"; exit 1; }
	echo "a13-charger font: $FONT" >&2
	gcc -O2 -o "$W/a13-charger-font" "$T/tools/a13-charger-font.c" \
		$(pkg-config --cflags --libs freetype2)
	"$W/a13-charger-font" "$FONT" > "$W/a13-charger-glyphs.h"
	"${CC}gcc" -static -O2 -s -Wno-format-truncation -I"$W" -o "$W/rd/bin/a13-charger" \
		"$T/tools/a13-charger.c" -lm
fi
chmod 755 "$W/rd/init"
find "$W/rd/www/cgi-bin" -type f -exec chmod 755 {} + 2>/dev/null || true
(cd "$W/rd" && find . | LC_ALL=C sort | cpio -o -H newc -R 0:0 --quiet | gzip -9n) > "$W/ramdisk.cpio.gz"
RDSIZE=$(stat -c %s "$W/ramdisk.cpio.gz")

# our DTBs: the command line and the ramdisk where LK leaves it. The
# command line names this build (a13.build=: the first 16 hex digits of
# the SHA-256 of the kernel, our DTBs, the ramdisk and the command line):
# boot/initramfs counts failed boots per build, and a13-boot-image tells
# by it which partition's image runs (BOOT, or RECOVERY's last good one)
BUILD_ID=$(cat "$IMAGE" "$DTB" "$DTB_CSOT" "$W/ramdisk.cpio.gz" <(printf '%s' "$BOOTARGS${LCD#auto}") | sha256sum | cut -c1-16)
BOOTARGS="$BOOTARGS a13.build=$BUILD_ID"
cp "$DTB" "$W/a13.dtb"
cp "$DTB_CSOT" "$W/a13-csot.dtb"
for d in "$W/a13.dtb" "$W/a13-csot.dtb"; do
	fdtput -t s "$d" /chosen bootargs "$BOOTARGS"
	fdtput -t x "$d" /chosen linux,initrd-start 0x0 $(printf '%#x' $RAMDISK)
	fdtput -t x "$d" /chosen linux,initrd-end 0x0 $(printf '%#x' $((RAMDISK + RDSIZE)))
done

# the wrapper around the kernel and the DTB; it must keep LK's DTB, whose
# efuse copy the thermal calibration needs (nvmem lk-devinfo)
grep -q LKDTB_LOAD "$M/wrapper/wrapper.S" || { echo "wrapper.S keeps no LK DTB (LKDTB_LOAD)" >&2; exit 1; }
cp "$IMAGE" "$W/Image"
"${CC}gcc" -c -o "$W/wrapper.o" -I"$W" \
	-DKERNEL_LOAD=$KERNEL_LOAD -DDTB_LOAD=$DTB_LOAD \
	-DLKDTB_LOAD=$LKDTB_LOAD -DLKDTB_SIZE=$LKDTB_SIZE \
	-DKERNEL='"Image"' -DDTB='"a13.dtb"' \
	-DDTB_CSOT='"a13-csot.dtb"' "${LCD_FORCE[@]}" \
	"$M/wrapper/wrapper.S"
# it runs with the MMU off: no unaligned access, no FPU
"${CC}gcc" -c -o "$W/lcd.o" -Os -Wall -Werror -ffreestanding -fno-pic \
	-fno-stack-protector -fno-asynchronous-unwind-tables \
	-fno-tree-loop-distribute-patterns -mstrict-align \
	-mgeneral-regs-only -mcmodel=small "$M/wrapper/lcd.c"
"${CC}ld" -T "$M/wrapper/wrapper.lds" --defsym WRAPPER_BASE=$WRAPPER_BASE \
	-o "$W/wrapper.elf" "$W/wrapper.o" "$W/lcd.o"
"${CC}objcopy" -O binary "$W/wrapper.elf" "$W/wrapper.bin"
gzip -9n < "$W/wrapper.bin" > "$W/wrapper.gz"
KSIZE=$(stat -c %s "$W/wrapper.bin")
# the kernel must not reach the DTB or the ramdisk once copied
[ $((KERNEL_LOAD)) -gt $((WRAPPER_BASE + KSIZE)) ] || { echo "the wrapper overlaps KERNEL_LOAD"; exit 1; }

case $PART in
	recovery) DTBO=(--recovery_dtbo "$W/recovery/recovery_dtbo") ;;
	boot) DTBO=() ;;
	*) echo "PART: recovery or boot"; exit 1 ;;
esac
mkbootimg \
	--header_version 2 --pagesize 2048 \
	--base 0x40000000 --kernel_offset 0x00080000 --ramdisk_offset 0x07c80000 \
	--tags_offset 0x0bc80000 --dtb_offset 0x0bc80000 \
	--os_version 12.0.0 --os_patch_level 2026-02 --board SRPVD04A012 \
	--kernel "$W/wrapper.gz" --ramdisk "$W/ramdisk.cpio.gz" --dtb "$W/boot/dtb" \
	"${DTBO[@]}" \
	--cmdline "bootopt=64S3,32N2,64N2" -o "$OUT"
# PARTS=DIR: the two parts of the image that are ours, for a release
# (tools/make-release.sh); install.sh puts them together with the stock
# DTB of the person's own firmware (mainline/assemble-boot.sh)
if [ -n "${PARTS:-}" ]; then
	[ "$PART" = boot ] || { echo "PARTS: only with PART=boot"; exit 1; }
	mkdir -p "$PARTS"
	cp "$W/wrapper.gz" "$PARTS/boot-kernel.gz"
	cp "$W/ramdisk.cpio.gz" "$PARTS/boot-ramdisk.cpio.gz"
fi
echo "$OUT: $(stat -c %s "$OUT") bytes, wrapper $KSIZE, ramdisk $RDSIZE, a13.build=$BUILD_ID"
