#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The repository end to end, without root and without the real key:
#  1. a throw-away signing key in a scratch GNUPGHOME (uid says TEST);
#  2. a13-repo build + update + verify into a test repository;
#  3. the refusals: a changed index, a known version with other contents;
#  4. an arm64 Ubuntu Base chroot (user namespace, qemu-user) with the
#     repository as a file: source signed by the TEST key: apt update, the
#     X-A13 fields, `apt install a13-feature-weather`; a13-feature-voice
#     (the shared a13-asr, its model manifest, the bytecode); Waydroid's
#     source package, then a13-feature-android from it (units enabled, the
#     launcher hidden); every other package resolved (apt-get -s);
#  5. the release after the candidate (1.0.0~rc1 -> 1.0.0) through `apt
#     full-upgrade`, a unit the person turned off stays off, purge leaves
#     nothing; a third party's source is not added twice.
#
#   tools/a13-repo/test.sh          # everything in out/a13-repo/test
#   APPS=DIR                        # where gnome-maps +a13 is built (else
#                                   # a13-feature-maps stays unresolvable)
#   ALLOW_UNRESOLVED="PKG..."       # packages known not to resolve yet
# The TEST key is never used for anything published; the whole test
# directory is removed by the next run.
set -euo pipefail
# the candidate's version throughout (a13-repo takes CHANGELOG.md's newest
# otherwise); the release after it says its own
export VERSION=1.0.0~rc1
ROOT=$(realpath "$(dirname "$0")/../..")
T=$ROOT/out/a13-repo/test
A13=$ROOT/tools/a13-repo
step() { echo; echo "== $(date +%H:%M:%S) $*"; }
fail() { echo "TEST FAILED: $*"; exit 1; }

[ ! -d "$T/chroot" ] || "$A13/chroot.sh" "$T/chroot" --delete
rm -rf "$T"
mkdir -p "$T/gnupg" "$T/key"
chmod 700 "$T/gnupg"
export GNUPGHOME=$T/gnupg

step "a throw-away TEST key"
gpg --batch -q --pinentry-mode loopback --passphrase '' \
	--quick-gen-key "A13 TEST repository key, never publish <test@a13.invalid>" ed25519 sign 1y
FPR=$(gpg --with-colons -K | awk -F: '$1 == "fpr" { print $10; exit }')
gpg --export --armor "$FPR" > "$T/key/test-key.asc"
echo "TEST key $FPR"

export DEBS=$T/debs REPO=$T/apt MISSING_APPS=ok
step "build 1.0.0~rc1 (a release candidate)"
VERSION=1.0.0~rc1 "$A13/a13-repo" build
step "build again: the same bytes"
mkdir -p "$T/debs-1"; cp "$T/debs/"*.deb "$T/debs-1/"
VERSION=1.0.0~rc1 "$A13/a13-repo" build 2>/dev/null
for f in "$T"/debs-1/*.deb; do
	cmp -s "$f" "$T/debs/$(basename "$f")" || fail "$(basename "$f") is not reproducible"
done
echo "reproducible: $(ls "$T"/debs-1/*.deb | wc -l) packages byte-identical"

step "the repository"
"$A13/a13-repo" update "$FPR"
"$A13/a13-repo" verify "$T/key/test-key.asc"

step "refusals"
cp -a "$T/apt" "$T/apt-bad"
sed -i 's/^Description: Weather.*/Description: Weather (changed)/' "$T/apt-bad/dists/resolute/main/binary-arm64/Packages"
REPO=$T/apt-bad "$A13/a13-repo" verify "$T/key/test-key.asc" 2>/dev/null && fail "a changed index verified"
echo "ok: a changed index is refused"
rm -rf "$T/apt-bad"
gpg --batch -q --pinentry-mode loopback --passphrase '' --quick-gen-key "A13 OTHER key <other@a13.invalid>" ed25519 sign 1d
OTHER=$(gpg --with-colons -K | awk -F: '$1 == "fpr" && $10 != "'"$FPR"'" { print $10; exit }')
gpg --export --armor "$OTHER" > "$T/key/other.asc"
"$A13/a13-repo" verify "$T/key/other.asc" 2>/dev/null && fail "verified with the wrong key"
echo "ok: another key does not verify it"
mkdir -p "$T/debs-x"
cp "$T/debs/a13-feature-weather_1.0.0~rc1_all.deb" "$T/debs-x/"
d=$(mktemp -d "$T/x.XXXX"); dpkg-deb -R "$T/debs-x/a13-feature-weather_1.0.0~rc1_all.deb" "$d"
sed -i 's/^X-A13-RAM: .*/X-A13-RAM: 1/' "$d/DEBIAN/control"
dpkg-deb --root-owner-group -b "$d" "$T/debs-x/a13-feature-weather_1.0.0~rc1_all.deb" >/dev/null; rm -rf "$d"
DEBS=$T/debs-x "$A13/a13-repo" update "$FPR" 2>/dev/null && fail "a known version with other contents was taken"
echo "ok: 1.0.0~rc1 with other contents is refused"
rm -rf "$T/debs-x"

step "an arm64 chroot with the repository as its source"
mkdir -p "$ROOT/out/a13-repo/chroot-arm64.cache"
ln -sfn "$ROOT/out/a13-repo/chroot-arm64.cache" "$T/chroot.cache"
sed -e 's/^Enabled: no$/Enabled: yes/' -e 's|^URIs: .*|URIs: file:/a13/repo|' \
	-e 's|^Signed-By: .*|Signed-By: /a13/key/test-key.asc|' \
	"$ROOT/image/overlay/etc/apt/sources.list.d/a13.sources" > "$T/key/a13.sources"
in_chroot() { BIND="$T/apt:/a13/repo $T/key:/a13/key" "$A13/chroot.sh" "$T/chroot" arm64 -- "$@"; }
in_chroot bash --norc -euc '
	cp /a13/key/a13.sources /etc/apt/sources.list.d/a13.sources
	apt-get -q update 2>&1 | grep -E "a13|^E:|^W:" || true
	apt-get -q update 2>&1 | grep -qE "^(E|W):" && { echo "apt update complained"; exit 1; }
	echo "-- apt-cache show a13-feature-weather"
	apt-cache show a13-feature-weather | grep -E "^(Package|Version|Depends|Recommends|X-A13|Installed-Size)"
	apt-cache policy a13-feature-weather | sed -n "1,6p"
	echo "-- apt install a13-feature-weather"
	apt-get -y -q install a13-feature-weather > /tmp/install.log 2>&1 || { tail -30 /tmp/install.log; exit 1; }
	grep -E "^(Need to get|After this operation)" /tmp/install.log || true
	dpkg-query -W -f "\${Package} \${Version} \${Status}\n" a13-feature-weather gnome-weather
	echo "-- apt install a13-feature-voice (the shared a13-asr)"
	apt-get -y -q install a13-feature-voice > /tmp/install.log 2>&1 || { tail -30 /tmp/install.log; exit 1; }
	dpkg-query -W -f "\${Package} \${Version} \${Status}\n" a13-feature-voice a13-asr
	ls /usr/share/a13-models 2>/dev/null | grep . && { echo "a model manifest where none is published"; exit 1; }
	echo "no model manifest (the person adds the speech model)"
	[ -d /usr/lib/a13-assistant/py/a13assistant/__pycache__ ] && echo "bytecode made"
	[ -x /usr/libexec/a13-dictation ] && [ -x /usr/lib/a13-assistant/a13-asr ] && echo "dictation and a13-asr in place"
	echo "-- a third party: a13-source-waydroid, then a13-feature-android from its repository"
	apt-get -y -q install a13-source-waydroid >/dev/null 2>&1
	grep -E "^(URIs|Suites|Signed-By)" /etc/apt/sources.list.d/a13-waydroid.sources
	apt-get -q update 2>&1 | grep -iE "waydro|^E:|^W:" || true
	apt-cache policy waydroid | grep -E "Candidate|repo.waydro" | head -3
	apt-get -y -q install a13-feature-android > /tmp/install.log 2>&1 || { tail -30 /tmp/install.log; exit 1; }
	grep -E "^(Need to get|After this operation)" /tmp/install.log || true
	dpkg-query -W -f "\${Package} \${Version} \${Status}\n" a13-feature-android waydroid
	for u in a13-binderfs a13-waydroid-photos a13-waydroid-received a13-waydroid-background; do
		ls /etc/systemd/system/*.wants/$u.service >/dev/null 2>&1 || { echo "$u not enabled"; exit 1; }
	done
	echo "system units enabled"
	ls /etc/systemd/user/*.wants/a13-waydroid-session.service >/dev/null && echo "user unit enabled"
	grep -q "^NoDisplay=true" /usr/local/share/applications/Waydroid.desktop && echo "Waydroid launcher hidden"
	echo "-- every package resolves"
	bad=""
	for p in $(sed -n "s/^Package: //p" /a13/repo/dists/resolute/main/binary-arm64/Packages | sort -u); do
		if apt-get -s -q install "$p" >/tmp/s.log 2>&1; then echo "   $p: resolves"
		else echo "   $p: DOES NOT RESOLVE: $(grep -E "Depends:|E:" /tmp/s.log | head -2 | tr -s " " | tr "\n" " ")"; bad="$bad $p"; fi
	done
	echo "unresolved:$bad" > /tmp/unresolved
	dpkg --audit
'
bad=$(in_chroot cat /tmp/unresolved | sed 's/^unresolved://')
for p in $bad; do
	case " ${ALLOW_UNRESOLVED:-} " in *" $p "*) echo "known: $p does not resolve" ;; *) fail "$p does not resolve" ;; esac
done

step "1.0.0 (the release after the candidate) through apt full-upgrade"
VERSION=1.0.0 "$A13/a13-repo" build 2>/dev/null
VERSION=1.0.0 "$A13/a13-repo" update "$FPR"
"$A13/a13-repo" verify "$T/key/test-key.asc"
in_chroot bash --norc -euc '
	apt-get -q update >/dev/null
	apt-get -y -q full-upgrade > /tmp/up.log 2>&1 || { tail -30 /tmp/up.log; exit 1; }
	dpkg-query -W -f "\${Package} \${Version}\n" a13-feature-weather a13-feature-voice a13-asr a13-feature-android
	for p in a13-feature-weather a13-feature-voice a13-asr a13-feature-android; do
		[ "$(dpkg-query -W -f "\${Version}" $p)" = 1.0.0 ] || { echo "$p not upgraded"; exit 1; }
	done
	ls /etc/systemd/system/*.wants/a13-waydroid-photos.service >/dev/null && echo "units still enabled"
	echo "-- the person turns a unit off; a reinstall keeps it off"
	systemctl disable a13-waydroid-photos.service 2>&1 | grep -v "^Removed" || true
	apt-get -y -q install --reinstall a13-feature-android >/dev/null 2>&1
	! ls /etc/systemd/system/*.wants/a13-waydroid-photos.service >/dev/null 2>&1 && echo "still off: ok"
	echo "-- remove and purge"
	apt-get -y -q purge a13-feature-android a13-feature-voice a13-asr a13-feature-weather >/dev/null 2>&1
	left=""
	for f in /usr/sbin/a13-waydroid-photos /usr/lib/systemd/system/a13-binderfs.service /etc/default/a13-waydroid-photos \
		/usr/local/share/applications/Waydroid.desktop /usr/lib/a13-assistant /etc/a13-assistant.conf; do [ ! -e "$f" ] || left="$left $f"; done
	ls /etc/systemd/system/*.wants/a13-binderfs.service /etc/systemd/user/*.wants/a13-waydroid-session.service 2>/dev/null && left="$left (links)"
	[ -z "$left" ] && echo "purged clean" || { echo "left after purge:$left"; exit 1; }
	apt-get -y -q purge a13-source-waydroid >/dev/null 2>&1
	[ ! -e /etc/apt/sources.list.d/a13-waydroid.sources ] && echo "its source went with it"
	echo "-- an image that has the source already: ours is not added twice"
	printf "%s\n" "Types: deb" "URIs: https://repo.waydro.id/" "Suites: resolute" "Components: main" \
		"Signed-By: /usr/share/keyrings/waydroid.gpg" > /etc/apt/sources.list.d/waydroid.sources
	apt-get -y -q install a13-source-waydroid >/dev/null 2>&1
	[ ! -e /etc/apt/sources.list.d/a13-waydroid.sources ] && echo "not added twice: ok"
	apt-get -y -q purge a13-source-waydroid >/dev/null 2>&1
	[ -e /etc/apt/sources.list.d/waydroid.sources ] && echo "the image'"'"'s own source stays"
	rm /etc/apt/sources.list.d/waydroid.sources
	dpkg --audit
'
step "stage (prints, uploads nothing)"
"$A13/a13-repo" stage "$T/key/test-key.asc" | tail -14
step "ALL PASSED"
