#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""What our panel driver sent (the "dsi on" and "dsi off" logs of
nt36672c-test.c) against the tables of Samsung's kernel source:
compare-csot-dsi.py a13ve_nt36672c_csot_param.h CONSOLE_LOG"""
import re
import sys

src = open(sys.argv[1]).read()
src = re.sub(r"^\s*//.*$", "", src, flags=re.M)
seqs = {m[1]: [int(x, 16) for x in re.findall(r"0x[0-9A-Fa-f]+", m[2])]
        for m in re.finditer(r"static unsigned char (\w+)\[\] = \{(.*?)\};", src, re.S)}


def samsung(table):
    body = re.search(r"%s\[\] = \{(.*?)\n\};" % table, src, re.S)[1]
    return [seqs[n] for n in re.findall(r"\{(SEQ_\w+),", body)]


log = open(sys.argv[2], errors="replace").read()


def ours(title):
    lines = re.search(r"BEGIN %s\n(.*?)END %s" % (title, title), log, re.S)[1].splitlines()
    return [ln.split(" ", 1) for ln in lines if re.match(r"\d+ (dcs|reset|v)", ln)]


bad = 0
for title, table in (("dsi on", "LCD_SEQ_INIT_1"), ("dsi off", "LCD_SEQ_EXIT_1")):
    want = samsung(table)
    entries = ours(title)
    got = [[int(x, 16) for x in e.split()[1:]] for _, e in entries if e.startswith("dcs")]
    # ours leaves the panel's PWM at full duty, where Samsung sets the brightness
    want = [[0x51, 0xff] if c[0] == 0x51 else c for c in want]
    same = want == got
    print(f"{'ok  ' if same else 'FAIL'} {title}: {len(got)} commands, "
          f"{'the same as' if same else 'not those of'} Samsung's {table} ({len(want)})")
    bad += not same
    if not same:
        for i, (a, b) in enumerate(zip(want, got)):
            if a != b:
                print(f"     first difference at {i}: Samsung {a}, ours {b}")
                break
    print("     lines and waits (ms before each): " +
          ", ".join(f"{t} {e}" for t, e in entries if not e.startswith("dcs") or
                    e in ("dcs 11", "dcs 29", "dcs 28", "dcs 10")))
sys.exit(bool(bad))
