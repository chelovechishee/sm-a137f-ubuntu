#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Builds the GNSS client and shim for the phone's 32-bit Android userspace
# with the PC's clang and lld, no NDK: our crt.c starts the executable
# through bionic's __libc_init, and the C library and libdl are linked
# against stubs made here from the symbols the objects need (at run time
# the phone's own bionic answers; nothing of Android's is used to build).
#   tools/gnss/build.sh [OUTDIR]      (default out/gnss)
# Makes OUTDIR/a13-gnss-client and OUTDIR/libgnss-shim.so.
set -eu
SRC=$(cd "$(dirname "$0")" && pwd)
OUT=${1:-$SRC/../../out/gnss}
mkdir -p "$OUT/obj"
OUT=$(cd "$OUT" && pwd)
O=$OUT/obj
CC="clang --target=armv8a-linux-androideabi31 -mthumb -mfloat-abi=softfp -mfpu=neon-fp-armv8"
CFLAGS="-O2 -ffreestanding -fno-stack-protector -fno-asynchronous-unwind-tables -Wall -Wextra -Werror"
tool() { command -v "$1" || command -v "$1-21" || echo "/usr/lib/llvm-21/bin/$1"; }
NM=$(tool llvm-nm); STRIP=$(tool llvm-strip)
LD="ld.lld -m armelf -z max-page-size=4096 -z noexecstack -z relro -z now --hash-style=both --build-id"

$CC $CFLAGS -fPIE -c "$SRC/crt.c" -o "$O/crt.o"
$CC $CFLAGS -fPIE -c "$SRC/client.c" -o "$O/client.o"
$CC $CFLAGS -fPIC -c "$SRC/shim.c" -o "$O/shim.o"

# stubs: every undefined function, in libdl.so (dl*) or libc.so (the rest)
"$NM" -u "$O/crt.o" "$O/client.o" "$O/shim.o" 2>/dev/null |
	awk '$1=="U" && $2!="main"{print $2}' | sort -u > "$O/undef.txt"
: > "$O/stub-c.c"; : > "$O/stub-dl.c"
while read -r s; do
	case $s in
	dlopen|dlsym|dlerror) echo "void $s(void) {}" >> "$O/stub-dl.c" ;;
	*) echo "void $s(void) {}" >> "$O/stub-c.c" ;;
	esac
done < "$O/undef.txt"
for l in c dl; do
	$CC -O2 -ffreestanding -fPIC -w -c "$O/stub-$l.c" -o "$O/stub-$l.o"
	$LD -shared -soname lib$l.so "$O/stub-$l.o" -o "$O/lib$l.so"
done

$LD -pie --dynamic-linker /system/bin/linker -e _start --no-undefined \
	"$O/crt.o" "$O/client.o" -L"$O" -ldl -lc -o "$OUT/a13-gnss-client"
$LD -shared -soname libgnss-shim.so --no-undefined \
	"$O/shim.o" -L"$O" -ldl -lc -o "$OUT/libgnss-shim.so"
"$STRIP" "$OUT/a13-gnss-client" "$OUT/libgnss-shim.so" 2>/dev/null || true
echo "built: $OUT/a13-gnss-client $OUT/libgnss-shim.so"
