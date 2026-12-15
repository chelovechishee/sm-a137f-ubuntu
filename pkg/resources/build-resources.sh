#!/bin/bash
# «Ресурсы» (Resources, the system monitor) for the phone: Ubuntu's
# resources 1.10.2-0ubuntu3.1 with patches that make it see an Arm SoC (see
# README.md; the SM-T510 tablet port builds the same patches as +t510.N).
# Rust; the crates come vendored in Ubuntu's debian/missing-sources, so the
# build needs no network after the build dependencies.
#
#   pkg/resources/build-resources.sh             (arm64, the phone)
#   ARCH=amd64 pkg/resources/build-resources.sh  (amd64, the twin)
# Environment and output: see ../a13-deb.sh. Result in
# out/apps/debs-<arch>/resources/; resources goes onto the phone.
set -eu
HERE=$(realpath "$(dirname "$0")")
SRC=resources
UBUNTU_VER=1.10.2-0ubuntu3.1
A13REV=${A13REV:-1}
PATCHES="resources-cpu-clusters.patch resources-cpu-soc-thermal.patch
  resources-gpu-render-only.patch resources-gpu-panfrost.patch
  resources-processes-panfrost.patch resources-drives-mmc.patch
  resources-print-hardware.patch"
KEEP_DEBS="resources"
SUMS="c974baa8daf5b7869e9780f471e56b7d49e9c7ffa537187950b24f865bc1eb6f  resources_1.10.2-0ubuntu3.1.debian.tar.xz
77f66037d178add27fd461e3d5babdf6c9e0c0ec5fca69fb1672a14299629c82  resources_1.10.2-0ubuntu3.1.dsc
aeaa9440831d1a2b839b5f005854a11d0becc9f2fc14e997b7f4166bf27b4c41  resources_1.10.2.orig.tar.gz"
CHANGES="    - resources-cpu-clusters.patch: every core type of a hybrid CPU
      (6x Cortex-A55 + 2x Cortex-A75, 8 physical cores, the top clock)
    - resources-cpu-soc-thermal.patch: zones named cpu*-thermal or
      soc-thermal for the CPU temperature
    - resources-gpu-render-only.patch: no display controllers as GPUs
    - resources-gpu-panfrost.patch: Arm Mali GPUs driven by panfrost
    - resources-processes-panfrost.patch: panfrost's fdinfo for the apps'
      and processes' GPU usage and memory
    - resources-drives-mmc.patch: MMC names, SD cards as flash storage
    - resources-print-hardware.patch: --print-hardware"
. "$HERE/../a13-deb.sh"
