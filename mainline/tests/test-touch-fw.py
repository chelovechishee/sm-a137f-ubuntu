#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""tools/a13-touch-fw on made-up stock boot images: a kernel with the
firmware table as Samsung's release kernels have it (absolute addresses),
with both files, with one, with none, and with a damaged one. No Samsung
file is needed: fake-nt36672c-fw.py makes the Novatek one."""
import gzip
import os
import struct
import subprocess
import sys
import tempfile

T = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(T, "..", "..", "tools", "a13-touch-fw")
BASE = 0xffffffc010080000
HIMAX, NOVATEK = "tsp_himax/hx83112f_boe_a13ve.bin", "tsp_novatek/nt36672_a13ve_csot.bin"


def boot_img(files):
    img = bytearray(0x1000)
    img[56:60] = b"ARMd"
    entries = []
    names = {}
    for name in files:          # strings one after the other, as linked
        names[name] = len(img)
        img += name.encode() + b"\0"
    for name, data in files.items():
        img += bytes(-len(img) % 4096)
        entries.append((BASE + names[name], BASE + len(img), len(data)))
        img += data
    img += bytes(-len(img) % 4096)
    for e in entries:
        img += struct.pack("<QQQ", *e)
    img += bytes(4096)
    k = gzip.compress(bytes(img), 1)
    hdr = bytearray(2048)
    hdr[0:8] = b"ANDROID!"
    struct.pack_into("<I", hdr, 8, len(k))
    struct.pack_into("<I", hdr, 36, 2048)
    return bytes(hdr) + k


fails = 0
with tempfile.TemporaryDirectory() as d:
    nt = os.path.join(d, "nt")
    subprocess.run([sys.executable, "-I", os.path.join(T, "fake-nt36672c-fw.py"), nt], check=True)
    nt = open(nt, "rb").read()
    hx = bytearray(os.urandom(131072))
    hx[0x0e] = 0x87
    hx = bytes(hx)
    broken = bytearray(nt)
    broken[0x5000] ^= 1
    for i, (what, files, good) in enumerate((
            ("both", {HIMAX: hx, NOVATEK: nt}, True),
            ("the Himax one only", {HIMAX: hx}, True),
            ("the Novatek one only", {NOVATEK: nt}, True),
            ("none", {}, False),
            ("a damaged one", {HIMAX: hx, NOVATEK: bytes(broken)}, False))):
        src, out = os.path.join(d, f"boot{i}.img"), os.path.join(d, f"out{i}")
        open(src, "wb").write(boot_img(files))
        r = subprocess.run([sys.executable, "-I", TOOL, src, "-o", out], capture_output=True, text=True)
        found = {}
        for n in (HIMAX, NOVATEK):
            p = os.path.join(out, n)
            if os.path.exists(p):
                found[n] = open(p, "rb").read()
        ok = (r.returncode == 0) == good and (not good or found == files)
        fails += not ok
        why = "" if good else ": " + r.stderr.strip()
        print(f"{'ok  ' if ok else 'FAIL'} {what}" + (why if ok else f": {r.returncode} {r.stdout}{r.stderr}"))
sys.exit(bool(fails))
