#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""
The data of the MT6768's clock tree, from Samsung's 4.19 kernel for the
SM-A137F (drivers/clk/mediatek/clk-mt6768.c), into the tables of our
mainline drivers (clk-mt6768-*.c) and their dt-bindings header.

Only data crosses over: the PLLs' registers, topckgen's dividers and
muxes (with their parents, registers and update bits), and the gates of
topckgen, infracfg_ao, pericfg and apmixedsys. Gates the vendor driver
never turns off (its *_DUMMY ops) become CLK_IS_CRITICAL.

  gen-clk-mt6768.py SAMSUNG_CLK_MT6768_C OUT_DIR
writes OUT_DIR/{mt6768-clk-ids.h, mt6768-*-tables.h}
"""
import re
import sys

src = open(sys.argv[1]).read()
out = sys.argv[2]


def block(start):
    """the body of the array that starts with `start`"""
    i = src.index(start)
    j = src.index("{", i) + 1
    depth, k = 1, j
    while depth:
        depth += {"{": 1, "}": -1}.get(src[k], 0)
        k += 1
    return src[j:k - 1]


def calls(text, names):
    """macro calls NAME(args...) in text, args split at the top level"""
    res = []
    for m in re.finditer(r"\b(%s)\(" % "|".join(names), text):
        k, depth, args, cur = m.end(), 1, [], ""
        while depth:
            c = text[k]
            if c == "(":
                depth += 1
            elif c == ")":
                depth -= 1
                if not depth:
                    break
            if c == "," and depth == 1:
                args.append(cur.strip())
                cur = ""
            else:
                cur += c
            k += 1
        args.append(cur.strip())
        res.append((m.group(1), [re.sub(r"\s+", " ", a) for a in args]))
    return res


def strip_comments(t):
    return re.sub(r"/\*.*?\*/", "", t, flags=re.S)


# register offsets of topckgen's CLK_CFG_* names
cfg = dict(re.findall(r"#define (CLK_CFG_\w+)\s+(0x[0-9a-fA-F]+)", src))

fixed = calls(strip_comments(block("struct mtk_fixed_clk fixed_clks[]")), ["FIXED_CLK"])
divs = calls(strip_comments(block("struct mtk_fixed_factor top_divs[]")), ["FACTOR"])
# the muxes as the vendor kernel runs them (MT_MUXPLL_ENABLE: with gates)
mux_text = block("struct mtk_mux top_muxes[]")
mux_text = strip_comments(mux_text.split("#else", 1)[1].split("#endif", 1)[0])
muxes = calls(mux_text, ["MUX_GATE_CLR_SET_UPD_FLAGS", "MUX_GATE_CLR_SET_UPD"])
parents = {n: re.findall(r'"([^"]+)"', b) for n, b in
           re.findall(r"static const char \* const (\w+)\[\] = \{(.*?)\};", src, re.S)}

GATE_RE = r"GATE_\w+?"
top_gates = calls(strip_comments(block("struct mtk_gate top_clks[]")),
                  ["GATE_TOP0", "GATE_TOP1", "GATE_TOP0_DUMMY", "GATE_TOP1_DUMMY"])
ifr_names = ["GATE_IFR%d%s" % (i, d) for i in range(6) for d in ("", "_DUMMY")]
ifr_gates = calls(strip_comments(block("struct mtk_gate ifr_clks[]")), ifr_names)
peri_gates = calls(strip_comments(block("struct mtk_gate peri_clks[]")), ["GATE_PERI", "GATE_PERI_DUMMY"])
apm_gates = calls(strip_comments(block("struct mtk_gate apmixed_clks[]")), ["GATE_APMIXED", "GATE_APMIXED_DUMMY"])
plls = calls(strip_comments(block("struct mtk_pll_data plls[]")), ["PLL"])

# the gate register sets and ops of each vendor macro
ops = {}
for name in ["GATE_TOP0", "GATE_TOP1", "GATE_PERI", "GATE_APMIXED"] + ["GATE_IFR%d" % i for i in range(6)]:
    m = re.search(r"#define %s\(.*?\.regs = &(\w+),.*?\.ops = &(\w+),"
                  % name, src, re.S)
    ops[name] = (m.group(1), m.group(2))
regs = {n: (a, b, c) for n, a, b, c in re.findall(
    r"static const struct mtk_gate_regs (\w+) = \{\s*\.set_ofs = (\w+),\s*"
    r"\.clr_ofs = (\w+),\s*\.sta_ofs = (\w+),", src)}

# a mistake of the vendor table: MSDCPLL's post divider is in its own
# CON1 (0x340, as its PCW), not in MMPLL's (0x320)
plls = [(n, a if a[1] != '"msdcpll"' else a[:8] + ["0x0340"] + a[9:]) for n, a in plls]

ids = {}


def idblock(prefix, names):
    lines = []
    for i, n in enumerate(names):
        lines.append("#define %-40s %d" % (n, i))
    lines.append("#define %-40s %d" % (prefix + "NR_CLK", len(names)))
    return "\n".join(lines)


top_ids = [a[0] for _, a in fixed] + [a[0] for _, a in divs] + \
    [a[0] for _, a in muxes] + [a[0] for _, a in top_gates]
ifr_ids = [a[0] for _, a in ifr_gates]
peri_ids = [a[0] for _, a in peri_gates]
apm_ids = [a[0] for _, a in plls] + [a[0] for _, a in apm_gates]
for l in (top_ids, ifr_ids, peri_ids, apm_ids):
    assert len(l) == len(set(l)), "duplicate ids"

with open(out + "/mt6768-clk-ids.h", "w") as f:
    f.write("/* TOPCKGEN */\n" + idblock("CLK_TOP_", top_ids) + "\n\n")
    f.write("/* INFRACFG_AO */\n" + idblock("CLK_IFR_", ifr_ids) + "\n\n")
    f.write("/* PERICFG */\n" + idblock("CLK_PERI_", peri_ids) + "\n\n")
    f.write("/* APMIXEDSYS */\n" + idblock("CLK_APMIXED_", apm_ids) + "\n")


def gate_lines(gates, regname):
    out_l = []
    for macro, a in gates:
        base = macro.replace("_DUMMY", "")
        r, o = ops[base]
        flags = "CLK_IS_CRITICAL" if macro.endswith("_DUMMY") else "0"
        out_l.append("\tGATE_MTK_FLAGS(%s, %s, %s, &%s, %s, &%s, %s),"
                     % (a[0], a[1], a[2], regname(r), a[3], o, flags))
    return "\n".join(out_l)


def regs_lines(names):
    s = ""
    for r in names:
        a, b, c = regs[r]
        s += ("static const struct mtk_gate_regs %s = {\n\t.set_ofs = %s,\n"
              "\t.clr_ofs = %s,\n\t.sta_ofs = %s,\n};\n\n" % (r, a, b, c))
    return s


used_parents = []
for _, a in muxes:
    if a[2] not in used_parents:
        used_parents.append(a[2])

with open(out + "/mt6768-topckgen-tables.h", "w") as f:
    f.write("static const struct mtk_fixed_clk top_fixed_clks[] = {\n")
    for _, a in fixed:
        f.write("\tFIXED_CLK(%s),\n" % ", ".join(a))
    f.write("};\n\nstatic const struct mtk_fixed_factor top_divs[] = {\n")
    for _, a in divs:
        f.write("\tFACTOR(%s),\n" % ", ".join(a))
    f.write("};\n\n")
    for p in used_parents:
        f.write("static const char * const %s[] = {\n" % p)
        f.write("".join('\t"%s",\n' % x for x in parents[p]))
        f.write("};\n\n")
    f.write("static const struct mtk_mux top_muxes[] = {\n")
    for macro, a in muxes:
        a = [cfg.get(x, x) for x in a]
        if macro.endswith("FLAGS"):
            a[-1] = a[-1] + " | CLK_SET_RATE_PARENT"
        f.write("\t%s(%s),\n" % (macro, ", ".join(a)))
    f.write("};\n\n")
    f.write(regs_lines(["top0_cg_regs", "top1_cg_regs"]))
    f.write("static const struct mtk_gate top_clks[] = {\n%s\n};\n"
            % gate_lines(top_gates, lambda r: r))

with open(out + "/mt6768-infra_ao-tables.h", "w") as f:
    f.write(regs_lines(["ifr%d_cg_regs" % i for i in range(6)]))
    f.write("static const struct mtk_gate infra_ao_clks[] = {\n%s\n};\n"
            % gate_lines(ifr_gates, lambda r: r))

with open(out + "/mt6768-pericfg-tables.h", "w") as f:
    f.write(regs_lines(["peri_cg_regs"]))
    f.write("static const struct mtk_gate peri_clks[] = {\n%s\n};\n"
            % gate_lines(peri_gates, lambda r: r))

with open(out + "/mt6768-apmixedsys-tables.h", "w") as f:
    f.write("static const struct mtk_pll_data plls[] = {\n")
    for _, a in plls:
        # mainline's en_mask is for bits besides the enable bit (pll_en_bit)
        a = a[:4] + ["0"] + a[5:]
        f.write("\tPLL(%s),\n" % ", ".join(a))
    f.write("};\n\n")
    f.write(regs_lines(["apmixed_cg_regs"]))
    f.write("static const struct mtk_gate apmixed_clks[] = {\n%s\n};\n"
            % gate_lines(apm_gates, lambda r: r))

# every parent named must be some clock of ours, or one the DT provides
names = {a[1].strip('"') for _, a in fixed + divs + muxes + top_gates +
         ifr_gates + peri_gates + apm_gates + plls}
wanted = set()
for _, a in divs + top_gates + ifr_gates + peri_gates + apm_gates:
    wanted.add(a[2].strip('"'))
for _, a in fixed:
    if a[2] != "NULL":
        wanted.add(a[2].strip('"'))
for p in used_parents:
    wanted.update(parents[p])
print("parents not defined here:", " ".join(sorted(wanted - names)))
print("clocks: top %d, infra_ao %d, peri %d, apmixed %d" %
      (len(top_ids), len(ifr_ids), len(peri_ids), len(apm_ids)))
