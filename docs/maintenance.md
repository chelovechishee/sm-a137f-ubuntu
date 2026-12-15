# Updates and versions

How a fix, a new feature or a kernel security update gets from this
repository onto the phones that already run the system. The model is the
one of the maintainer's earlier tablet port (sm-t510-ubuntu): versions
x.y.z, packages built and tested here, published by hand, never by a CI
service.

## Version numbers: x.y.z

| Part | What changes | How an installed phone gets it |
|---|---|---|
| **x** — major update | what the maintainer calls a major step of the system | through apt when the change can be made in place; when it cannot (a new Ubuntu release as the base, a new partition layout), a new image, installed with `./install.sh` (erases the phone's data), and the release notes say so first |
| **y** — minor (feature) update | a new piece of hardware working (mobile data, GPS), a new kernel line (7.3 → the next one), a larger change of the phone shell | by itself (unattended-upgrades, `52a13-unattended-upgrades`), or `sudo apt full-upgrade` (the kernel too: `a13-kernel`) |
| **z** — security and bug fixes | a kernel stable release with security fixes, a bug fix in our services, programs or apps | by itself, or `sudo apt full-upgrade` |

- Raising one part sets the parts after it to 0: 1.0.3 → 1.1.0 → 2.0.0.
- A release candidate is `x.y.z~rcN`: 1.0.0~rc1, 1.0.0~rc2, then 1.0.0.
  Debian sorts `~` before everything, so 1.0.0~rc1 < 1.0.0 and the release
  replaces the candidate through apt.
- **The version and its tag form.** Git tags and release file names cannot
  hold `~`, so they write `-` for it (`tools/a13-version.sh`):

  | | candidate | release |
  |---|---|---|
  | `CHANGELOG.md` heading, `install.sh` `RELEASE=` | `1.0.0~rc1` | `1.0.0` |
  | packages (`a13-support`, `a13-feature-*`...) | `1.0.0~rc1` | `1.0.0` |
  | `a13-kernel` | `7.3.0+1.0.0~rc1` | `7.3.0+1.0.0` |
  | `a13-owner` | `1.0.0~rc1+owner1` | `1.0.0+owner1` |
  | git tag, GitHub release | `v1.0.0-rc1` | `v1.0.0` |
  | release files | `rootfs-1.0.0-rc1.img.zst` | `rootfs-1.0.0.img.zst` |

  The tag form is never a package version: Debian reads `1.0.0-rc1` as
  1.0.0, revision rc1, newer than 1.0.0. The build scripts refuse it, and a
  version that is not `x.y.z` or `x.y.z~rcN`; `a13-repo build` and `update`
  refuse packages of ours with another project version than the heading's;
  `make-release.sh` refuses an `install.sh` `RELEASE=` or an image's
  `a13-support` and `a13-kernel` of another version; `install.sh` refuses a
  release whose system image is not `rootfs-TAG.img.zst`.
- Every published update gets its own version: two fixes published on
  different days are two z versions, two fixes published together are one.
- The version is the top `## x.y.z — title` heading of
  [CHANGELOG.md](../CHANGELOG.md), and only that heading.
  `pkg/a13-features/build.sh`, `pkg/build-system.sh`,
  `owner/a13-owner/build.sh`, `tools/a13-repo/a13-repo` and
  `tools/make-release.sh` read it from there (`tools/a13-version.sh`). `install.sh` (`RELEASE=`) names the newest version that has an
  image: it moves only with a new image, and `make-release.sh` refuses to
  run when the two differ.
- A new image comes with every x, and with a y when apt cannot bring the
  change.

## Packages

Our apt repository (`tools/a13-repo`, published on GitHub Pages as
`sm-a137f-ubuntu-apt`) holds only our packages; Ubuntu's come from
Ubuntu's archive.

| Package | Contents | Version |
|---|---|---|
| `a13-feature-NAME` | one optional feature each (Settings > Extras, the first run's "Get more apps"): its Ubuntu packages as dependencies, our files of `image/features/NAME.list`, the size fields Extras shows | the project version |
| `a13-lang-LL` | a language: translations and the keyboard's words (`a13-lang-pack` installs it when the phone is online) | the project version |
| `a13-asr`, `a13-source-*` | shared parts of features; the apt source of Waydroid | the project version |
| `a13-words-ru` | the keyboard's word suggestions: the engine (`pkg/a13-words`, `/usr/libexec/a13-words`) and its word list (200 000 Russian and 30 000 English words, CC BY-SA 4.0, derived from public corpora: `pkg/a13-words/LICENSES.md`, shipped in `/usr/share/doc/a13-words-ru`); `a13-lang-ru` recommends it. `pkg/a13-features/build.sh` builds it from `WORDS_RU` (made by `pkg/a13-words/data/build-data.sh`) and skips it without | the project version |
| `a13-support` | the phone's own files of the release image: `image/overlay` without the owner's files (`image/owner-only.list`) and the features' (`image/features/*.list`), then `image/overlay-release`; the translations; the programs of `tools/` (`pkg/build-system.sh`). Units and system configuration under `/usr`; the few files under `/etc` are conffiles (see Conffiles) | the project version |
| `a13-kernel` | the kernel and initramfs (`kernel.gz`, `ramdisk.cpio.gz`, `boot.conf` in `/usr/lib/a13-kernel/VERSION`) and `a13-boot-image`, which builds the boot image on the phone with its own stock device tree and writes it (`pkg/build-system.sh`, from `out/mainline/parts`) | the kernel version + the project version: `7.3.0+1.0.0~rc1` |
| `a13-desktop` | Ubuntu's minimal desktop without the features' packages: `ubuntu-desktop-minimal`'s dependencies and the recommends the release installs (`pkg/a13-desktop`) | Ubuntu's version + `+a13.N` |
| `a13-archive-keyring` | the key the repository is signed with, and the source `/etc/apt/sources.list.d/a13.sources` (the release's, `image/overlay-release`) | changes only with the key |
| Ubuntu's packages rebuilt (`libmutter`, `gnome-calls`, `chatty`, `gnome-clocks`, `nautilus`, `gnome-control-center`, `shotwell`, `snapshot`, `libcamera`...) | Ubuntu's version with our patch, `pkg/<source>/build-<source>.sh` | Ubuntu's version + `+a13.N`, pinned above Ubuntu's (`image/overlay/etc/apt/preferences.d/a13-local.pref`) |

`a13-support` and `a13-kernel` are what the tablet's `t510-support` and
`t510-kernel` are: the release image has them installed
(`image/build-rootfs.sh`, `SYSDEBS`), so that a fix to the phone's files
or a new kernel reaches installed phones through apt. The release image
also has `a13-desktop`, in place of Ubuntu's `ubuntu-desktop-minimal`: its
dependencies, and of its recommends those the image installs, without the
features' packages. With `ubuntu-desktop-minimal` itself installed, apt
would keep a removed feature's packages (it recommends Orca and the CJK
fonts). `a13-desktop` is in the repository (`pkg/a13-desktop/build.sh`,
run by `a13-repo build`; its control is kept in `pkg/a13-desktop/control`),
so a new recommend of Ubuntu's reaches installed phones as an update. When
Ubuntu updates `ubuntu-desktop-minimal`, `build-rootfs.sh` stops until
`pkg/a13-desktop/build.sh --refresh` remakes the control from the archive
(arm64, under our pins; version `UBUNTU+a13.N`) and it is committed.

No package of ours has a file under `/usr/local`, the local
administrator's place (Debian Policy 9.1.2): our programs are in `/usr/bin`
(those the person, the session and the shell extension run) and
`/usr/sbin` (those of root and of the system services), the screenshot
helper in `/usr/lib/a13/`, our data in `/usr/share/a13*`. Under
`/usr/local` are only what the image build itself makes, in no package:
`a13-still` (built against the archive's libjpeg) and the NoDisplay copies
of the launchers the app grid hides (`/usr/local/share/applications`).
The feature packages' `.hide` lists still write such copies there from
their postinst and take them away on removal: an open point (an XDG data
directory before `/usr/share` in every session, tried on a phone, would
take its place).

### No AI model in any package

No package carries or downloads an AI model of any kind (owner's
decisions 12-11 and 12-12): no language model, no speech recognition
model, no face model. Everyone is free to use the models they want; we
make adding them simple. `tools/a13-leak-check` refuses a model file in
a package, the image or a release file. Face unlock's two models (ONNX,
for OpenCV's FaceDetectorYN and FaceRecognizerSF) are added in Settings >
Face and Unlock > Face Models, or with `/usr/lib/a13-face/a13-face-models
add DETECTOR RECOGNIZER`: a13-faced checks that the engine loads them
(either order), keeps them as `/var/lib/a13-face/models/detector.onnx`
and `recognizer.onnx`, and uses the system's
(`/usr/share/a13-face/models/`, the owner's `a13-owner` package) while
none were added; without models face unlock says so and the PIN unlocks
as always. The assistant's language model and the speech recognition
model are the person's own files, added in Settings: the GGUF under
`~/.local/share/a13-assistant/models/`, the speech model (a ggml file)
as `~/.local/share/a13-assistant/speech/model.bin`, with
`engine` (the a13-asr engine that loaded it when it was added) and `name`
(the file it came from) next to it. `a13-asr` carries the helper that adds
it (`/usr/lib/a13-assistant/a13-assistant-settings speech-add`), so the
Extras page can add one with voice input alone. A phone that already has a
speech model in the system's place (named in `/etc/a13-assistant.conf`,
as the owner image has) keeps voice input after
the upgrade: it is used while the person has added none. Purging `a13-asr`
removes that system file; the person's own stays in their home.
`pkg/a13-features/models.list` is empty; publishing a model there again
needs the owner's decision.

### Conffiles

A package's file under `/etc` is a conffile: dpkg keeps the person's
change to it. Ours keep there only what is the person's to set; units,
udev rules and the rest of the system configuration are under `/usr`,
where each program reads them and where an update replaces them as any
other file:

| Under `/usr` since 1.0.0~rc1 (was `/etc`) | |
|---|---|
| `/usr/lib/systemd/system`, `/usr/lib/systemd/user` | our units, and our drop-ins for Ubuntu's units (`UNIT.d/`) |
| `/usr/lib/systemd/*.conf.d`, `/usr/lib/systemd/network` | journald, logind, oomd, sleep, system, timesyncd; the USB network |
| `/usr/lib/systemd/zram-generator.conf.d/50-a13.conf` | a drop-in over Ubuntu's `zram-generator.conf` |
| `/usr/lib/udev/rules.d`, `/usr/lib/tmpfiles.d`, `/usr/lib/sysctl.d` | |
| `/usr/lib/NetworkManager/conf.d` (`20-a13.conf`, after Ubuntu's `10-globally-managed-devices.conf`), `.../dispatcher.d` | |
| `/usr/share/polkit-1/rules.d`, `/usr/share/wireplumber`, `/usr/share/dconf/profile/user` | |

The conffiles that remain, `a13-support` (30 files) and the features, and
why each is under `/etc`:

| Conffile | Why `/etc` |
|---|---|
| `/etc/default/a13-*` | the services' settings (sleep, Wi-Fi, modem, location, lift to wake, Android); the place Debian gives them |
| `/etc/a13-speech.conf`, `/etc/a13-stay.conf`, `/etc/a13-assistant.conf`, `/etc/a13-face.conf`, `/etc/a13-assistant.conf.d/20-a13-release.conf` | our programs' own settings: call levels, smart screen timeout, the assistant (its request log off in the release), face unlock |
| `/etc/NetworkManager/conf.d/zz-a13-wifi-powersave.conf` | Ubuntu's `default-wifi-powersave-on.conf` is in `/etc`: from `/usr/lib` ours would lose to it |
| `/etc/UPower/UPower.conf.d/10-a13.conf`, `/etc/geoclue/conf.d/*`, `/etc/apparmor.d/local/usr.libexec.geoclue` | UPower, GeoClue and AppArmor's local overrides read only `/etc` |
| `/etc/gnome-initial-setup/vendor.conf` | Ubuntu's own is in `/usr/share`; only `/etc` comes before it |
| `/etc/dconf/db/a13.d/*` | `dconf update` compiles databases from `/etc/dconf/db` only |
| `/etc/apt/apt.conf.d/52a13-unattended-upgrades`, `/etc/apt/preferences.d/a13-*.pref` | apt reads only `/etc/apt` |
| `/etc/ssh/sshd_config.d/*`, `/etc/security/pwquality.conf.d/90-a13-pin.conf` | sshd and pwquality read only `/etc` |
| `/etc/skel/...` | copied for a new user; `/etc/skel` only |

Not conffiles: `/etc/plymouth/plymouthd.conf` (a diversion of Ubuntu's,
`pkg/a13-support/diverts`); `/etc/fstab`, `/etc/hostname`, `/etc/hosts`
(the image's, in no package).

The move: `pkg/conffiles-moved.list` names every file that left `/etc`.
The maintainer scripts of the package that carries the new file run
`dpkg-maintscript-helper rm_conffile OLD 1.0.0~rc1~`: an unchanged old copy
goes, a changed one stays as `OLD.dpkg-bak` (it no longer shadows ours: a
person's change to a unit belongs in a drop-in,
`/etc/systemd/system/UNIT.d/NAME.conf`: one of the same name as ours
replaces ours, any other adds to it in name order). Enable links that pointed at a unit file under
`/etc/systemd` are made to point at its new place, so a unit the person
turned off stays off. Never shrink the list: a phone may update from any
older version.

Units are enabled as `dh_installsystemd` does it (`deb-systemd-helper`,
`--user` for user units): on the first install, then the state the person
gave them is kept; masked while the package is removed, forgotten with the
purge. No package starts or restarts a unit.

Unattended upgrades and a changed conffile: unattended-upgrades leaves
out, for good, a package whose conffile would ask dpkg's question, unless
dpkg has `--force-confold` or `--force-confnew`. `52a13-unattended-upgrades`
sets `Dpkg::Options { "--force-confdef"; "--force-confold"; }`: an unchanged
conffile takes the new version, a changed one is kept and the new version
lands beside it as `FILE.dpkg-dist`. The trade-off: the person's change
always wins, so a fix of ours to that file does not reach the phone until
the person's file goes (`a13-updates` could show the `.dpkg-dist` files;
not yet), and the options hold for every dpkg run on the phone (apt in a
terminal, Extras), which asks no conffile question either. They cannot be
scoped to one origin: dpkg's options are global. A fix that must reach every
phone goes in a file under `/usr` or in a postinst, not in a conffile.

Every phone in use runs the release image with our source on, the
maintainer's own too: it is installed from the public release with
`install.sh`, like any other, and then gets one private package of his
for his own debugging, `a13-owner`, which is never published and never
in the repository. Its source is kept outside the public tree. The dev image
(`A13_PROFILE=owner`: everything built in, no package of ours, the
source off in `image/overlay/etc/apt/sources.list.d/a13.sources`) is no
longer built for a phone in use; it stays for bench builds until it is
removed.

Each Ubuntu update of a package we rebuilt needs our rebuild on top, or the
phones keep the old one. Keep that list short.

## A fix, step by step

1. **Reproduce** the bug on your own phone.
2. **Fix** it in this repository.
3. **Build the packages:** `tools/a13-repo/a13-repo build` (the features,
   `a13-support`, `a13-kernel` with its tests, and the `+a13` rebuilds).
4. **Install them on a phone with the release image the way users will get
   them**, through apt (`sudo apt install ./PACKAGE.deb`, or the staged
   repository as a local source), not by copying files by hand. Restart
   the phone when the kernel or a service changed. Check the fix and the
   [checklist](#checklist). The maintainer's phone is such a phone: the
   release with `a13-support` and `a13-kernel` installed and his private
   debugging package `a13-owner` on top (its files never replace one of
   `a13-support`'s: its own settings are drop-ins that sort first).
5. **CHANGELOG.md:** a new `## x.y.z — title` section on top, the change in
   the users' words.
6. **Commit and push** to the public repository: one commit per published
   version ([publishing.md](publishing.md)).
7. **Publish:** `tools/publish-apt.sh` (`a13-repo update`, `verify` and
   `stage` into the Pages repository's tree, signed, one commit); it prints
   the `git push` that publishes it, you run it
   ([publishing.md](publishing.md)). Phones get the packages with their next unattended-upgrades
   run (on the charger, on Wi-Fi), or `sudo apt full-upgrade` at once. A
   phone installed from an older image gets them the first time it is
   online, on the battery too (`a13-first-update`, below).
8. For **every version**, a GitHub release (tag `vx.y.z`, `vx.y.z-rcN` for
   a candidate) whose notes are
   the version's CHANGELOG section. With a new image: `tools/make-release.sh`,
   and its files go to the release by hand.

Only the files you tested get published. That is why everything is built
on this PC and never by a CI service after the push.

## Kernel updates

Our kernel is not Ubuntu's: its security fixes come from the stable
releases of the 7.3 line on [kernel.org](https://www.kernel.org/), never
with Ubuntu's updates. Watch the stable announcements and take each new
7.3.N, at least the ones that fix CVEs.

1. Keep the current tree aside.
2. Set the new 7.3.N in `mainline/build-kernel.sh` and run it: it makes a
   new tree and applies `mainline/patches/` on top. A patch that does not
   apply is fixed in the new tree and exported again.
3. `PART=boot PARTS=out/mainline/parts mainline/make-boot.sh boot/initramfs
   out/mainline/boot.img` (each build gets its own `a13.build=` identity on
   the kernel command line).
4. `tools/a13-repo/a13-repo build`: `pkg/build-system.sh` makes
   `a13-kernel` from those parts, checks that `a13-boot-image` assembles
   the same image as `mainline/assemble-boot.sh`, byte for byte, and runs
   `pkg/a13-kernel/test-boot-image.sh` on it (the stock images of the
   tested firmware as BOOT and RECOVERY files).
5. Try it on your phone first: `sudo apt install ./a13-kernel_VERSION_arm64.deb`
   (RECOVERY gets the kernel that is running, then it writes BOOT; within
   two minutes of a start, before the running kernel is confirmed, it
   waits and writes them then: `a13-boot-image status`), or flash
   `out/mainline/boot.img` with heimdall in Download mode. Restart, go
   through the [checklist](#checklist), and try the way back once:
   Volume Up + Power must start the previous kernel from RECOVERY.
6. Publish it as a z version (above). A new image is needed only when the
   release's `install.sh` should write the new kernel from the start.

The 7.3 line gets stable releases only for a while. When it reaches its
end, the patches move to the next kernel line, preferably a long-term one:
that is a y update with a full check.

### When a kernel does not boot

- **Volume Up + Power** from off, with the USB cable in: LK starts
  RECOVERY, which holds the last kernel that started. Its initramfs
  counts failed starts per build (`a13.build=`), so the new kernel's
  failures do not send it into rescue. Once Ubuntu is up,
  `a13-boot-image mark-ok` (`a13-boot-up.service`) sees that the running
  kernel is RECOVERY's, writes it back to BOOT (without the recovery
  device tree overlay) and marks the new version failed; plain restarts
  start it again. `a13-boot-image status` shows the state.
- A kernel that starts but whose Ubuntu does not come up twice: the
  rescue system ([README](../README.md#access-and-rescue-mode)); on a
  person's phone it is closed, so Volume Up + Power is the way back.
- Neither: the PC, Download mode and `./install.sh --boot-only` of the
  last release that worked (or heimdall with your own previous image).
- The stock recovery that RECOVERY held first is kept at
  `/var/lib/a13-kernel/stock/recovery.img`; `A13_KERNEL_RECOVERY=no` in
  `/etc/default/a13-kernel` leaves RECOVERY alone (then there is no way
  back on the phone itself).

## The rescue system

`boot/initramfs/init` starts it after two failed starts of Ubuntu or when
`/rescue` exists. On the first start of Ubuntu it writes
`/.a13-installed`; from then on the rescue system is closed: no telnet,
no console, and its web service (`boot/initramfs/www/cgi-bin/part`)
answers only `list`, `state`, `reboot` and the erase of `userdata`
confirmed by a 6-digit code on the phone's screen (three tries), after
which it writes again (a new install: README, "Install again").
`RESCUE=open` (quotes allowed) in `/etc/a13/rescue.conf` keeps it open,
also when the root does not mount read-write (the file is then read from
a read-only mount without the journal). The release image and our
packages have no such file; the dev image has it
(`image/owner-only.list`). `boot/test-rescue-cgi.sh`
tests the web service on the PC, in a user namespace.

The data is not encrypted: with the unlocked bootloader, an image of
one's own flashed in Download mode reads it. The closed rescue system
only stops it being read over the cable without that.

## Checklist

On your own phone, after the change and after a restart:

- it boots to the lock screen; the PIN opens it; `uname -v` shows the new
  build when the kernel changed;
- touch, the on-screen keyboard, gestures, rotation;
- a call both ways (earpiece and loudspeaker), an SMS both ways;
- Wi-Fi, Bluetooth, sound, brightness, charging and the charging screen;
- the cameras;
- the power key (short press, the power menu), sleep and waking by a call
  and by an alarm;
- after a kernel update: `a13-boot-image status` names the new version in
  BOOT, confirmed, and the previous one in RECOVERY;
- `systemctl --failed` is empty; `journalctl -b -p err` holds nothing new;
- after a package update: `apt upgrade` asked no questions about
  configuration files that you did not change yourself.

## The first update of a new install

The image is as old as its release; the usual updates wait for the
charger. `a13-first-update.service` (release image, `a13-support`) runs
unattended-upgrades once, with the phone's own settings, the first time
the phone is online: at boot and from NetworkManager's dispatcher
(`61-a13-first-update`) when a network comes up. It waits while the phone
is offline, on a metered connection (NetworkManager's `Metered`: yes or
guessed yes), off the charger under 50 % battery, while
`apt-daily-upgrade.service` runs, and up to 10 minutes for a language
package still waiting (`a13-lang-pack`). Then `a13-update-snapshot`,
`apt-get update` and `unattended-upgrade` with
`APT_CONFIG=/usr/lib/a13-first-update/apt.conf`: that file names
`last.conf` as apt's main file, read after `apt.conf.d`, which sets
`OnlyOnACPower "false"` and keeps `Automatic-Reboot "false"`. A success
writes `/var/lib/a13-first-update/done` and disables the unit; so does
an earlier successful run of the usual updates
(`/var/lib/apt/periodic/unattended-upgrades-stamp`). A failure or a stop
waits for the next network or boot. `a13-first-update status` says done
or what it waits for. `tools/test-a13-first-update.py` tests it on the PC.

## USB disk mode: not offered

The sister tablet port shares a file or a block device as a USB disk
(configfs `mass_storage`; an ISO as a CD-ROM, a disk image, an SD card,
never its own eMMC). The phone offers only MTP (`a13-mtp`), on purpose:

- Its files live on one partition, `userdata`, which is the mounted root
  file system. Shared writable, the PC and the phone would both write one
  ext4: certain damage. Shared read-only while mounted, the PC sees a
  file system changing under it (wrong files, errors) and every file of
  every account, Wi-Fi passwords included. Unmounting it means stopping
  the phone. Android left USB disks for MTP for this same reason.
- A disk image in a file (a FAT image under the person's home, given to
  the PC while the phone keeps off it) would be safe for `userdata`, but
  it holds its size for good (the gadget passes no discard), a cable
  pulled during a write damages what is in it, and the phone sees its
  files only after loop-mounting it again: a second place for files,
  beside MTP, that a person has to understand.
- A read-only copy of a folder made into an image costs its size again
  and minutes of copying for each share; MTP already gives the photos
  read and write.

The one form that is safe as it is: the **microSD card** shared whole as
a card reader, while it is unmounted on the phone. It waits until the
slot has been tried with a card (README.md, "Built, not yet confirmed").

## Ubuntu's own updates

Ubuntu's updates come to the phones as on any Ubuntu, security ones by
themselves (unattended-upgrades, after a snapshot that `a13-updates` can
go back to). Updates of Mesa, mutter, GNOME Shell, PipeWire, libcamera,
GNOME Calls or ModemManager's neighbours can break something of ours.
Install them on your own phone the day they come and go through the
checklist. A breakage found that way is a z fix of ours.

## Bug reports

GitHub issues. Ask for:

- `uname -v` and `dpkg -l 'a13-*'`, the stock firmware's build number;
- what happens and since when (after which update);
- the logs: the report the phone makes itself (app grid › Utilities ›
  Problem report: `a13-report`, a file in Documents), `journalctl -b` from
  the phone, or a photo of the rescue screen.

`a13-report` (overlay, `a13-support`) runs as the person: versions, boots,
the journal of this boot and the one before (20000 lines each), the
kernel's messages, failed units, our state files (modes, counts, times:
the list `STATE` in the script; never `a13-sms`, `a13-gnss`, the
location, face data, SOS or Wi-Fi settings), battery, memory and
storage. Every line but its own figures goes through `redact()`: numbers
of 7+ digits, `+` numbers, e-mail, coordinates, NMEA, hardware and
network addresses (but 127.*, 172.16.42.*), secrets after `psk=`,
`password:` and the like, the host name, the account and full name, other
accounts' home paths. A new state file or a new log line with private
data: add it there and to `tools/test-a13-report.py`. The system journal
needs the group adm (the administrator account has it); without it the
report says so. `a13-report --stdout` prints it: `./install.sh --logs`
runs that over ssh on the USB network (the person's account and password,
developer access on; the phone's host keys in `dl/known_hosts`, since they
change with each install) into `logs/`, and otherwise points to the
on-phone report.

`install.sh` checks a release built on this PC (`A13_RELEASE_URL=file://`
inside the checkout's `out/`) against its sources: the image's build time
from its manifest (`# built`), the kernel's from its banner; a newer file
under `image/`, `pkg/`, `tools/` (image) or `mainline/` (kernel), `*.md`
aside, is named and the install asks before going on. The ramdisk has no
build time of its own and is not checked.

## The signing key

The repository is signed with a key of its own: the public part goes into
`a13-archive-keyring` and the image (`a13-repo set-key` writes it to
`image/overlay/usr/share/keyrings/a13-archive-keyring.asc`), the private
part stays on the maintainer's PC.

- Keep a copy of the private key off the PC.
  Without it no phone accepts an update anymore until its owner installs a
  new key by hand.
- If the key expires, extend it before it does, then publish a new
  `a13-archive-keyring` (`a13-repo` warns).
- A key that leaked is replaced at once: a new `a13-archive-keyring`
  carrying both keys, signed with the old one, then only the new key.
