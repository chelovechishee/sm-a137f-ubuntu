#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Shotwell for the phone: Ubuntu's 0.32.13-2ubuntu1.1 with our patches
# shotwell-a13-narrow.patch (the library window fits a 540-point portrait
# screen) and shotwell-a13-show.patch (--a13-show FILE opens the library on
# that photo, for «Камера»); see their headers.
#
#   pkg/shotwell/build-shotwell.sh             (arm64, the phone)
#   ARCH=amd64 pkg/shotwell/build-shotwell.sh  (amd64, the twin)
# Environment and output: see ../a13-deb.sh. Result in
# out/apps/debs-<arch>/shotwell/; shotwell and shotwell-common go onto the
# phone (shotwell depends on shotwell-common of the same version).
set -eu
HERE=$(realpath "$(dirname "$0")")
SRC=shotwell
UBUNTU_VER=0.32.13-2ubuntu1.1
A13REV=${A13REV:-6}
PATCHES="shotwell-a13-narrow.patch shotwell-a13-show.patch shotwell-a13-smooth.patch"
KEEP_DEBS="shotwell shotwell-common"
BUILD=-b
SUMS="bdd3e84f602e2fc7eb42843c90a25eb3aa49fb2ffb75edb51db01bd2905dbd1e  shotwell_0.32.13.orig.tar.xz
0c4d3857b208b12cd52e5a70d1ae551ca2ea1655b92ede73e9583b0d1c787a7b  shotwell_0.32.13-2ubuntu1.1.debian.tar.xz
191843ffe485b42d8f16b63505443d23874e937435821b1747cb4d3163a732cb  shotwell_0.32.13-2ubuntu1.1.dsc"
CHANGES="    - shotwell-a13-narrow.patch: the library window fits a narrow
      portrait screen; a finger drag moves the thumbnails 1:1 (touch
      coordinates refreshed before GTK handles them)
    - shotwell-a13-show.patch: shotwell --a13-show FILE opens the library
      on that photo («Камера»'s thumbnail); a photo not yet in the library
      is imported at once and a cold start comes up on its page
    - shotwell-a13-smooth.patch: the photo grid scrolls smoothly (no whole
      redraw per scroll step; thumbnails kept as screen-size surfaces,
      made from the 360 px thumbnail on a scale 2 screen)"
. "$HERE/../a13-deb.sh"
