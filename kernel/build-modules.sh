#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# MediaTek's connectivity modules from src/modules (Samsung's Platform.tar.gz)
# against a kernel built by kernel/build.sh:
#   wmt_drv          CONNSYS: the chip's power, firmware download, STP
#   wmt_chrdev_wifi  /dev/wmtWifi: Wi-Fi on/off, the NVRAM calibration
#   wlan_drv_gen4m   the Wi-Fi driver (CONNAC, the MT6768's on-chip Wi-Fi)
#
#   kernel/build-modules.sh [KERNEL_OUT]     (default src/kernel/out-ubuntu)
#
# Output: out/modules/<kernel release>/extra/*.ko, for image/build-rootfs.sh.
set -eu
ROOT=$(realpath "$(dirname "$0")/..")
K=$ROOT/src/kernel
O=$(realpath "${1:-$K/out-ubuntu}")
C=$ROOT/src/modules/connectivity
[ -f "$O/Module.symvers" ] || { echo "нет $O/Module.symvers: сначала kernel/build.sh kernel/configs/ubuntu.fragment"; exit 1; }
[ -d "$C" ] || { echo "нет $C: сначала kernel/setup.sh"; exit 1; }
REL=$(cat "$O/include/config/kernel.release")

# the Wi-Fi makefiles find the other modules through Android's tree layout
TOP=$ROOT/src/top
mkdir -p "$TOP/vendor/mediatek"
ln -sfn ../../../modules "$TOP/vendor/mediatek/kernel_modules"

export ARCH=arm64 ANDROID_MAJOR_VERSION=r
M=(make -C "$K" O="$O" CC=clang LD=ld.lld
   CLANG_TRIPLE=aarch64-linux-gnu- CROSS_COMPILE=aarch64-linux-gnu-
   KCFLAGS=-w TOP="$TOP" LOCALVERSION= -j"$(nproc)")
"${M[@]}" M="$C/common" modules
"${M[@]}" M="$C/wlan/adaptor" KBUILD_EXTRA_SYMBOLS="$C/common/Module.symvers" \
  MODULE_NAME=wmt_chrdev_wifi modules
"${M[@]}" M="$C/wlan/core/gen4m" \
  KBUILD_EXTRA_SYMBOLS="$C/common/Module.symvers $C/wlan/adaptor/Module.symvers" \
  MODULE_NAME=wlan_drv_gen4m MTK_COMBO_CHIP=CONNAC WLAN_CHIP_ID=6768 \
  CONFIG_MTK_COMBO_WIFI_HIF=axi MTK_ANDROID_WMT=y MTK_ANDROID_EMI=y \
  MTK_WLAN_SERVICE=yes PROJECT_NAME=a13ve modules

D=$ROOT/out/modules/$REL/extra
rm -rf "$ROOT/out/modules"
mkdir -p "$D"
for m in common/wmt_drv.ko wlan/adaptor/wmt_chrdev_wifi.ko wlan/core/gen4m/wlan_drv_gen4m.ko; do
  aarch64-linux-gnu-strip --strip-debug -o "$D/${m##*/}" "$C/$m"
done
ls -l "$D"
