#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The public repository's files, exported from a commit of this one into a
# plain directory, then checked (docs/publishing.md).
#
#   tools/make-public-tree.sh [COMMIT] DIR      COMMIT: HEAD by default
#
# It only reads this repository (git rev-parse, git archive, git ls-tree):
# no branch, commit, ref or reflog here is changed, and DIR gets no .git.
# The public history begins with a `git init` in DIR (or in a clone of it),
# by hand.
#
# Left out of DIR: the paths of EXCLUDE below (what the maintainer keeps to
# himself: notes, dumps, firmware, downloads, build trees; none of it should
# be tracked, so each one found is reported too), and the trees of PRIVATE_TREES,
# tracked on purpose and never published (owner/: the maintainer's own
# package, owner/README.md). A file of a private tree found in the export
# anyway, by its path or by its contents (the same git blob elsewhere), is a
# FAIL.
#
# The checks, each FAIL or REVIEW with the file and line:
#   - binary files (a NUL byte or not text), except the ones of
#     BINARY_OK, reviewed by hand; any file over 1 MB;
#   - files by name that only firmware, images, archives or models have;
#   - private keys, SSH public keys;
#   - e-mail addresses other than the GitHub noreply ones and the
#     placeholders of example.com/org and .invalid (systemd's unit@x.service
#     names are not addresses);
#   - phone numbers (a + and 10 digits or more; 11-digit numbers that
#     start with 7 or 8);
#   - home directories (/home/NAME/; /home/user/ and /home/USER/ are
#     placeholders);
#   - what only makes sense on this PC, shown for review: addresses of a
#     private network (the phone's USB network 172.16.42.x and the
#     documentation range 192.0.2.x aside) and the maintainer's notes
#     named (out/agents/, HANDOFF, ROADMAP);
#   - an AI model named (tools/a13-model-names.sh: a model, its hub, its
#     quantisation; the engine identifiers only in the code that needs
#     them);
#   - PRIVATE: a file of extended regular expressions, one per line, that
#     must never be in a public file (names, host names, places); keep it
#     outside the repository (default ~/.config/a13/private-patterns). A
#     match is reported by file and line, never by its text.
# Exit status 0: no FAIL. REVIEW lines want a look before publishing.
set -euo pipefail
T=$(cd "$(dirname "$0")/.." && pwd)
if [ $# = 2 ]; then COMMIT=$1; DIR=$2; elif [ $# = 1 ]; then COMMIT=HEAD; DIR=$1; else
	sed -n '3,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 1
fi
PRIVATE=${PRIVATE:-$HOME/.config/a13/private-patterns}
# tools/samfus.py: the maintainer's own firmware downloader (it needs a key
# of Samsung's client, not ours to hand out); the README names Bifrost
EXCLUDE=(out backup firmware dl src diag SPEC.md PLAN.md HISTORY.md HANDOFF.md .claude tools/samfus.py)
# tracked here, never exported: owner/ (a13-owner, the maintainer's phone)
PRIVATE_TREES=(owner)
# binary files of ours, looked at by hand: path globs
BINARY_OK=(
	'image/overlay/usr/share/a13/chrome-ext/*.crx'	# our extension, packed (image/chrome)
	'*.png' '*.jpg' '*.ogg' '*.oga' '*.wav'			# our pictures and sounds
)
SHA=$(git -C "$T" rev-parse --verify "$COMMIT^{commit}")
[ ! -e "$DIR" ] || [ -z "$(ls -A "$DIR")" ] || { echo "$DIR is not empty" >&2; exit 1; }
mkdir -p "$DIR"
DIR=$(realpath "$DIR")
git -C "$T" archive --format=tar "$SHA" | tar -x -C "$DIR"

fail=0 review=0
FAIL() { echo "FAIL    $*"; fail=$((fail + 1)); }
REVIEW() { echo "REVIEW  $*"; review=$((review + 1)); }

for p in "${EXCLUDE[@]}"; do
	if git -C "$T" ls-tree --name-only "$SHA" -- "$p" | grep -q .; then
		REVIEW "$p is tracked; left out of the export"
	fi
	rm -rf "${DIR:?}/$p"
done
for p in "${PRIVATE_TREES[@]}"; do rm -rf "${DIR:?}/$p"; done

cd "$DIR"
mapfile -d '' FILES < <(find . -type f -printf '%P\0' | sort -z)
echo "export of $SHA: ${#FILES[@]} files in $DIR"

# the private trees: not there by path, and none of their files' contents
# elsewhere (a copy under another name); the empty file aside
for p in "${PRIVATE_TREES[@]}"; do
	[ ! -e "$p" ] || FAIL "$p: a private tree in the export"
	for f in "${FILES[@]}"; do
		case $f in "$p"/*) FAIL "$f: a file of the private tree $p/" ;; esac
	done
done
for f in "${FILES[@]}"; do
	case $f in *a13-owner*) FAIL "$f: named like the private package a13-owner" ;; esac
done
mapfile -t PRIVATE_BLOBS < <(git -C "$T" ls-tree -r "$SHA" -- "${PRIVATE_TREES[@]}" |
	awk '$2 == "blob" && $3 != "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391" { print $3 }' | sort -u)
if [ ${#PRIVATE_BLOBS[@]} -gt 0 ] && [ ${#FILES[@]} -gt 0 ]; then
	while read -r _ f; do
		FAIL "$f: the contents of a file of a private tree (${PRIVATE_TREES[*]})"
	done < <(paste -d ' ' <(printf '%s\n' "${FILES[@]/#/$DIR/}" | git hash-object --no-filters --stdin-paths) \
		<(printf '%s\n' "${FILES[@]}") | grep -F -f <(printf '%s \n' "${PRIVATE_BLOBS[@]}"))
fi

ok_binary() {
	local g
	for g in "${BINARY_OK[@]}"; do
		# shellcheck disable=SC2053
		[[ $1 == $g ]] && return 0
	done
	return 1
}
TEXT=()
for f in "${FILES[@]}"; do
	size=$(stat -c %s "$f")
	[ "$size" -le 1048576 ] || FAIL "$f: $((size / 1024)) KB, over 1 MB"
	case ${f,,} in
		*.img|*.img.*|*.bin|*.fw|*.hcf|*.mbn|*.elf|*.lz4|*.zst|*.xz|*.gz|*.tar|*.tar.*|*.md5|*.zip|*.7z|*.gguf|*.onnx|*.tflite|*.pt|*.safetensors|*.so|*.so.*|*.ko|*.deb|*.apk|*.a13w)
			FAIL "$f: a firmware, image, archive, model or build product by its name" ;;
	esac
	if [ "$size" -gt 0 ] && { head -c 65536 "$f" | grep -qaP '\x00' || ! grep -qI . "$f"; }; then
		if ok_binary "$f"; then
			REVIEW "$f: binary ($size bytes), on the list of reviewed ones"
		else
			FAIL "$f: binary ($size bytes)"
		fi
		continue
	fi
	TEXT+=("$f")
done

scan() {  # LEVEL WHAT REGEX [grep options, -E by default]: each match by file and line
	local level=$1 what=$2 re=$3
	shift 3
	[ ${#TEXT[@]} -gt 0 ] || return 0
	while IFS= read -r hit; do
		"$level" "$hit: $what"
	done < <(printf '%s\0' "${TEXT[@]}" | xargs -0 grep -nHo "${@:--E}" -e "$re" 2>/dev/null |
		cut -d: -f1,2 | sort -u)
}
scan FAIL "a private key" 'BEGIN ([A-Z]+ )?PRIVATE[ ]KEY|PuTTY-User-Key-Fil[e]'
scan REVIEW "an SSH public key" '(ssh-(ed25519|rsa|dss)|ecdsa-sha2-nistp[0-9]+) AAAA[0-9A-Za-z+/]{20,}'
# e-mail addresses: each one shown (they are public by nature), the allowed ones not
while IFS= read -r line; do
	addr=${line#*:*:}
	case ${addr,,} in
		*@users.noreply.github.com|noreply@anthropic.com|*@example.com|*@example.org|*@example.net) continue ;;
		*git@github.com|*.invalid|*.service|*.socket|*.timer|*.target|*.mount) continue ;;	# placeholders, systemd units
	esac
	REVIEW "${line%:"$addr"}: an e-mail address <$addr>"
done < <(printf '%s\0' "${TEXT[@]}" | xargs -0 grep -nHoE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' 2>/dev/null | sort -u)
scan REVIEW "a phone number?" '(^|[^0-9A-Za-z_.])(\+[0-9][0-9 ()-]{9,}[0-9]|[78][0-9]{10})($|[^0-9A-Za-z_])'
scan FAIL "a home directory" '/home/(?!user/)[a-z_][a-z0-9_-]*/' -P
scan REVIEW "a private network address (this PC's?)" '(?<![0-9.])(192\.168|10\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01]))\.[0-9]{1,3}\.[0-9]{1,3}(?![0-9])(?<!172\.16\.42\.[0-9])(?<!172\.16\.42\.[0-9]{2})(?<!172\.16\.42\.[0-9]{3})' -P
scan REVIEW "names the maintainer's notes (not public)" 'out/agents/|\bHANDOFF\b|\bROADMAP\b'
# AI models named: by the names of tools/a13-model-names.sh, never by the text
. "$T/tools/a13-model-names.sh"
if [ ${#TEXT[@]} -gt 0 ]; then
	while IFS= read -r -d '' f; do
		left=$(model_hit "$f" "$f")
		[ -z "$left" ] || FAIL "$f: names an AI model ($left; tools/a13-model-names.sh)"
	done < <(printf '%s\0' "${TEXT[@]}" | LC_ALL=C xargs -0 grep -lZaiP -e "$(model_regex)" -- 2>/dev/null)
fi
if [ -s "$PRIVATE" ]; then
	n=0
	while IFS= read -r re; do
		[ -n "$re" ] && [ "${re:0:1}" != "#" ] || continue
		n=$((n + 1))
		scan FAIL "private pattern #$n of $PRIVATE" "$re" -E -i
	done < "$PRIVATE"
	echo "private patterns: $n from $PRIVATE"
else
	REVIEW "no private patterns ($PRIVATE): names, host names and places were not looked for"
fi
echo
echo "$fail FAIL, $review REVIEW"
[ "$fail" = 0 ]
