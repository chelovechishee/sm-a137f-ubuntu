# Licences of the data (written before any download, 2026-11-30)

The engine's code is our own, written for this project; it follows the repository's
licence, GPL-2.0-or-later (LICENSE and REUSE.toml at the repository's root). Nothing in
`src/` is copied from another project.

The shipped data (`words.a13w`, 25.0 MB) are word-frequency tables and pruned n-gram counts
derived from the corpora below. The derived data are distributed under
**CC BY-SA 4.0**, with the attributions in "Attribution" below. Reasons:
- Wikipedia text is CC BY-SA 4.0 (and GFDL); an adaptation must stay BY-SA.
- Tatoeba (CC BY 2.0 FR) may be adapted under any licence that keeps attribution,
  so BY-SA 4.0 is allowed.
- Common Voice sentences are CC0: no conditions.
Word counts are arguably not copyrightable at all; we still treat them as an
adaptation and follow the strictest licence of the inputs.

## Candidates (checked 2026-11-30 against the official pages)

| # | Source | Licence | Official URL | Size | Decision |
|---|--------|---------|--------------|------|----------|
| 1 | Tatoeba, Russian sentences (`rus_sentences.tsv.bz2`, ~1M short sentences, everyday language) | CC BY 2.0 FR ("These files are released under CC BY 2.0 FR", tatoeba.org/en/downloads) | https://downloads.tatoeba.org/exports/per_language/rus/rus_sentences.tsv.bz2 | 15.7 MB (2026-11-28) | **Use** (main source for n-grams: short conversational sentences) |
| 2 | Tatoeba, English sentences (`eng_sentences.tsv.bz2`) | CC BY 2.0 FR | https://downloads.tatoeba.org/exports/per_language/eng/eng_sentences.tsv.bz2 | 25.0 MB | **Use** (the small English list) |
| 3 | Mozilla Common Voice, Russian Sentence Collector (`server/data/ru/sentence-collector.txt`) | CC0 1.0 (repo README: sentence text in /server/data from the Sentence Collector is "released under a CC0 public domain" licence; the repository code is MPL 2.0, not used) | https://raw.githubusercontent.com/common-voice/common-voice/main/server/data/ru/sentence-collector.txt | 5.3 MB | **Use** (only this file; `highsource-*` and `bakwc1.txt` skipped because their origin is not stated) |
| 4 | Russian Wikipedia dump, first part (`ruwiki-latest-pages-articles1.xml-p1p224167.bz2`, 2026-11-02) | CC BY-SA 4.0 and GFDL (dumps.wikimedia.org/legal.html) | https://dumps.wikimedia.org/ruwiki/latest/ruwiki-latest-pages-articles1.xml-p1p224167.bz2 | 395 MB | **Use** (vocabulary breadth and inflected forms; weighted low against the conversational sources) |
| 5 | Russian Wikipedia, full dump | CC BY-SA 4.0 / GFDL | https://dumps.wikimedia.org/ruwiki/latest/ruwiki-latest-pages-articles.xml.bz2 | 6.0 GB | Not used: part 1 is enough for a 200k-word vocabulary |
| 6 | Russian Wikinews dump | CC BY 2.5 / 4.0 | https://dumps.wikimedia.org/ruwikinews/latest/ | 1.1 GB | Not used: size, mostly bot stubs |
| 7 | OpenCorpora (dictionary and corpus) | CC BY-SA 3.0 | https://opencorpora.org/?page=downloads | - | Not used: the official site serves an empty nginx page today, export URLs give 404; no mirror is "official" |
| 8 | Leipzig Corpora Collection (wortschatz.uni-leipzig.de) | Terms could not be read (bot wall); known as CC BY-NC for many corpora | - | - | **Rejected**: non-commercial / unclear |
| 9 | hermitdave/FrequencyWords (OpenSubtitles 2018 counts) | List says CC BY-SA 4.0, but the upstream subtitles have no clear licence | - | - | **Rejected**: upstream rights unclear |
| 10 | Russian National Corpus frequency dictionary (Lyashevskaya, Sharov) | No redistribution licence | - | - | **Rejected** |
| 11 | hunspell-ru (already in the image) | LGPL/BSD-like, but no frequencies | - | - | Not used (no ranking; AUTOCORRECT.md) |

All downloads go into their own new directory in the scratchpad
(`.../scratchpad/A2e/dl/`), are treated as untrusted data and are read only by our
own scripts with `python3 -I` (nothing in them is executed).

## Attribution (ships with the data, also in /usr/share/doc/a13-words/)

    a13-words data: word frequencies and n-gram counts derived from
    - Tatoeba (https://tatoeba.org), sentences in Russian and English,
      CC BY 2.0 FR, by the Tatoeba contributors;
    - Mozilla Common Voice Sentence Collector, Russian, CC0 1.0;
    - Russian Wikipedia (https://ru.wikipedia.org), dump of 2026-11-02,
      CC BY-SA 4.0, by the Wikipedia contributors.
    Changes: text tokenised and lower-cased, counted, pruned; no sentences
    are stored. The derived data are licensed CC BY-SA 4.0
    (https://creativecommons.org/licenses/by-sa/4.0/).

## Learned data on the phone
The user's own learned words are kept in `~/.local/share/a13-words/learned.txt`
(word and count, plain text, nothing else). They never leave the phone and are not
part of any package.

## What was downloaded (2026-11-30, after this file was written)
Only the four "Use" sources above, from the URLs above, into
`scratchpad/A2e/dl/` (its own directory; parsed by `data/prep.py` with
`python3 -I`, nothing executed):

| file | bytes | sha256 |
|------|-------|--------|
| rus_sentences.tsv.bz2 (Tatoeba export of 2026-11-28) | 15 696 613 | 15cfc4b5b3fea2d653db4cf673a69000333d51b845809cf05a6ee6021c931782 |
| eng_sentences.tsv.bz2 (Tatoeba export of 2026-11-28) | 24 962 674 | 00e8f4618f4eadc799a55956af237ed70fdcbd7163151c81711971d71ef40302 |
| cv_ru_sentence-collector.txt (Common Voice, main branch) | 5 251 568 | e0869a008310c452f63fd02e4d52f8abc58df2de73e558c486719161e3ad1b87 |
| ruwiki-latest-pages-articles1.xml-p1p224167.bz2 (dump of 2026-11-02) | 395 247 525 | 91200035870b36561342eb09cf3b3a4e39b57804a7d868c069eac91db5350b2c |

Used: all of Tatoeba ru (6.8 M tokens) and en (15.3 M), Common Voice ru
(0.37 M), the first 76.5 M tokens of the Wikipedia part (articles only,
markup removed by our own cleaner). `data/seed-ru.txt` is our own word list
(no source).
