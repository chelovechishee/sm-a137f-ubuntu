# SPDX-License-Identifier: GPL-2.0-or-later
"""The local models Settings lists: GGUF files in the package folder and the
person's folder, what each is (read from its header) and whether it fits in
the phone's memory.

  /usr/share/a13-assistant/models/*.gguf     from packages (read-only)
  /usr/share/a13-assistant/model.gguf        the owner's model (his phone only)
  ~/.local/share/a13-assistant/models/*.gguf the person's own (added in Settings)

Fit (DECISION 12-11, ERGONOMIST 3.1):
  need = file size + KV cache at ctx + 150 MB for the server
  too_big  need > MemTotal - 1.5 GB          (not selectable)
  tight    need > MemAvailable now - 500 MB, or > 75 % of the limit above
  fits     otherwise
"""
import os
import struct

from . import config

SERVER_MB = 150
RESERVE_MB = 1536
GGUF_MAGIC = b"GGUF"

FILE_TYPES = {0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 7: "Q8_0", 8: "Q5_0", 9: "Q5_1",
              10: "Q2_K", 11: "Q3_K_S", 12: "Q3_K_M", 13: "Q3_K_L", 14: "Q4_K_S", 15: "Q4_K_M",
              16: "Q5_K_S", 17: "Q5_K_M", 18: "Q6_K", 19: "IQ2_XXS", 20: "IQ2_XS", 21: "Q2_K_S",
              22: "IQ3_XS", 23: "IQ3_XXS", 24: "IQ1_S", 25: "IQ4_NL", 26: "IQ3_S", 27: "IQ3_M",
              28: "IQ2_S", 29: "IQ2_M", 30: "IQ4_XS", 31: "IQ1_M", 32: "BF16", 36: "TQ1_0",
              37: "TQ2_0", 38: "MXFP4"}


def package_dir():
    return os.path.join(config.SHARE, "models")


def user_dir():
    base = os.environ.get("XDG_DATA_HOME") or os.path.join(os.path.expanduser("~"), ".local", "share")
    return os.path.join(base, "a13-assistant", "models")


# ------------------------------------------------------------------ GGUF --
class NotGGUF(ValueError):
    pass


_SCALAR = {0: "<B", 1: "<b", 2: "<H", 3: "<h", 4: "<I", 5: "<i", 6: "<f", 7: "<?", 10: "<Q",
           11: "<q", 12: "<d"}


def _read(f, n):
    b = f.read(n)
    if len(b) != n:
        raise NotGGUF("short")
    return b


def _str(f):
    (n,) = struct.unpack("<Q", _read(f, 8))
    if n > 1 << 20:
        raise NotGGUF("string")
    return _read(f, n).decode("utf-8", "replace")


def _value(f, t):
    if t in _SCALAR:
        fmt = _SCALAR[t]
        return struct.unpack(fmt, _read(f, struct.calcsize(fmt)))[0]
    if t == 8:
        return _str(f)
    if t == 9:
        (it,) = struct.unpack("<I", _read(f, 4))
        (n,) = struct.unpack("<Q", _read(f, 8))
        if it in _SCALAR:  # fixed-size items: skipped at once
            f.seek(struct.calcsize(_SCALAR[it]) * n, 1)
            return None
        for _ in range(n):
            _value(f, it)
        return None
    raise NotGGUF("type %d" % t)


def header(path):
    """the GGUF header's metadata that matters here -> dict; NotGGUF if not one"""
    with open(path, "rb") as f:
        if _read(f, 4) != GGUF_MAGIC:
            raise NotGGUF("magic")
        (ver,) = struct.unpack("<I", _read(f, 4))
        if ver < 2:
            raise NotGGUF("version %d" % ver)
        _n_tensors, n_kv = struct.unpack("<QQ", _read(f, 16))
        kv = {}
        for _ in range(min(n_kv, 100000)):
            key = _str(f)
            (t,) = struct.unpack("<I", _read(f, 4))
            if key.startswith("tokenizer.") and "general.architecture" in kv:
                break   # the big token arrays: everything needed came before
            kv[key] = _value(f, t)
    arch = kv.get("general.architecture") or "?"
    out = {"arch": arch, "name": kv.get("general.name") or "",
           "size_label": kv.get("general.size_label") or "",
           "quant": FILE_TYPES.get(kv.get("general.file_type"), "")}
    for k in ("block_count", "embedding_length", "context_length"):
        out[k] = kv.get("%s.%s" % (arch, k))
    out["head_count"] = kv.get(arch + ".attention.head_count")
    out["head_count_kv"] = kv.get(arch + ".attention.head_count_kv") or out["head_count"]
    out["key_length"] = kv.get(arch + ".attention.key_length")
    out["value_length"] = kv.get(arch + ".attention.value_length")
    return out


def kv_bytes(h, ctx):
    """the f16 KV cache at ctx tokens (an estimate: hybrid models keep less)"""
    try:
        layers = int(h["block_count"])
        heads_kv = int(h["head_count_kv"])
        kdim = int(h.get("key_length") or int(h["embedding_length"]) // int(h["head_count"]))
        vdim = int(h.get("value_length") or kdim)
        return layers * heads_kv * (kdim + vdim) * int(ctx) * 2
    except (TypeError, ValueError, KeyError, ZeroDivisionError):
        return 64 << 20


# ---------------------------------------------------------------- memory --
def meminfo():
    """-> (MemTotal, MemAvailable) in MB"""
    out = {}
    try:
        for line in open("/proc/meminfo"):
            k, v = line.split(":", 1)
            out[k] = int(v.split()[0]) // 1024
    except (OSError, ValueError):
        pass
    return out.get("MemTotal", 0), out.get("MemAvailable", 0)


def verdict(need_mb, total_mb, avail_mb):
    limit = total_mb - RESERVE_MB
    if need_mb > limit:
        return "too_big"
    if need_mb > avail_mb - 500 or need_mb > 0.75 * limit:
        return "tight"
    return "fits"


def describe(path, cfg=None, mem=None):
    cfg = cfg or config.load()
    total, avail = mem or meminfo()
    st = os.stat(path)
    d = {"path": path, "file": os.path.basename(path), "size_mb": st.st_size >> 20,
         "readonly": not os.path.realpath(path).startswith(os.path.realpath(user_dir()) + os.sep)}
    try:
        h = header(path)
    except (OSError, NotGGUF) as e:
        d.update(ok=False, error="not_gguf", detail=str(e)[:80])
        return d
    need = (st.st_size + kv_bytes(h, cfg.ctx)) // (1 << 20) + SERVER_MB
    d.update(ok=True, arch=h["arch"], name=h["name"] or os.path.splitext(d["file"])[0],
             size_label=h["size_label"], quant=h["quant"], need_mb=need,
             verdict=verdict(need, total, avail),
             format=("ft" if os.path.realpath(path) == os.path.realpath(config.shipped_model())
                     else "generic"))
    return d


def listing(cfg=None):
    cfg = cfg or config.load()
    mem = meminfo()
    seen, out = set(), []
    cands = [config.shipped_model()]
    for d in (package_dir(), user_dir()):
        try:
            cands += sorted(os.path.join(d, n) for n in os.listdir(d) if n.lower().endswith(".gguf"))
        except OSError:
            pass
    for p in cands:
        rp = os.path.realpath(p)
        if rp in seen or not os.path.isfile(p):
            continue
        seen.add(rp)
        try:
            d = describe(p, cfg, mem)
        except OSError:
            continue
        d["active"] = rp == os.path.realpath(cfg.model)
        d["shipped"] = d["readonly"]
        out.append(d)
    return {"models": out, "mem_total_mb": mem[0], "mem_available_mb": mem[1],
            "limit_mb": mem[0] - RESERVE_MB, "user_dir": user_dir(),
            "active": cfg.model, "active_present": os.path.isfile(cfg.model)}
