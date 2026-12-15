#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# A patched libmutter for the phone: Ubuntu's mutter 50.1-0ubuntu2.6 with
#  1. upstream's fix for the touch grab crash (LP: #2169630, mutter work
#     item 4871, upstream commit 13ed6caed458; wave 3, +a13.1),
#  2. our fix for popups that fit nowhere (Chrome's submenus on a narrow
#     portrait screen got a garbage position and were dismissed; wave 3c,
#     +a13.2, see the patch),
#  3. our fix for an arrow left on a touch-only screen (the cursor renderer
#     showed the pointer's cursor while the pointer was hidden; tablet port
#     round 2, +a13.4, see the patch),
# built for arm64 on the PC without
# root, the way image/build-rootfs.sh builds the image: Ubuntu Base arm64
# unpacked in a user namespace (subuids), the build in a chroot through
# qemu-user (binfmt), no tests (nocheck), no documentation (nodoc).
#
#   pkg/mutter/build-libmutter.sh            (arm64, the phone)
#   ARCH=amd64 pkg/mutter/build-libmutter.sh (the PC: test the same source
#     under the host's gnome-shell 50.1 with LD_LIBRARY_PATH; native, no
#     qemu, ~6 minutes)
#
# Result in out/mutter/debs-<arch>/; for arm64 the two debs below are also
# copied to out/local-debs/, where image/build-rootfs.sh installs them from:
#   libmutter-18-0_50.1-0ubuntu2.6+a13.4_arm64.deb    (the fixes)
#   gir1.2-mutter-18_50.1-0ubuntu2.6+a13.4_arm64.deb  (Depends: libmutter-18-0 (= same))
#   the other binaries of the source and the -dbgsym .ddebs (for gdb)
# Only the first two go onto the phone: gir1.2-mutter-18 must match
# libmutter-18-0 exactly, mutter-common and mutter-common-bin only need
# >= 50~beta / >= 49.0 and stay Ubuntu's.
#
# Cost (measured 2026-11-27, PC with 16 threads, qemu-user): 30 minutes
# (2 for Ubuntu Base and apt, 4 for the build dependencies, 24 for the
# build), 280 MB of downloads (kept in out/mutter/apt-cache for the next run),
# 2.2 GB of disk for the chroot while it runs (deleted at the end; KEEP=1
# keeps it), 16 MB of debs and ddebs.
#
# The sources are the files Ubuntu published (out/mutter/dl, fetched from
# the archive pool when missing); their sha256 below were checked against
# resolute-updates' Sources index, signed by the Ubuntu archive key
# (2.6 on 2026-12-11; our patches apply on it unchanged, the touch one
# with an offset of -3 lines as on 2.5).
#
# Bump A13REV for each new build (also on a new Ubuntu version: the +a13.N
# numbers keep counting, 2.5+a13.2 -> 2.6+a13.3). When Ubuntu
# moves to a newer mutter, set UBUNTU_VER and the three sums, and check
# whether its changelog already closes LP: #2169630: then this package and
# the touch patch is no longer needed; the popup patch stays until
# upstream handles popups that fit nowhere.
set -eu
HERE=$(realpath "$(dirname "$0")")
ROOT=$(realpath "$HERE/../..")
ARCH=${ARCH:-arm64}
# ubuntu-base-26.04.1-base-{arm64,amd64}.tar.gz from
# cdimage.ubuntu.com/ubuntu-base/releases/26.04/release (SHA256SUMS signed
# by the Ubuntu CD image key; amd64 a496a960...8bf85a, checked 2026-11-27)
BASE=$ROOT/dl/ubuntu-base-26.04.1-base-$ARCH.tar.gz
UBUNTU_VER=50.1-0ubuntu2.6
A13REV=${A13REV:-4}
VER=$UBUNTU_VER+a13.$A13REV
PATCHES="wayland-touch-Do-not-crash-on-empty-focus-surface.patch
constraints-Keep-popups-that-fit-nowhere-on-the-work-area.patch
cursor-renderer-Show-nothing-for-a-hidden-pointer.patch"
SHARED=$ROOT/out/mutter
OUT=$SHARED/debs-$ARCH
POOL=http://archive.ubuntu.com/ubuntu/pool/main/m/mutter
SUMS="9344502ce473f788795f26b45f8b8ff53c0a36b867470d705a11a3ee0911021e  mutter_50.1.orig.tar.xz
12e9a0e691777d84ed13d6c228afb293bf70eef3c658add12f2c4e18a5493d4b  mutter_$UBUNTU_VER.debian.tar.xz
f8fb3759c5f1739b5df6e90013f7873dc22639060868cb3a6517e78870cb574c  mutter_$UBUNTU_VER.dsc"
R=$SHARED/chroot-$ARCH
[ -f "$BASE" ] || { echo "no $BASE (see image/build-rootfs.sh)"; exit 1; }
[ "$ARCH" != arm64 ] || [ -e /proc/sys/fs/binfmt_misc/qemu-aarch64 ] || { echo "no qemu-aarch64 binfmt (qemu-user-binfmt)"; exit 1; }

mkdir -p "$SHARED/dl" "$OUT" "$SHARED/apt-cache/partial"
cd "$SHARED/dl"
for f in $(echo "$SUMS" | awk '{print $2}'); do
  [ -f "$f" ] || curl -fsS -o "$f" "$POOL/$f"
done
echo "$SUMS" | sha256sum -c --quiet

unshare --map-auto --map-root-user --mount --pid --fork --kill-child \
  env HERE="$HERE" SHARED="$SHARED" OUT="$OUT" BASE="$BASE" R="$R" VER="$VER" \
  PATCHES="$PATCHES" \
  UBUNTU_VER="$UBUNTU_VER" KEEP="${KEEP:-0}" JOBS="$(nproc)" \
  bash -eu -c '
umask 022
step() { echo "== $(date +%H:%M:%S) $*"; }
[ ! -d "$R" ] || find "$R" -xdev -mindepth 1 -delete
mkdir -p "$R"
step "Ubuntu Base arm64"
tar -xzpf "$BASE" -C "$R" --numeric-owner
mount --rbind /dev "$R/dev"
mount -t proc proc "$R/proc"
mount -t tmpfs tmpfs "$R/tmp"
mount -t tmpfs tmpfs "$R/run"
mount --bind "$SHARED/apt-cache" "$R/var/cache/apt/archives"
cp -L /etc/resolv.conf "$R/etc/resolv.conf"
printf "#!/bin/sh\nexit 101\n" > "$R/usr/sbin/policy-rc.d"
chmod 755 "$R/usr/sbin/policy-rc.d"
ch() { chroot "$R" /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin \
  DEBIAN_FRONTEND=noninteractive LC_ALL=C.UTF-8 HOME=/root "$@"; }

step "apt"
ch sed -i "s/^Components: main restricted$/Components: main restricted universe/" /etc/apt/sources.list.d/ubuntu.sources
ch apt-get update -q
ch apt-get -y -q dist-upgrade
ch apt-get -y -q install --no-install-recommends build-essential dpkg-dev

step "source $UBUNTU_VER + a13 patches -> $VER"
mkdir -p "$R/build"
cp "$SHARED"/dl/mutter_* "$R/build/"
ch sh -c "cd /build && dpkg-source --no-check -x mutter_$UBUNTU_VER.dsc src"
S=$R/build/src
mkdir -p "$S/debian/patches/a13"
for p in $PATCHES; do
  cp "$HERE/$p" "$S/debian/patches/a13/"
  echo "a13/$p" >> "$S/debian/patches/series"
done
{
  printf "mutter (%s) resolute; urgency=medium\n\n" "$VER"
  printf "  * SM-A137F port, d/p/a13/:\n"
  printf "    - wayland-touch-Do-not-crash-on-empty-focus-surface.patch\n"
  printf "      (upstream 13ed6caed458): no NULL dereference in\n"
  printf "      touch_can_grab_surface() after a touch cancel (LP: #2169630)\n"
  printf "    - constraints-Keep-popups-that-fit-nowhere-on-the-work-area.patch:\n"
  printf "      a popup with no room on either side (Chrome submenus on a\n"
  printf "      narrow screen) is slid onto the work area instead of getting\n"
  printf "      a garbage position and being dismissed\n"
  printf "    - cursor-renderer-Show-nothing-for-a-hidden-pointer.patch:\n"
  printf "      the pointer renderer shows nothing while the cursor tracker\n"
  printf "      hides the pointer, whichever path updates it (an arrow stayed\n"
  printf "      on a touch-only screen)\n\n"
  printf " -- A13 port <root@localhost>  %s\n\n" "$(TZ=UTC date -R)"
  cat "$S/debian/changelog"
} > "$S/debian/changelog.new"
mv "$S/debian/changelog.new" "$S/debian/changelog"

step "build dependencies"
ch apt-get -y -q build-dep --no-install-recommends -P nocheck /build/src

step "build (qemu-user, $JOBS jobs)"
ch sh -c "cd /build/src && DEB_BUILD_OPTIONS=\"nocheck nodoc parallel=$JOBS\" \
  dpkg-buildpackage -B -us -uc -Pnocheck" > "$OUT/build.log" 2>&1 \
  || { tail -40 "$OUT/build.log"; exit 1; }
A=$(ch dpkg --print-architecture)
cp "$R"/build/*_"$VER"_$A.*deb "$R"/build/mutter_"$VER"_$A.buildinfo \
   "$R"/build/mutter_"$VER"_$A.changes "$OUT/"
step "done"
'
# the chroot is owned by subuids: delete it in a namespace of its own,
# without the mounts above (they went away with that namespace)
[ "${KEEP:-0}" = 1 ] || unshare --map-auto --map-root-user \
  find "$R" -xdev -mindepth 1 -delete
cd "$OUT" && sha256sum ./*"_${VER}_$ARCH.deb" > "SHA256SUMS-$VER"
cat "SHA256SUMS-$VER"
if [ "$ARCH" = arm64 ]; then
  mkdir -p "$ROOT/out/local-debs"
  rm -f "$ROOT"/out/local-debs/libmutter-18-0_*.deb "$ROOT"/out/local-debs/gir1.2-mutter-18_*.deb
  cp "libmutter-18-0_${VER}_arm64.deb" "gir1.2-mutter-18_${VER}_arm64.deb" "$ROOT/out/local-debs/"
fi
