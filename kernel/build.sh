#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Build the Samsung 4.19 kernel of src/kernel with the host's clang/LLD.
#
#   kernel/build.sh                          # Samsung's a13ve_defconfig → src/kernel/out
#   kernel/build.sh kernel/configs/X.fragment ...   # plus fragments → src/kernel/out-X
#
# Samsung builds with Android's clang r383902 (11.0.1); the tree builds
# with Ubuntu's clang 21 too, warnings silenced as in Samsung's README.
# Output: <out>/arch/arm64/boot/Image.gz
set -eu
ROOT=$(realpath "$(dirname "$0")/..")
K=$ROOT/src/kernel
[ -d "$K" ] || { echo "нет $K: сначала kernel/setup.sh"; exit 1; }
FRAGS=()
for f in "$@"; do FRAGS+=("$(realpath "$f")"); done
O=$K/out
[ ${#FRAGS[@]} -gt 0 ] && O=$K/out-$(basename "${FRAGS[0]}" .fragment)
export ARCH=arm64 ANDROID_MAJOR_VERSION=r
M=(make -C "$K" O="$O" CC=clang LD=ld.lld
   CLANG_TRIPLE=aarch64-linux-gnu- CROSS_COMPILE=aarch64-linux-gnu-
   KCFLAGS=-w CONFIG_SECTION_MISMATCH_WARN_ONLY=y LOCALVERSION= -j"$(nproc)")
"${M[@]}" a13ve_defconfig
if [ ${#FRAGS[@]} -gt 0 ]; then
  "$K/scripts/kconfig/merge_config.sh" -m -O "$O" "$O/.config" "${FRAGS[@]}"
  "${M[@]}" olddefconfig
  # every option a fragment sets must survive olddefconfig
  for f in "${FRAGS[@]}"; do
    grep -E '^(CONFIG_|# CONFIG_)' "$f" | while read -r l; do
      grep -qxF "$l" "$O/.config" || { echo "не применилось: $l ($f)"; exit 1; }
    done
  done
fi
"${M[@]}"
ls -l "$O/arch/arm64/boot/Image.gz"
