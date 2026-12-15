#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# «Карты» for the phone: Ubuntu's GNOME Maps 49.3-1 with our patches
# (DEP-3 headers in each):
#  - maps-a13-locating.patch: while GeoClue looks for the first GPS fix the
#    location button stays active with a dimmed icon; a tap shows «Определяю
#    местоположение…» (after a minute also «На улице быстрее…»), the icon
#    pulses, and the map flies to the position when the fix comes; location
#    turned off meanwhile ends the search;
#  - maps-a13-toast.patch: toast text wraps instead of «Включите слу…»; on a
#    narrow window the location toast puts its button under the text;
#  - maps-a13-route-sheet.patch: on a narrow window the route panel opens
#    under the map instead of covering it from the side, and without
#    popping the keyboard.
#
#   pkg/gnome-maps/build-gnome-maps.sh             (arm64, the phone)
#   ARCH=amd64 pkg/gnome-maps/build-gnome-maps.sh  (amd64, the twin)
# Environment and output: see ../a13-deb.sh. Result in
# out/apps/debs-<arch>/gnome-maps/; gnome-maps goes onto the phone.
set -eu
HERE=$(realpath "$(dirname "$0")")
SRC=gnome-maps
UBUNTU_VER=49.3-1
A13REV=${A13REV:-3}
PATCHES=${PATCHES:-"maps-a13-locating.patch maps-a13-toast.patch maps-a13-route-sheet.patch"}
KEEP_DEBS="gnome-maps"
SUMS="6dcab0ca0550414a34cdee3aff22da88b0b3476195c788259610687e609622e0  gnome-maps_49.3-1.debian.tar.xz
dd3572ab774d4215395aeaa59e423cb9525c3779b42ea502069b76b2ff25e286  gnome-maps_49.3-1.dsc
bfc8e937118e5963670bc3ef91c7669fac15edbd6bf6b214f8ad88171928bddf  gnome-maps_49.3.orig.tar.xz"
CHANGES="    - maps-a13-locating.patch: a pulsing location button and «Определяю
      местоположение…» while the first GPS fix is pending; fly to it when
      it comes
    - maps-a13-toast.patch: toasts wrap; the location toast's button goes
      under its text on a narrow window
    - maps-a13-route-sheet.patch: the route panel under the map on a narrow
      window, no keyboard until a field is tapped
    - po-a13/ru.po: the Russian of the patches' strings, merged into
      po/ru.po before the build (ours first)"
. "$HERE/../a13-deb.sh"
