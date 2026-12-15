#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# «Параметры» for the phone: Ubuntu's gnome-control-center 1:50.3-0ubuntu0.3
# with our patch (see README.md): the panels «Лицо и разблокировка» (face
# unlock) and «Батарея» (the battery use by app), in C like Settings' own.
#
#   pkg/gnome-control-center/build-gnome-control-center.sh             (arm64)
#   ARCH=amd64 pkg/gnome-control-center/build-gnome-control-center.sh  (amd64, the twin)
# Environment and output: see ../a13-deb.sh. Result in
# out/apps/debs-<arch>/gnome-control-center/; gnome-control-center and
# gnome-control-center-data go onto the phone (the same version: the
# package depends on its data at = version).
set -eu
HERE=$(realpath "$(dirname "$0")")
SRC=gnome-control-center
EPOCH=1:
UBUNTU_VER=50.3-0ubuntu0.3
A13REV=${A13REV:-9}
PATCHES="cc-a13-panels.patch"
KEEP_DEBS="gnome-control-center gnome-control-center-data"
BUILD=-b
SUMS="50b63fdfb8c51056fc9230120d0f6c6af66190271ec918806d05c7cd633f9bcd  gnome-control-center_50.3-0ubuntu0.3.debian.tar.xz
28a04dcfb4cb8762749e24a2c59c66ea4ae588f3cec5c8cbc98641a2274610bf  gnome-control-center_50.3-0ubuntu0.3.dsc
06eebb0fd3056c4d8d78bbd3754c96108f381d70b760da423c5024946944287c  gnome-control-center_50.3.orig.tar.xz"
CHANGES="    - cc-a13-panels.patch: the phone's own pages. a13-face (Face and
      unlock; installs face unlock when it is missing), a13-battery, and
      new: a13-assistant (on the phone or an online service, the model,
      the facts), a13-extras (the optional features of our apt repo, via
      PackageKit, and the models they download), Appearance > Lock screen (none, a picture, a moving
      loop or the person's video, the tone), Privacy > Find my phone and
      Developer access; Accessibility > Seeing: the screen reader row leads
      to Extras while the feature is not installed; every page in English
      and Russian (a13-settings); Extras > Speech recognition (a13-speech:
      the person's own speech model, added, checked and removed); Face
      and unlock: face unlock's two models, the person's own, added,
      checked and removed. +a13.9: Face and unlock shows its models and
      faces once face unlock is installed, words the service's enrolment
      steps and hints (keys now) in the page's language; Developer access
      reads the status's first line; Extras: no Google Chrome, the Russian
      item says it adds the keyboard's word suggestions"
. "$HERE/../a13-deb.sh"
