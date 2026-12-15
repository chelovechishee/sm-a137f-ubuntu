#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""vbmeta.img with AVB verification off, from the stock one.

  boot/vbmeta-disable.py STOCK_vbmeta.img OUT_vbmeta.img

Sets the header's flags (big-endian u32 at offset 120) to 3:
HASHTREE_DISABLED | VERIFICATION_DISABLED. An unlocked bootloader then starts
a boot.img not signed by Samsung; everything else of the image stays.
"""
import struct
import sys

src, dst = sys.argv[1:3]
d = bytearray(open(src, "rb").read())
if d[:4] != b"AVB0":
    sys.exit(f"{src}: not a vbmeta image (no AVB0 magic)")
old = struct.unpack_from(">I", d, 120)[0]
struct.pack_into(">I", d, 120, old | 3)
open(dst, "wb").write(d)
print(f"{dst}: flags {old} -> {old | 3}")
