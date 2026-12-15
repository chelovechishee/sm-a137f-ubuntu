#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# An Ubuntu Base 26.04.1 chroot without root on the PC, the way
# pkg/a13-deb.sh builds our apps: unpacked and entered in a user namespace
# (subuids, unshare --map-auto), arm64 programs run by qemu-user (binfmt).
# For the repository's own tests (test.sh) and the size measurement
# (a13-repo sizes).
#
#   tools/a13-repo/chroot.sh DIR [ARCH] -- COMMAND...   run COMMAND in DIR
#   tools/a13-repo/chroot.sh DIR [ARCH] --delete        remove the chroot
#
# DIR is made from dl/ubuntu-base-26.04.1-base-ARCH.tar.gz (ARCH arm64 by
# default) when it does not exist, with universe on. Inside: /dev, /proc,
# a tmpfs /run, apt's cache bound from DIR.cache (kept between chroots),
# BIND="host:inside ..." bound too (read-only), no service starts
# (policy-rc.d). The PC's resolv.conf is copied in for apt.
set -euo pipefail
ROOT=$(realpath "$(dirname "$0")/../..")
R=${1:?the chroot directory}
shift
ARCH=arm64
case ${1:-} in arm64|amd64) ARCH=$1; shift ;; esac
BASE=${BASE:-$ROOT/dl/ubuntu-base-26.04.1-base-$ARCH.tar.gz}
# a worktree has no dl/ of its own: the main checkout's
[ -f "$BASE" ] || BASE=$(git -C "$ROOT" worktree list --porcelain | sed -n '1s/^worktree //p')/dl/$(basename "$BASE")
R=$(realpath -m "$R")
if [ "${1:-}" = --delete ]; then
	[ ! -d "$R" ] || unshare --map-auto --map-root-user rm -rf "$R"
	exit 0
fi
[ "${1:-}" = -- ] || { echo "chroot.sh DIR [ARCH] -- COMMAND... | --delete"; exit 1; }
shift
[ -f "$BASE" ] || { echo "no $BASE"; exit 1; }
[ "$ARCH" != arm64 ] || [ "$(uname -m)" = aarch64 ] || [ -e /proc/sys/fs/binfmt_misc/qemu-aarch64 ] ||
	{ echo "no qemu-aarch64 binfmt (qemu-user-binfmt)"; exit 1; }
mkdir -p "$R.cache/partial"
exec unshare --map-auto --map-root-user --mount --pid --fork --kill-child \
	env R="$R" BASE="$BASE" CACHE="$R.cache" BIND="${BIND:-}" bash -euc '
umask 022
if [ ! -x "$R/usr/bin/apt-get" ]; then
	mkdir -p "$R"
	tar -xzpf "$BASE" -C "$R" --numeric-owner
	sed -i "s/^Components: main restricted$/Components: main restricted universe/" \
		"$R/etc/apt/sources.list.d/ubuntu.sources"
	printf "#!/bin/sh\nexit 101\n" > "$R/usr/sbin/policy-rc.d"
	chmod 755 "$R/usr/sbin/policy-rc.d"
	# no man pages, docs or foreign translations: a test chroot
	printf "%s\n" "path-exclude=/usr/share/doc/*" "path-exclude=/usr/share/man/*" \
		> "$R/etc/dpkg/dpkg.cfg.d/a13-test-excludes"
fi
mount --rbind /dev "$R/dev"
mount -t proc proc "$R/proc"
mount -t tmpfs tmpfs "$R/run"
mount --bind "$CACHE" "$R/var/cache/apt/archives"
for b in $BIND; do
	mkdir -p "$R/${b#*:}"
	mount --bind "${b%%:*}" "$R/${b#*:}"
	mount -o remount,bind,ro "$R/${b#*:}"
done
rm -f "$R/etc/resolv.conf"
cp -L /etc/resolv.conf "$R/etc/resolv.conf"
exec chroot "$R" /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin \
	DEBIAN_FRONTEND=noninteractive LC_ALL=C.UTF-8 HOME=/root "$@"
' bash "$@"
