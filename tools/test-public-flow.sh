#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The publication tried on this PC before anything is published
# (docs/publishing.md): the public repository, the release files and the
# apt repository served on 127.0.0.1 as GitHub will serve them, then what a
# stranger's PC and a phone do with them. No device is touched, nothing
# needs root, nothing leaves the PC but the optional apt downloads from
# Ubuntu's archive (UBUNTU=1).
#
#   tools/test-public-flow.sh RELEASE_DIR
#
# RELEASE_DIR: the files of the GitHub release (tools/make-release.sh:
#   out/release/vTAG). PUBLIC: the public repository (default
#   out/public/REPO, tools/export-public.sh). APT: the Pages repository
#   (default out/apt-pages/APT, tools/publish-apt.sh). STATUS: the dpkg
#   status file of a release image (ROOTFS/var/lib/dpkg/status) for the
#   apt simulation; without it only the repository is read. UBUNTU=1 (the
#   default with STATUS): Ubuntu's archive for arm64 too
#   (ports.ubuntu.com, read only), so that apt resolves Ubuntu's
#   dependencies of our packages. PORT: 8765. W: the work directory
#   (out/public-flow, emptied first; the release files are hard links).
#
# The steps, each PASS or FAIL:
#   1. the release's assets: SHA256SUMS names exactly the files to attach,
#      each matches, each under GitHub's 2 GiB; NOTES.md is the text;
#   2. `git clone` of the public repository over http (git's dumb
#      protocol), its one commit and its tag, author and date in UTC;
#   3. install.sh's own download step (copied out of the clone's
#      install.sh, run as it is): its default address is the GitHub
#      release of tools/public-names.sh; from the local copy it downloads
#      and checks every file; a damaged file is refused;
#   4. apt as a phone without our source (the Pages repository's
#      instructions): the key package by its fixed name, its apt source
#      with the one change a test needs (URIs), apt update with the
#      signature checked by that key; with STATUS, apt -s full-upgrade and
#      the install of each feature from the image's state, under the
#      image's own pins.
set -euo pipefail
T=$(cd "$(dirname "$0")/.." && pwd)
. "$T/tools/public-names.sh"
. "$T/tools/a13-version.sh"
die() { echo "test-public-flow: $*" >&2; exit 1; }
case ${1:-} in ''|-h|--help) sed -n '3,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 1 ;; esac
REL=$(realpath "$1")
PUBLIC=$(realpath -m "${PUBLIC:-$T/out/public/$A13_GH_REPO}")
APT=$(realpath -m "${APT:-$T/out/apt-pages/$A13_GH_APT_REPO}")
STATUS=${STATUS:+$(realpath "$STATUS")}
UBUNTU=${UBUNTU:-${STATUS:+1}}
PORT=${PORT:-8765}
W=$(realpath -m "${W:-$T/out/public-flow}")
[ -f "$REL/SHA256SUMS" ] || die "$REL has no SHA256SUMS (tools/make-release.sh)"
[ -d "$PUBLIC/.git" ] || die "no public repository at $PUBLIC (tools/export-public.sh)"
[ -f "$APT/dists/resolute/InRelease" ] || die "no apt repository at $APT (tools/publish-apt.sh)"
H=http://127.0.0.1:$PORT
pass=0 fail=0
PASS() { echo "PASS  $*"; pass=$((pass + 1)); }
FAIL() { echo "FAIL  $*"; fail=$((fail + 1)); }
step() { printf '\n== %s\n' "$*"; }

rm -rf "$W"
mkdir -p "$W/www" "$W/log"
SERVER=
trap '[ -z "$SERVER" ] || kill "$SERVER" 2>/dev/null || true' EXIT

# --- what is served -----------------------------------------------------------
# the public version's tag; the release whose image install.sh installs
# (RELEASE=: it moves only with a new image, so it may be an older one)
TAGV=$(git -C "$PUBLIC" describe --tags --exact-match HEAD 2>/dev/null) || die "$PUBLIC: HEAD has no tag"
RELEASE=$(git -C "$PUBLIC" show HEAD:install.sh | sed -n 's/^RELEASE=//p')
TAG=$(a13_version_tag "$RELEASE")
RTAGV=v$TAG
[ "$(basename "$REL")" = "$RTAGV" ] ||
	die "install.sh of $TAGV installs the release $RTAGV, but $REL is $(basename "$REL")"
git clone -q --bare "$PUBLIC" "$W/www/$A13_GH_REPO.git"
git -C "$W/www/$A13_GH_REPO.git" update-server-info
D=$W/www/$A13_GH_REPO/releases/download/$RTAGV
mkdir -p "$D"
for f in "$REL"/*; do
	[ "$(basename "$f")" = NOTES.md ] || ln "$f" "$D/" 2>/dev/null || cp "$f" "$D/"
done
mkdir -p "$W/www/$A13_GH_APT_REPO"
(cd "$APT" && find . -path ./.git -prune -o -type f -print0 | cpio -0pdl --quiet "$W/www/$A13_GH_APT_REPO")
# a damaged copy of the release: one byte of the kernel changed
B=$W/www/damaged/releases/download/$RTAGV
mkdir -p "$B"
for f in "$D"/*; do ln "$f" "$B/"; done
rm "$B/boot-kernel.gz"; cp "$D/boot-kernel.gz" "$B/"
printf 'X' | dd of="$B/boot-kernel.gz" bs=1 seek=100 conv=notrunc status=none
python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$W/www" > "$W/log/http.log" 2>&1 &
SERVER=$!
for _ in $(seq 50); do curl -fsS -o /dev/null "$H/" 2>/dev/null && break; sleep 0.2; done
curl -fsS -o /dev/null "$H/" || die "the local server did not start (PORT=$PORT taken?)"
echo "serving $W/www at $H (pid $SERVER)"

# --- 1. the release's assets ---------------------------------------------------
step "1. the release $RTAGV: its assets (public version $TAGV)"
mapfile -t SUMS < <(awk '{ print $2 }' "$REL/SHA256SUMS")
mapfile -t FILES < <(cd "$REL" && ls | grep -vx -e SHA256SUMS -e NOTES.md)
if [ "$(printf '%s\n' "${SUMS[@]}" | sort)" = "$(printf '%s\n' "${FILES[@]}" | sort)" ]; then
	PASS "SHA256SUMS names exactly the files to attach: ${FILES[*]} (and SHA256SUMS itself)"
else
	FAIL "SHA256SUMS names: ${SUMS[*]}; the directory holds: ${FILES[*]}"
fi
(cd "$REL" && sha256sum -c --quiet --strict SHA256SUMS) && PASS "every file matches SHA256SUMS" || FAIL "sha256sum -c"
for f in "${FILES[@]}" SHA256SUMS; do
	s=$(stat -c %s "$REL/$f")
	printf '      %-34s %12s bytes\n' "$f" "$s"
	[ "$s" -lt 2147483648 ] || FAIL "$f: over GitHub's 2 GiB a file"
done
[ "${FILES[*]}" = "$(printf '%s\n' "${FILES[@]}" | grep -E "^(rootfs-$TAG\\.img\\.zst|rootfs-$TAG\\.manifest|boot-kernel\\.gz|boot-ramdisk\\.cpio\\.gz|EXPECTED)\$" | tr '\n' ' ' | sed 's/ $//')" ] &&
	PASS "the assets are the ones install.sh and docs/publishing.md name" ||
	FAIL "files beside the expected rootfs-$TAG.img.zst, rootfs-$TAG.manifest, boot-kernel.gz, boot-ramdisk.cpio.gz, EXPECTED"
[ -s "$REL/NOTES.md" ] && PASS "NOTES.md, the release text: $(head -1 "$REL/NOTES.md")" || FAIL "no NOTES.md"

# --- 2. git clone ---------------------------------------------------------------
step "2. git clone $H/$A13_GH_REPO.git (for $A13_GH_URL)"
C=$W/clone/$A13_GH_REPO
if git clone -q "$H/$A13_GH_REPO.git" "$C" 2> "$W/log/clone.log"; then
	PASS "cloned: $(git -C "$C" ls-files | wc -l) files"
else
	FAIL "git clone (log/clone.log)"; exit 1
fi
n=$(git -C "$C" rev-list --count HEAD)
git -C "$C" log --format='%an <%ae> %ad / %cn %cd' --date=iso-strict | while read -r l; do echo "      $l"; done
[ "$(git -C "$C" log --format='%an <%ae>|%cn <%ce>' | sort -u)" = "$A13_GH_NAME <$A13_GH_EMAIL>|$A13_GH_NAME <$A13_GH_EMAIL>" ] &&
	PASS "$n commit(s), author and committer $A13_GH_NAME" || FAIL "author or committer is not $A13_GH_NAME <$A13_GH_EMAIL>"
! git -C "$C" log --format='%ad%n%cd' --date=iso-strict | grep -qvE '(\+00:00|Z)$' &&
	PASS "dates in UTC" || FAIL "a date not in UTC"
[ "$(git -C "$C" tag --points-at HEAD)" = "$TAGV" ] && PASS "tag $TAGV on HEAD" || FAIL "no tag $TAGV on HEAD"
for p in owner out .claude backup firmware dl HANDOFF.md SPEC.md PLAN.md; do
	[ ! -e "$C/$p" ] || FAIL "$p is in the public repository"
done
"$C/tools/public-names.sh" check "$C" > "$W/log/names.log" 2>&1 && PASS "$(cat "$W/log/names.log")" ||
	FAIL "the clone names other repositories (log/names.log)"

# --- 3. install.sh's download step ---------------------------------------------
step "3. install.sh's download step, from the clone"
I=$C/install.sh
# install.sh's own lines: its settings (RELEASE= ... PIECE=), its messages,
# and the step "2/6 Release" from fetch() to the end of the checks
{
	echo 'set -euo pipefail'
	sed -n '/^RELEASE=/,/^PIECE=/p' "$I"
	sed -n '/^say() /,/^die() /p' "$I"
	echo 'MODE=install; DRY=1; mkdir -p "$DL" "$W"'
	echo 'echo "URL=$URL"'
	sed -n '/^fetch() {/,/^# a release built on this PC/p' "$I" | sed '$d'
	echo 'echo "downloaded and checked: ${FILES[*]}"'
} > "$W/download-step.sh"
grep -q '^fetch SHA256SUMS$' "$W/download-step.sh" && grep -q 'sha256sum -c' "$W/download-step.sh" ||
	FAIL "install.sh's download step was not found where this test looks for it"
sed -n '/^RELEASE=/,/^PIECE=/p' "$I" > "$W/install-settings.sh"
TOP_DEFAULT=$(cd "$C" && env -u A13_RELEASE_URL A13_DL="$W/dl-default" bash -c '. "$1"; echo "$URL"' - "$W/install-settings.sh")
want=$A13_GH_URL/releases/download/$RTAGV
[ "$TOP_DEFAULT" = "$want" ] && PASS "install.sh downloads from $TOP_DEFAULT" ||
	FAIL "install.sh's default address is $TOP_DEFAULT, not $want"
[ "$TAGV" = "$RTAGV" ] && PASS "install.sh's RELEASE=$RELEASE: the image of this version" ||
	echo "      note: install.sh installs the image of $RTAGV; $TAGV comes by apt"
if (cd "$C" && A13_RELEASE_URL=$H/$A13_GH_REPO/releases/download/$RTAGV A13_DL=$W/dl bash "$W/download-step.sh") \
	> "$W/log/download.log" 2>&1; then
	PASS "$(tail -1 "$W/log/download.log")"
else
	FAIL "the download step (log/download.log): $(tail -1 "$W/log/download.log")"
fi
if (cd "$C" && A13_RELEASE_URL=$H/damaged/releases/download/$RTAGV A13_DL=$W/dl-damaged bash "$W/download-step.sh") \
	> "$W/log/download-damaged.log" 2>&1; then
	FAIL "a damaged boot-kernel.gz was taken (log/download-damaged.log)"
else
	PASS "a damaged file is refused: $(grep -m1 'install.sh:' "$W/log/download-damaged.log" | sed 's/^install.sh: //')"
fi
rm -rf "$W/dl" "$W/dl-damaged" "$W/dl-default"

# --- 4. apt ----------------------------------------------------------------------
step "4. apt from $H/$A13_GH_APT_REPO (for $A13_GH_APT_URL)"
R=$W/apt
mkdir -p "$R/root" "$R/sources" "$R/parts" "$R/prefs" "$R/lists/partial" "$R/cache/archives/partial"
# the Pages page's own instructions: the key package by its fixed name
curl -fsS -o "$R/a13-archive-keyring.deb" "$H/$A13_GH_APT_REPO/a13-archive-keyring.deb" &&
	PASS "a13-archive-keyring.deb by its fixed name ($(dpkg-deb -f "$R/a13-archive-keyring.deb" Version))" ||
	FAIL "no $A13_GH_APT_REPO/a13-archive-keyring.deb"
curl -fsS "$H/$A13_GH_APT_REPO/" | grep -q "$A13_GH_APT_URL/a13-archive-keyring.deb" &&
	PASS "index.html points at $A13_GH_APT_URL" || FAIL "index.html does not name $A13_GH_APT_URL"
[ -f "$W/www/$A13_GH_APT_REPO/.nojekyll" ] && PASS ".nojekyll (GitHub Pages serves the files as they are)" || FAIL "no .nojekyll"
dpkg-deb -x "$R/a13-archive-keyring.deb" "$R/root"
SRC=$R/root/etc/apt/sources.list.d/a13.sources
[ "$(sed -n 's/^URIs: *//p' "$SRC")" = "$A13_GH_APT_URL" ] && PASS "its apt source: $A13_GH_APT_URL" ||
	FAIL "its apt source names $(sed -n 's/^URIs: *//p' "$SRC")"
# the one change of a test: the address; the key is the package's
sed -e "s|^URIs: .*|URIs: $H/$A13_GH_APT_REPO|" \
	-e "s|^Signed-By: .*|Signed-By: $R/root/usr/share/keyrings/a13-archive-keyring.asc|" "$SRC" > "$R/sources/a13.sources"
if [ "${UBUNTU:-}" = 1 ]; then
	cat > "$R/sources/ubuntu.sources" <<-EOF
	Types: deb
	URIs: http://ports.ubuntu.com/ubuntu-ports/
	Suites: resolute resolute-updates resolute-security
	Components: main restricted universe multiverse
	Architectures: arm64
	Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
	EOF
fi
# the image's own pins (the +a13 builds above Ubuntu's, kernels kept out)
cp "$C"/image/overlay/etc/apt/preferences.d/*.pref "$R/prefs/" 2>/dev/null || true
if [ -n "$STATUS" ]; then cp "$STATUS" "$R/status"; else : > "$R/status"; fi
cat > "$R/apt.conf" <<-EOF
APT::Architecture "arm64";
APT::Architectures { "arm64"; };
Dir::Etc::sourcelist "/dev/null";
Dir::Etc::sourceparts "$R/sources";
Dir::Etc::parts "$R/parts";
Dir::Etc::preferences "/dev/null";
Dir::Etc::preferencesparts "$R/prefs";
Dir::Etc::trusted "/dev/null";
Dir::Etc::trustedparts "$R/parts";
Dir::State::Lists "$R/lists";
Dir::State::status "$R/status";
Dir::Cache "$R/cache";
Dir::Log "$R";
Debug::NoLocking "1";
Acquire::Languages "none";
APT::Get::List-Cleanup "0";
EOF
export APT_CONFIG=$R/apt.conf LC_ALL=C
if timeout 600 apt-get -q update > "$W/log/apt-update.log" 2>&1 &&
	! grep -qE '^(Err|W|E):' "$W/log/apt-update.log"; then
	PASS "apt update: signatures good (by a13-archive-keyring's key alone)"
else
	FAIL "apt update (log/apt-update.log): $(grep -m2 -E '^(Err|W|E):' "$W/log/apt-update.log" | tr '\n' ' ')"
fi
apt-cache policy a13-archive-keyring a13-support a13-kernel a13-desktop libmutter-18-0 > "$W/log/apt-policy.log" 2>&1 || true
sed -n '/^[a-z0-9]/p; /Installed:/p; /Candidate:/p' "$W/log/apt-policy.log" | sed 's/^/      /'
grep -A3 '^a13-support:' "$W/log/apt-policy.log" | grep -q "Candidate: [0-9]" &&
	PASS "a13-support has a candidate from the repository" || FAIL "no candidate for a13-support"
# a key that is not ours: the repository must be refused
cp "$R/sources/a13.sources" "$R/a13.sources.good"
mkdir -p "$R/gnupg-wrong" && chmod 700 "$R/gnupg-wrong"
gpg --batch --quiet --homedir "$R/gnupg-wrong" --passphrase '' --pinentry-mode loopback \
	--quick-gen-key 'test only <test@example.invalid>' ed25519 sign never 2>/dev/null
gpg --batch --quiet --homedir "$R/gnupg-wrong" --export --armor > "$R/wrong.asc"
sed "s|^Signed-By: .*|Signed-By: $R/wrong.asc|" "$R/a13.sources.good" > "$R/sources/a13.sources"
mv "$R/sources/ubuntu.sources" "$R/ubuntu.sources.off" 2>/dev/null || true
rm -rf "$R/lists-good"; mv "$R/lists" "$R/lists-good"; mkdir -p "$R/lists/partial"
timeout 120 apt-get -q update > "$W/log/apt-update-wrong-key.log" 2>&1 || true
grep -qE 'NO_PUBKEY|not signed|is not signed|EXPKEYSIG|BADSIG|NO_PUBKEY' "$W/log/apt-update-wrong-key.log" &&
	PASS "with another key apt refuses the repository" || FAIL "a wrong key was not refused (log/apt-update-wrong-key.log)"
gpgconf --homedir "$R/gnupg-wrong" --kill gpg-agent 2>/dev/null || true
rm -rf "$R/lists" "$R/gnupg-wrong"; mv "$R/lists-good" "$R/lists"
cp "$R/a13.sources.good" "$R/sources/a13.sources"
mv "$R/ubuntu.sources.off" "$R/sources/ubuntu.sources" 2>/dev/null || true
if [ -n "$STATUS" ]; then
	apt-get -s -q full-upgrade > "$W/log/apt-full-upgrade.log" 2>&1 && ok=1 || ok=0
	ours=$(grep '^Inst ' "$W/log/apt-full-upgrade.log" | grep -cE "\\[|\\(" || true)
	a13=$(grep -E '^Inst ' "$W/log/apt-full-upgrade.log" | grep -E "a13|\+a13" | sed 's/^Inst /      /' || true)
	echo "$a13"
	rm_n=$(grep -c '^Remv ' "$W/log/apt-full-upgrade.log" || true)
	[ "$ok" = 1 ] && PASS "apt -s full-upgrade from the image: $ours to install or upgrade, $rm_n removed (log/apt-full-upgrade.log)" ||
		FAIL "apt -s full-upgrade: $(grep -m2 '^E:' "$W/log/apt-full-upgrade.log" | tr '\n' ' ')"
	[ "$rm_n" = 0 ] || grep '^Remv ' "$W/log/apt-full-upgrade.log" | sed 's/^/      /'
	for p in $(awk '/^Package: a13-(feature|lang)-/ { print $2 }' "$R"/lists/*_binary-arm64_Packages 2>/dev/null | sort -u); do
		if apt-get -s -q install "$p" > "$W/log/apt-install-$p.log" 2>&1; then
			PASS "apt -s install $p: $(grep -c '^Inst ' "$W/log/apt-install-$p.log") packages"
		elif src=$(apt-cache show "$p" 2>/dev/null | sed -n 's/^Depends: //p' | head -1 | grep -oE 'a13-source-[a-z0-9-]+'); then
			# a feature of a third party's repository (a13-source-NAME
			# adds it on the phone): not reachable from this simulation
			echo "NOTE  apt -s install $p: needs the repository that $src adds (a third party's): not simulated"
		else
			FAIL "apt -s install $p: $(grep -m1 -E '^E:|Depends:' "$W/log/apt-install-$p.log")"
		fi
	done
fi
unset APT_CONFIG

echo
echo "$pass PASS, $fail FAIL (logs: $W/log)"
[ "$fail" = 0 ]
