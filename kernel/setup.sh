#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The Samsung 4.19 kernel tree and MediaTek's module sources in git, from
# the archives of opensource.samsung.com, with our patches on top.
#
#   kernel/setup.sh DIR_WITH_ZIPS
#
# DIR_WITH_ZIPS holds SM-A137F_14_Opensource.zip (the A137FXXSAEYI1 kernel
# and platform) and SM-A137F_14_Opensource_A137FXXSCEZB1.zip (the files the
# A137FXXSCEZB1 update changed), or the SM-A137F.zip that bundles both.
#
# Result: src/kernel (branch `samsung`: base + update; branch `a13`: our
# patches) and src/modules (connectivity, met_drv, udc).
set -eu
ROOT=$(realpath "$(dirname "$0")/..")
DL=$(realpath "${1:?папка с архивами Samsung}")
SRC=$ROOT/src
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

cd "$TMP"
[ -f "$DL/SM-A137F.zip" ] && unzip -q "$DL/SM-A137F.zip"
for z in "$DL"/SM-A137F_14_Opensource*.zip SM-A137F_14_Opensource*.zip; do
  [ -f "$z" ] && unzip -qo "$z"
done
for f in Kernel.tar.gz Platform.tar.gz A137FXXSCEZB1_kernel.tar.gz; do
  [ -f "$f" ] || { echo "нет $f в архивах"; exit 1; }
done

git_init() {
  git init -q -b samsung
  git config user.name "$(git -C "$ROOT" config user.name)"
  git config user.email "$(git -C "$ROOT" config user.email)"
}

[ -e "$SRC/kernel" ] && { echo "$SRC/kernel уже есть"; exit 1; }
mkdir -p "$SRC/kernel"
tar -xzf Kernel.tar.gz -C "$SRC/kernel"
chmod -R u+w "$SRC/kernel"            # Samsung ships the files read-only
cd "$SRC/kernel"
git_init
git add -A
git commit -q -m "Samsung SM-A137F kernel, A137FXXSAEYI1 (opensource.samsung.com)"
tar -xzf "$TMP/A137FXXSCEZB1_kernel.tar.gz" -C "$TMP"
chmod -R u+w "$TMP/Kernel"
cp -a "$TMP/Kernel/." .
git add -A
git commit -q -m "Samsung SM-A137F kernel, update to A137FXXSCEZB1"
git checkout -q -b a13
git am -q "$ROOT"/kernel/patches/*.patch
echo "src/kernel: $(git log --oneline samsung..a13 | wc -l) наших патчей"

if [ ! -e "$SRC/modules" ]; then
  mkdir -p "$SRC/modules"
  tar -xzf "$TMP/Platform.tar.gz" -C "$SRC/modules" --strip-components=3 vendor/mediatek/kernel_modules
  chmod -R u+w "$SRC/modules"
  cd "$SRC/modules"
  git_init
  git add -A
  git commit -q -m "MediaTek kernel modules from Samsung's SM-A137F Platform.tar.gz (A137FXXSAEYI1)"
  echo "src/modules: $(ls | tr '\n' ' ')"
fi
