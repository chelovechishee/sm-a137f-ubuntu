#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Our packages into the apt repository that GitHub Pages serves, as the
# tablet's scripts/publish.sh does it (docs/publishing.md): the signed
# repository tree, in a git repository of its own, one commit, ready for
# `git push -f`. Nothing is pushed.
#
#   tools/publish-apt.sh [DEBS]     DEBS: the tested packages (default
#                                   out/a13-repo/debs: a13-repo build)
#
# OUT (default out/apt-pages/APT, APT from tools/public-names.sh): the
# working copy of the published repository. The first run makes it; later
# runs add the new versions to it (a clone of the published one, or the
# one left here), each package keeping its last KEEP (3) versions: what
# tools/a13-repo/a13-repo update, verify and stage do, with REPO=OUT.
#
# KEY: the signing key's full fingerprint; by default the key the release
# image trusts (image/overlay/usr/share/keyrings/a13-archive-keyring.asc),
# whose secret part must be in this PC's gpg. Nothing of the secret key is
# read or written here: gpg signs.
#
# Checked before the commit, beside a13-repo verify: the published
# a13-archive-keyring carries that key and an apt source that points at
# A13_GH_APT_URL (so a phone that installs it gets its updates from the
# Pages repository), and no package is a13-owner.
#
# The commit is an orphan one, the only commit of the branch main (the
# Pages repository keeps no history: old packages do not pile up), by
# A13_GH_NAME in UTC; its message lists the packages. The remote origin is
# A13_GH_APT_REMOTE. Then, on GitHub: Settings > Pages > the branch main,
# the folder / (root).
set -euo pipefail
T=$(cd "$(dirname "$0")/.." && pwd)
. "$T/tools/public-names.sh"
die() { echo "publish-apt: $*" >&2; exit 1; }
case ${1:-} in -h|--help) sed -n '3,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;; esac
DEBS=$(realpath -m "${1:-$T/out/a13-repo/debs}")
OUT=$(realpath -m "${OUT:-$T/out/apt-pages/$A13_GH_APT_REPO}")
KEYASC=$T/image/overlay/usr/share/keyrings/a13-archive-keyring.asc
B=dists/resolute/main/binary-arm64
ls "$DEBS"/*.deb >/dev/null 2>&1 || die "no packages in $DEBS (tools/a13-repo/a13-repo build)"
[ -f "$KEYASC" ] || die "no key at ${KEYASC#"$T"/} (a13-repo set-key)"
KEY=${KEY:-$(gpg --show-keys --with-colons "$KEYASC" 2>/dev/null | awk -F: '$1 == "fpr" { print $10; exit }')}
[[ $KEY =~ ^[0-9A-F]{40}$ ]] || die "KEY: no fingerprint in ${KEYASC#"$T"/}"
gpg --list-secret-keys "$KEY" >/dev/null 2>&1 ||
	die "the secret key $KEY is not in this PC's gpg (${GNUPGHOME:-~/.gnupg}): it stays on the PC and the offline disk"
"$T/tools/public-names.sh" check >/dev/null
SRC_URL=$(sed -n 's/^URIs: *//p' "$T/image/overlay-release/etc/apt/sources.list.d/a13.sources")
[ "$SRC_URL" = "$A13_GH_APT_URL" ] || die "the release's apt source names $SRC_URL, not $A13_GH_APT_URL"

if [ -e "$OUT" ] && [ ! -d "$OUT/.git" ]; then
	die "$OUT is there and is no git repository: move it away (or OUT=elsewhere)"
fi
mkdir -p "$OUT"
[ -d "$OUT/.git" ] || git -C "$OUT" init -q -b main
git -C "$OUT" remote get-url origin >/dev/null 2>&1 || git -C "$OUT" remote add origin "$A13_GH_APT_REMOTE"

echo "== the packages of $DEBS into $OUT, signed by $KEY"
DEBS=$DEBS REPO=$OUT URL=$A13_GH_APT_URL "$T/tools/a13-repo/a13-repo" update "$KEY"
REPO=$OUT URL=$A13_GH_APT_URL "$T/tools/a13-repo/a13-repo" stage "$KEYASC" > "$OUT.stage.log"
grep '^verified' "$OUT.stage.log"

echo "== what a phone takes from it"
K=$OUT/a13-archive-keyring.deb
[ -f "$K" ] || die "no a13-archive-keyring in the repository"
X=$(mktemp -d); trap 'rm -rf "$X"' EXIT
dpkg-deb -x "$K" "$X"
got=$(sed -n 's/^URIs: *//p' "$X/etc/apt/sources.list.d/a13.sources")
[ "$got" = "$A13_GH_APT_URL" ] || die "a13-archive-keyring's apt source names $got, not $A13_GH_APT_URL: build it again"
grep -qx 'Enabled: yes' "$X/etc/apt/sources.list.d/a13.sources" || die "a13-archive-keyring's apt source is not enabled"
kfpr=$(gpg --show-keys --with-colons "$X/usr/share/keyrings/a13-archive-keyring.asc" | awk -F: '$1 == "fpr" { print $10; exit }')
[ "$kfpr" = "$KEY" ] || die "a13-archive-keyring carries the key $kfpr, the repository is signed by $KEY"
echo "  a13-archive-keyring $(dpkg-deb -f "$K" Version): source $got, key $kfpr"
! grep -qx 'Package: a13-owner' "$OUT/$B/Packages" || die "a13-owner is in the repository"

LIST=$(awk '/^Package:/ { p = $2 } /^Version:/ { print p " " $2 }' "$OUT/$B/Packages")
N=$(echo "$LIST" | wc -l)
git -C "$OUT" checkout -q --orphan publish
git -C "$OUT" add -A
TZ=UTC GIT_AUTHOR_NAME=$A13_GH_NAME GIT_AUTHOR_EMAIL=$A13_GH_EMAIL \
	GIT_COMMITTER_NAME=$A13_GH_NAME GIT_COMMITTER_EMAIL=$A13_GH_EMAIL \
	git -C "$OUT" -c commit.gpgsign=false commit -qm "Packages" -m "$LIST"
git -C "$OUT" branch -M main
git -C "$OUT" gc -q --prune=now 2>/dev/null || true
echo
echo "Ready in $OUT ($N packages, $(du -sh --exclude=.git "$OUT" | cut -f1)); nothing was pushed."
echo "To publish (the empty repository $A13_GH_APT_REPO made on GitHub first; then"
echo "Settings > Pages: the branch main, / (root)):"
echo "  git -C $OUT push -f origin main"
echo "Phones read it at $A13_GH_APT_URL"
