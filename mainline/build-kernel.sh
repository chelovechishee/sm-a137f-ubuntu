#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Build the SM-A137F's mainline kernel: Linux 7.3 + mainline/patches, the
# configuration from mainline/configs/a13.fragment and a13.fragment.waydroid.
#
#   mainline/build-kernel.sh            # tree in src/linux-7.3, made on first run
#   KERNEL_SRC=/path mainline/build-kernel.sh
#   O=/path/build mainline/build-kernel.sh   # objects out of the tree
#   WAYDROID=0 mainline/build-kernel.sh      # without Waydroid's options
#   EXTRA_FRAGMENTS=file mainline/build-kernel.sh
#
# Result: arch/arm64/boot/Image and the A13's DTBs in the tree (or in O),
# for mainline/make-boot.sh (KERNEL_SRC=$O when O is set).
set -euo pipefail

M=$(cd "$(dirname "$0")" && pwd)
T=$(dirname "$M")
K=${KERNEL_SRC:-$T/src/linux-7.3}
O=${O:-}
VER=7.3
TARBALL=$T/dl/linux-$VER.tar.xz
# one for each panel the phone is built with (mainline/wrapper/lcd.c)
DTB=mediatek/mt6768-samsung-a13ve.dtb
DTB_CSOT=mediatek/mt6768-samsung-a13ve-csot.dtb
export ARCH=arm64 CROSS_COMPILE=${CROSS_COMPILE:-aarch64-linux-gnu-}
# uname -v shows user@host of the build: keep the builder's machine out of it
export KBUILD_BUILD_USER=${KBUILD_BUILD_USER:-build} KBUILD_BUILD_HOST=${KBUILD_BUILD_HOST:-a13}
# and its build time (uname -v, /proc/version) in UTC, not the zone of the PC
export TZ=UTC

if [ ! -d "$K" ]; then
	mkdir -p "$T/dl" "$(dirname "$K")"
	[ -f "$TARBALL" ] || curl -fL "https://cdn.kernel.org/pub/linux/kernel/v7.x/linux-$VER.tar.xz" -o "$TARBALL"
	tar -xJf "$TARBALL" -C "$(dirname "$K")"
	[ "$(dirname "$K")/linux-$VER" = "$K" ] || mv "$(dirname "$K")/linux-$VER" "$K"
	git -C "$K" init -q
	git -C "$K" add -A
	git -C "$K" -c user.name=build -c user.email=build@localhost commit -qm "Linux $VER"
	git -C "$K" -c user.name=build -c user.email=build@localhost am -q "$M"/patches/0*.patch
elif git -C "$K" rev-parse -q --verify HEAD >/dev/null 2>&1; then
	# a tree made earlier has the patches of then: say so if the last one is missing
	last=$(ls "$M"/patches/0*.patch | tail -1)
	subj=$(awk '/^Subject: /{s = $0; while ((getline l) > 0 && l ~ /^ /) s = s l; print s; exit}' "$last" |
		sed 's/^Subject: \[PATCH[^]]*\] //')
	# (no grep -q: under pipefail git log's SIGPIPE would count as a miss)
	git -C "$K" log --format=%s -n 200 | grep -xF "$subj" >/dev/null ||
		echo "warning: $K lacks $(basename "$last"): git am the newer patches/ first" >&2
fi

CFG=$(mktemp)
trap 'rm -f "$CFG"' EXIT
cat "$M/configs/a13.fragment" > "$CFG"
[ "${WAYDROID:-1}" = 0 ] || cat "$M/configs/a13.fragment.waydroid" >> "$CFG"
[ -z "${EXTRA_FRAGMENTS:-}" ] || cat $EXTRA_FRAGMENTS >> "$CFG"

OUT=${O:-$K}
[ -z "$O" ] || mkdir -p "$O"
make -C "$K" ${O:+O="$O"} -s allnoconfig KCONFIG_ALLCONFIG="$CFG"
# every option of the fragments must have survived
fail=0
while read -r l; do
	case $l in
	*=n) grep -q "^# ${l%=n} is not set" "$OUT/.config" || { echo "not applied: $l"; fail=1; } ;;
	*) grep -qxF "$l" "$OUT/.config" || { echo "not applied: $l"; fail=1; } ;;
	esac
done < <(grep -E '^CONFIG_' "$CFG")
[ $fail = 0 ]
make -C "$K" ${O:+O="$O"} -j"$(nproc)" Image "$DTB" "$DTB_CSOT"
ls -la "$OUT/arch/arm64/boot/Image" "$OUT/arch/arm64/boot/dts/$DTB" \
	"$OUT/arch/arm64/boot/dts/$DTB_CSOT"
