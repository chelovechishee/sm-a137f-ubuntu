#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The assistant's native programs for the phone, cross-built on the PC
# (aarch64-linux-gnu-gcc/g++, cmake, ninja): llama.cpp's llama-server (the
# language model), whisper.cpp's whisper-cli and our a13-asr (asr/: speech
# to text with either of whisper.cpp's two engines, the model kept loaded
# while the window is open). ARMv8.2-A with dotprod and fp16 (Cortex-A75/A55), libstdc++ and
# libgcc static: the phone needs only glibc. Upstream at the commits the
# phone's binaries were built from.
#
#   pkg/assistant/build.sh      # -> out/assistant/bin/{llama-server,whisper-cli,a13-asr}
#
# image/build-rootfs.sh takes them from there (stripped), with the models
# (image/README.md, "The assistant").
set -euo pipefail
ROOT=$(realpath "$(dirname "$0")/../..")
O=$ROOT/out/assistant
LLAMA_COMMIT=15fcfc7357f8de73671d39e7d8c594e1beb3052d
WHISPER_COMMIT=79b11911d9d38c4be2fc7dc8b4efeff3324c090f
J=$(nproc)
mkdir -p "$O/src" "$O/bin"
get() { # name url commit
	local d=$O/src/$1
	[ -d "$d/.git" ] || git clone -q "$2" "$d"
	git -C "$d" cat-file -e "$3^{commit}" 2>/dev/null || git -C "$d" fetch -q origin
	git -C "$d" -c advice.detachedHead=false checkout -q "$3"
}
get llama.cpp https://github.com/ggml-org/llama.cpp.git $LLAMA_COMMIT
get whisper.cpp https://github.com/ggml-org/whisper.cpp.git $WHISPER_COMMIT
cat > "$O/aarch64.cmake" <<'TC'
set(CMAKE_SYSTEM_NAME Linux)
set(CMAKE_SYSTEM_PROCESSOR aarch64)
set(CMAKE_C_COMPILER aarch64-linux-gnu-gcc)
set(CMAKE_CXX_COMPILER aarch64-linux-gnu-g++)
set(CMAKE_FIND_ROOT_PATH /usr/aarch64-linux-gnu)
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
TC
# no build path in the programs: ggml's asserts keep __FILE__ (the PC's
# home and checkout) unless it is mapped; the sources show as src/..., the
# repository's own as ./... (the last map that matches wins)
MAP="-ffile-prefix-map=$ROOT=. -ffile-prefix-map=$O/src=src -ffile-prefix-map=$O/build=build"
arm=(-DCMAKE_TOOLCHAIN_FILE=$O/aarch64.cmake -DGGML_NATIVE=OFF
     -DGGML_CPU_ARM_ARCH=armv8.2-a+dotprod+fp16 -DGGML_OPENMP=OFF
     "-DCMAKE_C_FLAGS=$MAP" "-DCMAKE_CXX_FLAGS=$MAP"
     "-DCMAKE_EXE_LINKER_FLAGS=-static-libstdc++ -static-libgcc")
cmake -S "$O/src/llama.cpp" -B "$O/build/llama" -G Ninja -DCMAKE_BUILD_TYPE=Release \
	-DLLAMA_CURL=OFF -DLLAMA_BUILD_TESTS=OFF -DBUILD_SHARED_LIBS=OFF "${arm[@]}" >/dev/null
cmake --build "$O/build/llama" -j"$J" --target llama-server 2>&1 | tail -1
cmake -S "$O/src/whisper.cpp" -B "$O/build/whisper" -G Ninja -DCMAKE_BUILD_TYPE=Release \
	-DBUILD_SHARED_LIBS=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_SDL2=OFF "${arm[@]}" >/dev/null
cmake --build "$O/build/whisper" -j"$J" --target whisper-cli 2>&1 | tail -1
cmake -S "$ROOT/pkg/assistant/asr" -B "$O/build/asr" -G Ninja -DCMAKE_BUILD_TYPE=Release \
	-DWHISPER_SRC="$O/src/whisper.cpp" "${arm[@]}" >/dev/null
cmake --build "$O/build/asr" -j"$J" --target a13-asr 2>&1 | tail -1
aarch64-linux-gnu-strip -o "$O/bin/llama-server" "$O/build/llama/bin/llama-server"
aarch64-linux-gnu-strip -o "$O/bin/whisper-cli" "$O/build/whisper/bin/whisper-cli"
aarch64-linux-gnu-strip -o "$O/bin/a13-asr" "$O/build/asr/a13-asr"
chmod 755 "$O"/bin/*
# what ships must not name this PC (tools/a13-repo/a13-repo checks it again)
if grep -alF -e "$ROOT" -e "$HOME/" -e .claude/worktrees "$O"/bin/*; then
	echo "a build path is still in the programs above" >&2; exit 1
fi
ls -la "$O/bin"
