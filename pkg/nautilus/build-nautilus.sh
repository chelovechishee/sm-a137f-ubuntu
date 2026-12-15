#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# nautilus for the phone: Ubuntu's 1:50.2.2-0ubuntu0.2 with
# nautilus-a13-chooser-cancel-title.patch (the portal file chooser gets
# «Отмена» and its title in portrait, one tap opens a file; see its header).
#
#   pkg/nautilus/build-nautilus.sh             (arm64, the phone)
#   ARCH=amd64 pkg/nautilus/build-nautilus.sh  (amd64, the twin)
# Environment and output: see ../a13-deb.sh. Result in
# out/apps/debs-<arch>/nautilus/. nautilus needs libnautilus-extension4 of the
# same binary version and nautilus-data of the same source version, so the
# build includes the arch: all packages (BUILD=-b) and the three go
# onto the phone together.
set -eu
HERE=$(realpath "$(dirname "$0")")
SRC=nautilus
EPOCH=1:
UBUNTU_VER=50.2.2-0ubuntu0.2
A13REV=${A13REV:-3}
BUILD=-b
PATCHES="nautilus-a13-chooser-cancel-title.patch"
KEEP_DEBS="nautilus libnautilus-extension4 nautilus-data"
SUMS="e1e285efddf42ed30dda5b29f7f8d242dab4bc1409a9054863b367bad4b34d5a  nautilus_50.2.2.orig.tar.xz
ecf552380cf3b551a3c64abfc36c793251e41fbeec3f07a337d10a243f146c7b  nautilus_50.2.2-0ubuntu0.2.debian.tar.xz
8be5de3420396a2da3dc7a950becc31da851b71e1406146f917f4bf12d4318ab  nautilus_50.2.2-0ubuntu0.2.dsc"
CHANGES="    - nautilus-a13-chooser-cancel-title.patch: the file chooser shows
      «Отмена» and its title in the narrow layout, «Отмена» in the wide one;
      one tap on a file opens it (save mode: takes its name, a second tap
      asks before replacing)"
. "$HERE/../a13-deb.sh"
