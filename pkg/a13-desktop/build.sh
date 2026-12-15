#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# a13-desktop for our apt repository: Ubuntu's minimal desktop without the
# packages of the optional features. The release image has it in place of
# ubuntu-desktop-minimal (image/build-rootfs.sh): apt keeps what an
# installed package recommends, so with ubuntu-desktop-minimal installed a
# removed feature (the screen reader, the CJK fonts) would stay on the
# disk. From the repository a new recommend of Ubuntu's reaches the phones
# with an update (docs/maintenance.md).
#
#   pkg/a13-desktop/build.sh [OUT]      pack pkg/a13-desktop/control into
#                                       OUT (default out/a13-repo/debs);
#                                       tools/a13-repo/a13-repo build runs it
#   pkg/a13-desktop/build.sh --refresh  remake the control from the
#                                       archive's ubuntu-desktop-minimal
#                                       (arm64, in a chroot of
#                                       tools/a13-repo/chroot.sh: network,
#                                       no root), then review and commit it
#
# The control: Depends are ubuntu-desktop-minimal's; Recommends its
# recommends that the release image installs: without the packages of
# image/features/*.list, those image/packages-release.txt drops (NAME-)
# and those with no candidate under our pins (a13-port.pref). Its version
# is ubuntu-desktop-minimal's + a13.N: N goes up when the control changes
# for the same Ubuntu version, back to 1 with a new one.
set -euo pipefail
umask 022
ROOT=$(realpath "$(dirname "$0")/../..")
P=$ROOT/pkg/a13-desktop
MAINTAINER=${MAINTAINER:-"chelovechishee <261262090+chelovechishee@users.noreply.github.com>"}
HOMEPAGE=${HOMEPAGE:-https://github.com/chelovechishee/sm-a137f-ubuntu}
export SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-$(git -C "$ROOT" log -1 --format=%ct)}
die() { echo "a13-desktop: $*" >&2; exit 1; }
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
	EOF
}

# DIR PKG CONTROL-TEMPLATE [sed expressions]: control, conffiles, md5sums,

if [ "${1:-}" = --refresh ]; then
	W=$ROOT/out/a13-desktop
	mkdir -p "$W"
	# the archive's ubuntu-desktop-minimal under our pins
	BIND="$ROOT/image/overlay/etc/apt/preferences.d:/a13-prefs" \
	timeout 1800 "$ROOT/tools/a13-repo/chroot.sh" "$W/chroot" arm64 -- bash -euc '
		cp /a13-prefs/a13-port.pref /etc/apt/preferences.d/
		apt-get -q update >/dev/null
		v=$(apt-cache policy ubuntu-desktop-minimal | sed -n "s/^ *Candidate: //p")
		apt-cache show "ubuntu-desktop-minimal=$v" > /tmp/udm
		echo "From: $v"
		sed -n "s/^Depends: /Depends: /p" /tmp/udm
		for p in $(sed -n "s/^Recommends: //p" /tmp/udm | tr -d ","); do
			case $p in "|"|"("*|*")") continue ;; esac
			c=$(apt-cache policy "$p" 2>/dev/null | sed -n "s/^ *Candidate: //p")
			[ -n "$c" ] && [ "$c" != "(none)" ] && echo "Recommend: $p"
		done
	' > "$W/udm.txt" || die "the chroot run failed"
	"$ROOT/tools/a13-repo/chroot.sh" "$W/chroot" arm64 --delete
	from=$(sed -n 's/^From: //p' "$W/udm.txt")
	[ -n "$from" ] || die "no ubuntu-desktop-minimal in the archive"
	feat=" $(sed 's/#.*//' "$ROOT"/image/features/*.list | awk '/^[a-z0-9]/ { print $1 }' | tr '\n' ' ') "
	drop=" $(sed -n 's/^\([a-z0-9][a-z0-9.+-]*\)-$/\1/p' "$ROOT/image/packages-release.txt" | tr '\n' ' ') "
	rec=
	for p in $(sed -n 's/^Recommend: //p' "$W/udm.txt"); do
		case $feat$drop in *" $p "*) continue ;; esac
		case " $rec " in *" $p, "*|*" $p ") continue ;; esac
		rec+="${rec:+, }$p"
	done
	dep=$(sed -n 's/^Depends: //p' "$W/udm.txt")
	old_from=$(sed -n 's/^# From: ubuntu-desktop-minimal //p' "$P/control")
	old_ver=$(sed -n 's/^Version: //p' "$P/control")
	n=1
	if [ "$old_from" = "$from" ]; then
		n=${old_ver##*+a13.}
		{ [ "$(sed -n 's/^Depends: //p' "$P/control")" = "$dep" ] &&
			[ "$(sed -n 's/^Recommends: //p' "$P/control")" = "$rec" ]; } || n=$((n + 1))
	fi
	sed -i -e "s/^# From: ubuntu-desktop-minimal .*/# From: ubuntu-desktop-minimal $from/" \
		-e "s/^Version: .*/Version: $from+a13.$n/" \
		-e "s/^Depends: .*/Depends: $dep/" -e "s/^Recommends: .*/Recommends: $rec/" "$P/control"
	git -C "$ROOT" diff --stat -- pkg/a13-desktop/control >&2
	echo "a13-desktop $from+a13.$n: review pkg/a13-desktop/control and commit it" >&2
	exit 0
fi

OUT=$(realpath -m "${1:-$ROOT/out/a13-repo/debs}")
W=$(realpath -m "$OUT/../a13-desktop.build")
rm -rf "$W"; mkdir -p "$W/root/DEBIAN" "$OUT"
ctl=$(sed '/^#/d' "$P/control")
copyright "$W/root" a13-desktop
size=$(cd "$W/root" && find . -path ./DEBIAN -prune -o -type f -printf '%s\n' -o -printf '1024\n' |
	awk '{ s += int(($1 + 1023) / 1024) } END { print s + 0 }')
{
	sed '/^Description:/,$d' <<<"$ctl"
	echo "Maintainer: $MAINTAINER"
	echo "Priority: optional"
	echo "Homepage: $HOMEPAGE"
	echo "Installed-Size: $size"
	sed -n '/^Description:/,$p' <<<"$ctl"
} > "$W/root/DEBIAN/control"
find "$W/root" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
ver=$(sed -n 's/^Version: //p' "$W/root/DEBIAN/control")
dpkg-deb --root-owner-group -Zxz --build "$W/root" "$OUT/a13-desktop_${ver}_all.deb" >/dev/null
rm -rf "$W"
echo "   a13-desktop_${ver}_all.deb" >&2
