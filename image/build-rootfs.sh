#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The Ubuntu root file system for the phone, built without root: Ubuntu
# Base arm64 unpacked in a user namespace (subuids give it every owner it
# needs), packages from image/packages*.txt installed in a chroot through
# qemu-user, our files from image/overlay on top, and an ext4 image made
# from it in the same namespace. image/README.md lists what it holds and
# what it fetches.
#
#   image/build-rootfs.sh [SIZE]       # out/rootfs.img, 9G by default
#                                      # (grown to the partition at boot)
#
# A13_PROFILE: what the image is for.
#   owner (default): the dev image, as the owner's phone was built until
#     12-11 (its Russian, Chrome, the assistant, Waydroid's units, ssh with
#     the build machine's key, the automatic login); no phone in use runs
#     it now: the maintainer's own runs the release (docs/maintenance.md).
#   release: the public image (the owner's decision of 12-11):
#     Ubuntu's minimal desktop and the base apps (packages-release.txt),
#     GNOME Web, English; every optional feature (image/features/*.list:
#     office, android, maps, weather, recorder, media, assistant, voice, face,
#     lang-ru) left out, to come as packages a13-feature-NAME of our apt
#     repo; no Google Chrome (whoever wants it installs Google's deb); no ssh
#     key, ssh off (a13-dev-access turns it on), no console login, the PIN
#     set at the first run (gnome-initial-setup, then a13-first-run), then
#     GNOME's session and the automatic login to the lock screen
#     (a13-login-setup); no crash or hardware report sent unless the person
#     turns it on; the Wi-Fi country from the
#     time zone; image/overlay-release over image/overlay, without the
#     paths image/owner-only.list and the feature lists name.
#     KERNEL=mainline only.
#   image/profile-check.sh shows what each profile takes, without root.
# KERNEL: the kernel the image is for.
#   mainline (default): Ubuntu 26.04 for Linux 7.3 (mainline/), the desktop
#     of the phone (Ubuntu Desktop, Chrome, calls and messages, the
#     assistant).
#   samsung: Ubuntu 24.04 for Samsung's 4.19 (kernel/), with our tools and
#     services for its drivers (Wi-Fi, the modem and calls, the power key)
#     and its Wi-Fi modules. The systemd of 26.04 no longer runs on 4.19.
# AUTHORIZED_KEYS: a file of ssh public keys for root (default
# ~/.ssh/a13_ed25519.pub, made when it does not exist); A13_PROFILE=owner only.
# The touchscreen's firmware is Samsung's and never goes into the image:
# tools/a13-touch-fw takes it from the phone's own stock boot image and
# writes it into out/rootfs.img before the image goes onto the phone
# (image/README.md, "Before it goes onto the phone").
# WIFI_COUNTRY: the Wi-Fi regulatory country, ISO 3166 alpha-2 (default RU;
# /etc/default/a13-wifi); A13_PROFILE=release: "tz" by default (from the
# time zone, else the world domain 00), or a fixed country.
# SYSDEBS: A13_PROFILE=release: the system packages of our apt repository
# (default out/a13-repo/debs, from tools/a13-repo/a13-repo build):
# a13-archive-keyring, a13-support, a13-kernel and a13-desktop are
# installed into the image, so that apt updates the files they carry.
# LOCAL_DEBS: a directory of our own builds of Ubuntu packages, all
# installed (default out/local-debs: libmutter +a13.N from
# pkg/mutter/build-libmutter.sh; gnome-calls, chatty, gnome-clocks and
# nautilus +a13.N from pkg/<source>/build-<source>.sh; kept by
# etc/apt/preferences.d/a13-local.pref).
# ASSISTANT: A13_PROFILE=owner: the assistant's programs (default
# out/assistant/bin, from pkg/assistant/build.sh) and the owner's own
# models (default out/assistant/models), named and checked by
# owner/assistant-models.sh (the maintainer's private tree, never
# published); without them the image has no assistant.
# A13_PROFILE=release: no assistant (features assistant and voice).
# WORDS: the keyboard's word list for a13-words (default
# out/a13-words/words.a13w, 25 MB, made by pkg/a13-words/data/build-data.sh;
# CC BY-SA 4.0, usr/share/doc/a13-words/LICENSES.md), checked against the sum
# below; without it the image has no word engine (the keyboard shows no word
# strip). With it the engine is built from pkg/a13-words (needs
# libsystemd-dev:arm64 on the host).
# Face unlock (A13_PROFILE=owner; release: the feature face): the engine
# is built from pkg/a13-face (aarch64-linux-gnu-g++ on the host, the
# headers of the OpenCV of the image). Its two models are the person's own
# (Settings > Face and Unlock adds them); the owner's: FACE_MODELS (default
# out/a13-face/models), named and checked by sha256 in
# owner/face-models.sh (private), installed as the system's
# (/usr/share/a13-face/models); without them face unlock waits for models.
# SNAPSHOT: the Ubuntu archive as it was at that time, from
# snapshot.ubuntu.com (YYYYMMDDTHHMMSSZ, UTC; KERNEL=mainline): the same
# time gives the same Ubuntu packages on every later build. Default: the
# time this build starts, recorded with what it installed. apt takes it
# for the build only (APT::Snapshot, apt.conf(5)): the sources of the image
# keep Ubuntu's own archive, so that the phone gets its updates from there.
# SNAPSHOT=none: the archive as it is now (KERNEL=samsung always: Ubuntu
# keeps no public snapshots of ports.ubuntu.com).
# Every build writes out/rootfs.manifest: the snapshot, then every
# installed package with its version and architecture
# (tools/make-release.sh ships it beside the image).
set -eu
ROOT=$(realpath "$(dirname "$0")/..")
KERNEL=${KERNEL:-mainline}
case $KERNEL in
  mainline) BASE=$ROOT/dl/ubuntu-base-26.04.1-base-arm64.tar.gz ;;
  samsung) BASE=$ROOT/dl/ubuntu-base-24.04.5-base-arm64.tar.gz ;;
  *) echo "KERNEL: mainline or samsung"; exit 1 ;;
esac
A13_PROFILE=${A13_PROFILE:-owner}
case $A13_PROFILE in
  owner) ;;
  release) [ "$KERNEL" = mainline ] || { echo "A13_PROFILE=release: KERNEL=mainline only"; exit 1; } ;;
  *) echo "A13_PROFILE: owner or release"; exit 1 ;;
esac
SIZE=${1:-9G}
if [ "$A13_PROFILE" = owner ]; then
  WIFI_COUNTRY=${WIFI_COUNTRY:-RU}
else
  WIFI_COUNTRY=${WIFI_COUNTRY:-tz}
fi
case $WIFI_COUNTRY in
  [A-Z][A-Z]) ;;
  tz) [ "$A13_PROFILE" = release ] || { echo "WIFI_COUNTRY=tz: A13_PROFILE=release only"; exit 1; } ;;
  *) echo "WIFI_COUNTRY: two capital letters"; exit 1 ;;
esac
OUT=$ROOT/out
R=$OUT/rootfs
if [ "$KERNEL" = samsung ]; then
  [ "${SNAPSHOT:-none}" = none ] || { echo "SNAPSHOT: KERNEL=samsung builds from ports.ubuntu.com, which has no public snapshots"; exit 1; }
  SNAPSHOT=none
fi
SNAPSHOT=${SNAPSHOT:-$(date -u +%Y%m%dT%H%M%SZ)}
case $SNAPSHOT in
  none) ;;
  20[0-9][0-9][01][0-9][0-3][0-9]T[0-2][0-9][0-5][0-9][0-5][0-9]Z) ;;
  *) echo "SNAPSHOT: YYYYMMDDTHHMMSSZ (UTC), as 20261212T060000Z, or none"; exit 1 ;;
esac
KEY=
[ "$A13_PROFILE" = owner ] && KEY=${AUTHORIZED_KEYS:-$HOME/.ssh/a13_ed25519.pub}
LOCAL_DEBS=${LOCAL_DEBS:-$OUT/local-debs}
SYSDEBS=$(realpath -m "${SYSDEBS:-$OUT/a13-repo/debs}")
if [ "$A13_PROFILE" = release ]; then
  for p in a13-archive-keyring a13-support a13-kernel a13-desktop; do
    n=$(find "$SYSDEBS" -maxdepth 1 -name "${p}_*.deb" 2>/dev/null | wc -l)
    [ "$n" = 1 ] || { echo "A13_PROFILE=release: $n ${p}_*.deb in $SYSDEBS, one wanted (tools/a13-repo/a13-repo build)"; exit 1; }
  done
fi
ABIN=${ASSISTANT_BIN:-$OUT/assistant/bin}
AMOD=${ASSISTANT_MODELS:-$OUT/assistant/models}
WORDS=${WORDS:-$OUT/a13-words/words.a13w}
[ -f "$BASE" ] || { echo "no $BASE"; exit 1; }
if [ "$A13_PROFILE" = owner ] && [ ! -f "$KEY" ] && [ -z "${AUTHORIZED_KEYS:-}" ]; then
  ssh-keygen -q -t ed25519 -N '' -C a13-root -f "${KEY%.pub}"
fi
mkdir -p "$OUT"

# The assistant of the owner's image: its models are the owner's own, never
# published; owner/assistant-models.sh (private, left out of every export)
# sets MODELS, their files in AMOD and sha256 in sha256sum's format
ASSIST=0
MODELS=
if [ "$KERNEL" = mainline ] && [ "$A13_PROFILE" = owner ]; then
  [ ! -f "$ROOT/owner/assistant-models.sh" ] || . "$ROOT/owner/assistant-models.sh"
  if [ -n "$MODELS" ] && (cd "$AMOD" 2>/dev/null && echo "$MODELS" | sha256sum -c --quiet) &&
     [ -x "$ABIN/llama-server" ] && [ -x "$ABIN/whisper-cli" ] && [ -x "$ABIN/a13-asr" ]; then
    ASSIST=1
  else
    echo "no assistant: $ABIN (pkg/assistant/build.sh), owner/assistant-models.sh or $AMOD missing or wrong"
  fi
fi

# the keyboard's word list (a13-words), this build of it
if [ -f "$WORDS" ] &&
   echo "86d44c6fd63c7ca9bf9c70a7aea9210d745f91ba54c522af30edfe56132dca65  $WORDS" | sha256sum -c --quiet; then
  :
else
  echo "no word list: $WORDS missing or wrong (the keyboard has no word strip)"
  WORDS=
fi

# face unlock: the owner's models (owner/face-models.sh: FACEMODELS, the
# detector and the recognizer with their sha256), none in any other image
FMOD=${FACE_MODELS:-$OUT/a13-face/models}
FACE=0
FACEMODELS=
if [ "$A13_PROFILE" = release ]; then
  echo "no face unlock: A13_PROFILE=release (the feature face)"
else
  FACE=1
  [ ! -f "$ROOT/owner/face-models.sh" ] || . "$ROOT/owner/face-models.sh"
  if [ -z "$FACEMODELS" ] || ! (cd "$FMOD" 2>/dev/null && echo "$FACEMODELS" | sha256sum -c --quiet); then
    echo "face unlock without models: owner/face-models.sh or $FMOD missing or wrong (Settings adds them)"
    FACEMODELS=
  fi
fi

# everything below runs as root of a user namespace with subuids/subgids;
# IMAGE_ONLY=1: only the ext4 image of the tree already built. The script
# below is one single-quoted string: no apostrophe in it, not even in a
# comment, or the string ends there and the rest runs outside the namespace
# (a manifest of an earlier build never stays beside a tree it does not list)
[ "${IMAGE_ONLY:-0}" = 1 ] || rm -f "$OUT/rootfs.manifest"
# that rule checked: the lines from bash -eu -c to the lone closing quote
# hold no other apostrophe (one there ran the rest of the script outside)
q=$(awk -v Q="'" '/bash -eu -c / && $0 ~ Q"$" { on = 1; next } on && $0 == Q { on = 0 } on && index($0, Q) { print FILENAME ":" FNR ": " $0 }' "$0")
[ -z "$q" ] || { echo "an apostrophe inside the namespace script:"; echo "$q"; exit 1; }
# (--uts: the chroot has the phone's host name, a13, not this PC's: ssl-cert,
# ssh-keygen and others write the host name into what they make)
[ "${IMAGE_ONLY:-0}" = 1 ] || unshare --map-auto --map-root-user --mount --pid --uts --fork --kill-child \
  env ROOT="$ROOT" BASE="$BASE" R="$R" OUT="$OUT" SIZE="$SIZE" KEY="$KEY" SNAPSHOT="$SNAPSHOT" \
  KERNEL="$KERNEL" A13_PROFILE="$A13_PROFILE" WIFI_COUNTRY="$WIFI_COUNTRY" LOCAL_DEBS="$LOCAL_DEBS" SYSDEBS="$SYSDEBS" \
  ABIN="$ABIN" AMOD="$AMOD" ASSIST="$ASSIST" MODELS="$MODELS" WORDS="$WORDS" FMOD="$FMOD" FACE="$FACE" FACEMODELS="$FACEMODELS" \
  bash -eu -c '
umask 022
step() { echo "== $*"; }
hostname a13
[ "$(hostname)" = a13 ] || { echo "the build namespace is not named a13"; exit 1; }
# a fresh tree each time: the previous one is only ours inside the namespace
if [ -d "$R" ]; then
  step "old $R"
  find "$R" -mindepth 1 -delete
fi
mkdir -p "$R"
step "Ubuntu Base"
tar -xzpf "$BASE" -C "$R" --numeric-owner

mount --rbind /dev "$R/dev"
mount -t proc proc "$R/proc"
mount --rbind /sys "$R/sys"
mount -t tmpfs tmpfs "$R/tmp"
mount -t tmpfs tmpfs "$R/run"
# downloaded packages stay on the PC between builds
mkdir -p "$OUT/apt-cache/partial"
mount --bind "$OUT/apt-cache" "$R/var/cache/apt/archives"
cp -L /etc/resolv.conf "$R/etc/resolv.conf"
# no services start in the chroot
printf "#!/bin/sh\nexit 101\n" > "$R/usr/sbin/policy-rc.d"
chmod 755 "$R/usr/sbin/policy-rc.d"
# the archive at SNAPSHOT for every apt run of the build: apt maps the
# sources of Ubuntu Base (archive.ubuntu.com, security.ubuntu.com) to
# snapshot.ubuntu.com itself (Acquire::Snapshots, apt.conf(5)), so the
# sources stay as the phone keeps them; https there, and Ubuntu Base has
# no CA certificates yet: those of the build machine, in the tmpfs of /tmp.
# The file goes at the end of the build
SNAPCONF=$R/etc/apt/apt.conf.d/99a13-build-snapshot
if [ "$SNAPSHOT" != none ]; then
  step "Ubuntu archive at $SNAPSHOT (snapshot.ubuntu.com)"
  cp -L /etc/ssl/certs/ca-certificates.crt "$R/tmp/a13-build-ca.crt"
  printf "%s\n" "// image/build-rootfs.sh, for the build only" \
    "APT::Snapshot \"$SNAPSHOT\";" \
    "Acquire::https::CaInfo \"/tmp/a13-build-ca.crt\";" > "$SNAPCONF"
fi

ch() { chroot "$R" /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin \
  DEBIAN_FRONTEND=noninteractive LC_ALL=C.UTF-8 HOME=/root "$@"; }
step "apt"
ch sed -i "s/^Components: main restricted$/Components: main restricted universe/" /etc/apt/sources.list.d/ubuntu.sources
ch apt-get update -q
ch apt-get -y -q dist-upgrade
# ubuntu-base is minimized: keep its man/doc excludes, but let the
# translations in (the user reads Russian; universe apps have no langpack)
[ ! -f "$R/etc/dpkg/dpkg.cfg.d/excludes" ] || sed -i "\#^path-exclude=/usr/share/locale/\*/LC_MESSAGES/\*\.mo#d" "$R/etc/dpkg/dpkg.cfg.d/excludes"
# and the documents of our own packages: their NOTICE and licences
# (attribution the licences of their parts ask for) are more than the
# copyright file the excludes keep
[ ! -f "$R/etc/dpkg/dpkg.cfg.d/excludes" ] || echo "path-include=/usr/share/doc/a13*" >> "$R/etc/dpkg/dpkg.cfg.d/excludes"
# the base for both profiles; the owner adds what is a feature in the release
PKGS=$(grep -vE "^(#|$)" "$ROOT/image/packages.txt")
[ "$A13_PROFILE" = release ] || PKGS="$PKGS $(grep -vE "^(#|$)" "$ROOT/image/packages-owner.txt")"
ch apt-get -y -q install --no-install-recommends $PKGS
# X (GNOME on Xorg, testing) on the Samsung kernel only
[ "$KERNEL" = samsung ] && ch apt-get -y -q install --no-install-recommends \
  $(grep -vE "^(#|$)" "$ROOT/image/packages-x11.txt")
if [ "$KERNEL" = mainline ]; then
  # the desktop set with its recommends; the pins of the port and the zram
  # and plymouth settings first, so that no kernel, boot loader,
  # cloud-init or snap-only deb comes in with it
  for f in etc/apt/preferences.d/a13-port.pref etc/apt/preferences.d/a13-local.pref \
           usr/lib/systemd/zram-generator.conf.d/50-a13.conf etc/plymouth/plymouthd.conf; do
    install -D -m 644 "$ROOT/image/overlay/$f" "$R/$f"
  done
  DESKTOP=$ROOT/image/packages-desktop.txt
  [ "$A13_PROFILE" = release ] && DESKTOP=$ROOT/image/packages-release.txt
  ch apt-get -y -q -o Dpkg::Options::=--force-confold install \
    $(grep -vE "^(#|$)" "$DESKTOP")
fi
if [ "$A13_PROFILE" = release ]; then
  # a13-desktop in place of ubuntu-desktop-minimal (pkg/a13-desktop, from
  # SYSDEBS): its Depends, and of its Recommends those this image installs,
  # without the packages of a feature. apt keeps what an installed package
  # recommends (APT::AutoRemove::RecommendsImportant): with
  # ubuntu-desktop-minimal installed, removing a feature (the screen
  # reader, the CJK fonts) would leave its packages on the disk,
  # recommended by it
  step "a13-desktop"
  feat=" $(cat "$ROOT"/image/features/*.list | sed "s/#.*//" | awk "/^[a-z0-9]/ { print \$1 }" | tr "\n" " ") "
  udm=$(ch dpkg-query -W -f="\${Version}" ubuntu-desktop-minimal)
  from=$(sed -n "s/^# From: ubuntu-desktop-minimal //p" "$ROOT/pkg/a13-desktop/control")
  [ "$udm" = "$from" ] || {
    echo "a13-desktop was made from ubuntu-desktop-minimal $from, the archive has $udm: pkg/a13-desktop/build.sh --refresh"; exit 1; }
  cp "$SYSDEBS"/a13-desktop_*.deb "$R/tmp/"
  ch sh -c "dpkg -i /tmp/a13-desktop_*.deb" >/dev/null
  rm -f "$R"/tmp/a13-desktop_*.deb
  # every recommend of it in the image, every installed recommend of
  # ubuntu-desktop-minimal in the image that no feature carries
  for p in $(ch dpkg-query -W -f="\${Recommends}" a13-desktop | tr -d ","); do
    [ "$(ch dpkg-query -W -f="\${db:Status-Abbrev}" "$p" 2>/dev/null)" = "ii " ] ||
      { echo "a13-desktop recommends $p, not in the image: pkg/a13-desktop/build.sh --refresh"; exit 1; }
  done
  rec=" $(ch dpkg-query -W -f="\${Recommends}" a13-desktop | tr -d ",") "
  for p in $(ch dpkg-query -W -f="\${Recommends}" ubuntu-desktop-minimal | tr -d ","); do
    case $p in "|"|"("*|*")") continue ;; esac
    case $feat$rec in *" $p "*) continue ;; esac
    [ "$(ch dpkg-query -W -f="\${db:Status-Abbrev}" "$p" 2>/dev/null)" != "ii " ] ||
      { echo "the image has $p, a recommend of ubuntu-desktop-minimal that a13-desktop lacks: pkg/a13-desktop/build.sh --refresh"; exit 1; }
  done
  ch apt-get -y -q purge ubuntu-desktop-minimal
  # nothing of the image is left without a reason to stay
  if ch apt-get -s autoremove | grep "^Remv"; then
    echo "release image: apt would remove the packages above (a13-desktop)"; exit 1
  fi
  # no installed package recommends (or needs) a package of a feature: its
  # removal would leave it
  ch dpkg-query -W -f="\${db:Status-Abbrev} \${Package} \${Depends} \${Pre-Depends} \${Recommends}\n" |
    tr -d ",|" | awk -v feat="$feat" "\$1 == \"ii\" { for (i = 3; i <= NF; i++) if (index(feat, \" \" \$i \" \")) print \$2 \" -> \" \$i }" |
    sort -u > "$OUT/release-feature-rdeps.txt"
  if [ -s "$OUT/release-feature-rdeps.txt" ]; then
    cat "$OUT/release-feature-rdeps.txt"
    echo "release image: these keep a feature package after its removal (out/release-feature-rdeps.txt)"; exit 1
  fi
fi
if [ "$KERNEL" = mainline ] && [ "$A13_PROFILE" = owner ]; then
  # Google Chrome from the Google repository (the choice of the user; arm64
  # since 2026): the key is checked against the fingerprint Google publishes,
  # and the .sources file is the one the Chrome postinst keeps for updates
  GKEY=EB4C1BFD4F042F6DDDCCEC917721F63BD38B4796
  curl -fsS https://dl.google.com/linux/linux_signing_key.pub > "$OUT/google-key.asc"
  gpg --show-keys --with-colons "$OUT/google-key.asc" | grep -q "^fpr:*$GKEY:" \
    || { echo "Google signing key: wrong fingerprint"; exit 1; }
  install -d -m 755 "$R/usr/share/keyrings"
  gpg --dearmor < "$OUT/google-key.asc" > "$R/usr/share/keyrings/google-chrome.gpg"
  chmod 644 "$R/usr/share/keyrings/google-chrome.gpg"
  printf "%s\n" "X-Repolib-Name: Google Chrome" "Types: deb" \
    "URIs: https://dl.google.com/linux/chrome-stable/deb/" "Suites: stable" \
    "Components: main" "Architectures: arm64" \
    "Signed-By: /usr/share/keyrings/google-chrome.gpg" \
    > "$R/etc/apt/sources.list.d/google-chrome.sources"
  ch apt-get update -q
  ch apt-get -y -q install --no-install-recommends google-chrome-stable
fi
if [ "$KERNEL" = mainline ]; then
  # calls and SMS: GNOME Calls and Chatty, over a13-mm and a13-callaudio,
  # which take the D-Bus names of ModemManager and callaudiod. The empty
  # package a13-telephony-provides (image/debs) provides and conflicts with
  # both, so that neither comes in; no recommends (mmsd-tng, imagemagick)
  dpkg-deb --root-owner-group --build "$ROOT/image/debs/a13-telephony-provides" \
    "$R/tmp/a13-telephony-provides.deb" >/dev/null
  ch apt-get -y -q install --no-install-recommends /tmp/a13-telephony-provides.deb \
    gnome-calls chatty
  # their daemons, started with each session (as a13-callaudio below)
  ch systemctl --global enable calls-daemon.service sm.puri.Chatty-daemon.service >/dev/null
  # our builds of Ubuntu packages (libmutter +a13.N: the touch grab crash,
  # popups that fit nowhere), over the Ubuntu ones of the same version; the pin
  # (a13-local.pref) keeps them
  # (the release: not those of a feature, GNOME Maps, nor the proxy client)
  if ls "$LOCAL_DEBS"/*.deb >/dev/null 2>&1; then
    mkdir -p "$R/tmp/local-debs"
    for d in "$LOCAL_DEBS"/*.deb; do
      if [ "$A13_PROFILE" = release ]; then
        case ${d##*/} in gnome-maps_*|[Hh]app_*|[Hh]app-*) continue ;; esac
      fi
      cp "$d" "$R/tmp/local-debs/"
    done
    ch sh -c "apt-get -y -q install --no-install-recommends --allow-downgrades /tmp/local-debs/*.deb"
  else
    echo "no $LOCAL_DEBS (pkg/mutter/build-libmutter.sh): libmutter as Ubuntu has it"
  fi
fi
# (a13-still below: a program of the image itself, in no package)
mkdir -p "$R/usr/local/bin"

step "overlay"
cp -a "$ROOT/image/overlay/." "$R/"
# the checkout may be group-writable (umask 002): not in the image
(cd "$ROOT/image/overlay" && find . -mindepth 1) | while read -r p; do chmod go-w "$R/$p"; done
# the licence of our files and the notices of what the image holds from others
install -D -m 644 "$ROOT/LICENSE" "$R/usr/share/doc/a13/LICENSE"
install -D -m 644 "$ROOT/NOTICE" "$R/usr/share/doc/a13/NOTICE"
if [ "$A13_PROFILE" = release ]; then
  # the release: without the owner phone files (image/owner-only.list) and
  # without what the features carry (the paths of image/features/*.list),
  # then its own files (image/overlay-release) over the rest
  for p in $(awk "/^\\// { print \$1 }" "$ROOT/image/owner-only.list" "$ROOT"/image/features/*.list); do
    case $p in
      /etc/?*|/usr/?*|/var/?*) rm -rf "${R:?}$p" ;;
      *) echo "not a path of the image: $p"; exit 1 ;;
    esac
  done
  cp -a "$ROOT/image/overlay-release/." "$R/"
  (cd "$ROOT/image/overlay-release" && find . -mindepth 1) | while read -r p; do chmod go-w "$R/$p"; done
  # the first run in the languages it knows (image/locale-release/LANG/a13-first-run.po)
  for po in "$ROOT"/image/locale-release/*/*.po; do
    lang=$(basename "$(dirname "$po")")
    install -d "$R/usr/share/locale/$lang/LC_MESSAGES"
    msgfmt -c -o "$R/usr/share/locale/$lang/LC_MESSAGES/$(basename "$po" .po).mo" "$po"
  done
  # the lock screen still, ours (95-a13-release.gschema.override points at it)
  install -d "$R/usr/share/backgrounds/a13"
  python3 -I "$ROOT/tools/a13-make-still.py" "$R/usr/share/backgrounds/a13/a13-still.png"
  chmod 644 "$R/usr/share/backgrounds/a13/a13-still.png"
fi
# our translations of apps the language pack leaves in English
# (image/locale/LANG/DOMAIN.po: «Камера», GNOME Snapshot), compiled by the
# msgfmt of the build machine (gettext); glibc reads locale-langpack first, so
# a language pack that brings its own later wins
for po in "$ROOT"/image/locale/*/*.po; do
  lang=$(basename "$(dirname "$po")")
  install -d "$R/usr/share/locale/$lang/LC_MESSAGES"
  msgfmt -c -o "$R/usr/share/locale/$lang/LC_MESSAGES/$(basename "$po" .po).mo" "$po"
done
# (programs that came by a patch, which does not carry the mode)
[ ! -e "$R/usr/bin/a13-webapp-icons" ] || chmod 755 "$R/usr/bin/a13-webapp-icons"
# new accounts get the touch style sheets of GTK 4 and 3 (larger targets,
# usr/share/a13/gtk-*/touch.css) through an @import in their gtk.css
chmod 700 "$R/etc/skel/.config"
# and the ring and notification level 80 of 100 (the state of WirePlumber, the
# "System sounds" slider): quieter than the music
chmod 700 "$R/etc/skel/.local" "$R/etc/skel/.local/state" "$R/etc/skel/.local/state/wireplumber"
# static tools: for debugging the framebuffer and the touchscreen, the
# vendor partition (a13-lpmap: the firmware of CONNSYS), the modem and
# calls (a13-mdinit, a13-ril, a13-speechd; a13-dial dials from a shell).
# a13-speechd knows the mainline sound card only: calls on the Samsung
# kernel get no voice from it
TOOLS="fb-test fb-pan touch-paint a13-lpmap a13-mdinit a13-ril a13-speechd"
# and for the Samsung kernel: CONNSYS (a13-wmt), the power key
# (a13-powerkey), Samsung IPC by hand (a13-ipc)
[ "$KERNEL" = samsung ] && TOOLS="$TOOLS a13-wmt a13-powerkey a13-ipc"
# calls and SMS in the apps of the desktop: a13-mm (the D-Bus API of
# ModemManager, over a13-ril) and a13-callaudio (that of callaudiod); both
# include tools/a13-dbus.h
TOOLS="$TOOLS a13-mm a13-callaudio"
for t in $TOOLS; do
  aarch64-linux-gnu-gcc -static -O2 -s -w -o "$R/usr/bin/$t" "$ROOT/tools/$t.c"
done
install -m 755 "$ROOT/tools/a13-dial" "$R/usr/bin/a13-dial"
# photos at full size: a13-still makes the JPEG from a raw frame of the
# camera stream (libcamera +a13.4 still socket, Snapshot +a13.2); static,
# with the libjpeg-turbo of the archive (its dev package unpacked aside)
ch sh -c "cd /tmp && apt-get -q download libjpeg-turbo8-dev"
J="$R/tmp/a13-jpeg"
rm -rf "$J"
dpkg-deb -x "$R"/tmp/libjpeg-turbo8-dev_*.deb "$J"
aarch64-linux-gnu-gcc -static -O2 -s -I"$J/usr/include" -I"$J/usr/include/aarch64-linux-gnu" \
  -o "$R/usr/local/bin/a13-still" "$ROOT/tools/a13-still.c" \
  "$J/usr/lib/aarch64-linux-gnu/libjpeg.a" -lpthread -lm
rm -rf "$J" "$R"/tmp/libjpeg-turbo8-dev_*.deb
# the sound: the compressor and limiter of the loudspeaker (a LADSPA plugin
# that the software DSP of WirePlumber loads, usr/share/wireplumber/
# wireplumber.conf.d/a13-sound.conf), the ringtone and its level
# (a13-ringtone, as the user), the speech parameters of the loudspeaker in
# calls (a13-sphparam, see README)
mkdir -p "$R/usr/lib/ladspa"
aarch64-linux-gnu-gcc -shared -fPIC -O2 -s -o "$R/usr/lib/ladspa/a13-speaker-dsp.so" \
  "$ROOT/tools/a13-speaker-dsp.c" -lm
chmod 644 "$R/usr/lib/ladspa/a13-speaker-dsp.so"
install -m 755 "$ROOT/tools/a13-ringtone" "$ROOT/tools/a13-sphparam" "$R/usr/bin/"
# "find my phone" by SMS (a13-find-phone, with each session of a user; its
# word and numbers are set by the user)
install -m 755 "$ROOT/tools/a13-find-phone" "$R/usr/bin/"
# the block list by hand (a13-block; a13-ril declines the calls on it,
# Calls and Chatty change it from their menus)
install -m 755 "$ROOT/tools/a13-block" "$R/usr/bin/"
# SOS (a13-sos: five quick presses of the power key, the a13-phone
# extension, sos.js; its numbers are set by the user); it uses
# the parts of a13-find-phone, next to it
install -m 755 "$ROOT/tools/a13-sos" "$R/usr/bin/"
# the backgrounds of the lock screen (wallpaper.js, «Экран блокировки» in
# Settings): our own loops Mist and Ripples and the still, computed on the
# build machine (tools/a13-wallpaper-loops, python3-numpy there; the same
# files every run), and a13-wallpaper-import, which makes the video or
# picture of the person into one on the phone (as the person, GStreamer);
# pkg/build-system.sh puts the same into a13-support
python3 -I "$ROOT/tools/a13-wallpaper-loops" "$R/usr/share/a13-wallpaper" >/dev/null
chmod 755 "$R/usr/share/a13-wallpaper"
chmod 644 "$R"/usr/share/a13-wallpaper/*.a13f
install -m 755 "$ROOT/tools/a13-wallpaper-import" "$R/usr/bin/"
# the user a13-mm (usr/lib/sysusers.d/a13-mm.conf) now, so that a13-ril
# finds it at the first boot; a13-mm at boot, a13-callaudio with each
# session of a user
ch systemd-sysusers >/dev/null
ch systemctl enable a13-mm.service >/dev/null
ch systemctl --global enable a13-callaudio.service >/dev/null
ch systemctl --global enable a13-find-phone.service >/dev/null
# the alarms of Clocks ring with Clocks closed: a13-alarm-wake starts it in the
# background before each alarm (with each session of a user)
ch systemctl --global enable a13-alarm-wake.service >/dev/null
# and with the phone powered off: a copy of their plan in /run, from which
# the hook of systemd-shutdown sets the RTC to power the phone on a few minutes
# before the next one (a13-poweroff-alarm; the RTC driver of the kernel makes
# that alarm a power-on)
ch systemctl enable a13-poweroff-alarm.path >/dev/null
# the web-app icons of Chrome in the shape of the other app icons
# (a13-webapp-icons, when Chrome writes them; the dev image only)
[ "$A13_PROFILE" = release ] || ch systemctl --global enable a13-webapp-icons.path >/dev/null
# the interface of the phone on again after the safe mode of GNOME (a13-phone-ui-guard)
ch systemctl --global enable a13-phone-ui-guard.service >/dev/null
# the folders of the person follow a switch of the language with their
# contents (a13-user-dirs; the own dialog of GNOME would make new empty ones)
ch systemctl --global enable a13-user-dirs.service >/dev/null
# the photos to a computer over the USB cable (MTP: umtp-responder on a
# FunctionFS function next to RNDIS and ACM, usr/sbin/a13-mtp and its
# units a13-mtp@, a13-mtp-share@, a13-mtp-guard@, not enabled): the
# notification «Передать фото» with each session of a user, a13-mtp-notify,
# which starts a13-mtp@USER through the polkit rule 50-a13-mtp.rules; the
# kernel needs CONFIG_USB_CONFIGFS_F_FS (a13.fragment). The package brings
# its own umtp-responder.service, which stays off (not enabled by the
# package); the modes of the two programs are set here again, as for
# a13-webapp-icons
chmod 755 "$R/usr/sbin/a13-mtp" "$R/usr/bin/a13-mtp-notify"
ch systemctl --global enable a13-mtp-notify.service >/dev/null
# the battery use by app («Батарея», usr/lib/a13-battery): a sample every
# 15 min of awake time (the extension asks for more at the screen and app
# changes)
ch systemctl --global enable a13-battery-sample.timer >/dev/null
# the Wi-Fi modules of kernel/build-modules.sh; their firmware stays in
# the phone, in /vendor
if [ "$KERNEL" = mainline ]; then
  :
elif [ -d "$OUT/modules" ]; then
  cp -r "$OUT/modules/." "$R/usr/lib/modules/"
  chmod -R go-w "$R/usr/lib/modules"
  for d in "$OUT"/modules/*/; do ch depmod "$(basename "$d")"; done
else
  echo "no $OUT/modules (kernel/build-modules.sh): the image has no Wi-Fi"
fi
mkdir -p "$R/vendor" "$R/nvdata"
# (WIFI_COUNTRY=tz: the release file of image/overlay-release takes the
# country from the time zone, and a13-wifi-country.path sets it again at
# each change of the zone)
[ "$WIFI_COUNTRY" = tz ] || sed -i "s/^WIFI_COUNTRY=.*/WIFI_COUNTRY=$WIFI_COUNTRY/" "$R/etc/default/a13-wifi"
if [ "$KERNEL" = mainline ] && [ "$A13_PROFILE" = owner ]; then
  # Chrome: our wrapper (image/chrome/google-chrome-a13: Wayland and the
  # on-screen keyboard, the scale of the screen alone, an Android user
  # agent, the default page zoom of etc/a13/chrome-flags.conf) takes the
  # place of the one of Google, kept as google-chrome.real: every start
  # goes through it, the app grid, xdg-open and the sites installed as
  # apps, and Chrome updates keep it. The extension "A13 phone identity"
  # (image/chrome/a13-browsing, packed in usr/share/a13/chrome-ext)
  # and the policies are in the overlay
  W=/opt/google/chrome/google-chrome
  ch dpkg-divert --add --rename --divert "$W.real" "$W" >/dev/null
  install -m 755 "$ROOT/image/chrome/google-chrome-a13" "$R$W"
fi
# the assistant (usr/lib/a13-assistant, from the overlay): its programs
# and models, or none of it
if [ "$ASSIST" = 1 ]; then
  install -m 755 "$ABIN/llama-server" "$ABIN/whisper-cli" "$ABIN/a13-asr" "$R/usr/lib/a13-assistant/"
  echo "$MODELS" | while read -r _ m; do install -m 644 "$AMOD/$m" "$R/usr/share/a13-assistant/"; done
  # its .pyc, written here: the app runs as the person and cannot write them
  ch python3 -m compileall -q /usr/lib/a13-assistant/py
else
  rm -rf "$R/usr/bin/a13-assistant" "$R/usr/lib/a13-assistant" "$R/usr/share/a13-assistant" \
    "$R/usr/share/applications/org.a13.Assistant.desktop" \
    "$R/usr/share/dbus-1/services/org.a13.Assistant.service" \
    "$R/usr/lib/systemd/user/a13-assistant.service" \
    "$R/usr/libexec/a13-dictation" "$R/usr/share/dbus-1/services/org.a13.Dictation.service" \
    "$R/usr/lib/systemd/user/a13-dictation.service" \
    "$R/usr/share/icons/hicolor/scalable/apps/org.a13.Assistant.svg" "$R/etc/a13-assistant.conf"
fi
# the words of the keyboard (a13-words, pkg/a13-words: built here; its units
# from the overlay; started by D-Bus on the first call of the keyboard): its
# word list, or none of it
if [ -n "$WORDS" ]; then
  make -s -C "$ROOT/pkg/a13-words" B="$OUT/a13-words/build" arm
  install -D -m 755 "$OUT/a13-words/build/arm64/a13-words" "$OUT/a13-words/build/arm64/a13-words-cli" \
    -t "$R/usr/libexec"
  install -D -m 644 "$WORDS" "$R/usr/share/a13-words/words.a13w"
else
  rm -rf "$R/usr/libexec/a13-words" "$R/usr/libexec/a13-words-cli" \
    "$R/usr/share/dbus-1/services/org.a13.Words.service" \
    "$R/usr/lib/systemd/user/a13-words.service"
fi
# face unlock (a13-faced, usr/lib/a13-face, from the overlay; started by
# D-Bus when the lock screen asks): its engine, built here against the
# headers of the OpenCV of the image (its -dev packages downloaded, not
# installed), and the models of the owner as the system ones, if given;
# or none of it
if [ "$FACE" = 1 ]; then
  rm -rf "$OUT/a13-face/dev" "$R/tmp/a13-face-dev"
  mkdir -p "$OUT/a13-face/dev" "$R/tmp/a13-face-dev"
  ch sh -c "cd /tmp/a13-face-dev && apt-get -q download libopencv-core-dev libopencv-imgproc-dev \
    libopencv-objdetect-dev libopencv-video-dev libopencv-calib3d-dev libopencv-features2d-dev \
    libopencv-flann-dev" >/dev/null
  for d in "$R"/tmp/a13-face-dev/*.deb; do dpkg-deb -x "$d" "$OUT/a13-face/dev"; done
  rm -rf "$R/tmp/a13-face-dev"
  make -s -C "$ROOT/pkg/a13-face" B="$OUT/a13-face/build" INC="$OUT/a13-face/dev/usr/include" \
    LIB="$R/usr/lib/aarch64-linux-gnu" arm
  install -m 755 "$OUT/a13-face/build/arm64/a13-face-engine" "$R/usr/lib/a13-face/"
  if [ -n "$FACEMODELS" ]; then
    fdet=$(echo "$FACEMODELS" | awk "NR == 1 { print \$2 }")
    frec=$(echo "$FACEMODELS" | awk "NR == 2 { print \$2 }")
    install -D -m 644 "$FMOD/$fdet" "$R/usr/share/a13-face/models/detector.onnx"
    install -D -m 644 "$FMOD/$frec" "$R/usr/share/a13-face/models/recognizer.onnx"
    for l in "$FMOD"/LICENSE.*; do
      [ ! -f "$l" ] || install -D -m 644 "$l" -t "$R/usr/share/doc/a13-face-models"
    done
  fi
  ch python3 -m compileall -q /usr/lib/a13-face
else
  rm -rf "$R/usr/lib/a13-face" "$R/usr/share/a13-face" "$R/etc/a13-face.conf" \
    "$R/usr/lib/systemd/system/a13-faced.service" "$R/usr/lib/tmpfiles.d/a13-face.conf" \
    "$R/usr/share/dbus-1/system.d/org.a13.Face.conf" \
    "$R/usr/share/dbus-1/system-services/org.a13.Face.service" \
    "$R/usr/share/polkit-1/actions/org.a13.face.policy"
  # the release keeps the panel of Settings: it offers the feature face
  [ "$A13_PROFILE" = release ] || rm -f "$R/usr/share/applications/gnome-a13-face-panel.desktop" \
    "$R/usr/share/icons/hicolor/scalable/apps/org.a13.Face.svg"
fi
# «Компас» (usr/lib/a13-compass, from the overlay: Python, GTK 4; reads the
# magnetometer and the accelerometer from IIO sysfs, world-readable)
ch python3 -m compileall -q /usr/lib/a13-compass
# the battery counter (usr/lib/a13-battery, from the overlay: Python; shown
# by Settings, «Батарея»)
ch python3 -m compileall -q /usr/lib/a13-battery
chown -R 0:0 "$R/etc/systemd" "$R/usr/lib/systemd" "$R/usr/local" 2>/dev/null || true
# our programs (cp -a kept the checkout owner)
for o in overlay overlay-release; do
  (cd "$ROOT/image/$o" && find usr/bin usr/sbin -mindepth 1) | while read -r p; do
    [ ! -e "$R/$p" ] || chown -h 0:0 "$R/$p"
  done
done
# ssh for root with the build machine key: the owner phone only
if [ "$A13_PROFILE" = owner ]; then
  install -d -m 700 "$R/root/.ssh"
  install -m 600 "$KEY" "$R/root/.ssh/authorized_keys"
fi
ch locale-gen en_US.UTF-8 ru_RU.UTF-8 >/dev/null
# the system language, as an installer leaves it: accountsservice (Ubuntu
# patch) takes the regional formats of a new user from it and, without
# it, never answers SetLanguage, which hangs gnome-initial-setup. The
# release: English, Russian is chosen at the first run (a13-lang-ru)
if [ "$A13_PROFILE" = owner ]; then
  ch update-locale LANG=ru_RU.UTF-8
else
  ch update-locale LANG=en_US.UTF-8
fi
# the desktop: GDM and GNOME on Wayland over a13fb (KMS, kernel patch
# 0005) or, on mainline, simpledrm; schemas with our defaults (90-a13.gschema.override).
# gnome-initial-setup 46 makes windows of a fixed size, wider than the 540
# points of GNOME at scale 2: it draws at scale 1 with larger text
# instead, for the first boot (GDM) and the first login. Version 50 adapts
# to narrow screens and starts from systemd units instead of autostart.
FIRST=$R/etc/xdg/autostart/gnome-initial-setup-first-login.desktop
if [ -f "$FIRST" ]; then
  mkdir -p "$R/usr/share/gdm/greeter/applications"
  sed "s|^Exec=|Exec=env GDK_SCALE=1 GDK_DPI_SCALE=1.5 |" \
    "$R/usr/share/applications/gnome-initial-setup.desktop" \
    > "$R/usr/share/gdm/greeter/applications/gnome-initial-setup.desktop"
  sed -i "s|^Exec=/|Exec=env GDK_SCALE=1 GDK_DPI_SCALE=1.5 /|" "$FIRST"
fi
# update-notifier does not start with the session (12-11): updates are
# unattended (52a13-unattended-upgrades) and its windows do not fit the
# portrait screen (93-a13-portrait.gschema.override); it stays runnable
UN=$R/etc/xdg/autostart/update-notifier.desktop
if [ -f "$UN" ]; then
  sed -i -e "/^Hidden=/d" -e "/^X-GNOME-Autostart-enabled=/d" \
    -e "0,/^\[Desktop Entry\]/s//[Desktop Entry]\nHidden=true\nX-GNOME-Autostart-enabled=false/" "$UN"
fi
ch glib-compile-schemas /usr/share/glib-2.0/schemas
# the system dconf database "a13" (etc/dconf/db/a13.d: the size of the file
# chooser, locked; usr/share/dconf/profile/user puts it under the database of each
# account)
ch dconf update
# the app grid of a phone: NoDisplay copies of the launchers it does not need
# (they stay runnable from a terminal and by their desktop id); the one of
# Waydroid is the whole Android desktop, and each Android app gets a
# launcher of its own («Лицо и разблокировка» and «Батарея» are panels of
# Settings: gnome-control-center +a13, pkg/gnome-control-center)
mkdir -p "$R/usr/local/share/applications"
# and the tools the person of a phone has no use for (12-09: a profiler, a
# hardware map, the input method set-up, fonts, logs, keys, a scanner, a
# torrent client, the drawing and formula parts of LibreOffice, a music
# player nobody fills)
for id in htop vim nm-connection-editor gnome-language-selector \
          debian-xterm debian-uxterm org.gnome.Extensions org.gnome.Terminal \
          Waydroid org.gnome.Sysprof lstopo org.freedesktop.IBus.Setup \
          org.gnome.font-viewer org.gnome.Logs org.gnome.seahorse.Application \
          simple-scan transmission-gtk libreoffice-draw libreoffice-math \
          org.gnome.Rhythmbox3; do
  f=$R/usr/share/applications/$id.desktop
  [ -f "$f" ] || continue
  sed -e "/^NoDisplay=/d" -e "0,/^\[Desktop Entry\]/s//[Desktop Entry]\nNoDisplay=true/" \
    "$f" > "$R/usr/local/share/applications/$id.desktop"
done
# the binderfs of Waydroid on the host, made before its container manager
# starts (a13-binderfs.service, WantedBy= that manager): the mount namespace
# of the manager (waydroid-container.service.d/a13.conf) would otherwise
# keep the binderfs it mounts to itself, and the waydroid commands of the
# person (the launch or install of an app) would wait for the service
# manager of Android
[ "$A13_PROFILE" = release ] || ch systemctl enable a13-binderfs.service >/dev/null
# WhatsApp in Waydroid (each unit waits for /usr/bin/waydroid):
# - the photos of the phone for the apps of Android (the gallery of
#   WhatsApp), read-only, bound into the storage of Android before the
#   container starts, new shots scanned while it runs
#   (a13-waydroid-photos.service, WantedBy= that manager);
# - the photos WhatsApp received as the folder Pictures/WhatsApp of the
#   person: a read-only view from boot on, hidden from the library of
#   Shotwell, a bookmark in Files (a13-waydroid-received.service);
# - always ready: Android starts a minute into the session of the person
#   (a13-waydroid-session.service, a user unit) and is trimmed for the
#   background at each start of its container (a13-waydroid-background.service,
#   WantedBy= that manager; /etc/default/a13-waydroid-background);
# - the earpiece or the loudspeaker for a call (a13-waydroid-route@UID.service)
#   is started by the shell for the call (polkit 50-a13-waydroid-route.rules):
#   not enabled. /var/lib/waydroid/overlay/vendor/etc holds the audio policy
#   of Android with an earpiece (the overlay of Waydroid over its vendor image)
# (the release: the feature android)
if [ "$A13_PROFILE" = owner ]; then
  ch systemctl enable a13-waydroid-photos.service a13-waydroid-received.service \
    a13-waydroid-background.service >/dev/null
  ch systemctl --global enable a13-waydroid-session.service >/dev/null
fi
# The dev image only: the additions of the maintainer (owner/rootfs-hook.sh,
# private, never published), sourced with R set
if [ "$A13_PROFILE" = owner ] && [ -f "$ROOT/owner/rootfs-hook.sh" ]; then
  . "$ROOT/owner/rootfs-hook.sh"
fi
# The app grid after the portrait check of every app (12-11), NoDisplay
# copies as above:
# - the leftovers of other desktops and tools: Phosh (mobi.phosh.*), Tecla
#   (Sysprof, the drawing and formula parts of LibreOffice and Rhythmbox are
#   in the list above), Resources (a desktop system monitor: Settings shows
#   the battery use by app, «Батарея»)
# - what does not fit the portrait screen and the person has no use for:
#   Remmina (1119 points wide), Disks (no narrow layout), Characters (its
#   two panes stay side by side up to 500 px; the keyboard has the emoji),
#   Help (the guide of the Ubuntu desktop, its pages wider than the screen),
#   Disk Usage (its results 1178 points wide), Software Updater (1465:
#   updates are automatic, 52a13-unattended-upgrades), the LibreOffice
#   start centre (Writer and Calc have their own icons) and Impress (the
#   slide list takes two thirds of the width; presentations still open in
#   it from Files)
for f in "$R"/usr/share/applications/mobi.phosh.*.desktop; do
  [ -f "$f" ] || continue
  sed -e "/^NoDisplay=/d" -e "0,/^\[Desktop Entry\]/s//[Desktop Entry]\nNoDisplay=true/" \
    "$f" > "$R/usr/local/share/applications/${f##*/}"
done
for id in org.gnome.Tecla net.nokyan.Resources org.remmina.Remmina remmina-gnome \
          org.gnome.DiskUtility org.gnome.Characters org.gnome.Yelp \
          org.gnome.baobab update-manager libreoffice-startcenter \
          libreoffice-impress; do
  f=$R/usr/share/applications/$id.desktop
  [ -f "$f" ] || continue
  sed -e "/^NoDisplay=/d" -e "0,/^\[Desktop Entry\]/s//[Desktop Entry]\nNoDisplay=true/" \
    "$f" > "$R/usr/local/share/applications/$id.desktop"
done
ch update-desktop-database /usr/local/share/applications 2>/dev/null || true
ch update-desktop-database /usr/share/applications 2>/dev/null || true
ch gtk-update-icon-cache -q -t /usr/share/icons/hicolor 2>/dev/null || true
ch gtk-update-icon-cache -q -t /usr/share/icons/A13 2>/dev/null || true
ch systemctl set-default graphical.target >/dev/null
if [ "$A13_PROFILE" = owner ]; then
  ch systemctl enable systemd-networkd systemd-resolved ssh serial-getty@ttyGS0.service >/dev/null
else
  # the release: ssh installed but off (a13-dev-access on, from Settings),
  # with no host keys of the build (made when it is turned on); no login
  # on the USB serial console
  ch systemctl enable systemd-networkd systemd-resolved >/dev/null
  ch systemctl disable ssh.service ssh.socket >/dev/null 2>&1 || true
  if ch systemctl -q is-enabled ssh.service 2>/dev/null || ch systemctl -q is-enabled ssh.socket 2>/dev/null; then
    echo "ssh is still enabled"; exit 1
  fi
  rm -f "$R"/etc/ssh/ssh_host_*
  ch systemctl mask serial-getty@ttyGS0.service >/dev/null
  # the Wi-Fi country after each change of the time zone; the language
  # packages of the accounts (a13-lang-pack); the first updates, once, the
  # first time the phone is online (a13-first-update: the usual ones wait
  # for the charger); the second half of the first run at the first login
  # of an account (a13-first-run)
  ch systemctl enable a13-wifi-country.path a13-lang-pack.path a13-lang-pack.service \
    a13-first-update.service >/dev/null
  ch systemctl --global enable a13-first-run.service >/dev/null
  # the session of GNOME and the automatic login (to the lock screen and
  # its PIN) for the account of the first run, once it has its PIN
  # (a13-login-setup: when an account or a password changes, and before GDM)
  ch systemctl enable a13-login-setup.path a13-login-setup.service >/dev/null
  # Nothing leaves the phone unless the person asks. Apport keeps crash
  # reports on the phone; whoopsie, which sends them to the error tracker
  # of Ubuntu, is started by whoopsie.path at each new one: off (Settings,
  # Privacy, Diagnostics turns it on again, through whoopsie-preferences).
  # Ubuntu Insights collects a hardware report 5 minutes into each start
  # and sends it weekly when its consent file says yes; with no consent
  # file it keeps and sends nothing (a "no" would send a notice of the
  # refusal), and the page for it in the first setup is skipped
  # (vendor.conf): its timers off too (image/README.md says how to share
  # it). Disabled, not masked: upgrades of the packages keep the choice,
  # and the person can turn each on.
  ch systemctl disable whoopsie.path >/dev/null 2>&1 || true
  ch systemctl --global disable ubuntu-insights-collect.timer ubuntu-insights-upload.timer >/dev/null 2>&1 || true
  for u in whoopsie.path; do
    ! ch systemctl -q is-enabled "$u" 2>/dev/null || { echo "release image: $u is enabled"; exit 1; }
  done
  for u in ubuntu-insights-collect.timer ubuntu-insights-upload.timer; do
    ! ch systemctl --global -q is-enabled "$u" 2>/dev/null || { echo "release image: $u is enabled"; exit 1; }
  done
  ! ls "$R"/etc/skel/.config/ubuntu-insights 2>/dev/null | grep -q . ||
    { echo "release image: a consent file of Ubuntu Insights in /etc/skel"; exit 1; }
fi
# the boot count of boot/initramfs: a13-boot-ok.service clears it at a
# clean shutdown, its timer two minutes into a boot
ch systemctl enable a13-boot-ok.service a13-boot-ok.timer >/dev/null
# the self-signed certificate of ssl-cert, made on the phone at the first
# boot by the ssl-cert.service of Ubuntu (the build ones go at the end)
! ch dpkg -s ssl-cert >/dev/null 2>&1 || ch systemctl is-enabled -q ssl-cert.service ||
  { echo "ssl-cert.service is not enabled: no phone would make its certificate"; exit 1; }
# the charge limit chosen in Ubuntu, kept where the charging screen of
# boot/initramfs reads it (/var/lib/a13-charger/limit)
ch systemctl enable a13-charger-limit.service a13-charger-limit.path >/dev/null
# the console of the last boot (ramoops) into /var/lib/systemd/pstore
ch systemctl enable systemd-pstore.service >/dev/null
ch systemctl enable a13-vendor.service a13-modem.service a13-ril.service >/dev/null
# Wi-Fi and Bluetooth on mainline: CONNSYS with the calibration of the phone and
# addresses; the Wi-Fi scan that gets stuck is reset (a13-wifi-rescue)
[ "$KERNEL" = mainline ] && ch systemctl enable a13-wifi-mainline.service \
  a13-bt.service a13-wifi-rescue.timer >/dev/null
# Wi-Fi connected but passing nothing (the group frames lost, 12-02): the
# watchdog checks the gateway and the counters of the driver, then reconnects
[ "$KERNEL" = mainline ] && ch systemctl enable a13-wifi-watchdog.service >/dev/null
# Location only from the own GPS of the phone, only while an app asks
# (a13-location.socket: the NMEA source of GeoClue connects there and that starts
# the GNSS session; etc/geoclue/conf.d/90-a13-location.conf turns the online
# sources off, etc/apparmor.d/local lets GeoClue reach the socket)
ch systemctl enable a13-location.socket >/dev/null
# our own GNSS host (tools/gnssd, written clean-room): installed beside
# a13-location; the socket starts it only once
# /usr/share/a13-gnssd/use-a13-gnssd.conf is copied into
# /etc/systemd/system/a13-location.socket.d/ (usr/lib/systemd/system/a13-gnssd.service)
"$ROOT/tools/gnssd/build.sh" arm64 "$ROOT/out/gnssd" >/dev/null
install -m 755 "$ROOT/out/gnssd/arm64/a13-gnssd" "$R/usr/sbin/a13-gnssd"
# System sleep as on a phone (a13-sleepd): the mainline modem wakes the phone
# for calls and SMS, so a13-ril holds sleep off only for those; on the
# Samsung kernel the modem cannot, and a13-ril holds it while the radio is on
if [ "$KERNEL" = mainline ]; then
  ch systemctl enable a13-sleepd.service >/dev/null
  # lift to wake: the events of the accelerometer wake the phone (a13-lift)
  ch systemctl enable a13-lift.service >/dev/null
else
  sed -i "s/^A13_RIL_HOLD=.*/A13_RIL_HOLD=radio/" "$R/etc/default/a13-ril"
fi
# the services for the drivers of the Samsung kernel
[ "$KERNEL" = mainline ] || ch systemctl enable a13-wmt.service \
  a13-wifi.service a13-powerkey.service >/dev/null
ch systemctl mask systemd-networkd-wait-online.service >/dev/null
# nothing to do on a phone: news for the console login, and e2scrub, which
# needs LVM snapshots
ch systemctl mask motd-news.timer e2scrub_all.timer e2scrub_reap.service >/dev/null
# one person uses this phone: the account made at the first boot
# (gnome-initial-setup) logs in by itself from the next boot on
# (a13-autologin) and joins nopasswdlogin, whose members GDM lets in and
# the screen unlocks without a password; sudo, polkit, ssh and the
# console are other PAM services and keep it. The keyring keeps its
# password (one prompt per boot)
# The release: no nopasswdlogin; the PIN made at the first run
# (etc/security/pwquality.conf.d/90-a13-pin.conf lets six digits pass)
# opens the lock screen, which the session shows at once after the
# automatic login of a13-login-setup
if [ "$A13_PROFILE" = owner ] && [ -f "$R/etc/pam.d/gdm-password" ]; then
  ch groupadd -r nopasswdlogin
  sed -i "/pam_succeed_if.so user != root/r $ROOT/image/gdm-password.insert" \
    "$R/etc/pam.d/gdm-password"
  grep -q "ingroup nopasswdlogin" "$R/etc/pam.d/gdm-password"
  ch systemctl enable a13-autologin.service >/dev/null
fi
# face unlock: the PIN accepted by gdm-password (the login and lock screens)
# lets face unlock follow (image/pam-face.insert, after common-auth: a wrong
# PIN never reaches it)
if [ "$FACE" = 1 ] && [ -f "$R/etc/pam.d/gdm-password" ]; then
  sed -i "/^@include common-auth/r $ROOT/image/pam-face.insert" "$R/etc/pam.d/gdm-password"
  grep -q "a13-face-pin" "$R/etc/pam.d/gdm-password"
fi
# the release: the system packages of our apt repository take over the
# files the overlay and the boot image put there (the same files: they
# are built from this tree by pkg/build-system.sh), so that apt updates
# them; a13-kernel only stages its boot image in a chroot
if [ "$A13_PROFILE" = release ]; then
  step "a13-archive-keyring, a13-support, a13-kernel"
  rm -rf "$R/tmp/sysdebs"; mkdir -p "$R/tmp/sysdebs"
  cp "$SYSDEBS"/a13-archive-keyring_*.deb "$SYSDEBS"/a13-support_*.deb "$SYSDEBS"/a13-kernel_*.deb "$R/tmp/sysdebs/"
  # the Ubuntu copy of a file that a13-support diverts back in place
  # first (the overlay copy went in before the desktop set, the Ubuntu
  # one aside as .dpkg-dist), so that the preinst keeps it as PATH.ubuntu
  for f in $(grep -vE "^(#|$)" "$ROOT/pkg/a13-support/diverts"); do
    [ ! -f "$R$f.dpkg-dist" ] || mv "$R$f.dpkg-dist" "$R$f"
  done
  ch sh -c "dpkg -i --force-confold /tmp/sysdebs/*.deb"
  rm -rf "$R/tmp/sysdebs"
  ch dpkg --verify a13-archive-keyring a13-support a13-kernel > "$OUT/release-verify.txt" || true
  # a file of theirs changed by this build: under /etc a note (a changed
  # conffile stays, ours lands beside it as .dpkg-dist), elsewhere wrong
  grep " c /" "$OUT/release-verify.txt" | sed "s/^/note: changed here: /" || true
  if grep -v " c /" "$OUT/release-verify.txt"; then
    echo "release image: files of our packages differ from them (above)"; exit 1
  fi
fi
# the release: what must never be in it
if [ "$A13_PROFILE" = release ]; then
  for f in root/.ssh/authorized_keys usr/lib/systemd/system/a13-autologin.service \
           usr/sbin/a13-ssh-home opt/google/chrome; do
    [ ! -e "$R/$f" ] || { echo "release image: $f must not be there"; exit 1; }
  done
  ! grep -q nopasswdlogin "$R/etc/pam.d/gdm-password" 2>/dev/null ||
    { echo "release image: nopasswdlogin in gdm-password"; exit 1; }
fi
# the manifest: every installed package, its version and architecture,
# after the snapshot of the archive it came from (tools/make-release.sh
# ships it and checks it against the image); the same lines in the image
# for the report of the phone (a13-report)
step "manifest"
{
  echo "# image/build-rootfs.sh A13_PROFILE=$A13_PROFILE KERNEL=$KERNEL"
  echo "# snapshot $SNAPSHOT"
  echo "# built $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  ch dpkg-query -W -f="\${db:Status-Abbrev} \${Package} \${Version} \${Architecture}\n" |
    awk "\$1 == \"ii\" { print \$2, \$3, \$4 }" | LC_ALL=C sort
} > "$OUT/rootfs.manifest.part"
grep -q "^a13-support \|^dpkg " "$OUT/rootfs.manifest.part" || { echo "manifest: no packages"; exit 1; }
sed -n "1,3p" "$OUT/rootfs.manifest.part" > "$R/usr/share/doc/a13/image-build.txt"
chmod 644 "$R/usr/share/doc/a13/image-build.txt"
# (apt keeps the indexes of the snapshot beside those of the archive: only
# the archive ones stay, those the sources of the image name)
rm -f "$SNAPCONF" "$R"/var/lib/apt/lists/snapshot.ubuntu.com_*
ln -sf ../run/systemd/resolve/stub-resolv.conf "$R/etc/resolv.conf"
rm -f "$R/usr/sbin/policy-rc.d"
: > "$R/etc/machine-id"
# the same on every phone, made in the build: the D-Bus machine ID (a link
# to /etc/machine-id once systemd has made that at the first boot), the
# self-signed certificate of ssl-cert, its key and its hash link
# (the ssl-cert.service of Ubuntu makes them on the phone), and the copy of the
# resolv.conf of the PC that the postinst of systemd-resolved kept
rm -f "$R/var/lib/dbus/machine-id" "$R/etc/.resolv.conf.systemd-resolved.bak" \
  "$R/etc/ssl/certs/ssl-cert-snakeoil.pem" "$R/etc/ssl/private/ssl-cert-snakeoil.key"
find "$R/etc/ssl/certs" -maxdepth 1 -type l -lname "*ssl-cert-snakeoil.pem" -delete
# the logs of the build: they name the PC (ssh-keygen prints root@ and
# the host of the PC into the term.log of apt); kept, emptied
find "$R/var/log" -type f ! -name "*.journal" -exec truncate -s 0 {} +

# the mounts (an rbind of /sys cannot be unmounted piecewise in a user
# namespace) go away with this namespace; the image is made in another one
'
# the manifest of this tree, once the tree is complete
[ "${IMAGE_ONLY:-0}" = 1 ] || mv "$OUT/rootfs.manifest.part" "$OUT/rootfs.manifest"

# the image in a namespace of its own, without the chroot's mounts
exec unshare --map-auto --map-root-user \
  env R="$R" OUT="$OUT" SIZE="$SIZE" bash -eu -c '
echo "== ext4 $SIZE"
rm -f "$OUT/rootfs.img"
# no orphan_file: a newer kernel (mainline) stopped without unmounting leaves
# orphan_present set, and the Samsung 4.19 then refuses to mount the root rw
mke2fs -q -t ext4 -L a13root -O ^orphan_file -E lazy_itable_init=0,lazy_journal_init=0 \
  -d "$R" "$OUT/rootfs.img" "$SIZE"
e2fsck -fn "$OUT/rootfs.img" >/dev/null
'
