#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# a13-gnssd's PC tests (clean-room: written from the specification, SPEC.md):
# builds the host binaries (ASan/UBSan), runs the unit tests and the
# end-to-end tests against the fake DSP. No phone, no root.
#   tools/gnssd/test.sh [OUTDIR]          (default out/gnssd)
set -eu
SRC=$(cd "$(dirname "$0")" && pwd)
OUT=${1:-$SRC/../../out/gnssd}
"$SRC/build.sh" host "$OUT"
OUT=$(cd "$OUT" && pwd)
mkdir -p "$OUT/tmp"
"$OUT/host/unit-tests" "$OUT/tmp"
python3 -I "$SRC/tests/test_e2e.py" "$OUT/host"
# the phone's static arm64 binary too, where qemu-user runs it (binfmt)
if [ -e /proc/sys/fs/binfmt_misc/qemu-aarch64 ]; then
	"$SRC/build.sh" arm64 "$OUT"
	# shellcheck disable=SC2046
	aarch64-linux-gnu-gcc -O2 -std=gnu11 -Wall -Wextra -Werror -Wno-unused-parameter \
		-D_GNU_SOURCE -I"$SRC/daemon" -static $(for f in util sha256 frame trace dev image \
		boot meas lnav orbit pvt nmea nav; do printf '%s ' "$SRC/daemon/$f.c"; done) \
		"$SRC/tests/unit.c" -lm -o "$OUT/arm64/unit-tests"
	"$OUT/arm64/unit-tests" "$OUT/tmp"
	mkdir -p "$OUT/arm64-e2e"
	ln -sf ../arm64/a13-gnssd "$OUT/arm64-e2e/a13-gnssd"
	ln -sf ../host/fake-dsp "$OUT/arm64-e2e/fake-dsp"
	python3 -I "$SRC/tests/test_e2e.py" "$OUT/arm64-e2e"
fi
