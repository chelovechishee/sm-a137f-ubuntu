#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The names under which this project is public: the one place they are
# set (docs/publishing.md). Sourced by tools/export-public.sh,
# tools/publish-apt.sh, tools/test-public-flow.sh and tools/a13-repo/a13-repo.
#
#   . tools/public-names.sh             the variables below
#   tools/public-names.sh check [DIR]   every file of DIR (default: this
#                                       checkout's tracked files) names
#                                       these repositories and no others
#   tools/public-names.sh rename NEW    the code repository becomes NEW and
#                                       the apt repository NEW-apt: this
#                                       file and every tracked file that
#                                       names them now (README, install.sh,
#                                       the apt source, the packages'
#                                       Homepage...), then check; commit it
#
# The names are also inside what is built from the tree: the apt source of
# a13-archive-keyring and the image, the packages' Homepage, a13-greeting.
# After a rename everything is built again (README.md, "Building").
#
# The tablet's project (sm-t510-ubuntu, sm-t510-ubuntu-apt, the same
# account) is named on purpose in a few texts: check lets it stand.
A13_GH_OWNER=chelovechishee
A13_GH_REPO=sm-a137f-ubuntu
A13_GH_APT_REPO=sm-a137f-ubuntu-apt
# what follows from them
A13_GH_URL=https://github.com/$A13_GH_OWNER/$A13_GH_REPO
A13_GH_REMOTE=git@github.com:$A13_GH_OWNER/$A13_GH_REPO.git
A13_GH_APT_URL=https://$A13_GH_OWNER.github.io/$A13_GH_APT_REPO
A13_GH_APT_REMOTE=git@github.com:$A13_GH_OWNER/$A13_GH_APT_REPO.git
# the author of the public commits, as in the tablet's repository
A13_GH_NAME=chelovechishee
A13_GH_EMAIL=261262090+chelovechishee@users.noreply.github.com
# the account's other projects, which texts may name
A13_GH_OTHER='sm-t510-ubuntu sm-t510-ubuntu-apt'

# executed, not sourced: the commands
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	set -euo pipefail
	ROOT=$(cd "$(dirname "$0")/.." && pwd)
	die() { echo "public-names: $*" >&2; exit 1; }

	# NAME:FILE:LINE for every repository of the account named in DIR
	# (or in the tracked files): github.com/OWNER/NAME, OWNER.github.io/NAME,
	# OWNER/NAME, and the bare sm-*-ubuntu project names
	names_in() {
		local re="$A13_GH_OWNER(/|\\.github\\.io/)[A-Za-z0-9._-]+|\\bsm-[a-z0-9]+-ubuntu(-apt)?\\b"
		if [ -n "${1:-}" ]; then
			(cd "$1" && grep -rnoIE --exclude-dir=.git "$re" . 2>/dev/null | sed 's|^\./||')
		else
			(cd "$ROOT" && git grep -noIE "$re" -- . ':!owner' 2>/dev/null)
		fi | awk -F: '{ n = $3; sub(/.*\//, "", n); sub(/\.git$/, "", n); print n ":" $1 ":" $2 }'
	}

	cmd_check() {
		local bad=0 n f l ok o
		while IFS=: read -r n f l; do
			[ -n "$n" ] || continue
			case $n in "$A13_GH_REPO"|"$A13_GH_APT_REPO") continue ;; esac
			ok=0
			for o in $A13_GH_OTHER; do [ "$n" = "$o" ] && ok=1; done
			[ "$ok" = 1 ] && continue
			echo "$f:$l: names $n, not $A13_GH_REPO or $A13_GH_APT_REPO"
			bad=$((bad + 1))
		done < <(names_in "${1:-}")
		[ "$bad" = 0 ] || die "$bad places name another repository: tools/public-names.sh rename, or fix them"
		echo "public names: $A13_GH_URL and $A13_GH_APT_URL (every place agrees)"
	}

	cmd_rename() {
		local new=${1:-} old=$A13_GH_REPO f
		[[ $new =~ ^[a-z0-9][a-z0-9._-]*$ ]] || die "rename NEW: a GitHub repository name (lower case)"
		[ "$new" != "$old" ] || die "the code repository is $old already"
		[ -z "$(git -C "$ROOT" status --porcelain)" ] || die "commit or put aside your changes first"
		# whole names only; the apt name holds the code name, so it goes first
		while IFS= read -r f; do
			sed -i -E "s/(^|[^a-z0-9-])$old-apt([^a-z0-9-]|$)/\\1$new-apt\\2/g;
				s/(^|[^a-z0-9-])$old([^a-z0-9-]|$)/\\1$new\\2/g" "$ROOT/$f"
		done < <(cd "$ROOT" && git grep -lIE "$old" -- . ':!owner')
		echo "renamed $old -> $new and $old-apt -> $new-apt in:"
		git -C "$ROOT" status --short | sed 's/^/  /'
		# shellcheck disable=SC1091
		. "$ROOT/tools/public-names.sh"
		cmd_check
		echo "Commit it, then build everything again (README.md, \"Building\")."
	}

	case ${1:-} in
	check) shift; cmd_check "$@" ;;
	rename) shift; cmd_rename "$@" ;;
	*) sed -n '3,/^# account) is/p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
	esac
fi
