#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The boot.img of Ubuntu on the Samsung 4.19 kernel: the kernel of
# kernel/configs/ubuntu.fragment + boot/initramfs (Ubuntu from userdata,
# rescue when it cannot start).
#
#   boot/make-ubuntu.sh        # → out/ubuntu/boot.img (kernel/build.sh first if needed)
#
# Flash in Download mode:  heimdall flash --boot out/ubuntu/boot.img
# (vbmeta with verification off must be on the phone: out/dump/vbmeta.img)
set -eu
ROOT=$(realpath "$(dirname "$0")/..")
K=$ROOT/src/kernel/out-ubuntu/arch/arm64/boot/Image.gz
O=$ROOT/out/ubuntu
[ -f "$K" ] || "$ROOT/kernel/build.sh" "$ROOT/kernel/configs/ubuntu.fragment"
mkdir -p "$O"
"$ROOT/boot/make-boot.sh" "$K" "$ROOT/boot/initramfs" "$O/boot.img" "printk.devkmsg=on"
( cd "$O" && sha256sum boot.img > SHA256SUMS )
ls -l "$O"
