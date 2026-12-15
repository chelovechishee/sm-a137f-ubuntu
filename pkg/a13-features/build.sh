#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The optional features of the release as packages for our apt repository
# (tools/a13-repo): one package per feature and the few packages of ours
# they share. No root: the packages are made with dpkg-deb
# --root-owner-group; the arm64 programs are cross-built
# (aarch64-linux-gnu-g++) or taken ready-built.
#
#   pkg/a13-features/build.sh [OUT]       # default out/a13-repo/debs
#
# Reproducible: the same tree and inputs give the same bytes
# (SOURCE_DATE_EPOCH: the last commit's time; sorted, owner root, fixed
# modes).
#
# Version: the project's x.y.z (x.y.z~rcN for a release candidate), the top
# "## x.y.z — title" heading of CHANGELOG.md (tools/a13-version.sh), or
# VERSION=x.y.z for a test build.
# Every package here carries it, but a13-archive-keyring (its own number in
# debs/a13-archive-keyring/version: it changes only with the key).
#
# A feature NAME is two files:
#   image/features/NAME.list (LISTS), what the release image leaves out:
#     a Debian package name: a dependency of the feature's package;
#     /an/absolute/path: our file (image/overlay, or made by this script as
#       image/build-rootfs.sh makes it in the owner's image) the package
#       carries;
#     "# postinst: systemctl enable U..." / "systemctl --global enable U...":
#       units enabled on the first install, then left as the person set
#       them (deb-systemd-helper, as dh_installsystemd); "# postinst: python3 -m
#       compileall" is done for every package with Python; any other
#       "# postinst:" step needs features/NAME.preinst, .postinst or
#       .postrm of our own here (the build stops without one)
#   features/NAME: its control fields (Package: a13-feature-NAME, or
#     a13-lang-LL for a language: a13-lang-pack asks for that name), Depends
#     beyond the list's packages, and X-A13-Estimate; features/NAME.hide:
#     desktop ids hidden from the app grid once the feature is in (NoDisplay
#     copies in /usr/local/share/applications, as build-rootfs.sh makes them)
# The build adds Version, Architecture (arm64 when it carries arm64
# programs, else all), Maintainer, Section, Priority, Homepage,
# Installed-Size, and turns X-A13-Estimate into the hint fields the Extras
# page of Settings reads (apt-cache show PACKAGE; apt shows field names in
# its own case, X-A13-Ram: read them case-insensitively):
#   X-A13-Feature: NAME
#   X-A13-Download, X-A13-Disk: MB to download / on disk for the whole
#     feature on top of the release image: from SIZES (measured by
#     a13-repo sizes against the image's package list) when it has the
#     feature, else the estimate; X-A13-Sizes says which
#   X-A13-RAM: MB of memory while it is used (peak); X-A13-Background:
#     whether it runs when not opened
#   X-A13-Extra-Download: MB the feature downloads by itself later
#     (Waydroid's Android images)
#   X-A13-Models: ids of /usr/share/a13-models/ID.model it can download
#   X-A13-Source: a package to install first (then refresh apt's lists):
#     the feature comes from a third party's repository
#   X-A13-Note: a text to show before the install (Google's terms)
# Installed-Size stays what apt expects, the package's own files: apt adds
# up Installed-Size over every package it installs (the dependencies too)
# for its free-space check, so a feature's total there would count twice.
#
# The shared packages, debs/PKG: control (Package, Architecture, Depends...
# Description; @VERSION@ replaced), files (paths from the top of the
# repository: image/overlay/X installs as /X, a directory with all under
# it; "SRC DEST" for anything else). A path of a feature's list that a
# shared package carries is left to that package (a13-asr: the speech
# helper and the Python package of the assistant and of dictation).
# Every file under /etc is a conffile.
#
# Inputs; a package whose input is missing is left out, with a message:
#   a13-asr, a13-feature-assistant   ASSISTANT_BIN (out/assistant/bin, from
#       pkg/assistant/build.sh): a13-asr, llama-server (arm64). No language
#       model ever: the person adds a GGUF of their own or an online API.
#   a13-feature-face   OpenCV's arm64 headers and libraries: OPENCV
#       (a directory with usr/include/opencv4 and usr/lib/aarch64-linux-gnu),
#       else fetched from Ubuntu once (apt-get download in the test chroot
#       CHROOT, default out/a13-repo/chroot-arm64, tools/a13-repo/chroot.sh).
#       No face model: the person adds the two (Settings > Face and Unlock,
#       a13-face-models), as the speech model of voice input
#   a13-words-ru   WORDS_RU: the keyboard's word list (a13-words format,
#       words.a13w of pkg/a13-words/data/build-data.sh: Russian and English)
#   a13-source-*   the third party's public key, fetched from its KEY_URL
#       once into KEYS (out/a13-repo/keys), checked against its fingerprint
#   a13-archive-keyring   the repository's public key in
#       image/overlay/usr/share/keyrings/a13-archive-keyring.asc (written by
#       tools/a13-repo/a13-repo set-key FINGERPRINT)
#   models.list    MODELS_URL: where the release assets would be (the list
#                  is empty: no model is published)
set -euo pipefail
ROOT=$(realpath "$(dirname "$0")/../..")
P=$ROOT/pkg/a13-features
OUT=$(realpath -m "${1:-$ROOT/out/a13-repo/debs}")
WORK=$ROOT/out/a13-repo
KEYS=${KEYS:-$WORK/keys}
CHROOT=${CHROOT:-$WORK/chroot-arm64}
ABIN=${ASSISTANT_BIN:-$ROOT/out/assistant/bin}
WORDS_RU=${WORDS_RU:-}
SIZES=${SIZES:-$P/sizes}
LISTS=${LISTS:-$ROOT/image/features}
MODELS_URL=${MODELS_URL:-https://github.com/chelovechishee/sm-a137f-ubuntu/releases/download/models-1}
MAINTAINER=${MAINTAINER:-"chelovechishee <261262090+chelovechishee@users.noreply.github.com>"}
HOMEPAGE=${HOMEPAGE:-https://github.com/chelovechishee/sm-a137f-ubuntu}
OV=image/overlay

. "$ROOT/tools/a13-version.sh"
VERSION=$(a13_version "$ROOT") || exit 1
export SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-$(git -C "$ROOT" log -1 --format=%ct)}
export LC_ALL=C TZ=UTC
umask 022
mkdir -p "$OUT" "$KEYS" "$WORK"
W=$(mktemp -d "$WORK/build.XXXXXX")
trap 'rm -rf "$W"' EXIT
rm -f "$OUT"/*.deb "$OUT"/SHA256SUMS
N=0

say() { echo "$*" >&2; }
skip() { say "-- $1: left out ($2)"; rm -rf "${W:?}/$1"; }
root() { mkdir -p "$W/$1/root"; echo "$W/$1/root"; }

# the files of debs/PKG/files into its tree
copy_files() { # pkg
	local d src dest
	d=$(root "$1")
	[ -f "$P/debs/$1/files" ] || return 0
	while read -r src dest; do
		[ -n "$src" ] && [ "${src:0:1}" != "#" ] || continue
		if [ -z "$dest" ]; then
			[ "${src#"$OV"/}" != "$src" ] || { say "debs/$1/files: $src needs a DEST"; exit 1; }
			dest=/${src#"$OV"/}
		fi
		[ -e "$ROOT/$src" ] || { say "debs/$1/files: no $src"; exit 1; }
		mkdir -p "$d$(dirname "$dest")"
		cp -a "$ROOT/$src" "$d$dest"
	done < "$P/debs/$1/files"
	# no bytecode from the PC's tests
	find "$d" -name __pycache__ -prune -exec rm -rf {} +
}

copyright() { # root pkg
	install -d "$1/usr/share/doc/$2"
	cat > "$1/usr/share/doc/$2/copyright" <<-EOF
	Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/
	Upstream-Name: $2
	Source: $HOMEPAGE

	Files: *
	Copyright: the SM-A137F port's authors
	License: GPL-2.0-or-later
	 On Debian and Ubuntu systems the full text of the GNU General Public
	 License version 2 is in /usr/share/common-licenses/GPL-2.
	 .
	 Third-party parts some of these packages carry (llama.cpp, whisper.cpp)
	 and their licences: NOTICE, next to this file. No package carries an
	 AI model: the person adds their own.
	EOF
	install -m 644 "$ROOT/NOTICE" "$1/usr/share/doc/$2/NOTICE"
}

# the word list's own licence and attribution (pkg/a13-words/LICENSES.md)
words_copyright() { # root
	cat >> "$1/usr/share/doc/a13-words-ru/copyright" <<-EOF

	Files: usr/share/a13-words/words.a13w
	Copyright: the Tatoeba contributors; the Wikipedia contributors;
	 the SM-A137F port's authors (the derived counts)
	License: CC-BY-SA-4.0
	 Word frequencies and n-gram counts derived from:
	 - Tatoeba (https://tatoeba.org), sentences in Russian and English,
	   CC BY 2.0 FR, by the Tatoeba contributors;
	 - Mozilla Common Voice Sentence Collector, Russian, CC0 1.0;
	 - Russian Wikipedia (https://ru.wikipedia.org), dump of 2026-11-02,
	   CC BY-SA 4.0, by the Wikipedia contributors.
	 Changes: text tokenised and lower-cased, counted, pruned; no sentences
	 are stored. The derived data are licensed under the Creative Commons
	 Attribution-ShareAlike 4.0 International licence,
	 https://creativecommons.org/licenses/by-sa/4.0/ (sources, downloads
	 and their sha256: LICENSES.md, next to this file).
	EOF
}

# a maintainer script from its body; none when the body is empty
script() { # root name body
	[ -n "$3" ] || return 0
	install -d "$1/DEBIAN"
	printf '#!/bin/sh\n# made by pkg/a13-features/build.sh\nset -e\n%s\nexit 0\n' "$3" > "$1/DEBIAN/$2"
	chmod 755 "$1/DEBIAN/$2"
}

# postinst, prerm, postrm from units, user units, Python, tmpfiles and our
# own (OWN: a path prefix, OWNpostinst...); EXTRA_POSTINST / EXTRA_POSTRM for
# the source packages
scripts() { # root own units user-units
	local d=$1 own=$2 u=$3 uu=$4 pi='' pr='' po='' pre='' tmp py mv pkgname
	pkgname=$(basename "$(dirname "$d")")
	if [ -d "$d/etc/systemd" ] || [ -d "$d/usr/lib/systemd" ]; then
		pi+='if [ "$1" = configure ] && [ -d /run/systemd/system ]; then systemctl daemon-reload || true; fi'$'\n'
		po+='if [ "$1" = remove ] && [ -d /run/systemd/system ]; then systemctl daemon-reload || true; fi'$'\n'
	fi
	# conffiles of 0.1.0 under /etc that moved under /usr (pkg/conffiles-moved.list):
	# an unchanged copy goes, a changed one stays as FILE.dpkg-bak
	mv=$(awk '/^\// { print $1, $2 }' "$ROOT/pkg/conffiles-moved.list" | while read -r old new; do
		[ ! -e "$d$new" ] || printf '%s ' "$old"; done)
	if [ -n "$mv" ]; then
		pre='for f in '"$mv"'; do dpkg-maintscript-helper rm_conffile "$f" 1.0.0~rc1~ '"$pkgname"' -- "$@"; done'$'\n'
		pi=$pre$pi po=$pre$po
	fi
	# units as dh_installsystemd: enabled on the first install, then the
	# state the person gave them kept (a unit turned off stays off); masked
	# while the package is removed, forgotten with the purge; nothing is
	# started or restarted by a package. Enable links to a unit file gone
	# from /etc/systemd (0.1.0) follow it to /usr/lib/systemd.
	if [ -n "$u$uu" ]; then
		pi+='if [ "$1" = configure ]; then for l in $(find /etc/systemd/system /etc/systemd/user -mindepth 1 -maxdepth 2 -type l 2>/dev/null); do t=$(readlink "$l"); case $t in /etc/systemd/system/?*|/etc/systemd/user/?*) n=/usr/lib/systemd/${t#/etc/systemd/}; [ -e "$t" ] || [ ! -e "$n" ] || ln -sfn "$n" "$l" ;; esac; done; fi'$'\n'
	fi
	local k us
	for k in system user; do
		us=$u; [ $k = system ] || us=$uu
		[ -n "$us" ] || continue
		local h=deb-systemd-helper
		[ $k = system ] || h='deb-systemd-helper --user'
		pi+='if [ "$1" = configure ]; then for u in '"$us"'; do '"$h"' unmask "$u" >/dev/null || true; if '"$h"' --quiet was-enabled "$u"; then '"$h"' enable "$u" >/dev/null || true; else '"$h"' update-state "$u" >/dev/null || true; fi; done; fi'$'\n'
		po+='if [ "$1" = remove ]; then for u in '"$us"'; do '"$h"' mask "$u" >/dev/null || true; done; fi'$'\n'
		po+='if [ "$1" = purge ]; then for u in '"$us"'; do '"$h"' purge "$u" >/dev/null || true; '"$h"' unmask "$u" >/dev/null || true; done; fi'$'\n'
	done
	tmp=$(cd "$d" && find etc/tmpfiles.d usr/lib/tmpfiles.d -name '*.conf' -printf '/%p ' 2>/dev/null || true)
	[ -z "$tmp" ] || pi+='if [ "$1" = configure ] && [ -d /run/systemd/system ]; then systemd-tmpfiles --create '"$tmp"'|| true; fi'$'\n'
	# Python run as the person cannot write its bytecode: made here
	py=$(cd "$d" && find usr/lib -name '*.py' -printf '%h\n' 2>/dev/null | cut -d/ -f1-3 | sort -u | sed 's|^|/|' | tr '\n' ' ' || true)
	if [ -n "$py" ]; then
		pi+='if [ "$1" = configure ]; then python3 -m compileall -q '"$py"'>/dev/null || true; fi'$'\n'
		pr+='find '"$py"'-name __pycache__ -prune -exec rm -rf {} + 2>/dev/null || true'$'\n'
	fi
	[ ! -f "${own}postinst" ] || pi+=$(sed '1{/^#!/d}' "${own}postinst")$'\n'
	[ ! -f "${own}prerm" ] || pr+=$(sed '1{/^#!/d}' "${own}prerm")$'\n'
	[ ! -f "${own}postrm" ] || po+=$(sed '1{/^#!/d}' "${own}postrm")$'\n'
	pi+=${EXTRA_POSTINST:-}
	po+=${EXTRA_POSTRM:-}
	script "$d" postinst "$pi"
	script "$d" prerm "$pr"
	script "$d" postrm "$po"
	[ ! -f "${own}preinst" ] || pre+=$(sed '1{/^#!/d}' "${own}preinst")$'\n'
	script "$d" preinst "$pre"
}

# control, conffiles, md5sums, then the .deb
pack() { # pkg root control-text
	local pkg=$1 d=$2 ctl=$3 arch ver size out
	install -d "$d/DEBIAN"
	# modes as on an installed system: nothing group- or world-writable,
	# programs 755 and the rest 644 (a checkout's umask does not leak in)
	find "$d" -path "$d/DEBIAN" -prune -o -type d -exec chmod 755 {} +
	find "$d" -path "$d/DEBIAN" -prune -o -type f -perm /111 -exec chmod 755 {} +
	find "$d" -path "$d/DEBIAN" -prune -o -type f ! -perm /111 -exec chmod 644 {} +
	arch=$(sed -n 's/^Architecture: //p' <<<"$ctl")
	ver=$(sed -n 's/^Version: //p' <<<"$ctl")
	# KiB, as dpkg-gencontrol counts: each file rounded up, 1 per directory
	# and link
	size=$(cd "$d" && find . -path ./DEBIAN -prune -o -type f -printf '%s\n' -o -printf '1024\n' |
		awk '{ s += int(($1 + 1023) / 1024) } END { print s + 0 }')
	{
		sed '/^Description:/,$d' <<<"$ctl"
		echo "Installed-Size: $size"
		sed -n '/^Description:/,$p' <<<"$ctl"
	} > "$d/DEBIAN/control"
	(cd "$d" && find etc -type f 2>/dev/null | sort | sed 's|^|/|') > "$d/DEBIAN/conffiles" || true
	[ -s "$d/DEBIAN/conffiles" ] || rm -f "$d/DEBIAN/conffiles"
	(cd "$d" && find . -path ./DEBIAN -prune -o -type f -printf '%P\0' | sort -z | xargs -0r md5sum) > "$d/DEBIAN/md5sums"
	[ -s "$d/DEBIAN/md5sums" ] || rm -f "$d/DEBIAN/md5sums"
	chmod 644 "$d/DEBIAN/control" "$d/DEBIAN/md5sums" 2>/dev/null || true
	find "$d" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
	out=$OUT/${pkg}_${ver}_$arch.deb
	dpkg-deb --root-owner-group -Zxz --build "$d" "$out" >/dev/null
	N=$((N + 1))
	say "   $(basename "$out")"
}

# the fields every package of ours gets, its own control in between
control_of() { # pkg version
	local f=$P/debs/$1/control
	sed -e "s/@VERSION@/$2/g" -e '/^#/d' "$f" | sed '/^Description:/,$d'
	echo "Version: $2"
	echo "Maintainer: $MAINTAINER"
	echo "Section: misc"
	echo "Priority: optional"
	echo "Homepage: $HOMEPAGE"
	sed -n '/^Description:/,$p' "$f"
}

build_pkg() { # pkg [version]
	local pkg=$1 ver=${2:-$VERSION} d=$W/$1/root
	[ -d "$d" ] || return 0
	copyright "$d" "$pkg"
	[ "$pkg" != a13-words-ru ] || words_copyright "$d"
	scripts "$d" "$P/debs/$pkg/" '' ''
	pack "$pkg" "$d" "$(control_of "$pkg" "$ver")"
}

# the manifests of the models a package can download (models.list)
models_into() { # pkg
	local id pkg file as bytes sum lic title
	while read -r id pkg file as bytes sum lic title; do
		[ -n "$id" ] && [ "${id:0:1}" != "#" ] && [ "$pkg" = "$1" ] || continue
		install -d "$W/$1/root/usr/share/a13-models"
		printf '%s\n' "Id: $id" "Title: $title" "URL: $MODELS_URL/$file" "Size: $bytes" \
			"SHA256: $sum" "Install-As: $as" "License: $lic" \
			> "$W/$1/root/usr/share/a13-models/$id.model"
	done < "$P/models.list"
}

say "== our shared packages"
# speech: a13-asr and the Python package of the assistant and of dictation
ASSIST=0
if [ -x "$ABIN/llama-server" ] && [ -x "$ABIN/a13-asr" ] &&
   [ "$(file -L "$ABIN/llama-server" "$ABIN/a13-asr" | grep -c 'ARM aarch64')" = 2 ]; then
	ASSIST=1
	copy_files a13-asr
	install -D -m 755 "$ABIN/a13-asr" "$W/a13-asr/root/usr/lib/a13-assistant/a13-asr"
	models_into a13-asr
else
	skip a13-asr "no arm64 llama-server and a13-asr in $ABIN (pkg/assistant/build.sh)"
fi
# what the shared packages carry, left out of the features
SHARED=$(for d in "$W"/*/root; do [ ! -d "$d" ] || find "$d" -mindepth 1 \( -type f -o -type l \) -printf '/%P\n'; done | sort -u)

# face unlock: the engine against Ubuntu's OpenCV 4.10 (the models are the
# person's own)
opencv() {
	local o=$WORK/opencv
	if [ -n "${OPENCV:-}" ]; then echo "$OPENCV"; return; fi
	if [ ! -f "$o/.done" ]; then
		say "== OpenCV's arm64 headers and libraries from Ubuntu (apt-get download in $CHROOT)"
		rm -rf "$o"; mkdir -p "$o/debs" "$o/root"
		"$ROOT/tools/a13-repo/chroot.sh" "$CHROOT" arm64 -- sh -euc '
			apt-get -q update >/dev/null
			mkdir -p /tmp/ocv && cd /tmp/ocv
			apt-get -q download libopencv-core-dev libopencv-imgproc-dev libopencv-objdetect-dev \
				libopencv-video-dev libopencv-calib3d-dev libopencv-features2d-dev libopencv-flann-dev \
				libopencv-core410 libopencv-imgproc410 libopencv-objdetect410 libopencv-video410 \
				libopencv-calib3d410 libopencv-features2d410 libopencv-flann410 libopencv-dnn410 >/dev/null
			tar -cf - ./*.deb' > "$o/debs.tar"
		tar -xf "$o/debs.tar" -C "$o/debs" && rm "$o/debs.tar"
		for d in "$o"/debs/*.deb; do dpkg-deb -x "$d" "$o/root"; done
		touch "$o/.done"
	fi
	echo "$o/root"
}

# the keyboard's words: the engine (pkg/a13-words, our C, against the
# PC's libsystemd-dev:arm64) and its word list where the engine reads it;
# its units and docs are a13-support's (image/overlay), and without the
# engine the keyboard shows no strip
if [ -n "$WORDS_RU" ] && [ -f "$WORDS_RU" ]; then
	d=$(root a13-words-ru)
	make -s -C "$ROOT/pkg/a13-words" B="$W/words-build" arm >&2
	install -D -m 755 "$W/words-build/arm64/a13-words" "$W/words-build/arm64/a13-words-cli" -t "$d/usr/libexec"
	install -D -m 644 "$WORDS_RU" "$d/usr/share/a13-words/words.a13w"
	install -D -m 644 "$ROOT/pkg/a13-words/LICENSES.md" "$d/usr/share/doc/a13-words-ru/LICENSES.md"
	say "   word list $(sha256sum < "$WORDS_RU" | cut -d' ' -f1) ($(stat -c %s "$WORDS_RU") bytes)"
else
	skip a13-words-ru "no WORDS_RU (the Russian word list)"
fi

for pkg in a13-asr a13-words-ru; do build_pkg "$pkg"; done

say "== third parties' repositories"
# The key, checked against its fingerprint, as a binary keyring of our own
# name (no clash with a file of the third party's packages). The .sources
# file is put in place by the postinst only when no source of that
# repository is there yet: two Signed-By for one repository stop apt.
for dir in "$P"/debs/a13-source-*; do
	pkg=$(basename "$dir")
	NAME= TITLE= URI= SUITES= COMPONENTS= KEY_URL= FPR= MATCH= PIN_PACKAGES=
	# shellcheck disable=SC1091
	. "$dir/source"
	asc=$KEYS/$NAME.asc
	if [ ! -s "$asc" ]; then
		say "   $NAME: the key from $KEY_URL"
		curl -fsSL --max-time 60 -o "$asc.part" "$KEY_URL" && mv "$asc.part" "$asc"
	fi
	got=$(gpg --show-keys --with-colons "$asc" 2>/dev/null | awk -F: '$1 == "fpr" { print $10; exit }')
	[ "$got" = "$FPR" ] || { say "$pkg: the key of $KEY_URL has the fingerprint '$got', not $FPR"; exit 1; }
	d=$(root "$pkg")
	install -d "$d/usr/share/keyrings" "$d/usr/share/a13-sources"
	gpg --dearmor < "$asc" > "$d/usr/share/keyrings/a13-$NAME.gpg"
	printf '%s\n' "# $TITLE, added by $pkg (removing that package takes it away)" \
		"X-Repolib-Name: $TITLE" "Types: deb" "URIs: $URI" "Suites: $SUITES" \
		"Components: $COMPONENTS" "Architectures: arm64" \
		"Signed-By: /usr/share/keyrings/a13-$NAME.gpg" > "$d/usr/share/a13-sources/$NAME.sources"
	if [ -n "$PIN_PACKAGES" ]; then
		host=$(sed 's|^[a-z]*://||; s|/.*||' <<<"$URI")
		install -d "$d/etc/apt/preferences.d"
		printf '%s\n' "# $TITLE's repository: only these packages from it ($pkg)" \
			"Package: $PIN_PACKAGES" "Pin: origin $host" "Pin-Priority: 500" "" \
			"Package: *" "Pin: origin $host" "Pin-Priority: -1" > "$d/etc/apt/preferences.d/a13-$NAME.pref"
	fi
	EXTRA_POSTINST="# the repository's source, unless one is there already
S=/etc/apt/sources.list.d/a13-$NAME.sources
if [ \"\$1\" = configure ]; then
	if [ -f \"\$S\" ] || ! grep -qsE '$MATCH' /etc/apt/sources.list /etc/apt/sources.list.d/*; then
		install -m 644 /usr/share/a13-sources/$NAME.sources \"\$S\"
		mkdir -p /var/lib/a13-sources
		: > /var/lib/a13-sources/$NAME.added
	fi
fi
"
	EXTRA_POSTRM="# the source this package added goes with it
if [ \"\$1\" = remove ] || [ \"\$1\" = purge ]; then
	if [ -f /var/lib/a13-sources/$NAME.added ]; then
		rm -f /etc/apt/sources.list.d/a13-$NAME.sources /var/lib/a13-sources/$NAME.added
		rmdir /var/lib/a13-sources 2>/dev/null || true
	fi
fi
"
	copyright "$d" "$pkg"
	scripts "$d" "$P/debs/$pkg/" '' ''
	EXTRA_POSTINST= EXTRA_POSTRM=
	pack "$pkg" "$d" "$(control_of "$pkg" "$VERSION")"
done

# our own repository's source (the release image's, enabled) and key, once
# the key exists
KEYASC=$ROOT/$OV/usr/share/keyrings/a13-archive-keyring.asc
SRC=$ROOT/image/overlay-release/etc/apt/sources.list.d/a13.sources
if gpg --show-keys "$KEYASC" >/dev/null 2>&1 && grep -q '^Enabled: yes$' "$SRC"; then
	d=$(root a13-archive-keyring)
	install -D -m 644 "$KEYASC" "$d/usr/share/keyrings/a13-archive-keyring.asc"
	install -D -m 644 "$SRC" "$d/etc/apt/sources.list.d/a13.sources"
	build_pkg a13-archive-keyring "$(cat "$P/debs/a13-archive-keyring/version")"
else
	say "-- a13-archive-keyring: left out (no key yet: tools/a13-repo/a13-repo set-key)"
fi

say "== the features"
[ -d "$LISTS" ] || { say "no $LISTS: the image's feature lists (image/features/NAME.list)"; exit 1; }
# a path of a list into the feature's tree: from image/overlay, or made
# here as image/build-rootfs.sh makes it; what a shared package carries
# stays there
feature_path() { # name root path
	local name=$1 d=$2 p=$3 f
	if [ -e "$ROOT/$OV$p" ]; then
		mkdir -p "$d$(dirname "$p")"
		cp -a "$ROOT/$OV$p" "$d$p"
		while read -r f; do
			[ -n "$f" ] || continue
			case $f in "$p"|"$p"/*) rm -f "$d$f" ;; esac
		done <<<"$SHARED"
		find "$d$p" -depth -type d -empty -delete 2>/dev/null || true
		find "$d" -name __pycache__ -prune -exec rm -rf {} +
		return 0
	fi
	case $name:$p in
	face:/usr/share/a13-face/pam-face.insert) ;;	# below, with the engine
	*)	say "$LISTS/$name.list: $p is neither in $OV nor made here"; exit 1 ;;
	esac
}
for f in "$P"/features/*; do
	case $f in *.preinst|*.postinst|*.prerm|*.postrm|*.hide) continue ;; esac
	name=$(basename "$f")
	list=$LISTS/$name.list
	[ -f "$list" ] || { say "no $list for features/$name"; exit 1; }
	pkg=$(sed -n 's/^Package: //p' "$f")
	case $name in
	assistant) [ "$ASSIST" = 1 ] || { say "-- $pkg: left out (no assistant programs)"; continue; } ;;
	esac
	d=$(root "$pkg")
	debs=$(awk '/^[a-z0-9]/ { print $1 }' "$list")
	units='' uunits=''
	while read -r step; do
		case $step in
		"systemctl --global enable "*) uunits+="${step#systemctl --global enable } " ;;
		"systemctl enable "*) units+="${step#systemctl enable } " ;;
		"python3 -m compileall "*) ;;
		*) [ -f "$P/features/$name.preinst" ] || [ -f "$P/features/$name.postinst" ] ||
			{ say "$list: no features/$name.postinst for \"$step\""; exit 1; } ;;
		esac
	done < <(sed -n 's/^# postinst: *//p' "$list")
	for p in $(awk '/^\// { print $1 }' "$list"); do feature_path "$name" "$d" "$p"; done
	# the programs made here
	case $name in
	assistant)
		install -D -m 755 "$ABIN/llama-server" "$d/usr/lib/a13-assistant/llama-server" ;;
	face)
		ocv=$(opencv)
		make -s -C "$ROOT/pkg/a13-face" B="$W/face-build" INC="$ocv/usr/include" \
			LIB="$ocv/usr/lib/aarch64-linux-gnu" arm >&2
		install -D -m 755 "$W/face-build/arm64/a13-face-engine" "$d/usr/lib/a13-face/a13-face-engine"
		# for the postinst: face unlock after the PIN in gdm-password
		install -D -m 644 "$ROOT/image/pam-face.insert" "$d/usr/share/a13-face/pam-face.insert"
		install -D -m 644 "$ROOT/pkg/a13-face/README.models" "$d/usr/share/doc/a13-feature-face/README" ;;
	esac
	# launchers hidden from the grid once the feature is in
	hide=''
	[ ! -f "$P/features/$name.hide" ] || hide=$(grep -v '^#' "$P/features/$name.hide" | tr '\n' ' ')
	[ -z "$hide" ] || EXTRA_POSTINST='# the app grid of a phone: NoDisplay copies (as image/build-rootfs.sh)
if [ "$1" = configure ]; then
	mkdir -p /usr/local/share/applications
	for id in '"$hide"'; do
		f=/usr/share/applications/$id.desktop
		[ -f "$f" ] || continue
		sed -e "/^NoDisplay=/d" -e "0,/^\[Desktop Entry\]/s//[Desktop Entry]\nNoDisplay=true/" "$f" \
			> /usr/local/share/applications/$id.desktop
	done
fi
' EXTRA_POSTRM='if [ "$1" = remove ] || [ "$1" = purge ]; then
	for id in '"$hide"'; do rm -f /usr/local/share/applications/$id.desktop; done
fi
'
	copyright "$d" "$pkg"
	scripts "$d" "$P/features/$name." "${units% }" "${uunits% }"
	EXTRA_POSTINST= EXTRA_POSTRM=
	arch=all sect=metapackages
	[ -z "$(find "$d" -type f ! -path "$d/usr/share/doc/*" -print -quit)" ] || sect=misc
	# grep reads it all: grep -q's early exit would make file die of
	# SIGPIPE, and pipefail would take the match for a miss
	if find "$d" -type f -exec file {} + 2>/dev/null | grep 'ARM aarch64' >/dev/null; then arch=arm64; fi
	meas=$( [ -f "$SIZES" ] && awk -v n="$name" '$1 == n { print $2, $3, $4 }' "$SIZES" || true)
	if [ -n "$meas" ]; then
		read -r dl disk when <<<"$meas"; how="measured $when"
	else
		read -r dl disk <<<"$(sed -n 's/^X-A13-Estimate: //p' "$f")"; how=estimate
	fi
	# Depends: ours (a version bound wins), then the list's (each once)
	dep=$( { sed -n 's/^Depends: //p' "$f" | sed "s/@VERSION@/$VERSION/g" | tr ',' '\n'; tr ' ' '\n' <<<"$debs"; } |
		sed 's/^ *//; s/ *$//' | awk 'NF && !seen[$1]++' | paste -sd, | sed 's/,/, /g')
	ctl=$(
		sed -e '/^#/d' -e '/^X-A13-Estimate:/d' -e '/^Depends:/d' "$f" | sed '/^Description:/,$d'
		[ -z "$dep" ] || echo "Depends: $dep"
		echo "Version: $VERSION"
		echo "Architecture: $arch"
		echo "Maintainer: $MAINTAINER"
		echo "Section: $sect"
		echo "Priority: optional"
		echo "Homepage: $HOMEPAGE"
		echo "X-A13-Feature: $name"
		echo "X-A13-Download: $dl"
		echo "X-A13-Disk: $disk"
		echo "X-A13-Sizes: $how"
		sed -n '/^Description:/,$p' "$f"
	)
	pack "$pkg" "$d" "$ctl"
done

(cd "$OUT" && sha256sum ./*.deb > SHA256SUMS)
say "$N packages in $OUT (version $VERSION, SOURCE_DATE_EPOCH $SOURCE_DATE_EPOCH)"
