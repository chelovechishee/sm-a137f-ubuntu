#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# chatty for the phone: Ubuntu's 0.8.9-2 with chatty-a13.patch (dates
# without ISO, «Выберите разговор», «25 минут», deleting a message or a
# chat) and chatty-a13-block.patch (the phone's block list); see their
# headers. +a13.1 had only the first three.
#
#   pkg/chatty/build-chatty.sh             (arm64, the phone)
#   ARCH=amd64 pkg/chatty/build-chatty.sh  (amd64, the twin)
# Environment and output: see ../a13-deb.sh. Result in out/apps/debs-<arch>/chatty/;
# only chatty_*.deb goes onto the phone.
set -eu
HERE=$(realpath "$(dirname "$0")")
SRC=chatty
UBUNTU_VER=0.8.9-2
A13REV=${A13REV:-5}
PATCHES="chatty-a13.patch chatty-a13-block.patch"
KEEP_DEBS="chatty"
SUMS="ddd806d31b45a59b6e7aea746838f25f73acaa0719d01bf4b1b536e6e0adfe70  chatty_0.8.9.orig.tar.xz
6e1d48c39a0cf9d05f835bfbec71c81dd7ec54a922117af3805e3b969423c2d9  chatty_0.8.9-2.debian.tar.xz
42c6d8853c85a410ee5d141aa422e940eed9fea3e877513ac84e0cbafc055d34  chatty_0.8.9-2.dsc"
CHANGES="    - chatty-a13.patch: «18 ноя» instead of ISO dates,
      «Выберите разговор» in the empty pane, «25 минут» with a space,
      delete one message (long press) or a chat (long press in the list)
    - chatty-a13-block.patch: the phone's block list
      (~/.config/a13/blocked-numbers) and Chatty's blocked chats agree
    - po-a13/ru.po: the Russian of the patches' strings, merged into
      po/ru.po before the build (ours first)"
. "$HERE/../a13-deb.sh"
