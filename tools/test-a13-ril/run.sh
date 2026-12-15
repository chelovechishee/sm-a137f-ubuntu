#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# a13-ril's test on a PC: builds tools/a13-ril.c into test-ril.c (with
# AddressSanitizer and UBSan) in a fresh directory under $TMPDIR (or /tmp;
# a few MB, kept for a look: its path is printed) and runs it there.
#   tools/test-a13-ril/run.sh
set -e
SRC=$(cd "$(dirname "$0")" && pwd)
TOOLS=$SRC/..
D=$(mktemp -d "${TMPDIR:-/tmp}/a13-ril-test.XXXXXX")
cd "$D"
gcc -O1 -g -Wall -Wextra -Wno-unused-result -fsanitize=address,undefined -fno-omit-frame-pointer \
	-DRUN_DIR=\"run\" -DSMS_DIR=\"sms\" -DETC_DIR=\"etc\" -DSYS_DIR=\"sys\" -DDEV_DIR=\"dev\" \
	-I "$TOOLS" -o test-ril "$SRC/test-ril.c"
gcc -O1 -Wall -o fake-speechd "$SRC/fake-speechd.c"
r=0
PATH="$SRC/bin:$PATH" ASAN_OPTIONS=detect_leaks=0 ./test-ril "$D/fake-speechd" "$D/ril.log" 2>"$D/ril.log" || r=1
grep -l -e "runtime error" -e AddressSanitizer "$D/ril.log" && r=1
echo "dir: $D"
exit $r
