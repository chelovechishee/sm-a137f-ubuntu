#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# libcamera for the phone: Ubuntu's 0.7.0-1ubuntu2 with our patch
# libcamera-a13-mt6768.patch (the front camera on MT6768's CAMSV: the
# simple pipeline, MediaTek's packed RAW10 in the soft ISP, S5K4HAYX
# helper and tuning; see the patch's header).
#
#   pkg/libcamera/build-libcamera.sh             (arm64, the phone)
# Environment and output: see ../a13-deb.sh. Result in
# out/apps/debs-arm64/libcamera/.
set -eu
HERE=$(realpath "$(dirname "$0")")
SRC=libcamera
UBUNTU_VER=0.7.0-1ubuntu2
A13REV=${A13REV:-8}
PATCHES="libcamera-a13-mt6768.patch libcamera-a13-camera2.patch libcamera-a13-photo2.patch
  libcamera-a13-params0.patch"
KEEP_DEBS="libcamera0.7 libcamera-ipa libcamera-tools libcamera-v4l2 gstreamer1.0-libcamera"
BUILD=-B
# qcam off: libcamera-tools then carries cam without the Qt libraries
RULES_SED="s/^QCAM=enabled$/QCAM=disabled/"
SUMS="0ee3195d74ad85b089c62eb7b2904023f8556544b2d9dbcc67aa834ddde5a09e  ./libcamera_0.7.0-1ubuntu2.debian.tar.xz
27a10011fd5efe43564e94bb0328342ec11441963bed37db10a2d524553a02d8  ./libcamera_0.7.0-1ubuntu2.dsc
ebd90a3aa2ca87a39323ffb7a4f5bbf72090b43a2431133759620b63e982db87  ./libcamera_0.7.0.orig.tar.gz"
CHANGES="    - libcamera-a13-mt6768.patch: MT6768 CAMSV in the simple pipeline,
      MediaTek packed RAW10 in the soft ISP, S5K4HAYX sensor helper and
      soft ISP tuning; the video-centric capture node: formats by Bayer
      order without media bus code filtering, the camera's input selected
      by its sensor's name, flips the node can't store dropped; soft ISP:
      black level before the white balance gains, packed lines copied
      before unpacking, cached capture buffers, 2x2 binning for outputs
      up to half the input, sizes that keep the field of view; S5KJN1
      sensor helper and tuning
    - libcamera-a13-camera2.patch: the focus lens in the simple pipeline
      and the soft IPA, focus statistics, a contrast-detect Af algorithm
      (continuous, timed by exposure, three windows, tap to focus through
      the camera socket), Agc and Awb that settle in about half a second,
      full-resolution stills from the raw frames through a socket (for
      a13-still), a frame rate by vertical blanking on request
      (A13_CAMERA_FPS); the camera socket bounded by time (a focus
      request 8 s, a still's wait for a scan 3 s), a photo before a
      waiting tap, requests of clients that left dropped
    - libcamera-a13-photo2.patch: the S5KJN1's focus (PDAF) pixels filled
      in in the binned viewfinder and in the statistics (white balance
      without them); pdaf_clean=1 in the still header
    - libcamera-a13-params0.patch: soft ISP parameters with defaults for
      the first frame, before the IPA's come back (it read uninitialised
      memory: a black level of 1.0 or more aborted on the gamma table's
      bounds about one start in 20); the gamma table index clamped"
. "$HERE/../a13-deb.sh"
