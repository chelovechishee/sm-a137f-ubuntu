#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Shared part of pkg/<source>/build-<source>.sh: rebuild one Ubuntu source
# package with our patches, the way pkg/mutter/build-libmutter.sh does it:
# Ubuntu Base 26.04.1 for $ARCH unpacked in a user namespace (subuids), the
# build in a chroot (through qemu-user for arm64, native for amd64), no
# tests (nocheck), no documentation (nodoc).
#
# The calling script sets:
#   SRC         the source package (gnome-calls, chatty, ...)
#   UBUNTU_VER  the Ubuntu version the phone runs (without the epoch)
#   EPOCH       "1:" for nautilus, else empty
#   A13REV      our revision; the result is $UBUNTU_VER+a13.$A13REV
#   SUMS        sha256 of the .dsc and its files (sha256sum format)
#   PATCHES     our patch files next to the calling script
#   KEEP_DEBS   the binary packages that go onto the phone and the twin
#   CHANGES     the changelog entry's bullet lines
#   RULES_SED   optional sed script applied to debian/rules (LC1: libcamera
#               without qcam, so libcamera-tools needs no Qt)
#   BUILD       -B (default: the arch-dependent binaries) or -b (also the
#               arch: all ones, when a kept binary needs one of the same
#               version, as nautilus needs nautilus-data)
#   PROFILES    build profiles (default nocheck,nodoc; vte2.91 adds noudeb)
# Next to the calling script, optional: po-a13/LANG.po, the translations of
# our patches' strings (English msgids), merged into the source's po/LANG.po
# after the patches, ours first.
# Environment:
#   ARCH=arm64|amd64 (default arm64: the phone; amd64: the twin)
#   JOBS=N           parallel jobs (default 3: the PC is short of RAM)
#   KEEP=1           keep the chroot after the build (REUSE=1 takes it up
#                    again on the next run: the build dependencies of the
#                    four packages share most of their packages)
#   SLOT=NAME        a chroot and an apt cache of their own
#                    (out/apps/chroot-$ARCH-NAME, apt-cache-$ARCH-NAME), so
#                    that two or three builds run side by side
#
# Sources: the files Ubuntu published, fetched once with `apt-get source`
# inside the chroot (apt checks them against the Sources index of the
# Release file signed by the Ubuntu archive key) into out/apps/dl/<source>/;
# every later run checks them against $SUMS before use.
set -eu
: "${SRC:?}" "${UBUNTU_VER:?}" "${A13REV:?}" "${PATCHES:?}" "${KEEP_DEBS:?}"
EPOCH=${EPOCH:-}
: "${HERE:?the calling script sets HERE}"
ROOT=$(realpath "$HERE/../..")
# the work: sources, apt cache, chroots and debs
W=$ROOT/out/apps
ARCH=${ARCH:-arm64}
JOBS=${JOBS:-3}
BASE=$ROOT/dl/ubuntu-base-26.04.1-base-$ARCH.tar.gz
VER=$UBUNTU_VER+a13.$A13REV
DL=$W/dl/$SRC
OUT=$W/debs-$ARCH/$SRC
CACHE=$W/apt-cache-$ARCH${SLOT:+-$SLOT}
R=$W/chroot-$ARCH${SLOT:+-$SLOT}
[ -f "$BASE" ] || { echo "no $BASE"; exit 1; }
[ "$ARCH" != arm64 ] || [ -e /proc/sys/fs/binfmt_misc/qemu-aarch64 ] \
  || { echo "no qemu-aarch64 binfmt (qemu-user-binfmt)"; exit 1; }
[ ! -d "$HERE/po-a13" ] || command -v msgcat >/dev/null \
  || { echo "no msgcat (gettext) for $HERE/po-a13"; exit 1; }
mkdir -p "$DL" "$OUT" "$CACHE/partial"
rm -f "$OUT"/*

FETCH=0
if [ -n "${SUMS:-}" ] && (cd "$DL" && echo "$SUMS" | sha256sum -c --quiet 2>/dev/null); then
  :
elif [ -z "$(ls -A "$DL")" ]; then
  FETCH=1
else
  echo "$DL does not match SUMS"; exit 1
fi

T0=$(date +%s)
unshare --map-auto --map-root-user --mount --pid --fork --kill-child \
  env HERE="$HERE" OUT="$OUT" BASE="$BASE" R="$R" VER="$VER" SRC="$SRC" \
  PATCHES="$PATCHES" UBUNTU_VER="$UBUNTU_VER" EPOCH="$EPOCH" DL="$DL" \
  CACHE="$CACHE" FETCH="$FETCH" REUSE="${REUSE:-0}" JOBS="$JOBS" \
  CHANGES="${CHANGES:-}" BUILD="${BUILD:--B}" FETCH_ONLY="${FETCH_ONLY:-0}" \
  RULES_SED="${RULES_SED:-}" PROFILES="${PROFILES:-nocheck,nodoc}" \
  bash -eu -c '
umask 022
step() { echo "== $(date +%H:%M:%S) $*"; }
if [ "$REUSE" = 1 ] && [ -x "$R/usr/bin/dpkg-buildpackage" ]; then
  step "chroot kept from the last run"
  NEW=0
else
  [ ! -d "$R" ] || find "$R" -xdev -mindepth 1 -delete
  mkdir -p "$R"
  step "Ubuntu Base"
  tar -xzpf "$BASE" -C "$R" --numeric-owner
  NEW=1
fi
mount --rbind /dev "$R/dev"
mount -t proc proc "$R/proc"
mount -t tmpfs tmpfs "$R/run"
mount --bind "$CACHE" "$R/var/cache/apt/archives"
mkdir -p "$R/dl"
mount --bind "$DL" "$R/dl"
cp -L /etc/resolv.conf "$R/etc/resolv.conf"
printf "#!/bin/sh\nexit 101\n" > "$R/usr/sbin/policy-rc.d"
chmod 755 "$R/usr/sbin/policy-rc.d"
ch() { chroot "$R" /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin \
  DEBIAN_FRONTEND=noninteractive LC_ALL=C.UTF-8 HOME=/root "$@"; }

if [ "$NEW" = 1 ]; then
  step "apt"
  ch sed -i -e "s/^Components: main restricted$/Components: main restricted universe/" \
    -e "s/^Types: deb$/Types: deb deb-src/" /etc/apt/sources.list.d/ubuntu.sources
  ch apt-get update -q
  ch apt-get -y -q dist-upgrade
  ch apt-get -y -q install --no-install-recommends build-essential dpkg-dev
else
  ch apt-get update -q
fi

if [ "$FETCH" = 1 ]; then
  step "source $SRC=$EPOCH$UBUNTU_VER from the archive"
  ch sh -c "cd /dl && apt-get source -q --download-only $SRC=$EPOCH$UBUNTU_VER"
fi
[ "$FETCH_ONLY" = 0 ] || exit 0

step "source $UBUNTU_VER + a13 patches -> $VER"
rm -rf "$R/build"; mkdir -p "$R/build"
cp "$DL"/* "$R/build/"
ch sh -c "cd /build && dpkg-source --no-check -x ${SRC}_$UBUNTU_VER.dsc src"
S=$R/build/src
mkdir -p "$S/debian/patches/a13"
[ -f "$S/debian/patches/series" ] || touch "$S/debian/patches/series"
for p in $PATCHES; do
  cp "$HERE/$p" "$S/debian/patches/a13/"
  echo "a13/$p" >> "$S/debian/patches/series"
done
{
  printf "%s (%s%s) resolute; urgency=medium\n\n" "$SRC" "$EPOCH" "$VER"
  printf "  * SM-A137F port, d/p/a13/:\n%s\n\n" "$CHANGES"
  printf " -- A13 port <root@localhost>  %s\n\n" "$(TZ=UTC date -R)"
  cat "$S/debian/changelog"
} > "$S/debian/changelog.new"
mv "$S/debian/changelog.new" "$S/debian/changelog"
[ -z "$RULES_SED" ] || sed -i -e "$RULES_SED" "$S/debian/rules"
ch sh -c "cd /build/src && QUILT_PATCHES=debian/patches dpkg-source --before-build ." \
  > "$OUT/patch.log" 2>&1 || { cat "$OUT/patch.log"; exit 1; }
# the translations of our patches: pkg/<source>/po-a13/LANG.po merged into
# po/LANG.po of the source tree, ours first (msgcat --use-first), so our
# wording wins over the upstream wording; the header stays the upstream
# one (gettext tools of the build machine)
if [ -d "$HERE/po-a13" ]; then
  step "po-a13 into po/"
  for po in "$HERE"/po-a13/*.po; do
    t=$S/po/$(basename "$po")
    if [ -f "$t" ]; then
      awk "/^msgid \"\"/{h=1} h&&/^\$/{exit} {print}" "$t" > "$t.head"
      msgcat --use-first -o "$t.a13" "$t.head" "$po" "$t"
      rm "$t.head"
    else
      cp "$po" "$t.a13"
    fi
    msgfmt -c -o /dev/null "$t.a13"
    mv "$t.a13" "$t"
  done
fi

step "build dependencies"
ch apt-get -y -q build-dep --no-install-recommends -P "$PROFILES" /build/src

step "build ($JOBS jobs)"
ch sh -c "cd /build/src && DEB_BUILD_OPTIONS=\"nocheck nodoc parallel=$JOBS\" \
  dpkg-buildpackage $BUILD -us -uc -P$PROFILES" > "$OUT/build.log" 2>&1 \
  || { tail -60 "$OUT/build.log"; exit 1; }
A=$(ch dpkg --print-architecture)
cp "$R"/build/*_"$VER"_$A.*deb "$R"/build/*_"$VER"_$A.buildinfo \
   $(ls "$R"/build/*_"$VER"_all.deb 2>/dev/null) \
   "$R"/build/*_"$VER"_$A.changes "$OUT/"
step "done"
'
T1=$(date +%s)
if [ "${FETCH_ONLY:-0}" = 1 ]; then (cd "$DL" && sha256sum ./*); exit 0; fi
[ "${KEEP:-0}" = 1 ] || unshare --map-auto --map-root-user \
  find "$R" -xdev -mindepth 1 -delete
cd "$OUT"
sha256sum $(ls ./*"_${VER}_$ARCH.deb" ./*"_${VER}_all.deb" 2>/dev/null) > "SHA256SUMS-$VER"
echo "build time: $(( (T1 - T0) / 60 )) min $(( (T1 - T0) % 60 )) s ($ARCH, $JOBS jobs)" | tee build-time.txt
cat "SHA256SUMS-$VER"
echo "for the phone and the twin: $KEEP_DEBS"
# arm64: those also into out/local-debs, which image/build-rootfs.sh
# installs (and etc/apt/preferences.d/a13-local.pref keeps)
if [ "$ARCH" = arm64 ]; then
  mkdir -p "$ROOT/out/local-debs"
  for p in $KEEP_DEBS; do
    rm -f "$ROOT/out/local-debs/${p}_"*.deb
    cp $(ls "./${p}_${VER}_arm64.deb" "./${p}_${VER}_all.deb" 2>/dev/null) "$ROOT/out/local-debs/"
  done
fi
[ "$FETCH" = 0 ] || { echo "fetched sources, sha256 for SUMS:"; (cd "$DL" && sha256sum ./*); }
