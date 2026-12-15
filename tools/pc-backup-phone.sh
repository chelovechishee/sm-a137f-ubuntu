#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# A copy of the phone's Ubuntu on the PC: the whole root file system (the
# person's files, settings, the Android container's app data, our tools),
# streamed as tar over ssh and compressed on the PC.
#
#   tools/pc-backup-phone.sh [DEST_DIR]
#     DEST_DIR: backup/YYYY-MM-DD-phone by default (refused if it exists)
#     A13_HOST=<the phone's Wi-Fi address> to go over Wi-Fi instead of USB
#
# Left out, as they come back by themselves or are not files: /proc /sys
# /dev /run /tmp, the apt download cache, caches in the home folders, the
# swap file, the Android system images (/etc/waydroid-extra/images: the
# container's own download) and lost+found. Sockets are skipped by tar.
# The read-only binds of a13-waydroid-photos are left out too: they are the
# same files twice (same st_dev, so --one-file-system keeps them):
# ~/Изображения/WhatsApp (WhatsApp's received photos, kept in the Android
# data) and, under ~/.local/share/waydroid/data/media/0, DCIM/Camera,
# Movies/Camera and Pictures/Screenshots (the person's own photos).
#
# Restore one file:   zstd -dc rootfs.tar.zst | tar -x ./home/USER/Документы/x
# Everything is listed in rootfs.list (made from the archive itself).
set -euo pipefail
T=$(cd "$(dirname "$0")/.." && pwd)
# the main checkout keeps out/ and backup/; a worktree reaches them there
[ -x "$T/out/a13ssh" ] || T=$(git -C "$T" worktree list --porcelain | sed -n '1s/^worktree //p')
SSH="$T/out/a13ssh"
DEST=${1:-$T/backup/$(date +%F)-phone}
[ -e "$DEST" ] && { echo "pc-backup-phone: $DEST exists, not overwritten" >&2; exit 1; }

timeout 10 "$SSH" true || { echo "pc-backup-phone: the phone does not answer" >&2; exit 1; }
need=$(timeout 30 "$SSH" "df -B1 --output=used / | tail -1")
free=$(df -B1 --output=avail "$(dirname "$DEST")" | tail -1)
# zstd gets the root to about half; ask for the full size free anyway
[ "$free" -gt "$need" ] || { echo "pc-backup-phone: $((free >> 30)) GiB free here, the phone uses $((need >> 30)) GiB" >&2; exit 1; }

mkdir -p "$DEST"
echo "pc-backup-phone: $(date +%T) copying about $((need >> 30)) GiB to $DEST"
# the tar runs on the phone (no compression there: its CPU is the slow end)
"$SSH" "tar --one-file-system --numeric-owner --xattrs --acls -C / -cf - \
	--exclude=./proc --exclude=./sys --exclude=./dev --exclude=./run --exclude=./tmp \
	--exclude=./var/cache/apt/archives --exclude='./home/*/.cache' --exclude=./root/.cache \
	--exclude=./swapfile --exclude=./swap.img --exclude=./etc/waydroid-extra/images \
	--exclude='./home/*/Изображения/WhatsApp' \
	--exclude='./home/*/Pictures/WhatsApp' \
	--exclude='./home/*/.local/share/waydroid/data/media/0/DCIM/Camera' \
	--exclude='./home/*/.local/share/waydroid/data/media/0/Movies/Camera' \
	--exclude='./home/*/.local/share/waydroid/data/media/0/Pictures/Screenshots' \
	--exclude=./lost+found . 2>/tmp/pc-backup-phone.err; echo \"tar rc=\$?\" >&2; cat /tmp/pc-backup-phone.err >&2" \
	2> "$DEST/rootfs.log" | zstd -T0 -6 -q -o "$DEST/rootfs.tar.zst"
grep -q '^tar rc=[01]$' "$DEST/rootfs.log" || { echo "pc-backup-phone: tar failed, see $DEST/rootfs.log" >&2; exit 1; }

# check the archive end to end and list it
zstd -dc "$DEST/rootfs.tar.zst" | tar -tvf - > "$DEST/rootfs.list"
(cd "$DEST" && sha256sum rootfs.tar.zst > SHA256SUMS)
echo "pc-backup-phone: $(date +%T) done: $(du -h "$DEST/rootfs.tar.zst" | cut -f1), $(wc -l < "$DEST/rootfs.list") entries"
