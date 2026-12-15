#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# gnome-clocks for the phone: Ubuntu's 50.0-1 with
# clocks-a13-weekdays-toast-plural.patch (weekday chips «Пн…Вс», «Будильник
# через 1 минуту», no "alarm set" toast while ringing, «Новый будильник»,
# «Отмена»; see its header), clocks-a13-timer-holds-sleep.patch (no
# system sleep while a timer runs) and clocks-a13-background.patch (alarms
# ring with Clocks closed: app.background for a13-alarm-wake; closed while
# something counts, the window only hides).
#
#   pkg/gnome-clocks/build-gnome-clocks.sh             (arm64, the phone)
#   ARCH=amd64 pkg/gnome-clocks/build-gnome-clocks.sh  (amd64, the twin)
# Environment and output: see ../a13-deb.sh. Result in
# out/apps/debs-<arch>/gnome-clocks/; only gnome-clocks_*.deb goes onto the phone.
set -eu
HERE=$(realpath "$(dirname "$0")")
SRC=gnome-clocks
UBUNTU_VER=50.0-1
A13REV=${A13REV:-6}
PATCHES="clocks-a13-weekdays-toast-plural.patch clocks-a13-timer-holds-sleep.patch
         clocks-a13-background.patch"
KEEP_DEBS="gnome-clocks"
SUMS="bf167f7f44f4f2fb424d4716652c9ba1f29e16e49071e26a1bb833f8dce794c6  gnome-clocks_50.0.orig.tar.xz
c06889b6674d24f7b30c4fda2adabd62e5e4b989e0f5daf538d0cea772d27ed9  gnome-clocks_50.0-1.debian.tar.xz
1bd184ab463d5ce7a847ca6b2046f0b25be5069f86f0e8f353ecaea2f2bd8440  gnome-clocks_50.0-1.dsc"
CHANGES="    - clocks-a13-weekdays-toast-plural.patch: weekday chips «Пн…Вс»,
      «Будильник через 1 минуту», no \"alarm set\" toast while an alarm
      rings, «Новый будильник», «Отмена»
    - clocks-a13-timer-holds-sleep.patch: a session inhibitor on suspend
      while a timer runs (the phone's sleep would stop its count)
    - clocks-a13-background.patch: app.background makes the window without
      showing it (a13-alarm-wake starts Clocks so before an alarm); closed
      while an alarm rings, is snoozed or is due, or a timer or the
      stopwatch runs, the window only hides
    - po-a13/ru.po: the Russian of the patches' strings, merged into
      po/ru.po before the build (ours first)"
. "$HERE/../a13-deb.sh"
