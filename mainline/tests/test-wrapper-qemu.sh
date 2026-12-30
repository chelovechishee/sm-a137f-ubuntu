#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The boot wrapper in QEMU, whose "virt" machine has its RAM where the
# phone has it: started as LK starts it (MMU off, a device tree in x0 with
# LK's "lcdtype=" on its command line), does it put the right one of our
# two DTBs, LK's own and the kernel where they belong?
#
#   mainline/tests/test-wrapper-qemu.sh BOOT.img
#
# BOOT.img: made by mainline/make-boot.sh (LCD=auto). The kernel in it is
# the phone's and gets nowhere on this machine; only memory is looked at.
# Needs qemu-system-aarch64, unpack_bootimg, dtc.
set -euo pipefail
IMG=$(realpath "$1")
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT
unpack_bootimg --boot_img "$IMG" --out "$W/img" > /dev/null
zcat "$W/img/kernel" > "$W/wrapper.bin"
M=(-M virt,gic-version=3 -cpu cortex-a55 -m 2048 -display none -serial none)
# QEMU's own tree is padded to 1 MiB, more than the wrapper keeps (LK's is
# far smaller): packed again
qemu-system-aarch64 "${M[@]}" -M dumpdtb="$W/virt.dtb" > /dev/null 2>&1
dtc -q -I dtb -O dtb -o "$W/lk.dtb" "$W/virt.dtb"

try() { # NAME WANT APPEND
	local d=$W/$1
	mkdir "$d"
	{ sleep 6; printf 'pmemsave 0x4fe00000 0x40000 "%s/dtb"\npmemsave 0x4fd00000 0x100000 "%s/lk"\npmemsave 0x50000000 64 "%s/kernel"\n' "$d" "$d" "$d"
	  sleep 1; echo quit; } |
		timeout 60 qemu-system-aarch64 "${M[@]}" -monitor stdio \
			-kernel "$W/wrapper.bin" -dtb "$W/lk.dtb" -append "$3" > "$d/log" 2>&1 || true
	local panel lk magic
	panel=$(dtc -q -I dtb -O dts "$d/dtb" 2>/dev/null | grep -m1 -o 'samsung,a13ve-[a-z]*-[a-z0-9]*' || true)
	lk=$(dtc -q -I dtb -O dts "$d/lk" 2>/dev/null | sed -n 's/.*bootargs = "\(.*\)";/\1/p' || true)
	magic=$(dd if="$d/kernel" bs=1 skip=56 count=3 2>/dev/null || true)
	if [ "$panel" = "$2" ] && [ "$lk" = "$3" ] && [ "$magic" = ARM ]; then
		echo "ok   $1: \"$3\" gives $panel"
		touch "$d/ok"
	else
		echo "FAIL $1: \"$3\" gives \"$panel\", not $2 (LK's command line kept: \"$lk\", kernel: \"$magic\")"
	fi
}
B=samsung,a13ve-boe-hx83112f C=samsung,a13ve-csot-nt36672c
# independent of each other: at once
try csot-hex $C "bootopt=64S3,32N2,64N2 lcdtype=0x4bf240 loop.max_part=7" &
try csot-decimal $C "lcdtype=4977216 a=b" &
try boe $B "bootopt=64S3,32N2,64N2 lcdtype=0x4b6230 loop.max_part=7" &
try none $B "bootopt=64S3,32N2,64N2" &
wait
# every one must have said ok: one that stopped half way is a failure too
n=$(find "$W" -name ok | wc -l)
echo "test-wrapper-qemu: $n of 4 passed"
[ "$n" = 4 ]
