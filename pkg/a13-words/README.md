# a13-words: word suggestions and autocorrection for the on-screen keyboard

Our own engine (C, about 1650 lines with the test tool) for the phone's keyboard: three suggestions
over the keys, next-word prediction, typo correction, and the user's own words.
It runs as its own process on the session bus; the keyboard never waits for
it (INTEGRATION.md). Russian first, with a small English list. No neural
network; no network access; nothing typed is stored except word counts.

## How it works
- **Level 1: the word list.** 230 000 words (200 000 Russian, 30 000 English)
  in a frequency trie, mmap'd read-only from one file
  (`/usr/share/a13-words/words.a13w`, 25 MB). Each node stores the best
  unigram cost in its subtree; children are sorted by it.
- **Typo correction, layout-aware.** The typed letters are matched against the
  trie with a weighted Damerau-Levenshtein DP, one row per trie depth, searched
  depth-first with branch-and-bound (subtree bound = best unigram in the
  subtree − α·lowest reachable edit cost). Costs come from the real key
  geometry of our ЙЦУКЕН and QWERTY layouts (osk-layouts/ru.json, us.json):
  a neighbouring key 0.45-0.6, a far key 1.0, a missed letter 0.9 (a doubled
  letter 0.45, ь/ъ 0.55, a hyphen 0.4), an extra letter 1.0 (the same key twice
  0.45, a neighbour 0.6), two letters swapped 0.65, and cheap Russian spelling
  slips (о/а 0.55, е/и 0.6, ш/щ 0.5, voiced/unvoiced pairs 0.75 …). The edit
  budget grows with the typed length (0 for one letter, 1.0 for 4-6, 1.3 for
  7+). The DP is banded (only cells still within budget are computed). It is
  "SymSpell-like" in purpose (bounded edit distance, candidates by frequency)
  but searches the trie instead of a delete index: a delete-2 index for 230k
  words would be ~10 M entries, far over the memory target, and it cannot do
  prefix completion of a mistyped prefix.
  First an exact-prefix pass fills the pool, which makes the bound tight for
  the typo pass.
- **Level 2: context.** Pruned bigram (≤32 successors per word) and trigram
  (≤12 per pair) lists. Ranking is a linear interpolation
  P = 0.45·P3 + 0.35·P2 + 0.20·P1 (weights tuned on held-out text), times
  exp(−α·edit cost), α = 4 nats per cost unit, and 3 nats more against a
  mistyped prefix of only 1-3 letters (too little to trust a correction). The successor lists also
  feed candidates directly (next word with nothing typed, and context words
  that fit the typed letters).
- **Wrong layout.** Latin letters typed on the QWERTY keys of a Russian word
  («ghbdtn») are offered as the Russian word («привет»), never auto-replaced.
- **Autocorrect** is offered (index in the signal) only when the typed word is
  not a known word, the field allows it, the best candidate is a whole-word
  correction within budget and its score beats an unknown word's prior
  (ln P = −16) by 1 nat. The keyboard applies it on space and undoes it on
  backspace.
- **Case.** Words are stored in lower case with flags: a name («Анна») and
  an acronym («США») come out right; the typed capitals and typed «ё» are
  kept; a sentence start gets a capital.
- **Learning: counts only.** `Learn(word)` adds one to the word's count; an
  unknown word is suggested after two uses. P1 = 0.75·P_corpus +
  0.25·count/(total+500). Up to 5000 words, the least used dropped first.
  Never from password, PIN, hidden or sensitive fields (`NO_LEARN`; the
  keyboard sends the field's purpose). The list is plain text the user can
  read, edit or delete: `~/.local/share/a13-words/learned.txt`
  (`word<TAB>count`, −1 = never suggest).

## Numbers (a desktop PC, one thread: `tools/eval-all.sh`, `tools/load.js`)
| | Tatoeba ru | Common Voice ru | Wikipedia ru | Tatoeba en |
|-|-|-|-|-|
| next word, top-1 / top-3 | 18.6 / 28.7 % | 14.2 / 22.1 % | 14.4 / 23.2 % | 19.8 / 31.9 % |
| after 2 letters, top-1 / top-3 | 48.3 / 57.1 % | 37.5 / 45.5 % | 35.3 / 41.8 % | 57.2 / 68.4 % |
| keystroke savings (top-3 tap) | 43.8 % | 41.7 % | 39.7 % | 48.0 % |
| one typo: right word top-1 / top-3 | 85.2 / 93.9 % | 86.4 / 94.7 % | 87.2 / 94.9 % | 85.1 / 94.1 % |
| one typo: autocorrect right / wrong | 63.4 / 3.6 % | 57.0 / 3.2 % | 53.0 / 2.4 % | 73.5 / 4.8 % |
| correct word changed by autocorrect | 0.05 % | 0.06 % | 0.13 % | 0.04 % |
| engine time per key, mean / p99 / max | 19 / 118 / 234 µs | 23 / 127 / 276 µs | 25 / 124 / 475 µs | 10 / 50 / 109 µs |

- Daemon over D-Bus (GJS client, one call at a time, 250 000 calls): round
  trip p50 0.19 ms, p99 0.39 ms; daemon CPU 53 µs per call (engine + sd-bus).
- Memory: 3.8 MB resident at start; 28 MB after 250 000 calls, of which 27 MB
  is the shared read-only word file and libraries (page cache, reclaimable)
  and 1.1 MB private.
- Disk: 25.0 MB data + 68 KB daemon + 68 KB test tool (aarch64).
- **Cortex-A55 estimate** (not measured; no phone in this batch): 10-12× the
  host time for this branchy, pointer-chasing code at 1.8-2.0 GHz in-order →
  engine ~0.2-0.3 ms mean, ~1.2-1.6 ms p99, ~5 ms worst case; plus ~0.4 ms of
  sd-bus. Within the 2 ms per key target at p99. A slow answer never blocks a
  key: calls are fire-and-forget and a burst is coalesced to the newest. On the
  phone the same tools run with the aarch64 build (`make arm`).

## Files
- `engine/engine.c` (the search and ranking), `engine/learn.c` (the learned
  list), `engine/text.c` (letter codes, UTF-8), `engine/daemon.c` (sd-bus
  service), `engine/cli.c` (query, evaluation, timing).
- `data/prep.py` (corpus text → tokenised sentences, train/test split),
  `data/build.py` (counts, pruning, trie, the binary file),
  `data/build-data.sh` (download from the official sources, prep, build),
  `data/seed-ru.txt` (our own list of everyday chat words the corpora
  under-count, e.g. «привет», «щас»).
- `dist/systemd/` (user unit and D-Bus activation file), `dist/overlay/` (the
  installed tree for the image).
- `tools/test-client.js` (D-Bus functional test), `tools/load.js` (D-Bus load
  and round trip), `tools/eval-all.sh` (quality on held-out text).

## Build
```
make                 # host: build/host/a13-words, a13-words-cli (needs libsystemd-dev)
make arm             # aarch64: aarch64-linux-gnu-gcc -mcpu=cortex-a55, libsystemd-dev:arm64
data/build-data.sh DLDIR WORKDIR build-tmp/words.a13w     # ~3 min, needs python3-numpy
make install-arm DESTDIR=dist/overlay DATA=build-tmp/words.a13w
```
`B=DIR` builds into DIR instead of `build/`. The image does not take a prebuilt
binary: `image/build-rootfs.sh` runs `make arm` (into `out/a13-words/build`)
when its `WORDS=` data file is there and matches the sum it knows; the units
and these docs come from `image/overlay`. Neither the data file nor the
downloads are in git.
The data file is built, not written by hand. Its sources and their licences are
in LICENSES.md; the derived data is CC BY-SA 4.0.

Note for the repository: its `.gitignore` ignores `src/`, `dl/` and `*.bin` at
any depth; that is why the sources are in `engine/` and the data file is
`words.a13w`.

## Data format (v2)
Little-endian, sections 8-byte aligned, all read in place from the mmap:
header (magic `A13WORD1`, version, counts, 14 section offsets, file size);
word string offsets; string pool (letter codes 1-60, 0-terminated); word flags;
word unigram cost (u16, −ln P·256); trie arrays (first child u32, word id+1 |
letter<<24 u32, child count u8, subtree best cost u8 = −ln P·16); bigram
offsets per word and entries (u32 = successor<<12 | −ln P·128); trigram
contexts grouped by the previous word (offsets per word, the word before as
u32, sorted), their offsets and entries. See data/build.py.
