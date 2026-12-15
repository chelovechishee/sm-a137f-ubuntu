#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Quality and per-call time on the held-out text (never seen by build.py).
#   tools/eval-all.sh CLI DATA PREPDIR
CLI=${1:-build/host/a13-words-cli}; DATA=${2:-build-tmp/words.a13w}; P=${3:-build-tmp}
for set in "tat 5000 ru" "cv 2000 ru" "wiki 2000 ru" "eng 3000 en"; do
    set -- $set
    echo "== $1 (held out, first $2 sentences)"
    "$CLI" "$DATA" eval "$P/$1.test" "$2" "$3" 2>/dev/null
done
