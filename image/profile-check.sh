#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# What each profile of image/build-rootfs.sh (A13_PROFILE=owner|release;
# owner is the dev image now, no phone in use runs it)
# takes, without root and without building: its package lists and the
# files of its overlay, into out/profile-check/; and the checks that need
# no build: build-rootfs.sh parses (bash -n), its single-quoted namespace
# script has no apostrophe, every path of the feature lists and of
# owner-only.list is a file of the image tree (or one the build makes).
#
#   image/profile-check.sh [REF]
#
# REF (a commit, e.g. the one before the profiles): the owner profile must
# take the same packages and the same overlay files as REF did.
set -eu
export LC_ALL=C
ROOT=$(realpath "$(dirname "$0")/..")
I=$ROOT/image
O=$ROOT/out/profile-check
mkdir -p "$O"
fail=0
bad() { echo "FAIL: $*"; fail=1; }

pkgs() { grep -hvE '^(#|$)' "$@" | sort -u; }

# the packages, as build-rootfs.sh puts them together
pkgs "$I/packages.txt" "$I/packages-owner.txt" > "$O/owner-base.txt"
pkgs "$I/packages-desktop.txt" > "$O/owner-desktop.txt"
pkgs "$I/packages.txt" > "$O/release-base.txt"
pkgs "$I/packages-release.txt" > "$O/release-desktop.txt"
grep -hvE '^(#|$|/)' "$I"/features/*.list | sort -u > "$O/features-packages.txt"

# the overlay files: image/overlay; the release without the listed paths,
# with image/overlay-release over it
(cd "$I/overlay" && find . -mindepth 1 \( -type f -o -type l \) | sed 's|^\.||' | sort) > "$O/owner-overlay.txt"
drops=$(awk '/^\// { print $1 }' "$I/owner-only.list" "$I"/features/*.list)
cp "$O/owner-overlay.txt" "$O/release-overlay.txt.tmp"
for p in $drops; do
	grep -vE "^$(printf '%s' "$p" | sed 's/[][\.*^$@]/\\&/g')(/|$)" "$O/release-overlay.txt.tmp" > "$O/x" || true
	mv "$O/x" "$O/release-overlay.txt.tmp"
done
(cd "$I/overlay-release" && find . -mindepth 1 \( -type f -o -type l \) | sed 's|^\.||') >> "$O/release-overlay.txt.tmp"
sort -u "$O/release-overlay.txt.tmp" > "$O/release-overlay.txt"
rm -f "$O/release-overlay.txt.tmp"

# every listed path is in the tree (or made by the build: pam-face.insert's
# copy, the engines)
MADE='^/usr/share/a13-face/pam-face\.insert$|^/opt/'
for p in $drops; do
	[ -e "$I/overlay$p" ] || printf '%s\n' "$p" | grep -qE "$MADE" || bad "listed but not in image/overlay: $p"
done
# the release's files replace none of the owner's by accident (but these)
REPLACED='^/etc/default/a13-wifi$|^/etc/apt/sources.list.d/a13.sources$'
comm -12 "$O/owner-overlay.txt" <(cd "$I/overlay-release" && find . -mindepth 1 -type f | sed 's|^\.||' | sort) |
	grep -vE "$REPLACED" | while read -r p; do echo "FAIL: overlay-release replaces $p"; done | grep . && fail=1

# our apt source: off in the dev image (A13_PROFILE=owner: everything built
# in, no package of ours to update), on in the release, which every phone
# in use runs (the maintainer's own: the release and a13-owner)
grep -qx 'Enabled: no' "$I/overlay/etc/apt/sources.list.d/a13.sources" ||
	bad "image/overlay a13.sources (the dev image's) is not Enabled: no"
grep -qx 'Enabled: yes' "$I/overlay-release/etc/apt/sources.list.d/a13.sources" ||
	bad "image/overlay-release a13.sources is not Enabled: yes"

# build-rootfs.sh
bash -n "$I/build-rootfs.sh" || bad "build-rootfs.sh does not parse"
s=$(grep -n "  bash -eu -c '$" "$I/build-rootfs.sh" | head -1 | cut -d: -f1)
e=$(awk -v s="$s" 'NR > s && /^'"'"'$/ { print NR; exit }' "$I/build-rootfs.sh")
if [ -z "$s" ] || [ -z "$e" ]; then
	bad "the namespace script of build-rootfs.sh not found"
elif sed -n "$((s + 1)),$((e - 1))p" "$I/build-rootfs.sh" | grep -n "'"; then
	bad "an apostrophe inside the single-quoted namespace script (lines above, counted from $((s + 1)))"
fi
for f in "$I"/overlay-release/usr/sbin/* "$I"/overlay-release/usr/lib/NetworkManager/dispatcher.d/*; do
	head -1 "$f" | grep -q '^#!/bin/sh' && { sh -n "$f" || bad "$f does not parse"; }
	[ -x "$f" ] || bad "$f is not executable"
done
sh -n "$I/overlay-release/usr/sbin/a13-login-setup" || bad "a13-login-setup does not parse"
python3 -m py_compile "$I"/overlay-release/usr/lib/a13-first-run/*.py 2>/dev/null ||
	bad "a13-first-run does not compile"
find "$I/overlay-release" -name __pycache__ -exec rm -rf {} +
for po in "$I"/locale-release/*/*.po; do msgfmt -c -o /dev/null "$po" || bad "$po"; done

# The release's GSettings defaults, as the phone's sessions see them. Ubuntu's
# overrides have sections for a desktop ([org.gnome.shell:ubuntu]: Ubuntu's
# session, XDG_CURRENT_DESKTOP=ubuntu:GNOME; [org.gnome.mutter:GNOME]), and a
# desktop's section wins over a plain one whatever the order of the files: a
# key of ours that Ubuntu sets for a desktop needs a section of ours for it
# too. Our override files and Ubuntu's are compiled with the schemas of
# SCHEMAS (default: this machine's, Ubuntu 26.04 as the phone; or the
# usr/share/glib-2.0/schemas of an image), then every key we set must read
# the same as with ours alone, in GNOME's session (the phone's: a13-login-setup)
# and in Ubuntu's. And no extension but ours runs in either: Ubuntu's session
# turns on its own (MODE, its gnome-shell mode file), which
# disabled-extensions keeps off.
SCHEMAS=${SCHEMAS:-/usr/share/glib-2.0/schemas}
MODE=${MODE:-/usr/share/gnome-shell/modes/ubuntu.json}
if ! command -v glib-compile-schemas >/dev/null || ! command -v gsettings >/dev/null ||
	! ls "$SCHEMAS"/*.gschema.xml >/dev/null 2>&1; then
	echo "NOTE: no GSettings check (glib-compile-schemas, gsettings or $SCHEMAS missing)"
else
	g=$(mktemp -d "$O/gsettings.XXXX")
	trap 'rm -rf "$g"' EXIT
	mkdir "$g/ours" "$g/all"
	cp "$SCHEMAS"/*.xml "$g/ours/"
	cp "$SCHEMAS"/*.xml "$g/all/"
	for f in "$SCHEMAS"/*.gschema.override; do
		case ${f##*/} in *a13*) ;; *) [ ! -f "$f" ] || cp "$f" "$g/all/" ;; esac
	done
	grep '^/usr/share/glib-2.0/schemas/' "$O/release-overlay.txt" | while read -r p; do
		s=$I/overlay-release$p
		[ -f "$s" ] || s=$I/overlay$p
		cp "$s" "$g/ours/"
		cp "$s" "$g/all/"
	done
	glib-compile-schemas "$g/ours" 2>/dev/null || bad "our schemas and overrides do not compile"
	glib-compile-schemas "$g/all" 2>/dev/null || bad "Ubuntu's and our overrides do not compile"
	gs() {	# DIR DESKTOP SCHEMA[:PATH] [KEY]: the defaults, nobody's dconf
		local dir=$1 desktop=$2
		shift 2
		if [ $# = 1 ]; then set -- list-recursively "$@"; else set -- get "$@"; fi
		env -i PATH="$PATH" HOME="$g" XDG_DATA_DIRS="$g/none" GSETTINGS_SCHEMA_DIR="$dir" \
			GSETTINGS_BACKEND=memory XDG_CURRENT_DESKTOP="$desktop" gsettings "$@"
	}
	# (schema, key) of every key set in our override files
	awk '/^\[/ { s = $0; gsub(/[][]/, "", s); sub(/:.*/, "", s); next }
	     /^[[:space:]]*(#|$)/ { next }
	     /=/ { k = $0; sub(/[[:space:]]*=.*/, "", k); print s, k }' "$g"/ours/*a13*.gschema.override |
		sort -u > "$g/keys"
	fixed=$(env -i PATH="$PATH" HOME="$g" XDG_DATA_DIRS="$g/none" GSETTINGS_SCHEMA_DIR="$g/ours" \
		gsettings list-schemas)
	reloc=$(env -i PATH="$PATH" HOME="$g" XDG_DATA_DIRS="$g/none" GSETTINGS_SCHEMA_DIR="$g/ours" \
		gsettings list-relocatable-schemas)
	n=0
	for schema in $(cut -d' ' -f1 "$g/keys" | sort -u); do
		if printf '%s\n' "$fixed" | grep -qx "$schema"; then
			at=$schema
		elif printf '%s\n' "$reloc" | grep -qx "$schema"; then
			at=$schema:/org/a13/check/
		else
			echo "note: no schema $schema in $SCHEMAS: not checked"
			continue
		fi
		for d in GNOME ubuntu:GNOME; do
			gs "$g/ours" "$d" "$at" | sed 's/^[^ ]* //' | sort > "$g/a"
			gs "$g/all" "$d" "$at" | sed 's/^[^ ]* //' | sort > "$g/b"
			for k in $(awk -v s="$schema" '$1 == s { print $2 }' "$g/keys"); do
				a=$(awk -v k="$k" '$1 == k { $1 = ""; print substr($0, 2) }' "$g/a")
				b=$(awk -v k="$k" '$1 == k { $1 = ""; print substr($0, 2) }' "$g/b")
				n=$((n + 1))
				[ "$a" = "$b" ] || bad "XDG_CURRENT_DESKTOP=$d: $schema $k is $b, ours $a (a [$schema:${d%%:*}] section of ours is missing)"
			done
		done
	done
	echo "GSettings: $n values of ours checked in GNOME's and Ubuntu's session ($SCHEMAS)"
	# the extensions that run: the session mode's and enabled-extensions,
	# less disabled-extensions; ours alone
	strv() { tr -d "[]'," | tr ' ' '\n' | grep . | sort -u; }
	for d in GNOME ubuntu:GNOME; do
		mode=
		if [ "$d" = ubuntu:GNOME ]; then
			[ -f "$MODE" ] || { echo "note: no $MODE: Ubuntu's session extensions not checked"; continue; }
			mode=$(python3 -c 'import json, sys; print(" ".join(json.load(open(sys.argv[1])).get("enabledExtensions", [])))' "$MODE")
		fi
		on=$( { printf '%s\n' $mode; gs "$g/all" "$d" org.gnome.shell enabled-extensions | strv; } | grep . | sort -u)
		off=$(gs "$g/all" "$d" org.gnome.shell disabled-extensions | strv)
		run=$(comm -23 <(printf '%s\n' "$on") <(printf '%s\n' "$off") | tr '\n' ' ')
		[ "$run" = "a13-phone@a13 " ] || bad "XDG_CURRENT_DESKTOP=$d: the extensions that run: $run(a13-phone@a13 alone wanted)"
	done
	rm -rf "$g"
	trap - EXIT
fi

# the owner profile against REF
if [ -n "${1:-}" ]; then
	ref=$1
	t=$(mktemp -d "$O/ref.XXXX")
	git -C "$ROOT" show "$ref:image/packages.txt" > "$t/p"
	# a REF after the profiles has the owner's own list too
	git -C "$ROOT" show "$ref:image/packages-owner.txt" >> "$t/p" 2>/dev/null || true
	git -C "$ROOT" show "$ref:image/packages-desktop.txt" > "$t/d"
	pkgs "$t/p" > "$t/base"; pkgs "$t/d" > "$t/desktop"
	git -C "$ROOT" ls-tree -r --name-only "$ref" image/overlay | sed 's|^image/overlay||' | sort > "$t/overlay"
	diff -u "$t/base" "$O/owner-base.txt" || bad "owner packages (no recommends) differ from $ref"
	diff -u "$t/desktop" "$O/owner-desktop.txt" || bad "owner desktop packages differ from $ref"
	diff -u "$t/overlay" "$O/owner-overlay.txt" || bad "owner overlay files differ from $ref"
	rm -rf "$t"
	echo "owner profile against $ref: compared"
fi

echo "owner: $(wc -l < "$O/owner-base.txt") + $(wc -l < "$O/owner-desktop.txt") packages, $(wc -l < "$O/owner-overlay.txt") overlay files"
echo "release: $(wc -l < "$O/release-base.txt") + $(wc -l < "$O/release-desktop.txt") packages, $(wc -l < "$O/release-overlay.txt") overlay files"
echo "features: $(ls "$I"/features/*.list | wc -l) lists, $(wc -l < "$O/features-packages.txt") packages"
echo "lists in $O"
[ "$fail" = 0 ] && echo OK
exit "$fail"
