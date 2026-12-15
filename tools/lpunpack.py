#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""The logical partitions of an Android `super` image (raw, not sparse).

  tools/lpunpack.py super.raw            # list the partitions
  tools/lpunpack.py super.raw OUT [NAME...]   # write OUT/NAME.img

The format is AOSP's liblp: a geometry block at 4096 (magic "gDla"), then
the metadata (magic "0PLA") with tables of partitions, extents, groups and
block devices; every extent is a run of 512-byte sectors in the image.
"""
import os
import struct
import sys

GEOMETRY_MAGIC = 0x616C4467
HEADER_MAGIC = 0x414C5030
SECTOR = 512


def read_metadata(f):
    f.seek(4096)
    g = f.read(4096)
    magic, gsize = struct.unpack_from("<II", g, 0)
    if magic != GEOMETRY_MAGIC:
        sys.exit("no liblp geometry at offset 4096: a sparse image? (simg2img)")
    max_size, slots, block = struct.unpack_from("<III", g, 40)
    # primary metadata, slot 0: reserved 4096 + two copies of the geometry
    f.seek(4096 + 4096 * 2)
    h = f.read(256)
    magic, major, minor, hsize = struct.unpack_from("<IHHI", h, 0)
    if magic != HEADER_MAGIC:
        sys.exit("no liblp metadata header")
    tables_size = struct.unpack_from("<I", h, 44)[0]
    descs = [struct.unpack_from("<III", h, 80 + 12 * i) for i in range(4)]
    f.seek(4096 + 4096 * 2 + hsize)
    t = f.read(tables_size)

    def table(i):
        off, n, size = descs[i]
        return [t[off + k * size: off + (k + 1) * size] for k in range(n)]

    parts = []
    for e in table(0):
        name = e[:36].split(b"\0")[0].decode()
        attrs, first, num, group = struct.unpack_from("<IIII", e, 36)
        parts.append((name, attrs, first, num, group))
    extents = [struct.unpack_from("<QIQI", e, 0) for e in table(1)]
    groups = [e[:36].split(b"\0")[0].decode() for e in table(2)]
    return f"{major}.{minor}", parts, extents, groups


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    with open(sys.argv[1], "rb") as f:
        ver, parts, extents, groups = read_metadata(f)
        print(f"liblp {ver}")
        for name, attrs, first, num, group in parts:
            size = sum(extents[i][0] for i in range(first, first + num)) * SECTOR
            print(f"  {name:20} {size / 2**20:10.1f} MiB  group {groups[group]}, {num} extents")
        if len(sys.argv) < 3:
            return
        out = sys.argv[2]
        want = set(sys.argv[3:])
        os.makedirs(out, exist_ok=True)
        for name, attrs, first, num, group in parts:
            if want and name not in want:
                continue
            with open(os.path.join(out, name + ".img"), "wb") as o:
                for nsec, ttype, data, source in extents[first:first + num]:
                    left = nsec * SECTOR
                    if ttype == 1:  # zero
                        o.seek(left, 1)
                        o.truncate()
                        continue
                    f.seek(data * SECTOR)
                    while left:
                        b = f.read(min(left, 1 << 22))
                        o.write(b)
                        left -= len(b)
            print(f"written {name}.img")


if __name__ == "__main__":
    main()
