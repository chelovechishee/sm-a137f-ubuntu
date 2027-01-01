# Ubuntu on the Samsung Galaxy A13 (SM-A137F)

Native Ubuntu 26.04 LTS with GNOME made for a phone, instead of Android: no
chroot and no container, but a kernel of its own — mainline Linux 7.3 with
drivers for the MediaTek MT6768 (Helio G80) — and plain Ubuntu arm64 on the
`userdata` partition. Calls and SMS, Wi-Fi, Bluetooth, both cameras.

Author: [chelovechishee](https://github.com/chelovechishee), co-author: Claude (Anthropic).

> **Warning.** This needs an unlocked bootloader, which wipes all data and
> irreversibly trips the Knox fuse (Samsung Pay, Secure Folder and the
> warranty's Knox checks stop working for good). Everything was tested on
> one phone only, with stock firmware **A137FXXSCEZB1** (Android 14); with
> other firmware something may not work. Mobile data does not work yet.
> You do this at your own risk.

**More people use this port now, and every phone is a little different.**
Something does not work, or could work better? Please do not hesitate to
[open an issue](https://github.com/chelovechishee/sm-a137f-ubuntu/issues/new), even
for a small thing or a question, and send a pull request if you have a fix
or an improvement: [Problems and suggestions](#problems-and-suggestions). I follow the
notifications and read them all.

## Quick install

On a Linux PC, with the phone's bootloader unlocked ([Before you
start](#before-you-start)), Samsung's stock firmware for the phone
downloaded ([The stock firmware](#the-stock-firmware)) and a USB cable:

```bash
sudo apt install git heimdall-flash mkbootimg lz4 zstd curl e2fsprogs python3 iproute2
git clone https://github.com/chelovechishee/sm-a137f-ubuntu
cd sm-a137f-ubuntu
./install.sh --stock ~/Downloads/SM-A137F_<region>_A137FXXSCEZB1.zip
```

The install has two stages:

1. **From the PC.** `install.sh` downloads a small system image and our
   boot files from the current release (about 1 GB,
   [Releases](https://github.com/chelovechishee/sm-a137f-ubuntu/releases)),
   checks them, takes what it needs from your stock firmware, can set up
   Wi-Fi, and walks you through Download mode. The phone restarts into
   Ubuntu after about 20 minutes.
2. **On the phone, over the internet.** The first start asks for the
   language, Wi-Fi, the time zone, your name and a PIN. Once online the
   phone installs its updates, and the last page of the welcome ("Get more
   apps") offers the optional parts: Office, Maps, the assistant and more.
   They stay in Settings > Extras for later.

`./install.sh --stock FIRMWARE.zip --dry-run` does everything that does not touch the phone
first, if you want to see it. What changed between versions:
[CHANGELOG.md](CHANGELOG.md).

The screen reader (Orca, with braille displays) is one of the optional
parts, not in the system image: a blind person needs sighted help for the
first setup and to install it (Settings > Extras > Screen reader). Until it
is installed, the Screen Reader switch in Settings > Accessibility points
to Extras.

## About this system

| | |
|---|---|
| Device model | Samsung Galaxy A13 (2022), SM-A137F (the MediaTek model; not the SM-A135F/A136B) |
| Processor | MediaTek Helio G80 (MT6768): 2× Cortex-A75 up to 2.0 GHz + 6× Cortex-A55 up to 1.8 GHz |
| Graphics | ARM Mali-G52 MC2 (Panfrost) |
| Memory | 3 or 4 GB (+ swap in zram) |
| Storage | 32, 64 or 128 GB eMMC (HS400) + microSD |
| Display | 6.6″ PLS LCD, 1080×2408, shown at 540 points wide |
| Modem | the MT6768's own: 2G/3G/4G, calls and SMS |
| OS name | Ubuntu 26.04 LTS, 64-bit |
| Desktop | GNOME on Wayland with our phone shell (`a13-phone@a13`: gestures, on-screen keyboard, lock screen with a PIN pad) |
| Kernel | Linux 7.3 with the patches of this project ([mainline/README.md](mainline/README.md)) |

## What works

| | |
|---|---|
| Display | mediatek-drm (OVL, RDMA, DSI) and the BOE panel on the Himax HX83112F; backlight; rotation from the accelerometer |
| GPU | Mali-G52 on upstream Panfrost and Ubuntu's Mesa |
| Touch | our zero-flash driver for the HX83112F (its firmware is loaded at every power-on); on-screen keyboard with word suggestions |
| Calls and SMS | our modem driver (CCCI) and RIL; GNOME Calls and Chatty; the earpiece, the loudspeaker, the microphones; contacts, blocked numbers, an emergency call button on the PIN pad |
| Wi-Fi | mt76 (MT7663) over our CONNSYS driver, 2.4 and 5 GHz, NetworkManager |
| Bluetooth | our HCI driver over CONNSYS, BlueZ |
| Sound | the MT6358 codec and our AW88230 amplifier driver, PipeWire, volume keys |
| Cameras | rear (S5KJN1) and front (S5K4HAYX) over CSI-2, libcamera's software ISP, rear autofocus; GNOME Snapshot, Shotwell for the photos |
| Battery | charge level and charging (SM5714: our drivers); a charging screen while the phone is off |
| Sensors | accelerometer (rotation, lift to wake), magnetometer (a compass), proximity in calls from the touchscreen's ear detection |
| Power | CPU frequencies and idle, suspend to idle |
| USB | Type-C as a device: photos to a PC (MTP), the USB network to a PC |
| Other | eMMC at HS400, the torch with a brightness control, the vibrator, "find my phone" by SMS |

### Not working yet

Mobile data and MMS (calls and SMS only), VoLTE (calls go over 2G/3G),
the fingerprint sensor, the Wi-Fi hotspot, FM radio, hardware video
encoding. GPS: the receiver starts and sees satellites, but a position fix
is not yet reliable. Wi-Fi uses 20 MHz channels only. Call audio uses
the modem's default tuning (Samsung's per-phone tuning file cannot be
taken from a stock firmware).

### Built, not yet confirmed

Made and started on the phone (or tested on the PC only), but not yet
shown to work as a person would use it:

| | |
|---|---|
| Standby | asleep with Wi-Fi connected and its power save kept on over the sleep (`A13_SLEEP_WIFI_PS_ASLEEP=1` in `/etc/default/a13-sleepd`, the default) the phone draws about 85-92 mA on average, about 2 % of the battery an hour (measured on one phone, 12-12); with that setting off, 130-190 mA. The SoC's deeper sleep through its SPM is built, off by default |
| microSD | the slot's driver is built and loads; a card not yet tried |
| USB host (OTG) | the Type-C port's driver and VBUS out are built; flash drives and keyboards not yet tried |
| Alarm from off | an alarm set at power-off is meant to switch the phone on; not yet tried |
| Kernel updates | the kernel as an apt package (`a13-kernel`), the way back through RECOVERY ([Updates](#updates)): tested on the PC against copies of the partitions, not yet on a phone |
| Closed rescue | the rescue system that only restarts or erases once Ubuntu is installed ([Access and rescue mode](#access-and-rescue-mode)): tested on the PC, not yet on a phone |
| PMIC temperature | the MT6358's temperature reading after its table was fixed |

## How to use the phone

The first start asks for the language, Wi-Fi, the time zone, your name and
a PIN, then the text size, the language package and the apps you may want.
After that:

- **Moving around.** Swipe up from the bottom edge to go home: from an app
  to the open apps, once more to all apps. Swipe sideways along the bottom
  edge for the app before or after. Swipe in from the left or right edge
  to go back.
- **The bottom bar.** The small circle on the left opens the camera; the
  mark on the right shows or hides the keyboard. Holding the middle handle
  for half a second opens the assistant, if it is installed.
- **The top bar.** Pull down its left half for notifications and the
  calendar, its right half for Wi-Fi, mobile data, the torch, rotation,
  text size, do not disturb and the rest.
- **The power key.** A press turns the screen on; another locks the phone
  and turns the screen off (the phone keeps working: calls and messages
  still come). Hold it for a moment for Power off and Restart. Picking the
  phone up also lights the screen, and the screen stays on while you look
  at it.
- **The lock screen** shows your notifications in large print; unlock it
  with your PIN. Its Emergency call button calls 112 (and your SOS numbers)
  without the PIN.
- **SOS.** Press the power key five times quickly: after a countdown you
  can cancel, the phone sends a text asking for help to your SOS numbers
  and calls them. Set the numbers first, in a terminal:
  `a13-sos add +7…` (until then SOS only says it is not set up).
- **Calls and messages:** the Calls and Chats apps. A lost phone can be
  found by a text with your secret word from a trusted number: it rings at
  full volume (Settings › Privacy › Find my phone).
- **Photos to a computer.** Plug the phone into a computer and unlock it:
  a notification offers "Transfer photos". The computer then sees the
  phone's Photos, Videos and Downloads, until you lock the phone or pull
  the cable.
- **More apps** (office, maps, weather, a voice recorder, speech, face
  unlock and others): Settings › Extras. Ubuntu's other apps: `sudo apt
  install` in a terminal.
- **Google Chrome** is not part of this system.
  To use it, download Google's Linux package for ARM64 (`.deb`, arm64)
  from Google's own page, <https://www.google.com/chrome/>, and install it
  in a terminal: `sudo apt install ./google-chrome-stable_*arm64.deb`. It
  adds Google's repository for its updates, under Google's terms.
- **Voice input** (the keyboard's microphone key, the assistant's
  microphone) is speech recognition on the phone with an AI model you
  add: install "Voice input" in Settings › Extras, then add a speech
  model file (a ggml file, .bin) under Speech recognition on the same
  page. Without one, the microphone keys say that it is missing. Voice
  typing tells the model the language of the keyboard's current layout
  (English for `us`, Russian for `ru`) when the model takes a language;
  a model that finds the language itself may write a single short word in
  the other alphabet.
- **Face unlock** works with two AI model files you add: an ONNX face
  detection model that OpenCV's FaceDetectorYN can use and an ONNX face
  recognition model for OpenCV's FaceRecognizerSF (OpenCV's own model zoo
  has both). Install "Face unlock" in Settings › Extras, then in Settings ›
  Face and Unlock › Face Models press Add… and pick the two files (or in a
  terminal: `/usr/lib/a13-face/a13-face-models add DETECTOR RECOGNIZER`).
  The phone checks that they load; the row then says the models are
  ready (`a13-face-models` alone says it too). Then add your face below.
  Remove takes the models away. Without them the PIN unlocks as always.
- **The dark style** comes on at sunset and goes at sunrise by itself; a
  choice made by hand in the quick settings holds until the next one.
- **Updates** install by themselves (below); there is nothing to do.
- **A problem?** App grid › Utilities › Problem report makes a file in
  Documents to send to whoever helps you ([Reporting a
  problem](#reporting-a-problem)).
- **The terminal** (Utilities): `a13-greeting on` shows the phone's
  battery, memory and storage at the top of each new terminal;
  `a13-greeting off` takes it away.

## How it fits together

- **Boot.** MediaTek's LK starts our wrapper (`mainline/wrapper`), which
  hands over to the 7.3 kernel with its own device tree. LK insists on
  finding Samsung's device tree in the boot image; it reads and patches it,
  our kernel never sees it. So a release carries no boot image: `install.sh`
  puts it together on your PC from our kernel and initramfs and the device
  tree of your own stock firmware (`mainline/assemble-boot.sh`). The
  initramfs (`boot/initramfs/init`) mounts Ubuntu from `userdata`, or brings
  up a rescue system over USB; when a charger turned the phone on, it shows
  the charging screen first. The phone keeps its own stock device trees
  (`/var/lib/a13-kernel/stock`), so that a kernel update builds its boot
  image on the phone (`a13-boot-image`).
- **Kernel.** Linux 7.3 + `mainline/patches/` (the phone's device tree,
  clocks, pins, PMIC, touch, display, sound, CONNSYS, the modem, camera,
  charger and sensors). Details and the pitfalls found on the way:
  [mainline/README.md](mainline/README.md).
- **System.** Ubuntu arm64 from Ubuntu's archive + our files
  (`image/overlay`: services, udev rules, the phone shell, the programs of
  `tools/`) and our builds of a few GNOME apps (`pkg/`). How the image is
  made and what each part is for: [image/README.md](image/README.md).
- **Updates.** Ubuntu's packages from Ubuntu; ours from our apt
  repository: the phone's own files (`a13-support`), the kernel
  (`a13-kernel`), the optional features. What x.y.z mean and how a fix
  reaches installed phones: [docs/maintenance.md](docs/maintenance.md).

## Closed firmware

There is not a single Samsung or MediaTek file in this repository or in its
releases. Everything needed comes from the phone itself, read in place, or
from the stock firmware you download for it, read on your PC at install
time:

| File | For | From |
|---|---|---|
| Wi-Fi, Bluetooth and GPS firmware of CONNSYS | Wi-Fi, Bluetooth, GPS | the phone's `vendor` partition inside `super`, which the install leaves alone; mapped read-only and mounted at `/vendor` (`a13-vendor`) |
| calibration (`nvdata`), the MAC and Bluetooth addresses (`efs`) | Wi-Fi, Bluetooth, the modem | the phone's own partitions, read-only |
| the modem's firmware and NVRAM | calls, SMS | the phone's modem partitions; the working copy of the NVRAM is made from `nvdata` at the first boot (`a13-modem-seed`) |
| the SPM's firmware | power management | loaded by LK from the phone, as on Android |
| GPS program (`mnld`) | GPS | the `vendor` partition, run in place in a minimal Android environment while an app asks for the location |
| `tsp_himax/hx83112f_boe_a13ve.bin` | touchscreen | the kernel inside the stock `boot.img`: `install.sh` extracts it (`tools/a13-touch-fw`) and writes it into the system image on your PC |
| device tree for LK | the boot loader | the stock `boot.img`: `install.sh` builds the boot image with it (`mainline/assemble-boot.sh`) and keeps it on the phone, root's only (`/var/lib/a13-kernel/stock`), for the kernel updates |
| recovery device tree overlay | the boot loader, for RECOVERY | the stock `recovery.img`: kept on the phone the same way; `a13-kernel` puts it into the image of the last kernel that started, which it writes to RECOVERY |
| `vbmeta.img` | verified boot off | the stock `vbmeta.img`, copied with two flags set (`boot/vbmeta-disable.py`) |

None of it is built into the kernel: the drivers wait for their files and
bind when they appear, so the kernel and initramfs we publish carry no
Samsung or MediaTek code.

## Building

You need: Linux on a PC, `aarch64-linux-gnu-gcc`, `make`, `git`, `curl`,
`mkbootimg`, `zstd`, `debugfs` (e2fsprogs), `dpkg-deb`, `qemu-user` (arm64
through binfmt) and user namespaces; no root.

```bash
mainline/build-kernel.sh                 # Linux 7.3 + patches -> Image and DTB
PART=boot PARTS=out/mainline/parts mainline/make-boot.sh boot/initramfs out/mainline/boot.img
tools/a13-repo/a13-repo build            # our packages, a13-kernel from those parts -> out/a13-repo/debs
A13_PROFILE=release image/build-rootfs.sh   # the system image, with them -> out/rootfs.img
tools/make-release.sh                    # checks them all -> out/release/vX.Y.Z (or vX.Y.Z-rcN)
tools/export-public.sh                   # the public repository -> out/public/ (docs/publishing.md)
tools/publish-apt.sh                     # the signed apt repository for GitHub Pages -> out/apt-pages/
```

`make-boot.sh` needs your phone's own stock `boot.img` (`STOCK_BOOT`) for
the image you flash yourself; `PARTS` keeps the two parts of it that are
ours, which is what a release carries. `make-release.sh` refuses to go on
when `install.sh`'s `RELEASE=` or the image's packages do not match the newest version in
`CHANGELOG.md`, when the image is not a release image, or when the
kernel of its `a13-kernel` is not the one of `PARTS`.

`image/build-rootfs.sh` has two profiles ([image/README.md](image/README.md)):

- `A13_PROFILE=release`, the published one: Ubuntu's minimal desktop, the
  base apps, English; no user, no keys, no Samsung firmware and no Google
  Chrome. The account and its PIN are made on the phone at the first start
  (GNOME's initial setup), SSH host keys, the machine ID and the
  self-signed certificate of ssl-cert too, so each phone has its own. The
  optional features (Office, Android apps, Maps,
  Weather, the assistant, voice input, face unlock, Russian, the
  screen reader, Chinese, Japanese and Korean fonts) are packages of our
  apt repository, installed when the person wants them; removing one frees
  its space again. Google Chrome is not one of them: who wants it installs
  Google's own package ([How to use the phone](#how-to-use-the-phone)).
- `A13_PROFILE=owner`, the dev image: everything built in, an SSH key,
  the automatic login. No phone in use runs it (the maintainer's own runs
  the release); its images are never published.

For your own phone the touchscreen firmware goes into an image you built
with `tools/a13-touch-fw YOUR_STOCK_boot.img --rootfs out/rootfs.img`; an
image you publish must not contain it.

## Installing

### Before you start

1. Copy what you want to keep: photos, contacts, messages. Everything on
   the phone is erased.
2. Note the build number: Settings > About phone > Software information >
   Build number (for example `...A137FXXSCEZB1`).
3. Unlock the bootloader. Settings > About phone > Software information:
   tap Build number seven times. Settings > Developer options: switch on
   OEM unlocking (if it is not there, connect to the internet, check for
   updates and wait a few days). Then switch the phone off, hold Volume Up
   and Volume Down and plug in the USB cable; on the warning screen **hold**
   Volume Up to reach the unlock screen and confirm with Volume Up. The
   phone wipes itself and restarts. Go through Android's setup once,
   connected to the internet, and check that OEM unlocking is still on.
4. In Download mode (as in step 3, but only a **short** press of Volume
   Up) the screen must show `OEM LOCK: OFF (U)`, `FRP LOCK: OFF`, and a
   `KG STATE` that is not `Prenormal`, `Locked` or `Broken`. With
   `Prenormal`, use the phone online for a week and check again.

### The stock firmware

`install.sh` needs Samsung's stock firmware with the build number your
phone runs (over Ubuntu: the one it had before Ubuntu): the zip (or its `AP_*.tar.md5`) as Samsung's update servers
give it for SM-A137F and your region. We recommend
[Bifrost](https://github.com/zacharee/SamloaderKotlin), an open-source
program that downloads it from those servers; `install.sh` itself never
downloads or installs any tool. Three files are read from it: `boot.img`,
`recovery.img` and `vbmeta.img`. Nothing of it is flashed except
`vbmeta.img` with verification turned off; the two device trees go only
into the system image written to your phone.

### Install

```bash
./install.sh --stock FIRMWARE.zip
```

1. It checks the PC, downloads the release and checks it against the
   release's `SHA256SUMS`.
2. It reads your firmware, builds `boot.img` (our kernel with your
   firmware's device tree) and `vbmeta.img`, and compares them with the
   ones the release was tested with: identical for the tested firmware,
   otherwise it says so and asks.
3. It unpacks the system image, writes the touchscreen firmware and the
   stock device trees into it and, if you want, your Wi-Fi network (stored
   as NetworkManager keeps it, root's only). Your name and PIN are never
   asked on the PC.
4. It tells you how to put the phone into Download mode and what to check
   there, waits for you to type YES, and writes `boot` and `vbmeta` with
   heimdall. The phone restarts, shows that the bootloader is unlocked,
   and starts a small rescue system (no Ubuntu on the phone yet).
5. Over the USB network it writes the system image to `userdata` in 64 MB
   pieces, each read back and checked by the phone, and restarts the phone
   into Ubuntu. If it stops halfway, it prints how to go on
   (`--from-rescue`).
6. The first start grows the file system to the whole partition and asks
   for the language, Wi-Fi, the time zone, your name and a 6-digit PIN.

The first kernel update (`a13-kernel`) writes the last kernel that started
to the `recovery` partition: that is the way back when a new kernel does
not start ([Updates](#updates)). The stock recovery it replaces is kept on
the phone (`/var/lib/a13-kernel/stock/recovery.img`); the complete stock
firmware brings it back too.

### Install again

Over a phone that runs Ubuntu already, for a fresh system: the rescue
system of an installed phone is closed ([Access and rescue
mode](#access-and-rescue-mode)), so the new install erases `userdata`
first, after a code that the phone shows on its screen. Download mode is
not the way here: after it the phone starts its Ubuntu again, not the
rescue (`install.sh` without `--from-rescue` asks whether Ubuntu is on the
phone and, if it is, prints these steps).

1. Copy what you want to keep from the phone.
2. Start the rescue system: in a terminal on the phone
   `sudo touch /rescue && sudo reboot` (or, if Ubuntu does not start, it
   comes by itself after two failed starts).
3. With the cable in: `./install.sh --stock FIRMWARE.zip --from-rescue`,
   with the firmware of the first install (the one the phone had before
   Ubuntu). It asks for the 6-digit code on the phone's screen (three
   tries), erases `userdata`, then writes the new system and the release's
   kernel to `boot`, so that the kernel matches the new system. `recovery`
   keeps what it held.
4. The new system has new SSH host keys, so `ssh` on the PC refuses the
   phone ("REMOTE HOST IDENTIFICATION HAS CHANGED") until the old key is
   forgotten: `ssh-keygen -R 172.16.42.1`.

### Back to Android

Flash the complete stock firmware (BL, AP, CP and CSC with the `HOME_CSC`
or `CSC` file) with Odin on Windows or with heimdall. The bootloader stays
unlocked and the Knox fuse stays tripped.

## Updates

The first time a new install is online (on Wi-Fi, not a metered
connection, on the charger or with the battery at half or more) it brings
itself up to date once (`a13-first-update`), so a phone that is rarely
charged on Wi-Fi does not keep the release's packages; that run never
restarts the phone either. After it, updates install by themselves
(unattended-upgrades) while the phone is on
the charger and on Wi-Fi (never over mobile data): Ubuntu's security
updates and every update of this project from our signed
apt repository (`https://chelovechishee.github.io/sm-a137f-ubuntu-apt`,
`/etc/apt/sources.list.d/a13.sources`): the phone's own files
(`a13-support`), the kernel (`a13-kernel`), the optional features and our
builds of a few Ubuntu apps. Each run comes after a snapshot of the
package versions and of `/etc`; `sudo a13-updates` shows what changed and
can go back. A new kernel starts with the next restart; the phone never
restarts by itself.

Ubuntu's other updates (not security fixes) are not installed by
themselves. In a terminal:

```bash
sudo apt update && sudo apt full-upgrade
```

Ubuntu's Software Updater is hidden on the phone: its window does not fit
the screen.

A kernel update builds the new boot image on the phone, with the phone's
own stock device tree, writes it to `boot`, reads it back, and starts it
at the next restart. Before that, `recovery` gets the last kernel that
started; `boot` is written only once `recovery` holds it (on a phone just
started, the update waits about two minutes, until the running kernel has
proved it comes up). If the new one does not start:

1. Switch the phone off (if it hangs: hold Power and Volume Down until the
   screen goes dark) and plug in the USB cable.
2. Hold **Volume Up and Power** until it starts: the phone starts the
   kernel from `recovery`, the last one that worked.
3. Once Ubuntu is up, it writes that kernel back to `boot` by itself and
   keeps the new one out; plain restarts start the working kernel again.

`sudo a13-boot-image status` shows which kernel is in `boot` and in
`recovery`; `sudo a13-boot-image rollback` writes the previous one to
`boot` by hand. From a PC, `./install.sh --stock FIRMWARE.zip --boot-only`
of a release writes only its boot image; the system and your files stay.

### Coming next: two branches of updates

Until now every phone got every update at once. From the next feature
update (1.1.0) on there will be two branches in the same repository:

- **stable**: what has run on the maintainer's phone for at least five days
  of ordinary use without trouble. Every phone is on it and stays on it;
  there is nothing to do.
- **experimental**: new functions as they are made, as betas
  (`1.1.0~beta1`), for those who want to try them early and report what does
  not work. It is a choice you make yourself, and it will not be made for
  you by an update.

A fix that cannot wait goes to the stable branch at once, as an urgent
update with nothing else in it. Every update keeps its own version number
and its section in [CHANGELOG.md](CHANGELOG.md).

### Version numbers

What the version numbers mean and how updates are made:
[docs/maintenance.md](docs/maintenance.md).

## Access and rescue mode

- USB cable: the phone brings up an RNDIS network at `172.16.42.1` and gives
  the PC an address over DHCP. SSH is off; Settings can turn it on for
  remote help (`a13-dev-access`).
- If Ubuntu does not start twice in a row (or `/rescue` exists in the
  root), the initramfs starts the rescue system instead, with the reason
  on the screen and a small web service over the USB cable.
- Before Ubuntu is installed (the first install, or one that stopped
  halfway) that service lists, reads and writes `userdata` and `boot`,
  and there is a root shell over the cable (telnet, no password).
- Once Ubuntu has started on the phone (`/.a13-installed`), the rescue
  system is closed: no shell, nothing read. Over the cable it only lists
  the partitions, shows its state, restarts the phone, and erases
  `userdata` for a new install, after a 6-digit code shown on the phone's
  screen (three tries). Only after that erase can it write again
  ([Install again](#install-again)).
- `RESCUE=open` in `/etc/a13/rescue.conf` (root's) keeps the open rescue
  system on an installed phone, for its owner's own debugging.
- The data on the phone is not encrypted. With the unlocked bootloader
  this port needs, anyone holding the phone can still flash an image of
  their own in Download mode and read `userdata` with it; the closed
  rescue system only stops it being read over the cable without that.

## Problems and suggestions

- **A problem or a question:** [open an
  issue](https://github.com/chelovechishee/sm-a137f-ubuntu/issues/new). It need not
  be perfect: a short note about a small fault helps too. Without a fix at
  hand an issue is the right place, not a pull request.
- **An idea:** an issue as well, so that we can talk it over before you put
  work into it.
- **A fix or an improvement you have made:** a [pull
  request](https://github.com/chelovechishee/sm-a137f-ubuntu/pulls), one change in
  each, saying what it is for and on which device you tried it. The base
  system stays plain Ubuntu, so an addition that not everybody needs is
  best made optional.

### Reporting a problem

In the issue, give the firmware build number, what you did and what the
phone showed. For a phone that does not start Ubuntu: a photo of the
rescue screen.

On a phone that starts, **Problem report** (app grid › Utilities) writes
one file to Documents, `a13-report-<date>.txt`, and its window says the
file's name and what to do with it: the versions of the kernel
and of this project's packages, the journal of this start and the one
before, the kernel's messages, the battery and the storage. It holds no
contacts, messages, call history, places or passwords: numbers, addresses,
names and Wi-Fi network names are taken out of every line. Attach it to the issue, or send it
to whoever helps you. With developer access on (Settings › Privacy › For
developers), `./install.sh --logs` copies the same report to the PC over
the USB cable, into `logs/`; with it off, it says to use Problem report.

## Directories

- `install.sh` — the install from a PC.
- `mainline/` — kernel patches, configs, `build-kernel.sh`, `make-boot.sh`,
  `assemble-boot.sh`, the wrapper LK starts.
- `boot/` — `initramfs/init` (Ubuntu from userdata, rescue, the charging
  screen), `vbmeta-disable.py`.
- `image/` — the system image: `build-rootfs.sh`, package lists, `overlay/`
  (both profiles), `overlay-release/`, the optional features.
- `pkg/` — our packages and our builds of GNOME apps (patches).
- `tools/` — our programs (modem, RIL, call audio, charger screen, GNSS),
  the apt repository (`a13-repo`, `publish-apt.sh`), the release and the
  public repository (`make-release.sh`, `export-public.sh`,
  `make-public-tree.sh`, `public-names.sh`), tests.
- `kernel/` — the first stage of the port: Samsung's 4.19 kernel built
  from its published source, with a few patches (no longer used).
- `scripts/` — a file backup of the phone over adb, and the partitions
  read and written over the rescue system's USB network.
- `docs/` — maintenance and publishing.

## Thanks

- MediaTek's support in mainline Linux (the drivers of the MT8183, the
  MT6765 and their relatives) — the base of most of the kernel work.
- mt76, Panfrost and Mesa, libcamera — Wi-Fi, graphics and cameras with
  open drivers.
- GNOME, GNOME Calls and Chatty, and Ubuntu.
- My grandmother, the phone's first user. This Galaxy A13 is her own
  everyday phone, and she lent it to this experiment. She had to get used
  to a new look and a new way of using her phone, and she helped find its
  bugs and rough edges. She also gave up her time with it: the development
  was long, often about twelve hours a day, and while the phone was being
  worked on she could not use it. In the first week, much of what a phone
  should do was not there yet. Thank you.

## Authors

- [chelovechishee](https://github.com/chelovechishee) — author.
- Claude (Anthropic), in Claude Code — co-author of the code, patches and
  documentation; named in the patches themselves (`Co-Authored-By`).
  Special thanks for the huge work on the translation (the documentation,
  changelog and interface strings were translated into English by Claude)
  and on the system's graphical shell: the GNOME Shell extension that makes
  GNOME a phone — the home screen and its gestures, the top bar, quick
  settings, the lock screen, the on-screen keyboard.

## License

© chelovechishee. GPL-2.0-or-later ([LICENSE](LICENSE)); the kernel
patches GPL-2.0-only, patches to other projects under those projects'
licences ([REUSE.toml](REUSE.toml)); the licence texts are in `LICENSES/`.
Kernel patches that carry data from Samsung's GPL source or the stock boot
log name it in `Data-Source:` lines. [NOTICE](NOTICE) lists what the build
fetches from others and what the boot image holds (Linux, BusyBox, the C
library linked into our static programs, llama.cpp, whisper.cpp, the
charging screen's glyphs) with their licences and where their sources
are; images and packages carry it in `/usr/share/doc`.

## Trademarks

Ubuntu is a registered trademark of Canonical Ltd.; Samsung and Galaxy are
trademarks of Samsung Electronics Co., Ltd. This project is not affiliated
with, endorsed by or sponsored by Canonical or Samsung.
