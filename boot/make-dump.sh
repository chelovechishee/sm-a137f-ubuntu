#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The images of the raw-partition dump, ready to flash on an unlocked phone:
#
#   out/dump/boot.img      the Samsung kernel (kernel/configs/dump.fragment)
#                          + boot/initramfs
#   out/dump/vbmeta.img    the stock vbmeta with verification off
#   out/dump/AP-dump.tar   both, for Odin's AP slot
#
#   boot/make-dump.sh            # kernel/build.sh first if it is not built
#
# Flash in Download mode:  heimdall flash --boot out/dump/boot.img --vbmeta out/dump/vbmeta.img
# then on the PC:          scripts/dump-partitions.sh
set -eu
ROOT=$(realpath "$(dirname "$0")/..")
K=$ROOT/src/kernel/out-dump/arch/arm64/boot/Image.gz
O=$ROOT/out/dump
STOCK_VBMETA=$ROOT/firmware/A137FXXSCEZB1/img/vbmeta.img
[ -f "$K" ] || "$ROOT/kernel/build.sh" "$ROOT/kernel/configs/dump.fragment"
[ -f "$STOCK_VBMETA" ] || { echo "no $STOCK_VBMETA: unpack the stock firmware"; exit 1; }
mkdir -p "$O"
"$ROOT/boot/make-boot.sh" "$K" "$ROOT/boot/initramfs" "$O/boot.img" "a13.mode=dump"
python3 -I "$ROOT/boot/vbmeta-disable.py" "$STOCK_VBMETA" "$O/vbmeta.img"
tar -C "$O" -cf "$O/AP-dump.tar" --format=ustar boot.img vbmeta.img
( cd "$O" && sha256sum boot.img vbmeta.img AP-dump.tar > SHA256SUMS )
ls -l "$O"
