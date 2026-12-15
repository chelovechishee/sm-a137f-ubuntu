#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The public repository, made from a commit of this one: a git repository
# of its own, ready for `git push` (docs/publishing.md). Nothing is pushed
# and nothing here is changed: this repository is only read.
#
#   tools/export-public.sh [COMMIT]      COMMIT: HEAD by default
#
# OUT (default out/public/REPO, REPO from tools/public-names.sh):
#   - not there yet: the first version. The tree of COMMIT, the public one
#     (tools/make-public-tree.sh: no out/, owner/, notes, firmware...), in
#     a new repository with one commit and its tag; its history begins
#     there.
#   - a clone of the public repository (later versions): its tree is
#     replaced by the new one, and one commit and a tag go on top.
# The commit: author and committer A13_GH_NAME <A13_GH_EMAIL> (the
# tablet's public commits), the date of COMMIT written in UTC (DATE=
# another, anything `date -d` reads), the message the version (CHANGELOG.md
# of COMMIT): the first one "Ubuntu 26.04 on the Samsung Galaxy A13
# (SM-A137F), version X.Y.Z", the later ones its heading "X.Y.Z — title";
# then "Co-Authored-By: Claude <noreply@anthropic.com>". The tag vTAG
# (annotated, its heading as the text; TAG with "-" for "~"). The remote
# origin is A13_GH_REMOTE.
#
# Stops when make-public-tree.sh has a FAIL, when a file names another
# repository than tools/public-names.sh's, or when the version's tag is in
# OUT already. Its REVIEW lines are kept in OUT's sibling REPO.review.
set -euo pipefail
T=$(cd "$(dirname "$0")/.." && pwd)
. "$T/tools/public-names.sh"
. "$T/tools/a13-version.sh"
die() { echo "export-public: $*" >&2; exit 1; }
case ${1:-} in -h|--help) sed -n '3,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;; esac
[ $# -le 1 ] || die "usage: tools/export-public.sh [COMMIT]"
COMMIT=${1:-HEAD}
OUT=$(realpath -m "${OUT:-$T/out/public/$A13_GH_REPO}")
SHA=$(git -C "$T" rev-parse --verify "$COMMIT^{commit}") || die "no commit $COMMIT"

# the version of that commit, not of the work tree
mkdir -p "$T/out"
W=$(mktemp -d "$T/out/.export-XXXXXX")
trap 'rm -rf "$W"' EXIT
git -C "$T" show "$SHA:CHANGELOG.md" > "$W/CHANGELOG.md"
VERSION=$(VERSION='' a13_version "$W") || die "no version in CHANGELOG.md of $SHA"
TAG=$(a13_version_tag "$VERSION")
HEADING=$(sed -n "s/^## \\($(printf '%s' "$VERSION" | sed 's/[.~]/\\&/g')\\b.*\\)$/\\1/p" "$W/CHANGELOG.md" | head -1)
REL=$(git -C "$T" show "$SHA:install.sh" | sed -n 's/^RELEASE=//p')
[ "$REL" = "$VERSION" ] ||
	echo "export-public: note: install.sh installs the image of $REL, CHANGELOG.md is at $VERSION (a version without a new image)" >&2
WHEN=$(git -C "$T" show -s --format=%ct "$SHA")
[ -z "${DATE:-}" ] || WHEN=$(date -d "$DATE" +%s) || die "DATE=$DATE: not a date"
GITDATE="@$WHEN +0000"

echo "== the public tree of $SHA (version $VERSION)"
mkdir -p "$(dirname "$OUT")"
REVIEWLOG=$OUT.review
if ! "$T/tools/make-public-tree.sh" "$SHA" "$W/tree" > "$REVIEWLOG" 2>&1; then
	grep '^FAIL' "$REVIEWLOG" >&2 || tail -5 "$REVIEWLOG" >&2
	die "the export has a FAIL (all of it: $REVIEWLOG)"
fi
tail -1 "$REVIEWLOG"
"$T/tools/public-names.sh" check "$W/tree"

pub() {  # git in OUT as the public author, in UTC
	TZ=UTC GIT_AUTHOR_NAME=$A13_GH_NAME GIT_AUTHOR_EMAIL=$A13_GH_EMAIL \
		GIT_COMMITTER_NAME=$A13_GH_NAME GIT_COMMITTER_EMAIL=$A13_GH_EMAIL \
		GIT_AUTHOR_DATE=$GITDATE GIT_COMMITTER_DATE=$GITDATE \
		git -C "$OUT" -c user.name="$A13_GH_NAME" -c user.email="$A13_GH_EMAIL" \
		-c commit.gpgsign=false -c tag.gpgsign=false "$@"
}
if [ -e "$OUT" ]; then
	[ -d "$OUT/.git" ] || die "$OUT is there and is no git repository: move it away (or OUT=elsewhere)"
	[ -z "$(git -C "$OUT" status --porcelain)" ] || die "$OUT has changes not committed"
	! git -C "$OUT" rev-parse -q --verify "refs/tags/v$TAG" >/dev/null ||
		die "$OUT has the tag v$TAG already: a new version needs a new CHANGELOG.md heading"
	FIRST=0
	git -C "$OUT" rm -rq --ignore-unmatch .
	(cd "$W/tree" && tar -cf - .) | tar -xf - -C "$OUT"
else
	FIRST=1
	mv "$W/tree" "$OUT"
	git -C "$OUT" init -q -b main
	git -C "$OUT" remote add origin "$A13_GH_REMOTE"
fi
pub add -A
if [ "$FIRST" = 1 ]; then
	SUBJECT=${MESSAGE:-"Ubuntu 26.04 on the Samsung Galaxy A13 (SM-A137F), version $VERSION"}
else
	SUBJECT=${MESSAGE:-$HEADING}
	! git -C "$OUT" diff --cached --quiet || die "nothing changed since the last public commit"
fi
pub commit -q -m "$SUBJECT" -m "Co-Authored-By: Claude <noreply@anthropic.com>"
pub tag -a "v$TAG" -m "$HEADING"
echo
git -C "$OUT" log -1 --format='%h %an <%ae> %ad%n    %s' --date=iso-strict
echo "    tag v$TAG: $(git -C "$OUT" tag -n1 "v$TAG" | sed 's/^[^ ]* *//')"
echo "    $(git -C "$OUT" ls-files | wc -l) files, $(git -C "$OUT" rev-list --count HEAD) commit(s), remote $(git -C "$OUT" remote get-url origin)"
echo
echo "Ready in $OUT; nothing was pushed. REVIEW lines: $REVIEWLOG."
echo "To publish (the empty repository $A13_GH_URL made on GitHub first):"
echo "  git -C $OUT push origin main v$TAG"
