#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# A file backup of the phone over adb, without root and without changing
# anything on the phone. Each tree is its own tar (modes, owners, times,
# links), next to it an `ls -laRZ` listing (with SELinux labels) and the
# list of files the shell could not read (only a raw dump of the partitions
# after the unlock has those).
#
#   scripts/backup-adb.sh [DIR]     # default backup/<date>-adb
set -u
OUT=${1:-$(dirname "$0")/../backup/$(date +%F)-adb}
mkdir -p "$OUT"/fs "$OUT"/lists
OUT=$(realpath "$OUT")
log() { echo "$(date +%T) $*" | tee -a "$OUT/backup.log"; }

adb get-state >/dev/null || { echo "no adb device"; exit 1; }

# name  dir  [entries...]
TREES=(
  "rootfs / audit_filter_table bin bugreports d debug_ramdisk dpolicy_system etc init.container.rc init.environ.rc odm_dlkm oem sdcard second_stage_resources sepolicy_version system vendor_dlkm"
  "system_ext /system_ext ."
  "vendor /vendor ."
  "product /product ."
  "odm /odm ."
  "prism /prism ."
  "optics /optics ."
  "efs /efs ."
  "cache /cache ."
  "omr /omr ."
  "spu /spu ."
  "sdcard /storage/emulated/0 ."
)

for t in "${TREES[@]}"; do
  set -- $t; name=$1; dir=$2; shift 2
  if [ -s "$OUT/fs/$name.tar" ] && [ -e "$OUT/fs/$name.done" ]; then
    log "$name: already there, skipped"; continue
  fi
  log "$name: $dir"
  adb shell "cd $dir && ls -laRZ $* 2>&1" > "$OUT/lists/$name.ls-laRZ.txt"
  adb exec-out "tar -cf - --numeric-owner -C $dir $* 2>/data/local/tmp/bk-$name.err" > "$OUT/fs/$name.tar"
  adb shell "cat /data/local/tmp/bk-$name.err; rm -f /data/local/tmp/bk-$name.err" > "$OUT/lists/$name.errors.txt"
  n=$(tar -tf "$OUT/fs/$name.tar" 2>/dev/null | wc -l)
  e=$(grep -c . "$OUT/lists/$name.errors.txt")
  log "$name: $(du -h "$OUT/fs/$name.tar" | cut -f1), $n entries, $e read errors"
  touch "$OUT/fs/$name.done"
done

log "apps"
adb shell 'pm list packages -f -U --show-versioncode' > "$OUT/lists/packages.txt"
adb shell 'pm list packages -3' | sed 's/^package://' > "$OUT/lists/packages-user.txt"
mkdir -p "$OUT/apk"
while read -r p; do
  [ -n "$p" ] || continue
  mkdir -p "$OUT/apk/$p"
  for f in $(adb shell pm path "$p" </dev/null | sed 's/^package://' | tr -d '\r'); do
    adb pull "$f" "$OUT/apk/$p/" </dev/null >/dev/null || log "apk: failed $f"
  done
done < "$OUT/lists/packages-user.txt"
log "apk: $(ls "$OUT/apk" | wc -l) packages, $(du -sh "$OUT/apk" | cut -f1)"

log "settings and properties"
for ns in system secure global; do adb shell settings list $ns > "$OUT/lists/settings-$ns.txt"; done
adb shell getprop > "$OUT/lists/getprop.txt"
adb shell 'ls -l /dev/block/by-name/' > "$OUT/lists/partitions-by-name.txt"
adb shell 'cat /proc/mounts' > "$OUT/lists/mounts.txt"
adb shell dumpsys package > "$OUT/lists/dumpsys-package.txt"

log "contacts, call log, SMS (what the shell gives)"
q() { adb shell content query --uri "$1" > "$OUT/lists/$2.txt" 2>&1; log "$2: $(grep -c '^Row:' "$OUT/lists/$2.txt") rows"; }
q content://com.android.contacts/data contacts-data
q content://call_log/calls calllog
q content://sms sms
q content://mms mms

log "bugreport (dmesg, logs, hardware state)"
adb bugreport "$OUT/bugreport.zip" >> "$OUT/backup.log" 2>&1

( cd "$OUT" && find fs apk -type f ! -name '*.done' -exec sha256sum {} + > SHA256SUMS )
log "done: $OUT ($(du -sh "$OUT" | cut -f1))"
