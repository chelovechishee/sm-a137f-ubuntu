#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
"""Corpus preparation for a13-words (own code).

Reads the downloaded corpora (untrusted data: parsed, never executed) and writes
one tokenised sentence per line, tokens separated by spaces, original case kept,
numbers as "0".  Every corpus is split into train and test (held out) by a hash.

usage: python3 -I prep.py DLDIR OUTDIR [--wiki-max-mtok N]
"""
import bz2, hashlib, html, multiprocessing as mp, os, re, sys
import xml.etree.ElementTree as ET

# ---- tokenizer: must match engine/engine.c parse_before() and engine/text.c -------------------------------------------
CYR = 'а-яёА-ЯЁ'
LAT = 'a-zA-Z'
WORD_RE = re.compile(
    r"[%s]+(?:-[%s]+)*|[%s]+(?:['’-][%s]+)*|\d+(?:[.,:]\d+)*|[.!?…]+" % (CYR, CYR, LAT, LAT))
END = set('.!?…')
# stress marks and soft hyphens would split words
STRIP = {0x301: None, 0x300: None, 0xad: None}


def sentences_tokens(text):
    """Yield token lists, one per sentence."""
    cur = []
    text = text.translate(STRIP)
    for m in WORD_RE.finditer(text):
        t = m.group(0)
        c = t[0]
        if c in END:
            if cur:
                yield cur
                cur = []
        elif c.isdigit():
            cur.append('0')
        else:
            cur.append(t.replace('’', "'"))
    if cur:
        yield cur


def is_test(key, pct):
    h = hashlib.blake2b(key.encode('utf-8'), digest_size=4).digest()
    return int.from_bytes(h, 'little') % 1000 < pct * 10


# ---- wiki markup removal ------------------------------------------------------------
RX_COMMENT = re.compile(r'<!--.*?-->', re.S)
RX_REF = re.compile(r'<ref[^>]*/>|<ref[^>]*>.*?</ref>', re.S | re.I)
RX_DROPTAG = re.compile(r'<(math|gallery|code|pre|source|syntaxhighlight|timeline|score|chem|poem|imagemap|graph|mapframe|templatedata)\b[^>]*>.*?</\1>', re.S | re.I)
RX_TAG = re.compile(r'<[^>]{0,200}>')
RX_TPL = re.compile(r'\{\{[^{}]*\}\}')
RX_TABLE = re.compile(r'\{\|[^{}]*?\|\}', re.S)
RX_LINK_PIPE = re.compile(r'\[\[([^\[\]|]*)\|([^\[\]]*)\]\]')
RX_LINK = re.compile(r'\[\[([^\[\]|]*)\]\]')
RX_FILE = re.compile(r'\[\[(?:Файл|File|Изображение|Image|Категория|Category|[a-z\-]{2,12}):[^\[\]]*\]\]', re.I)
RX_EXT = re.compile(r'\[(?:https?:)?//[^\s\]]+\s*([^\]]*)\]')
RX_QUOTES = re.compile(r"'{2,}")


def clean_wiki(t):
    t = RX_COMMENT.sub(' ', t)
    t = RX_REF.sub(' ', t)
    t = RX_DROPTAG.sub(' ', t)
    for _ in range(8):
        n = RX_TPL.sub(' ', t)
        if n == t:
            break
        t = n
    for _ in range(4):
        n = RX_TABLE.sub(' ', t)
        if n == t:
            break
        t = n
    for _ in range(4):
        n = RX_FILE.sub(' ', t)
        n = RX_LINK_PIPE.sub(r'\2', n)
        n = RX_LINK.sub(r'\1', n)
        if n == t:
            break
        t = n
    t = RX_EXT.sub(r'\1', t)
    t = RX_TAG.sub(' ', t)
    t = RX_QUOTES.sub('', t)
    t = html.unescape(t)
    out = []
    for line in t.split('\n'):
        s = line.strip()
        if not s or s[0] in '|!{}=[<' or s.startswith('__'):
            continue
        s = s.lstrip('*#:; ')
        # a paragraph line; lists and headings dropped above
        if len(s) < 20:
            continue
        out.append(s)
    return '\n'.join(out)


def wiki_worker(item):
    title, text = item
    lines = []
    for para in clean_wiki(text).split('\n'):
        for toks in sentences_tokens(para):
            if len(toks) >= 3:
                lines.append(' '.join(toks))
    return title, lines


def wiki_pages(path):
    ns_tag = None
    title = None
    ns = None
    for ev, el in ET.iterparse(bz2.open(path, 'rb'), events=('end',)):
        tag = el.tag.rsplit('}', 1)[-1]
        if tag == 'title':
            title = el.text or ''
        elif tag == 'ns':
            ns = el.text
        elif tag == 'text':
            txt = el.text or ''
            if ns == '0' and not txt.lstrip().lower().startswith(('#перенаправление', '#redirect')):
                yield title, txt
        elif tag == 'page':
            el.clear()


def prep_wiki(src, outdir, max_mtok):
    tr = open(os.path.join(outdir, 'wiki.train'), 'w', encoding='utf-8')
    te = open(os.path.join(outdir, 'wiki.test'), 'w', encoding='utf-8')
    ntok = 0
    with mp.Pool(max(2, (os.cpu_count() or 4) - 4)) as pool:
        for title, lines in pool.imap(wiki_worker, wiki_pages(src), chunksize=16):
            f = te if is_test(title, 1) else tr
            for l in lines:
                f.write(l + '\n')
                ntok += l.count(' ') + 1
            if ntok > max_mtok * 1e6:
                pool.terminate()
                break
    tr.close(); te.close()
    return ntok


def prep_lines(name, lines, outdir, pct):
    tr = open(os.path.join(outdir, name + '.train'), 'w', encoding='utf-8')
    te = open(os.path.join(outdir, name + '.test'), 'w', encoding='utf-8')
    seen = set()
    test = []
    ntok = 0
    for line in lines:
        line = line.strip()
        if not line:
            continue
        for toks in sentences_tokens(line):
            s = ' '.join(toks)
            if is_test(line, pct):
                test.append(s)
            else:
                seen.add(s.lower())
                tr.write(s + '\n')
                ntok += len(toks)
    # a test sentence that also occurs in train (Tatoeba has many duplicates) is dropped
    for s in test:
        if s.lower() not in seen:
            te.write(s + '\n')
    tr.close(); te.close()
    return ntok


def tsv_text(path):
    with bz2.open(path, 'rt', encoding='utf-8', errors='replace') as f:
        for line in f:
            p = line.rstrip('\n').split('\t')
            if len(p) >= 3:
                yield p[2]


def main():
    dl, out = sys.argv[1], sys.argv[2]
    max_mtok = 80
    if '--wiki-max-mtok' in sys.argv:
        max_mtok = float(sys.argv[sys.argv.index('--wiki-max-mtok') + 1])
    os.makedirs(out, exist_ok=True)
    which = os.environ.get('PREP', 'tat,cv,eng,wiki').split(',')
    if 'tat' in which:
        print('tatoeba ru', prep_lines('tat', tsv_text(os.path.join(dl, 'rus_sentences.tsv.bz2')), out, 3), flush=True)
    if 'cv' in which:
        with open(os.path.join(dl, 'cv_ru_sentence-collector.txt'), encoding='utf-8', errors='replace') as f:
            print('common voice ru', prep_lines('cv', f, out, 5), flush=True)
    if 'eng' in which:
        print('tatoeba en', prep_lines('eng', tsv_text(os.path.join(dl, 'eng_sentences.tsv.bz2')), out, 3), flush=True)
    if 'wiki' in which:
        print('wiki ru', prep_wiki(os.path.join(dl, 'ruwiki-latest-pages-articles1.xml-p1p224167.bz2'), out, max_mtok), flush=True)


if __name__ == '__main__':
    main()
