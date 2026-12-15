#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# «Камера» for the phone: Ubuntu's GNOME Snapshot 50.0-0ubuntu1 with our
# patches (see README.md). Rust; the crates come vendored in Ubuntu's
# debian/missing-sources, so the build needs no network after the
# build dependencies.
#
#   pkg/gnome-snapshot/build-gnome-snapshot.sh             (arm64, the phone)
#   ARCH=amd64 pkg/gnome-snapshot/build-gnome-snapshot.sh  (amd64, the twin)
# Environment and output: see ../a13-deb.sh. Result in
# out/apps/debs-<arch>/gnome-snapshot/; gnome-snapshot goes onto the phone.
set -eu
HERE=$(realpath "$(dirname "$0")")
SRC=gnome-snapshot
UBUNTU_VER=50.0-0ubuntu1
A13REV=${A13REV:-4}
PATCHES="snapshot-a13-names.patch snapshot-a13-trash.patch
  snapshot-a13-shotwell.patch snapshot-a13-modes.patch
  snapshot-a13-no-ru-mo.patch snapshot-a13-still.patch"
KEEP_DEBS="gnome-snapshot"
SUMS="a41b278a9cbe1a42ae70961232153800bb2cb73903483bbb3d43496a017e938e  gnome-snapshot_50.0-0ubuntu1.debian.tar.xz
69f148ae8e27416a3267c76c6a0ff8b6c12e38ab9f0f228cdb1d341279b5951d  gnome-snapshot_50.0-0ubuntu1.dsc
323bb12f091967124db0a2e6922c33df64630df2c5e8cc402b591782f06d50c4  gnome-snapshot_50.0.orig.tar.bz2"
CHANGES="    - snapshot-a13-names.patch: IMG_20261207_184719.jpg and
      VID_20261207_184719.mp4, _1, _2 in the same second
    - snapshot-a13-trash.patch: Delete moves to the Trash, the toast has
      Undo
    - snapshot-a13-shotwell.patch: the thumbnail opens the newest picture
      in Shotwell's library (ours, X-A13-Show); videos in Snapshot's viewer
    - snapshot-a13-modes.patch: Photo / Video as words above the shutter,
      QR as a button of its own
    - snapshot-a13-no-ru-mo.patch: no ru .mo (the image's own is used)
    - snapshot-a13-still.patch: photos at full size (libcamera's still
      socket and a13-still); tap to focus with a marker; video at
      10 Mbit/s, openh264 in 4 slices; nothing waits in the window: a
      spinner on the thumbnail while a photo is made, a13-still at nice
      10, the focus request past the scan's time, a close hides the window
      at once, one Shotwell start per tap"
. "$HERE/../a13-deb.sh"
