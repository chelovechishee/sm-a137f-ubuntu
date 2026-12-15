#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The terminal under a finger: Ubuntu's vte2.91 0.84.0-2 with our patch
# (see README.md): in VteTerminal (GTK 4, Ptyxis) a finger drag scrolls,
# a flick decelerates, a tap clicks, a long press selects.
#
#   pkg/vte2.91/build-vte2.91.sh             (arm64)
#   ARCH=amd64 pkg/vte2.91/build-vte2.91.sh  (amd64, the twin)
# Environment and output: see ../a13-deb.sh. Result in
# out/apps/debs-<arch>/vte2.91/; libvte-2.91-gtk4-0 (the patch), and with
# it libvte-2.91-common and libvte-2.91-0 (both libraries depend on the
# common files at = version) go onto the phone.
set -eu
HERE=$(realpath "$(dirname "$0")")
SRC=vte2.91
UBUNTU_VER=0.84.0-2
A13REV=${A13REV:-2}
PATCHES="vte-a13-touch.patch"
KEEP_DEBS="libvte-2.91-gtk4-0 libvte-2.91-common libvte-2.91-0"
# no udeb (the installer's static GTK 3 build): a third of the build time
PROFILES=nocheck,nodoc,noudeb
SUMS="ea8655aacad1b9d26ce57509f87fd95f4639e388a40cd39f9773f300dad1e559  vte2.91_0.84.0-2.debian.tar.xz
5f619bbf5f02a0d80ad77db44dc7f16b3f053593113fc192f9a2da107977a159  vte2.91_0.84.0-2.dsc
87f008c922b8cdd09a7b758a47248df9bef92243c480182f5331af1119f38cf7  vte2.91_0.84.0.orig.tar.xz"
CHANGES="    - vte-a13-touch.patch: touch in VteTerminal (GTK 4): a drag scrolls
      (the GtkScrolledWindow's kinetic drag, or the application's wheel /
      cursor keys row for row, with a decelerating fling), a tap clicks, a
      long press selects a word and shows the context menu at the finger"
. "$HERE/../a13-deb.sh"
