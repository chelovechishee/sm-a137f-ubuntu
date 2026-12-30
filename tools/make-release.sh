#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The files of a GitHub release, made on this PC from images already tested
# on the maintainer's phone (docs/maintenance.md). It never uploads: the
# maintainer attaches out/release/vTAG/* to the release by hand.
#
# The version is CHANGELOG.md's top heading, x.y.z or x.y.z~rcN; its tag
# form (tools/a13-version.sh: "-" for "~", 1.0.0~rc1 -> 1.0.0-rc1) names the
# release vTAG and its files. install.sh's RELEASE= must be the version, and
# the image's a13-support and a13-kernel must carry it.
#
#   tools/make-release.sh
#
# ROOTFS: the system image (default out/rootfs.img), made with
#   A13_PROFILE=release; an image of the owner profile is refused (it has
#   Google Chrome, an ssh key, the automatic login). MANIFEST: the list of
#   its packages that build-rootfs.sh wrote beside it (default ROOTFS with
#   .manifest for .img: out/rootfs.manifest), checked against the image.
# PARTS: boot-kernel.gz and boot-ramdisk.cpio.gz (default out/mainline/parts,
#   PART=boot PARTS=out/mainline/parts mainline/make-boot.sh boot/initramfs
#   out/mainline/boot.img), and BOOT, the image that run made (default
#   out/mainline/boot.img), the one tested on the phone.
# STOCK: the maintainer's stock boot.img, recovery.img and vbmeta.img, the
#   firmware the release is tested with (default firmware/<TESTED>/img).
#
# The image must hold the system packages of our apt repository
# (a13-archive-keyring, a13-support, a13-kernel: image/build-rootfs.sh
# SYSDEBS) and a13-desktop in place of ubuntu-desktop-minimal; a13-kernel's
# kernel and initramfs must be PARTS, byte for byte, so that the first
# boot's image is the package's own (a13-boot-image knows it as its
# version); no stock device tree (install.sh writes the phone's own), no
# open rescue (/etc/a13/rescue.conf).
#
# What goes out, in out/release/vTAG/:
#   rootfs-TAG.img.zst      the system image, shrunk to its contents (it
#                           grows to the partition at the first boot)
#   boot-kernel.gz          our wrapper with our kernel and device tree
#   boot-ramdisk.cpio.gz    our initramfs
#   EXPECTED                the SHA-256 of the boot.img and vbmeta.img that
#                           install.sh makes from the tested firmware
#   rootfs-TAG.manifest     every package of the image and its version, after
#                           the snapshot of Ubuntu's archive it was built
#                           from (SNAPSHOT= of build-rootfs.sh builds it again)
#   SHA256SUMS, NOTES.md    the sums; the CHANGELOG.md section of VERSION,
#                           then the snapshot and where the licences and
#                           sources are (NOTICE at the tag)
# Never in it: a boot or recovery image (they hold Samsung's device tree),
# vbmeta, any firmware of Samsung's, the touchscreen's included, a model;
# nor a build path of this PC or a match of ~/.config/a13/private-patterns
# (tools/a13-leak-check reads every block of the image, the boot parts and
# the notes; a hit names the file and the pattern's number only).
set -euo pipefail
T=$(cd "$(dirname "$0")/.." && pwd)
TESTED=${TESTED:-A137FXXSCEZB1}
ROOTFS=${ROOTFS:-$T/out/rootfs.img}
MANIFEST=${MANIFEST:-${ROOTFS%.img}.manifest}
PARTS=${PARTS:-$T/out/mainline/parts}
BOOT=${BOOT:-$T/out/mainline/boot.img}
STOCK=${STOCK:-$T/firmware/$TESTED/img}
die() { echo "make-release: $*" >&2; exit 1; }

. "$T/tools/a13-version.sh"
V=$(VERSION= a13_version "$T") || die "no version heading in CHANGELOG.md"
TAG=$(a13_version_tag "$V")
[ "$(sed -n 's/^RELEASE=//p' "$T/install.sh")" = "$V" ] || die "install.sh: RELEASE is not $V (CHANGELOG.md)"
# install.sh's A13_APT_URL test switch replaces exactly this line
APT=$(sed -n 's/^URIs: *//p' "$T/image/overlay-release/etc/apt/sources.list.d/a13.sources")
grep -qx "APT_URL=$APT" "$T/install.sh" || die "install.sh: APT_URL is not $APT (image/overlay-release a13.sources)"
OUT=${OUT:-$T/out/release/v$TAG}
for f in "$ROOTFS" "$MANIFEST" "$PARTS/boot-kernel.gz" "$PARTS/boot-ramdisk.cpio.gz" "$BOOT" \
	"$STOCK/boot.img" "$STOCK/recovery.img" "$STOCK/vbmeta.img"; do
	[ -f "$f" ] || die "no $f"
done

# the system image: the release profile, and nothing that must not go out
dbg() { debugfs -R "$1" "$ROOTFS" 2>&1; }
exists() { dbg "stat $1" | grep -q '^Inode:'; }
exists /etc/gnome-initial-setup/vendor.conf || die "$ROOTFS: not an A13_PROFILE=release image"
for p in /opt/google /root/.ssh/authorized_keys /usr/lib/systemd/system/a13-autologin.service \
	/usr/sbin/a13-ssh-home /usr/lib/firmware/tsp_himax /usr/lib/firmware/tsp_novatek \
	/etc/a13/rescue.conf /var/lib/a13-kernel/stock; do
	! exists "$p" || die "$ROOTFS: $p must not be in a release image"
done
# no language or speech model (the owner image's are in /usr/share/a13-assistant)
for d in /usr/share/a13-assistant /usr/share/a13-assistant/models; do
	m=$(dbg "ls -p $d" | awk -F/ '$6 ~ /\.(gguf|bin)$/ { print $6; exit }')
	[ -z "$m" ] || die "$ROOTFS: $d/$m: no model goes into a release image"
done
# no face model (the owner image's are in /usr/share/a13-face/models);
# tools/a13-leak-check below refuses any model file anywhere
! exists /usr/share/a13-face/models || die "$ROOTFS: /usr/share/a13-face/models: no model goes into a release image"
# the packages: installed, and the kernel of a13-kernel is the one of PARTS
dbg 'cat /var/lib/dpkg/status' > "$T/out/.release-status.$$"
inst() { awk -v p="$1" -v RS= '$0 ~ "(^|\n)Package: " p "\n" && /\nStatus: install ok installed/ { print; exit }' \
	"$T/out/.release-status.$$" | sed -n 's/^Version: //p'; }
for p in a13-archive-keyring a13-support a13-kernel a13-desktop; do
	[ -n "$(inst "$p")" ] || { rm -f "$T/out/.release-status.$$"; die "$ROOTFS: $p is not installed (image/build-rootfs.sh, SYSDEBS)"; }
done
[ -z "$(inst ubuntu-desktop-minimal)" ] || { rm -f "$T/out/.release-status.$$"; die "$ROOTFS: ubuntu-desktop-minimal is installed (a13-desktop takes its place)"; }
KV=$(inst a13-kernel)
SV=$(inst a13-support)
# the manifest lists exactly the packages of this image, at their versions
awk -v RS= '/\nStatus: install ok installed/ {
	p = v = a = ""; n = split($0, l, "\n")
	for (i = 1; i <= n; i++) {
		if (l[i] ~ /^Package: /) p = substr(l[i], 10)
		else if (l[i] ~ /^Version: /) v = substr(l[i], 10)
		else if (l[i] ~ /^Architecture: /) a = substr(l[i], 15)
	}
	print p, v, a }' "$T/out/.release-status.$$" | LC_ALL=C sort > "$T/out/.release-pkgs.$$"
rm -f "$T/out/.release-status.$$"
if ! grep -v '^#' "$MANIFEST" | cmp -s - "$T/out/.release-pkgs.$$"; then
	grep -v '^#' "$MANIFEST" | diff - "$T/out/.release-pkgs.$$" | head -n 8 >&2 || true
	rm -f "$T/out/.release-pkgs.$$"
	die "$MANIFEST does not list the packages of $ROOTFS (< manifest, > image): not the build of this image?"
fi
rm -f "$T/out/.release-pkgs.$$"
SNAP=$(sed -n 's/^# snapshot //p' "$MANIFEST")
case $SNAP in
20[0-9]*Z) ;;
*) die "$MANIFEST: no snapshot of Ubuntu's archive (\"$SNAP\"): a release is built with one (image/build-rootfs.sh SNAPSHOT=)" ;;
esac
[ "$SV" = "$V" ] || die "$ROOTFS: a13-support is $SV, not $V (CHANGELOG.md): build the packages and the image again"
[ "${KV#*+}" = "$V" ] || die "$ROOTFS: a13-kernel is $KV, not KERNEL+$V (CHANGELOG.md)"
for f in kernel.gz:boot-kernel.gz ramdisk.cpio.gz:boot-ramdisk.cpio.gz; do
	[ "$(debugfs -R "cat /usr/lib/a13-kernel/$KV/${f%%:*}" "$ROOTFS" 2>/dev/null | sha256sum)" = "$(sha256sum < "$PARTS/${f#*:}")" ] ||
		die "$ROOTFS: a13-kernel $KV's ${f%%:*} is not $PARTS/${f#*:}: build the package from these parts (pkg/build-system.sh)"
done
debugfs -R 'cat /etc/apt/sources.list.d/a13.sources' "$ROOTFS" 2>/dev/null | grep -qx 'Enabled: yes' ||
	die "$ROOTFS: our apt source is not enabled"
[ -z "$(debugfs -R 'cat /etc/machine-id' "$ROOTFS" 2>/dev/null)" ] || die "$ROOTFS: has a machine id (was it booted?)"
# D-Bus's machine ID: none, or the link to /etc/machine-id (dbus's tmpfiles
# makes it at the first boot); a file of the build would be on every phone
dbg 'stat /var/lib/dbus/machine-id' | grep -q 'Type: symlink' ||
	[ -z "$(debugfs -R 'cat /var/lib/dbus/machine-id' "$ROOTFS" 2>/dev/null)" ] ||
	die "$ROOTFS: has a D-Bus machine id (/var/lib/dbus/machine-id)"
# made in the build, with the build's host name in them, or a copy of the
# PC's own file: the self-signed certificate of ssl-cert and its key
# (Ubuntu's ssl-cert.service makes them on the phone at the first boot: it
# must be enabled), the resolv.conf the postinst of systemd-resolved kept
for p in /etc/ssl/certs/ssl-cert-snakeoil.pem /etc/ssl/private/ssl-cert-snakeoil.key \
	/etc/.resolv.conf.systemd-resolved.bak; do
	! exists "$p" || die "$ROOTFS: $p must not be in a release image (image/build-rootfs.sh removes it)"
done
! exists /usr/sbin/make-ssl-cert || exists /etc/systemd/system/multi-user.target.wants/ssl-cert.service ||
	die "$ROOTFS: ssl-cert.service is not enabled: no phone would make its certificate"
! dbg 'ls -p /etc/ssl/certs' | awk -F/ '$6 ~ /^[0-9a-f]+\.[0-9]+$/ { print "stat /etc/ssl/certs/" $6 }' |
	debugfs -f - "$ROOTFS" 2>/dev/null | grep -q 'link dest: .*snakeoil' ||
	die "$ROOTFS: a hash link to the snakeoil certificate in /etc/ssl/certs"
! dbg 'ls -l /etc/ssh' | grep -q 'ssh_host_' || die "$ROOTFS: has ssh host keys"
# the kernel's banner: build@a13 and the build time in UTC (the PC's user,
# host and zone stay here; mainline/build-kernel.sh)
banner=$(zcat "$PARTS/boot-kernel.gz" | strings -a | grep -m1 -E '^Linux version [0-9].* #[0-9]+ ' || true)
case $banner in *"(build@a13)"*" UTC "[0-9][0-9][0-9][0-9]*) ;;
*) die "$PARTS/boot-kernel.gz: its banner is not build@a13 with a UTC time: rebuild with mainline/build-kernel.sh" ;; esac
# nothing of this PC in what goes out: no build path (home, worktree), no
# match of the private patterns, in any block of the image or in the boot
# parts (tools/a13-leak-check; read without root)
"$T/tools/a13-leak-check" "$ROOTFS" "$PARTS/boot-kernel.gz" "$PARTS/boot-ramdisk.cpio.gz" ||
	die "this PC's paths or private data in the files above: fix the build"

# the boot image: install.sh's assembly from the parts and the tested
# firmware must give exactly the image tested on the phone
mkdir -p "$OUT"
W=$(mktemp -d "$OUT/.work.XXXXXX")
trap 'rm -rf "$W"' EXIT
"$T/mainline/assemble-boot.sh" "$PARTS/boot-kernel.gz" "$PARTS/boot-ramdisk.cpio.gz" \
	"$STOCK/boot.img" "$W/boot.img"
cmp -s "$W/boot.img" "$BOOT" || die "the assembled boot.img differs from $BOOT: keep mainline/assemble-boot.sh in step with make-boot.sh"
python3 "$T/boot/vbmeta-disable.py" "$STOCK/vbmeta.img" "$W/vbmeta.img" >/dev/null
fw=$(grep -aoE 'A137F[A-Z0-9]{8}' "$STOCK/vbmeta.img" | head -n1)
[ "$fw" = "$TESTED" ] || die "$STOCK is $fw, not $TESTED"

rm -f "$OUT"/rootfs-*.img.zst "$OUT"/rootfs-*.manifest "$OUT"/boot-* "$OUT"/EXPECTED "$OUT"/SHA256SUMS "$OUT"/NOTES.md
cp "$PARTS/boot-kernel.gz" "$PARTS/boot-ramdisk.cpio.gz" "$OUT/"
cp "$MANIFEST" "$OUT/rootfs-$TAG.manifest"
{
	echo "# install.sh's boot.img and vbmeta.img from the firmware this release was tested with"
	echo "$TESTED boot.img $(sha256sum < "$W/boot.img" | cut -d' ' -f1)"
	echo "$TESTED vbmeta.img $(sha256sum < "$W/vbmeta.img" | cut -d' ' -f1)"
} > "$OUT/EXPECTED"

# shrunk to its contents plus 256 MiB (the first boot's own writes come
# before the growth); a copy: the tested image stays as it is
cp --sparse=always "$ROOTFS" "$W/rootfs.img"
e2fsck -fy "$W/rootfs.img" >/dev/null 2>&1 || [ $? -le 1 ] || die "e2fsck failed on the copy"
# (LC_ALL=C: resize2fs -P speaks the PC's language)
min=$(LC_ALL=C resize2fs -P "$W/rootfs.img" 2>/dev/null | awk -F': ' '/minimum/ {print $2}')
bs=$(LC_ALL=C dumpe2fs -h "$W/rootfs.img" 2>/dev/null | awk -F': *' '/^Block size/ {print $2}')
[ -n "$min" ] && [ -n "$bs" ] || die "$W/rootfs.img: no minimum size or block size from resize2fs -P, dumpe2fs"
resize2fs "$W/rootfs.img" $(( min + 256 * 1048576 / bs )) >/dev/null 2>&1 || die "resize2fs failed on the copy"
e2fsck -fn "$W/rootfs.img" >/dev/null 2>&1
zstd -q -19 -T0 --long=27 "$W/rootfs.img" -o "$OUT/rootfs-$TAG.img.zst"
[ "$(stat -c %s "$OUT/rootfs-$TAG.img.zst")" -lt $((1900 * 1048576)) ] ||
	die "rootfs-$TAG.img.zst is over 1.9 GiB: GitHub takes 2 GiB a file; cut the image"

awk -v h="## $V" 'index($0, h) == 1 && (length($0) == length(h) || substr($0, length(h) + 1, 1) == " ") {on = 1; print; next}
	on && /^## / {exit} on' "$T/CHANGELOG.md" > "$OUT/NOTES.md"
{
	echo
	echo "The system image was built from Ubuntu's archive as it was at $SNAP"
	echo "(https://snapshot.ubuntu.com, \`SNAPSHOT=$SNAP image/build-rootfs.sh\`);"
	echo "rootfs-$TAG.manifest lists its packages and their versions."
	echo
	echo "Licences and sources: NOTICE in the repository at tag v$TAG."
} >> "$OUT/NOTES.md"
"$T/tools/a13-leak-check" "$OUT/NOTES.md" "$OUT/EXPECTED" "$OUT/rootfs-$TAG.manifest" ||
	{ rm -f "$OUT/NOTES.md"; die "NOTES.md (CHANGELOG.md), EXPECTED or the manifest: private data"; }
(cd "$OUT" && sha256sum rootfs-"$TAG".img.zst rootfs-"$TAG".manifest boot-kernel.gz boot-ramdisk.cpio.gz EXPECTED > SHA256SUMS)
echo "out/release/v$TAG:"
ls -l "$OUT" | sed 1d
echo
echo "Attach these files to the release v$TAG (tag v$TAG, version $V) by hand (docs/publishing.md)."
