#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Every partition of the eMMC to the PC, from a phone started on the dump
# boot.img (boot/initramfs): each one checked against the SHA-256 the
# phone computes itself. Run it again to resume: verified ones are skipped.
#
#   scripts/dump-partitions.sh [DIR]     # default backup/<date>-raw
#   ALL=1 scripts/dump-partitions.sh     # userdata too (after the unlock it
#                                        # is wiped and encrypted: 50 GB of nothing)
set -u
OUT=${1:-$(dirname "$0")/../backup/$(date +%F)-raw}
P=http://172.16.42.1/cgi-bin/part
mkdir -p "$OUT"
# straight through the phone's USB network: a VPN on the PC may otherwise
# take over port 80 even when the route says the USB interface
IF=$(ip -o route get 172.16.42.1 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p')
CURL=(curl -sf --connect-timeout 5 --speed-limit 100000 --speed-time 30)
[ -n "$IF" ] && CURL+=(--interface "$IF")
OUT=$(realpath "$OUT")
log() { echo "$(date +%T) $*" | tee -a "$OUT/dump.log"; }

for i in $(seq 60); do
  "${CURL[@]}" --max-time 30 "$P?list" > "$OUT/list.txt" && break
  [ "$i" = 1 ] && echo "waiting for the phone at 172.16.42.1 (USB, dump mode)..."
  sleep 2
done
[ -s "$OUT/list.txt" ] || { echo "no answer from the phone at $P"; exit 1; }
log "partitions: $(wc -l < "$OUT/list.txt"), total $(awk '{s+=$3} END {printf "%.1f GiB", s/2^30}' "$OUT/list.txt")"

PIECE=64   # MiB
fetch_pieces() {  # NAME SIZE FILE: append pieces after what FILE already has
  local name=$1 size=$2 f=$3 n=$(( ($2 + PIECE * 1048576 - 1) / (PIECE * 1048576) ))
  local i want have try
  touch "$f"
  i=$(( $(stat -c %s "$f") / (PIECE * 1048576) ))
  truncate -s $(( i * PIECE * 1048576 )) "$f"
  for ((; i < n; i++)); do
    for try in 1 2 3 4 5 6 7 8; do
      "${CURL[@]}" --max-time 120 "$P?$name@$((i * PIECE))+$PIECE" -o "$f.piece" &&
        want=$("${CURL[@]}" --max-time 120 "$P?sha=$name@$((i * PIECE))+$PIECE") &&
        have=$(sha256sum "$f.piece" | cut -d' ' -f1) && [ "$want" = "$have" ] && break
      log "$name: piece $((i + 1))/$n, try $try failed"
      sleep 2
    done
    [ "$want" = "$have" ] || { rm -f "$f.piece"; return 1; }
    cat "$f.piece" >> "$f"
    printf '\r  %s: %d/%d' "$name" $((i + 1)) "$n"
  done
  rm -f "$f.piece"
  echo
}

fail=0
while read -r name dev size; do
  f=$OUT/$name.img
  if [ "$name" = userdata ] && [ "${ALL:-0}" != 1 ]; then
    log "$name: skipped (ALL=1 to dump it)"; continue
  fi
  if [ -e "$f.ok" ]; then continue; fi
  log "$name ($dev, $((size / 1048576)) MiB)"
  if [ "$size" -gt $((256 * 1048576)) ]; then
    # in 64 MiB pieces, each checked and fetched again when the USB stalls
    fetch_pieces "$name" "$size" "$f" < /dev/null || { log "$name: download failed"; fail=1; continue; }
  else
    "${CURL[@]}" "$P?$name" -o "$f" < /dev/null || { log "$name: download failed"; fail=1; continue; }
  fi
  got=$(stat -c %s "$f")
  [ "$got" = "$size" ] || { log "$name: $got bytes instead of $size"; fail=1; continue; }
  for try in 1 2 3; do  # the USB may stall this request too
    want=$("${CURL[@]}" --max-time 900 "$P?sha=$name" < /dev/null) && [ -n "$want" ] && break
  done
  have=$(sha256sum "$f" | cut -d' ' -f1)
  if [ -n "$want" ] && [ "$want" = "$have" ]; then
    echo "$have  $name.img" > "$f.ok"
  else
    log "$name: SHA-256 mismatch (phone $want, PC $have)"; fail=1
  fi
done < "$OUT/list.txt"

cat "$OUT"/*.ok > "$OUT/SHA256SUMS" 2>/dev/null
log "checked $(ls "$OUT"/*.ok 2>/dev/null | wc -l) of $(wc -l < "$OUT/list.txt"); $(du -sh "$OUT" | cut -f1)"
exit $fail
