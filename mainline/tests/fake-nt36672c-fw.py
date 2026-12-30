#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""A file laid out as the NT36672C's firmware, with nothing of Samsung's in
it: random code and data, overlays, right CRCs. For test-csot-qemu.sh, which
needs no real firmware then.   fake-nt36672c-fw.py OUT"""
import random
import struct
import sys


def crc32_be(data):
    crc = 0xffffffff
    for b in data:
        crc ^= b << 24
        for _ in range(8):
            crc = (crc << 1 ^ (0x04c11db7 if crc >> 31 else 0)) & 0xffffffff
    return crc


r = random.Random(36672)
fw = bytearray(139264)
CODE, DATA, OVL = 0x100, 0x180d0, 0x13300
code_len, data_len = 78000, 17528
fw[CODE:CODE + code_len] = r.randbytes(code_len)
fw[DATA:DATA + data_len] = r.randbytes(data_len)
# three overlays, their table at the start of the data
pos = OVL
for i, (sram, n) in enumerate(((0x131c8, 3144), (0x20000, 2612), (0x24000, 1796))):
    fw[pos:pos + n] = r.randbytes(n)
    struct.pack_into("<IIII", fw, DATA + 16 * i, sram, n - 1, pos, crc32_be(fw[pos:pos + n]))
    pos += n
struct.pack_into("<IIIIII", fw, 0, CODE, 0, code_len - 1, DATA, 0x27110, data_len - 1)
struct.pack_into("<II", fw, 0x18, crc32_be(fw[CODE:CODE + code_len]), crc32_be(fw[DATA:DATA + data_len]))
fw[0x28] = 0x13
# a copy of this table goes into the SRAM too
struct.pack_into("<IIII", fw, 0x30 + 16 * 12, 0x27010, 0xff, 0, 0)
fw[0x1f000:0x1f002] = b"\x04\xfb"
fw[0x1fffd:0x20000] = b"NVT"
open(sys.argv[1], "wb").write(fw)
