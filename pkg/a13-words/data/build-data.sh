#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Builds words.a13w from the openly licensed corpora named in LICENSES.md.
# Downloads only from the official sources; everything downloaded is data,
# read by our own scripts with python3 -I, never executed.
#
#   data/build-data.sh DLDIR WORKDIR OUT
#   DLDIR   an empty directory of its own for the downloads (~440 MB)
#   WORKDIR scratch space for the tokenised text (~1.2 GB)
#   OUT     the data file (about 25 MB)
# Needs: curl, python3 with numpy. Takes ~4 min on a desktop (16 threads).
set -eu
DL=$1; WORK=$2; OUT=$3
HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$DL" "$WORK"

# name|URL|sha256 of the copy used for the shipped data (2026-11-30). The sources
# are refreshed upstream (Tatoeba weekly, the wiki "latest" dump monthly), so a
# new download may differ: then the script warns and goes on.
SOURCES='
rus_sentences.tsv.bz2|https://downloads.tatoeba.org/exports/per_language/rus/rus_sentences.tsv.bz2|15cfc4b5b3fea2d653db4cf673a69000333d51b845809cf05a6ee6021c931782
eng_sentences.tsv.bz2|https://downloads.tatoeba.org/exports/per_language/eng/eng_sentences.tsv.bz2|00e8f4618f4eadc799a55956af237ed70fdcbd7163151c81711971d71ef40302
cv_ru_sentence-collector.txt|https://raw.githubusercontent.com/common-voice/common-voice/main/server/data/ru/sentence-collector.txt|e0869a008310c452f63fd02e4d52f8abc58df2de73e558c486719161e3ad1b87
ruwiki-latest-pages-articles1.xml-p1p224167.bz2|https://dumps.wikimedia.org/ruwiki/latest/ruwiki-latest-pages-articles1.xml-p1p224167.bz2|91200035870b36561342eb09cf3b3a4e39b57804a7d868c069eac91db5350b2c
'
echo "$SOURCES" | while IFS='|' read -r name url sum; do
    [ -n "$name" ] || continue
    if [ ! -s "$DL/$name" ]; then
        echo "download $url"
        curl -sSfL --proto '=https' -o "$DL/$name.part" "$url"
        mv "$DL/$name.part" "$DL/$name"
    fi
    have=$(sha256sum "$DL/$name" | cut -d' ' -f1)
    [ "$have" = "$sum" ] || echo "warning: $name differs from the copy used on 2026-11-30 (upstream refresh)"
done

python3 -I "$HERE/prep.py" "$DL" "$WORK" --wiki-max-mtok 80
python3 -I "$HERE/build.py" "$WORK" "$OUT"
sha256sum "$OUT"
