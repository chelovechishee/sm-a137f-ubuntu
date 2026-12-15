#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
"""Builds a13-words.bin from the prepared corpora (prep.py output). Own code.

Binary format v2 (little-endian; every section 8-byte aligned; read by engine/engine.c):
  header (packed: magic, u32 version nwords nnodes nbigrams ntrictx ntrigrams nru,
  then u64 section offsets and the file size), word string offsets, string pool (letter codes, 0-terminated),
  word flags (u8), word unigram cost (u16, -ln P * 256),
  trie: child (u32), wc (u32: word id + 1 | code << 24), n (u8), q (u8: subtree
  best cost, -ln P * 16, floor, capped 255),
  bigram: off (u32, nwords + 1), entries (u32: w << 12 | -ln P(w|v) * 128),
  trigram: c1 off (u32, nwords + 1: contexts by the previous word), c2 (u32, the
  word before, sorted within c1), off (u32, nctx + 1), entries.

usage: python3 -I build.py PREPDIR OUT.bin [--ru-vocab N] [--en-vocab N]
"""
import collections, math, os, struct, sys
import numpy as np

RU = 'абвгдежзийклмнопрстуфхцчшщъыьэюя'
EN = 'abcdefghijklmnopqrstuvwxyz'
CODE = {c: i + 1 for i, c in enumerate(RU)}
CODE.update({c: i + 33 for i, c in enumerate(EN)})
CODE['-'] = 59
CODE["'"] = 60
NCODES = 61
BOS, NUM, UNK = 0, 1, 2
F_CAP, F_LAT, F_UPPER = 1, 2, 4
SH = 20                      # bits per word id in n-gram keys
MAXLEN = 24

RU_W = {'tat': 0.50, 'cv': 0.10, 'wiki': 0.40}
# Tatoeba's recurring example characters would otherwise be among the top words
# ("Том" starts thousands of sentences). Their counts are divided by NAME_DIV and
# n-grams through them are dropped.
TAT_NAMES = set('''том тома тому томом томе мэри мэри джон джона джону алиса сами лейла
лейлы лейле лейлу меннад меннада зири скура янни рима бая tom tom's mary mary's john
john's sami layla mennad ziri skura yanni rima baya'''.split())
NAME_DIV = 40
SEED_BOOST = 8.0
EN_W = {'eng': 1.0}


def norm(t):
    return t.lower().replace('ё', 'е')


def encode(w):
    try:
        return bytes(CODE[c] for c in w)
    except KeyError:
        return None


def read_corpus(path):
    with open(path, encoding='utf-8') as f:
        for line in f:
            t = line.split()
            if t:
                yield t


def unigrams(prep, names):
    cnt, cap, low, up, ntok = {}, {}, {}, {}, {}
    for n in names:
        c = collections.Counter()
        cp = collections.Counter(); lw = collections.Counter(); upc = collections.Counter()
        tot = 0
        for toks in read_corpus(os.path.join(prep, n + '.train')):
            tot += len(toks)
            ls = [norm(t) for t in toks]
            c.update(ls)
            if n in ('tat', 'eng'):
                for l in ls:
                    if l in TAT_NAMES:
                        c[l] -= 1 - 1 / NAME_DIV
            for t, l in zip(toks[1:], ls[1:]):
                if t[0].isupper():
                    if len(t) > 1 and t.isupper():
                        upc[l] += 1
                    else:
                        cp[l] += 1
                else:
                    lw[l] += 1
        cnt[n], cap[n], low[n], up[n], ntok[n] = c, cp, lw, upc, tot
        print(f'  {n}: {tot} tokens, {len(c)} types', flush=True)
    return cnt, cap, low, up, ntok


def choose_vocab(cnt, cap, low, up, ntok, weights, maxv, lat):
    names = list(weights)
    ntot = sum(ntok[n] for n in names)
    k = {n: weights[n] * ntot / ntok[n] for n in names}
    eff = collections.Counter()
    for n in names:
        for w, c in cnt[n].items():
            eff[w] += k[n] * c
    for w in SEED:
        if (w[0] in EN) == lat:
            eff[w] = max(eff.get(w, 0), 1.0) * SEED_BOOST
    words = []
    for w, e in eff.most_common():
        if w == '0' or len(w) > MAXLEN:
            continue
        if lat != (w[0] in EN):
            continue
        if encode(w) is None:
            continue
        if len(w) == 1 and w not in ('а', 'в', 'и', 'к', 'о', 'с', 'у', 'я', 'a', 'i'):
            continue
        # junk filter: seen in the everyday corpora, or often enough in the wiki
        conv = sum(cnt[n].get(w, 0) for n in names if n != 'wiki')
        if conv < 2 and w not in SEED and cnt.get('wiki', {}).get(w, 0) < 6:
            continue
        flags = F_LAT if lat else 0
        cp = sum(cap[n].get(w, 0) for n in names)
        lw = sum(low[n].get(w, 0) for n in names)
        upc = sum(up[n].get(w, 0) for n in names)
        tot = cp + lw + upc
        if tot >= 2:
            if upc / tot > 0.6:
                flags |= F_UPPER
            elif (cp + upc) / tot > 0.6:
                flags |= F_CAP
        words.append((w, e, flags))
        if len(words) >= maxv:
            break
    return words, k


def ngram_counts(prep, names, kweights, ids):
    """Weighted bigram and trigram counts as dicts key -> float."""
    bi_all, tri_all = [], []
    for n in names:
        seq = []
        get = ids.get
        for toks in read_corpus(os.path.join(prep, n + '.train')):
            seq.append(BOS)
            names = n in ('tat', 'eng')
            for t in toks:
                l = norm(t)
                if names and l in TAT_NAMES:
                    seq.append(UNK)
                else:
                    seq.append(NUM if t == '0' else get(l, UNK))
        a = np.asarray(seq, dtype=np.int64)
        del seq
        p1 = a[:-1]; c = a[1:]
        ok = (c > UNK) & (p1 != UNK)
        kb, cb = np.unique((p1[ok] << SH) | c[ok], return_counts=True)
        p2 = a[:-2]; p1 = a[1:-1]; c = a[2:]
        ok = (c > UNK) & (p1 != UNK) & (p2 != UNK) & (p1 != BOS)
        kt, ct = np.unique((p2[ok] << (2 * SH)) | (p1[ok] << SH) | c[ok], return_counts=True)
        print(f'  {n}: {len(kb)} bigram, {len(kt)} trigram types', flush=True)
        bi_all.append((kb, cb, kweights[n], n))
        tri_all.append((kt, ct, kweights[n], n))
    return bi_all, tri_all


def merge(parts, minraw):
    """Weighted sum over corpora; keep an n-gram whose raw count reaches minraw[corpus]
    in at least one corpus."""
    keys = np.concatenate([p[0] for p in parts])
    vals = np.concatenate([p[1] * p[2] for p in parts]).astype(np.float64)
    keep = np.concatenate([p[1] >= minraw.get(p[3], 2) for p in parts])
    uk, inv = np.unique(keys, return_inverse=True)
    sums = np.zeros(len(uk)); np.add.at(sums, inv, vals)
    kp = np.zeros(len(uk), dtype=bool); np.logical_or.at(kp, inv, keep)
    return uk, sums, kp


def table(uk, sums, kp, ctx_shift, mask, maxper, minctx, en_from=None, en_max=None):
    """Per-context successor lists: returns dict ctx -> [(w, -lnP)] sorted.
    English contexts (previous word id >= en_from) keep at most en_max."""
    ctx = uk >> ctx_shift
    w = uk & mask
    # context totals over all n-grams (pruned or not)
    uc, cinv = np.unique(ctx, return_inverse=True)
    tot = np.zeros(len(uc)); np.add.at(tot, cinv, sums)
    p = sums / tot[cinv]
    out = {}
    sel = np.nonzero(kp & (tot[cinv] >= minctx))[0]
    for i in sel:
        out.setdefault(int(ctx[i]), []).append((int(w[i]), -math.log(p[i])))
    for c in out:
        out[c].sort(key=lambda x: x[1])
        m = maxper
        if en_from is not None and (c & mask) >= en_from:
            m = en_max
        del out[c][m:]
    return out


class Trie:
    def __init__(self):
        self.ch = [dict()]
        self.word = [0]
        self.best = [65535]

    def add(self, codes, wid, q):
        n = 0
        if q < self.best[n]:
            self.best[n] = q
        for c in codes:
            nx = self.ch[n].get(c)
            if nx is None:
                nx = len(self.ch)
                self.ch.append(dict()); self.word.append(0); self.best.append(65535)
                self.ch[n][c] = nx
            n = nx
            if q < self.best[n]:
                self.best[n] = q
        self.word[n] = wid + 1

    def flatten(self):
        """BFS order, children contiguous and sorted by best cost."""
        order = [0]
        code = {0: 0}
        child = {}
        i = 0
        while i < len(order):
            n = order[i]; i += 1
            kids = sorted(self.ch[n].items(), key=lambda kv: (self.best[kv[1]], kv[0]))
            child[n] = len(order)
            for c, k in kids:
                code[k] = c
                order.append(k)
        newid = {n: j for j, n in enumerate(order)}
        N = len(order)
        a_child = np.zeros(N, dtype='<u4'); a_wc = np.zeros(N, dtype='<u4')
        a_n = np.zeros(N, dtype='u1'); a_q = np.zeros(N, dtype='u1')
        for j, n in enumerate(order):
            a_child[j] = child[n] if self.ch[n] else 0
            a_wc[j] = self.word[n] | (code[n] << 24)
            a_n[j] = len(self.ch[n])
            a_q[j] = min(255, self.best[n] // 16)
        return a_child, a_wc, a_n, a_q


def pack_lists(lists, n):
    off = np.zeros(n + 1, dtype='<u4')
    ent = []
    for c in range(n):
        off[c] = len(ent)
        for w, cost in lists.get(c, []):
            ent.append((w << 12) | min(4095, int(round(cost * 128))))
    off[n] = len(ent)
    return off, np.asarray(ent, dtype='<u4')


SEED = set()


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, 'seed-ru.txt'), encoding='utf-8') as f:
        for line in f:
            if not line.startswith('#'):
                SEED.update(norm(w) for w in line.split())
    prep, out = sys.argv[1], sys.argv[2]
    ru_v = int(sys.argv[sys.argv.index('--ru-vocab') + 1]) if '--ru-vocab' in sys.argv else 200000
    en_v = int(sys.argv[sys.argv.index('--en-vocab') + 1]) if '--en-vocab' in sys.argv else 30000
    ru_names = [n for n in RU_W if os.path.exists(os.path.join(prep, n + '.train'))]
    en_names = [n for n in EN_W if os.path.exists(os.path.join(prep, n + '.train'))]
    ru_w = {n: RU_W[n] for n in ru_names}
    s = sum(ru_w.values()); ru_w = {n: v / s for n, v in ru_w.items()}

    print('unigrams', flush=True)
    cnt, cap, low, up, ntok = unigrams(prep, ru_names + en_names)
    ru_words, ru_k = choose_vocab(cnt, cap, low, up, ntok, ru_w, ru_v, False)
    en_words, en_k = choose_vocab(cnt, cap, low, up, ntok, EN_W, en_v, True)
    print(f'vocab: {len(ru_words)} ru, {len(en_words)} en', flush=True)

    # ids: 0 BOS, 1 NUM, 2 UNK, then ru by frequency, then en
    words = [('<s>', 0, 0), ('<num>', 0, 0), ('<unk>', 0, 0)] + ru_words + en_words
    ids = {w: i for i, (w, _, _) in enumerate(words)}
    nw = len(words)
    assert nw < (1 << SH)
    q16 = np.full(nw, 65535, dtype='<u2')
    for lang_words in (ru_words, en_words):
        tot = sum(e for _, e, _ in lang_words)
        for w, e, _ in lang_words:
            q16[ids[w]] = min(65534, int(round(-math.log(e / tot) * 256)))
    flags = np.asarray([f for _, _, f in words], dtype='u1')

    print('n-grams', flush=True)
    kw = dict(ru_k); kw.update(en_k)
    bi_parts, tri_parts = ngram_counts(prep, ru_names + en_names, kw, ids)
    minraw_bi = {'tat': 2, 'cv': 2, 'eng': 2, 'wiki': 3}
    minraw_tri = {'tat': 2, 'cv': 2, 'eng': 3, 'wiki': int(os.environ.get('TRI_WIKI', 5))}
    bk, bs, bkp = merge(bi_parts, minraw_bi)
    mask = (1 << SH) - 1
    bi = table(bk, bs, bkp, SH, mask, int(os.environ.get('BI_MAX', 32)), int(os.environ.get('BI_CTX', 3)),
               len(ru_words) + 3, int(os.environ.get('EN_BI_MAX', 12)))
    del bk, bs, bkp
    tk, ts, tkp = merge(tri_parts, minraw_tri)
    tri = table(tk, ts, tkp, SH, mask, int(os.environ.get('TRI_MAX', 12)), int(os.environ.get('TRI_CTX', 4)),
                len(ru_words) + 3, int(os.environ.get('EN_TRI_MAX', 6)))
    del tk, ts, tkp
    print(f'bigram ctx {len(bi)} entries {sum(map(len, bi.values()))}; '
          f'trigram ctx {len(tri)} entries {sum(map(len, tri.values()))}', flush=True)

    print('trie', flush=True)
    trie = Trie()
    pool = bytearray()
    woff = np.zeros(nw, dtype='<u4')
    for i, (w, _, _) in enumerate(words):
        woff[i] = len(pool)
        if i > UNK:
            cod = encode(w)
            pool += cod
            trie.add(cod, i, int(q16[i]))
        pool += b'\0'
    t_child, t_wc, t_n, t_q = trie.flatten()
    bi_off, bi_ent = pack_lists(bi, nw)
    # contexts sorted by (previous word, the one before): key = c2 << 20 | c1
    tkeys = sorted(tri, key=lambda k: ((k & mask) << SH) | (k >> SH))
    tc1off = np.zeros(nw + 1, dtype='<u4')
    tc2 = np.zeros(len(tkeys), dtype='<u4')
    tri_off = np.zeros(len(tkeys) + 1, dtype='<u4')
    tent = []
    for j, k in enumerate(tkeys):
        tc2[j] = k >> SH
        tri_off[j] = len(tent)
        for w, cost in tri[k]:
            tent.append((w << 12) | min(4095, int(round(cost * 128))))
    tri_off[len(tkeys)] = len(tent)
    c1s = np.asarray([k & mask for k in tkeys], dtype=np.int64)
    tc1off[:] = np.searchsorted(c1s, np.arange(nw + 1), side='left')
    tri_ent = np.asarray(tent, dtype='<u4')

    sections = [woff.tobytes(), bytes(pool), flags.tobytes(), q16.tobytes(),
                t_child.tobytes(), t_wc.tobytes(), t_n.tobytes(), t_q.tobytes(),
                bi_off.tobytes(), bi_ent.tobytes(), tc1off.tobytes(), tc2.tobytes(),
                tri_off.tobytes(), tri_ent.tobytes()]
    HDR = 256
    offs = []
    pos = HDR
    for sct in sections:
        offs.append(pos)
        pos += (len(sct) + 7) & ~7
    hdr = struct.pack('<8sIIIIIII', b'A13WORD1', 2, nw, len(t_child), len(bi_ent),
                      len(tkeys), len(tri_ent), len(ru_words) + 3)
    hdr += struct.pack('<%dQ' % len(offs), *offs) + struct.pack('<Q', pos)
    hdr = hdr.ljust(HDR, b'\0')
    with open(out + '.tmp', 'wb') as f:
        f.write(hdr)
        for sct in sections:
            f.write(sct)
            f.write(b'\0' * (((len(sct) + 7) & ~7) - len(sct)))
    os.replace(out + '.tmp', out)
    print(f'wrote {out}: {pos} bytes; words {nw}, nodes {len(t_child)}, '
          f'bigrams {len(bi_ent)}, trigram ctx {len(tkeys)}, trigrams {len(tri_ent)}')


if __name__ == '__main__':
    main()
