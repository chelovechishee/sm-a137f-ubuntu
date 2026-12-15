#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# gnome-calls for the phone: Ubuntu's 49.1.1-1ubuntu1 with our patches
# calls-a13-numbers-bottom-nosim.patch (grouped numbers, call buttons at the
# bottom, the «Нет SIM-карты» banner), calls-a13-favourites.patch (the
# favourite contacts as big tiles on the contacts page) and
# calls-a13-block.patch (the phone's block list from the call history and
# the main menu) and calls-a13-audio-follow.patch (the call screen's speaker
# and mute toggles follow the call audio service); see their headers.
#
#   pkg/gnome-calls/build-gnome-calls.sh             (arm64, the phone)
#   ARCH=amd64 pkg/gnome-calls/build-gnome-calls.sh  (amd64, the twin)
# Environment and output: see ../a13-deb.sh. Result in
# out/apps/debs-<arch>/gnome-calls/; only gnome-calls_*.deb goes onto the phone.
set -eu
HERE=$(realpath "$(dirname "$0")")
SRC=gnome-calls
UBUNTU_VER=49.1.1-1ubuntu1
A13REV=${A13REV:-6}
PATCHES="calls-a13-numbers-bottom-nosim.patch calls-a13-favourites.patch calls-a13-block.patch calls-a13-audio-follow.patch"
KEEP_DEBS="gnome-calls"
SUMS="ae8b9ff044c8805175de8a6ff39c86119e9152efe7da9e6395c1eaf933aa05de  gnome-calls_49.1.1.orig.tar.xz
5c99bec0669330e8048fef2179a634ccd496abef02e5e4c738d6c5dd1987c127  gnome-calls_49.1.1-1ubuntu1.debian.tar.xz
91ddad1ec15814414cb5f1b4158180e9af7116863c61ba8205e99bf13d13235e  gnome-calls_49.1.1-1ubuntu1.dsc"
CHANGES="    - calls-a13-numbers-bottom-nosim.patch: numbers grouped
      «+7 999 123-45-67», call buttons at the bottom of the call screen,
      the banner «Нет SIM-карты» when ModemManager reports no SIM
    - calls-a13-favourites.patch: the favourite contacts as big tiles
      with photos at the top of the contacts page
    - calls-a13-block.patch: «Заблокировать номер» in the history's
      long-press menu, «Заблокированные номера» in the main menu
      (~/.config/a13/blocked-numbers, a13-ril declines those calls)
    - calls-a13-audio-follow.patch: the speaker and mute toggles of the
      call screen show a13-callaudio's state, also when the lock screen's
      call card changed it
    - po-a13/ru.po: the Russian of the patches' strings, merged into
      po/ru.po before the build (ours first)"
. "$HERE/../a13-deb.sh"
