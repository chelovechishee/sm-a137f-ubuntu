#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
# a13-make-still.py OUT.png [WIDTH HEIGHT]: the release image's lock screen
# still (image/build-rootfs.sh, A13_PROFILE=release), made here from numbers
# alone: no picture of anyone else goes in. A deep blue-grey night with two
# soft glows, one low and warm, one high and cool, under a gentle vertical
# fade; a fixed, faint dither keeps the gradients free of bands. Calm under
# the white clock and the notifications, the same at every build (no
# randomness but a fixed seed). Default 540x1204: the screen in points; the
# Shell scales it to the 1080x2408 panel.
# Python's standard library only (zlib for the PNG).
import math
import struct
import sys
import zlib


def glow(x, y, cx, cy, r):
    d = ((x - cx) ** 2 + (y - cy) ** 2) / (r * r)
    return math.exp(-d)


def render(w, h):
    rows = []
    seed = 13
    base_top = (14, 18, 30)      # night blue at the top
    base_low = (24, 22, 34)      # a touch warmer at the bottom
    warm = (120, 78, 92)         # low glow: a dusk rose
    cool = (52, 92, 132)         # high glow: a cold blue
    for j in range(h):
        v = j / (h - 1)
        row = bytearray(b'\x00')     # PNG filter: none
        for i in range(w):
            u = i / (w - 1)
            g1 = glow(u, v * 2.2, 0.78, 1.72, 0.62) * 0.55
            g2 = glow(u, v * 2.2, 0.18, 0.55, 0.55) * 0.45
            seed = (seed * 1103515245 + 12345) & 0x7fffffff
            n = ((seed >> 16) & 0xff) / 255.0 - 0.5      # dither, +-0.5 of a step
            for k in range(3):
                c = base_top[k] * (1 - v) + base_low[k] * v
                c += warm[k] * g1 + cool[k] * g2
                row.append(max(0, min(255, int(c + 0.5 + n))))
        rows.append(bytes(row))
    return b''.join(rows)


def png(path, w, h, data):
    def chunk(kind, body):
        c = struct.pack('>I', len(body)) + kind + body
        return c + struct.pack('>I', zlib.crc32(kind + body) & 0xffffffff)
    with open(path, 'wb') as f:
        f.write(b'\x89PNG\r\n\x1a\n')
        f.write(chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)))
        f.write(chunk(b'IDAT', zlib.compress(data, 9)))
        f.write(chunk(b'IEND', b''))


def main():
    if len(sys.argv) not in (2, 4):
        sys.exit('usage: a13-make-still.py OUT.png [WIDTH HEIGHT]')
    w, h = (int(sys.argv[2]), int(sys.argv[3])) if len(sys.argv) == 4 else (540, 1204)
    png(sys.argv[1], w, h, render(w, h))


if __name__ == '__main__':
    main()
