#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# mainline/wrapper/lcd.c on the PC: the panel it finds in device trees like
# LK's, and that no broken one makes it read past the tree (each is put at
# the end of a page with none after it). Needs gcc and dtc.
set -euo pipefail
M=$(cd "$(dirname "$0")/.." && pwd)
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT

cat > "$W/main.c" <<'C'
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>
int lcd_is_csot(const unsigned char *fdt, unsigned int size);
int main(int argc, char **argv)
{
	size_t page = sysconf(_SC_PAGESIZE), room, n, i;
	unsigned char *map, *at, *keep;
	FILE *f = fopen(argv[1], "rb");
	int found, bits;
	fseek(f, 0, SEEK_END); n = ftell(f); rewind(f);
	room = (n + page - 1) / page * page;
	map = mmap(NULL, room + page, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
	mprotect(map + room, page, PROT_NONE);
	at = map + room - n;	/* n is a multiple of 4: dtc pads */
	keep = malloc(n);
	if (fread(keep, 1, n, f) != n) return 2;
	memcpy(at, keep, n);
	found = lcd_is_csot(at, n);
	if (argc > 2) {	/* every byte broken in three ways; a crash fails */
		for (i = 0; i < n; i++)
			for (bits = 0; bits < 3; bits++) {
				memcpy(at, keep, n);
				at[i] = bits == 0 ? 0xff : bits == 1 ? 0 : keep[i] ^ 0x10;
				lcd_is_csot(at, n);
			}
		for (i = 0; i < n; i += 4) {	/* cut short, the header kept */
			memcpy(at, keep, n);
			lcd_is_csot(at, i);
		}
	}
	printf("%d\n", found);
	return 0;
}
C
gcc -g -O1 -Wall -Wextra -Wno-sign-compare -fsanitize=undefined -fno-sanitize-recover \
	-o "$W/t" "$W/main.c" "$M/wrapper/lcd.c"

fail=0 n=0
check() { # WANT NAME BOOTARGS [before chosen] [after]
	printf '/dts-v1/; / { model = "x"; %s chosen { a = <1 2 3>; b = [01]; %s }; %s };' \
		"${4:-}" "${3:+bootargs = \"$3\";}" "${5:-}" | dtc -q -O dtb -S "$((${#3} / 4 * 4 + 2048))" -o "$W/x.dtb" -
	got=$("$W/t" "$W/x.dtb" broken) || got=crash
	n=$((n + 1))
	[ "$got" = "$1" ] || { echo "FAIL: $2: $got, not $1"; fail=1; }
}
check 1 "CSOT, hex" "bootopt=64S3 lcdtype=0x4bf240 loop.max_part=7"
check 1 "CSOT, hex in capitals" "lcdtype=0X4BF240"
check 1 "CSOT, decimal" "a=b lcdtype=4977216"
check 0 "BOE, hex" "a=b lcdtype=0x4b6230 c"
check 0 "BOE, decimal" "a=b lcdtype=4940336"
check 1 "the last one counts" "lcdtype=0x4b6230 x lcdtype=0x4bf240"
check 0 "the last one counts (BOE)" "lcdtype=0x4bf240 x lcdtype=0x4b6230"
check 0 "another key's end" "sec.lcdtype=0x4bf240"
check 0 "a longer number" "lcdtype=0x4bf2400"
check 0 "none" "console=tty0"
check 0 "no command line" ""
check 0 "empty value" "lcdtype="
check 1 "nodes and names before it" "lcdtype=0x4bf240" \
	'memory@1 { bootargs = "lcdtype=1"; chosen { bootargs = "lcdtype=0x4b6230"; }; }; abc { };'
check 0 "a chosen further down only" "" 'soc { chosen { bootargs = "lcdtype=0x4bf240"; }; };'
check 0 "a name that starts alike" "" 'chosen2 { bootargs = "lcdtype=0x4bf240"; };'
head -c 4096 /dev/zero > "$W/zero"; [ "$("$W/t" "$W/zero")" = 0 ] || { echo "FAIL: zeroes"; fail=1; }
[ $fail = 0 ] && echo "test-wrapper-lcd: $((n + 1)) cases passed"
exit $fail
