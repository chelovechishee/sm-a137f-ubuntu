#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Builds a13-gnssd (clean-room: written from a specification, SPEC.md).
#   tools/gnssd/build.sh [arm64|host|all] [OUTDIR]     (default: all, out/gnssd)
# arm64: OUTDIR/arm64/a13-gnssd, static, for the phone (aarch64-linux-gnu-gcc,
#        no root, no chroot).
# host:  OUTDIR/host/{a13-gnssd,fake-dsp,unit-tests} for the PC tests
#        (tools/gnssd/test.sh runs them).
set -eu
SRC=$(cd "$(dirname "$0")" && pwd)
WHAT=${1:-all}
OUT=${2:-$SRC/../../out/gnssd}
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
CFLAGS="-O2 -g -std=gnu11 -Wall -Wextra -Werror -Wno-unused-parameter -D_GNU_SOURCE -I$SRC/daemon"
DAEMON="util sha256 frame trace dev image boot meas lnav orbit pvt nmea nav main"
LIB="util sha256 frame trace dev image boot meas lnav orbit pvt nmea nav"

srcs() { for f in "$@"; do printf '%s ' "$SRC/daemon/$f.c"; done; }

if [ "$WHAT" = host ] || [ "$WHAT" = all ]; then
	mkdir -p "$OUT/host"
	CC=${HOSTCC:-gcc}
	# shellcheck disable=SC2046
	$CC $CFLAGS -fsanitize=address,undefined $(srcs $DAEMON) -lm -o "$OUT/host/a13-gnssd"
	# shellcheck disable=SC2046
	$CC $CFLAGS -fsanitize=address,undefined $(srcs $LIB) "$SRC/tests/unit.c" -lm \
		-o "$OUT/host/unit-tests"
	# shellcheck disable=SC2046
	$CC $CFLAGS $(srcs util sha256 frame) "$SRC/tests/fake-dsp.c" -o "$OUT/host/fake-dsp"
	echo "built: $OUT/host/a13-gnssd $OUT/host/unit-tests $OUT/host/fake-dsp"
fi
if [ "$WHAT" = arm64 ] || [ "$WHAT" = all ]; then
	mkdir -p "$OUT/arm64"
	CC=${CROSSCC:-aarch64-linux-gnu-gcc}
	# shellcheck disable=SC2046
	$CC $CFLAGS -static $(srcs $DAEMON) -lm -o "$OUT/arm64/a13-gnssd"
	${CROSSSTRIP:-aarch64-linux-gnu-strip} "$OUT/arm64/a13-gnssd"
	echo "built: $OUT/arm64/a13-gnssd"
fi
