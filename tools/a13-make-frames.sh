#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# a13-make-frames.sh: turn a looping video into the a13-phone extension's live
# wallpaper (wallpaper.js): every frame decoded once, here on the PC, into
# 8-bit grey (one byte per pixel, the GPU's R8 texture as it is uploaded),
# so the phone decodes nothing and only shows frames.
#
#   tools/a13-make-frames.sh [-w WIDTH] [-r FPS] [-s SECONDS] [-l LOOP_FPS] IN.mp4 OUT.a13f
#
#   -w WIDTH   frame width in pixels (default 384; the height follows the
#              video's aspect, even). The panel is 1080 wide: the GPU
#              stretches the frames with a linear filter.
#   -r FPS     frames per second kept (default 15). wallpaper.js
#              cross-fades between neighbours, so 15 looks smooth.
#   -s SECONDS the loop's length (default: the video's duration, rounded
#              to a whole number of frames of the source's rate)
#   -l LOOP_FPS the source's nominal rate (default 30): its timestamps are
#              taken as exactly N/LOOP_FPS, so a 29.97 clip of 240 frames is
#              an 8.000 s loop and the last kept frame leads into the first.
#
# Memory on the phone: WIDTH x HEIGHT x FPS x SECONDS bytes of textures
# (default 384 x 856 x 15 x 8 = 39.4 MB). The file is that plus 32 bytes.
#
# The file (little endian):
#   0  'A13F'  magic
#   4  u16     version (1)
#   6  u16     flags (0)
#   8  u16     width
#  10  u16     height
#  12  u16     frame count
#  14  u16     fps numerator
#  16  u16     fps denominator
#  18  14 bytes zero
#  32  frames, each width*height bytes, top row first, 0 = black,
#      255 = white (full range)
#
# The phone reads it from ~/.local/share/a13-wallpaper/frames.a13f (the
# person's account): the "own" moving background in Settings (GSettings
# org.a13.phone.lock-screen; "auto", the default, plays it when it is
# there). On the phone itself a13-wallpaper-import makes the same file
# with GStreamer (crop to the screen, limits, progress for Settings);
# tools/a13-wallpaper-loops makes our own loops and still picture.
#
# Needs ffmpeg/ffprobe and python3. The source video and the frames file
# made from it stay out of git: the video's licence is unknown.
set -euo pipefail

WIDTH=384
FPS=15
SECONDS_OPT=
LOOP_FPS=30
while getopts "w:r:s:l:h" o; do
    case $o in
    w) WIDTH=$OPTARG ;;
    r) FPS=$OPTARG ;;
    s) SECONDS_OPT=$OPTARG ;;
    l) LOOP_FPS=$OPTARG ;;
    *) sed -n '2,20p' "$0"; exit 2 ;;
    esac
done
shift $((OPTIND - 1))
[ $# -eq 2 ] || { sed -n '2,20p' "$0"; exit 2; }
IN=$1
OUT=$2

read -r SW SH NB < <(ffprobe -v error -select_streams v:0 -count_packets \
    -show_entries stream=width,height,nb_read_packets -of csv=p=0 "$IN" | tr ',' ' ')
if [ -z "$SECONDS_OPT" ]; then
    SECONDS_OPT=$(python3 -I -c "print(round($NB / $LOOP_FPS, 6))")
fi
HEIGHT=$(python3 -I -c "h = round($SH * $WIDTH / $SW); print(h + (h & 1))")
COUNT=$(python3 -I -c "print(round($SECONDS_OPT * $FPS))")
[ $((WIDTH % 4)) -eq 0 ] || { echo "WIDTH must be a multiple of 4" >&2; exit 2; }
echo "source ${SW}x${SH}, $NB frames = ${SECONDS_OPT} s at $LOOP_FPS; out ${WIDTH}x${HEIGHT} x $COUNT frames at $FPS fps," \
    "$(python3 -I -c "print(round($WIDTH * $HEIGHT * $COUNT / 1e6, 1))") MB" >&2

RAW="$OUT.raw.tmp"
trap 'rm -f "$RAW"' EXIT
# the source's frame n is at n/LOOP_FPS; fps= picks the frame at or before
# each k/FPS; lanczos down to the size; Y full range (black 0)
ffmpeg -v error -nostdin -y -i "$IN" -an -vf \
    "setpts=N/($LOOP_FPS*TB),fps=$FPS:round=down,scale=$WIDTH:$HEIGHT:flags=lanczos+accurate_rnd:in_range=tv:out_range=pc,format=gray" \
    -frames:v "$COUNT" -f rawvideo "$RAW"

python3 -I - "$RAW" "$OUT" "$WIDTH" "$HEIGHT" "$COUNT" "$FPS" <<'PY'
import os, struct, sys
raw, out, w, h, n, fps = sys.argv[1], sys.argv[2], *map(int, sys.argv[3:7])
size = os.path.getsize(raw)
got = size // (w * h)
if size % (w * h) or got < 1:
    sys.exit(f'raw size {size} is not whole {w}x{h} frames')
if got != n:
    print(f'note: {got} frames decoded, {n} expected; keeping {got}', file=sys.stderr)
tmp = out + '.tmp'
with open(tmp, 'wb') as f, open(raw, 'rb') as r:
    f.write(struct.pack('<4sHHHHHHH14x', b'A13F', 1, 0, w, h, got, fps, 1))
    while True:
        b = r.read(1 << 20)
        if not b:
            break
        f.write(b)
os.replace(tmp, out)
print(f'{out}: {w}x{h}, {got} frames at {fps} fps, {os.path.getsize(out)} bytes')
PY
