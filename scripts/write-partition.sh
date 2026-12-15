#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# An image onto a partition of a phone in rescue (boot/initramfs), over the
# USB network in 64 MiB pieces; each is written, read back from the eMMC on
# the phone and its SHA-256 compared with the piece; a piece that fails or
# stalls (MediaTek's musb) is sent again. Only userdata and boot.
#
#   scripts/write-partition.sh out/rootfs.img userdata
#   START=N scripts/write-partition.sh IMG PART     # resume from piece N
set -u
IMG=${1:?image}; PART=${2:?partition}
P=http://172.16.42.1/cgi-bin/part
PIECE=64
IF=$(ip -o route get 172.16.42.1 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p')
CURL=(curl -sf --connect-timeout 5 --speed-limit 100000 --speed-time 30)
[ -n "$IF" ] && CURL+=(--interface "$IF")
size=$(stat -c %s "$IMG")
psize=$("${CURL[@]}" --max-time 30 "$P?list" | awk -v p="$PART" '$1 == p {print $3}')
[ -n "$psize" ] || { echo "no answer from the phone, or no partition $PART"; exit 1; }
[ "$size" -le "$psize" ] || { echo "$IMG ($size) is larger than $PART ($psize)"; exit 1; }
n=$(( (size + PIECE * 1048576 - 1) / (PIECE * 1048576) ))
TMP=$(mktemp)
trap 'rm -f "$TMP"' EXIT
echo "$IMG → $PART: $((size / 1048576)) MiB, $n pieces"
for ((i = ${START:-0}; i < n; i++)); do
  dd if="$IMG" of="$TMP" bs=1048576 skip=$((i * PIECE)) count=$PIECE status=none
  want=$(sha256sum "$TMP" | cut -d' ' -f1)
  for try in 1 2 3 4 5 6 7 8; do
    got=$("${CURL[@]}" --max-time 180 -H 'Content-Type: application/octet-stream' \
      --data-binary @"$TMP" "$P?write=$PART@$((i * PIECE))") && [ "$got" = "$want" ] && break
    echo; echo "piece $((i + 1))/$n, try $try: ${got:-no answer}"
    sleep 2
  done
  [ "$got" = "$want" ] || { echo "piece $((i + 1)) not written; to resume: START=$i $0 $*"; exit 1; }
  printf '\r%d/%d' $((i + 1)) "$n"
done
echo; echo "written and checked: $IMG → $PART"
