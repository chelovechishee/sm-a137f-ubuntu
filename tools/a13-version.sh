# SPDX-License-Identifier: GPL-2.0-or-later
# The project version, sourced by the scripts that read it
# (pkg/build-system.sh, pkg/a13-features/build.sh, pkg/a13-desktop/build.sh,
# owner/a13-owner/build.sh, tools/make-release.sh, tools/a13-repo/a13-repo).
# One version, two spellings (docs/maintenance.md, "Version numbers"):
#
#   the version     x.y.z, or x.y.z~rcN for a release candidate: the top
#                   "## VERSION — title" heading of CHANGELOG.md, the
#                   packages' Debian version (a13-kernel: KERNEL+VERSION),
#                   install.sh's RELEASE=. "~" sorts before anything, so
#                   1.0.0~rc1 < 1.0.0 and the release upgrades the candidate.
#   the tag form    the same with "-" for "~" (git refs and release file
#                   names cannot hold "~"): the git tag v1.0.0-rc1, the
#                   release v1.0.0-rc1, rootfs-1.0.0-rc1.img.zst.
#
# The tag form is never a Debian version: 1.0.0-rc1 there would be upstream
# 1.0.0, Debian revision rc1, newer than 1.0.0. a13_version_ok refuses it.

# VERSION: is it a version (x.y.z or x.y.z~rcN)?
a13_version_ok() {
	[[ $1 =~ ^[0-9]+\.[0-9]+\.[0-9]+(~rc[1-9][0-9]*)?$ ]]
}

# VERSION -> its tag form (1.0.0~rc1 -> 1.0.0-rc1); the git tag is v + it
a13_version_tag() {
	printf '%s\n' "${1/\~/-}"
}

# ROOT -> the version of the top "## VERSION — title" heading of
# ROOT/CHANGELOG.md; with VERSION set in the environment, that one (a test
# build), checked the same way. Fails with a message on stderr.
a13_version() {
	local v
	v=$(sed -n 's/^## \([0-9][^ ]*\)\( .*\)\?$/\1/p' "$1/CHANGELOG.md" 2>/dev/null | head -1)
	if [ -n "${VERSION:-}" ]; then
		[ "$VERSION" = "$v" ] || echo "note: VERSION=$VERSION, not CHANGELOG.md's ${v:-(none)}: a test build" >&2
		v=$VERSION
	fi
	if [ -z "$v" ]; then
		echo "no version: CHANGELOG.md has no \"## x.y.z — title\" heading on top" >&2
		return 1
	fi
	if ! a13_version_ok "$v"; then
		case $v in
		*-rc*) echo "version $v: a release candidate is x.y.z~rcN (its tag is vx.y.z-rcN)" >&2 ;;
		*) echo "version $v: not x.y.z or x.y.z~rcN" >&2 ;;
		esac
		return 1
	fi
	printf '%s\n' "$v"
}
