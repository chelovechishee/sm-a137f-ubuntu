# The phone's root file system

`image/build-rootfs.sh` makes `out/rootfs.img` (ext4, 9 GB, grown to the
userdata partition at the first boot) without root: Ubuntu Base arm64 in a
user namespace, packages through qemu-user, then our files. It is the
system that runs on the phone (Ubuntu 26.04.1, GNOME 50, mainline Linux
7.3), less what is the phone's own (below). `KERNEL=samsung` builds the
older Ubuntu 24.04 for Samsung's 4.19 instead.

## Two profiles: the dev image and the release

`A13_PROFILE=owner` (the default) builds the dev image, as the owner phone
was built before; no phone in use runs it now (the maintainer's own runs
the release, with a private package of his on top):
`packages.txt` + `packages-owner.txt`, `packages-desktop.txt`, Chrome,
the assistant and face unlock when their models are there, Waydroid's
units, ssh with the build machine's key, the automatic login, Russian.

`A13_PROFILE=release` (`KERNEL=mainline` only) builds the public image:

- **Packages**: `packages.txt` and `packages-release.txt` (Ubuntu's
  minimal desktop, the base apps, GNOME Web). Local `+a13` debs except
  GNOME Maps and the proxy client.
- **Features** (`features/NAME.list`: office, android, maps, weather,
  recorder, media, assistant, voice, face, lang-ru, accessibility, cjk)
  are left out (those the minimal desktop recommends, by a "-" in
  `packages-release.txt`); they come later as `a13-feature-NAME` from our
  apt repo (Settings, Extras). A list line is a Debian package (a
  dependency of the feature package), an absolute path (our file the
  feature package carries; the release drops it from the image),
  `# postinst:` (a step of its maintainer script) or a note.
  `owner-only.list` names the dev image's files the release drops (its
  ssh, its automatic login without a PIN, the serial console login, its
  Chrome wrapper and extension). No Google Chrome in the release, nor as a
  feature (the owner's decision, 12-12): whoever wants it installs
  Google's deb.
- **Its own files**: `overlay-release/`, copied over `overlay/` after the
  drops; `locale-release/LANG/*.po` compiled in; the lock screen still
  made by `tools/a13-make-still.py` (numbers only, no picture of anyone).
- **Defaults**: English (`LANG=en_US.UTF-8`, the `us` layout), text size
  1.0, GNOME Web in the dock, the still on the lock screen, GNOME's
  session (below), the Wi-Fi
  country from the time zone (`a13-tz-country`, else 00; again at each
  change of the zone, `a13-wifi-country.path`); `WIFI_COUNTRY=XX` fixes it.
  The assistant (a feature) keeps no request log
  (`etc/a13-assistant.conf.d/20-a13-release.conf`: `request_log = off`;
  the person can turn it on in Settings, Assistant).
- **Security**: no ssh key, no host keys, `ssh` installed but off;
  `a13-dev-access on|off|status` (root, through polkit
  `org.a13.dev-access`) turns it on for keys, and passwords only over the
  USB network (172.16.42.1). No login on the USB serial console, no
  `nopasswdlogin`; the PIN is the account password
  (`pwquality.conf.d/90-a13-pin.conf` lets six digits pass). The account
  of the first run logs in by itself from the next start on and the
  session locks itself at once (a13-phone@a13): the lock screen asks for
  the PIN at every start, and the first unlock opens the login keyring
  (`a13-login-setup`, below). Calls and
  Chatty are kept by systemd-oomd (`ManagedOOMPreference=avoid`); the
  modem daemons have `OOMScoreAdjust=-900` in both profiles. The build
  fails if a key, the dev image's automatic login or an enabled ssh is
  left in.
- **The session**: GNOME's (`gnome`), as the phone is made for, not
  Ubuntu's (`ubuntu`, GDM's choice for an account without one: Ubuntu's
  dock, desktop icons, tray icons, tiling and title-bar buttons).
  `usr/sbin/a13-login-setup` (`a13-login-setup.path` when an account or a
  password changes, `.service` before GDM at each start) gives the one
  account, once it has its PIN, GNOME's session and the automatic login,
  each once: a session chosen later, or the automatic login turned off in
  Settings (Users), stays. Ubuntu's session, if chosen, gets our defaults
  too (`[SCHEMA:ubuntu]` sections in our overrides, Ubuntu's extensions in
  `disabled-extensions`); `profile-check.sh` compiles the schemas and
  checks every value of ours in both sessions.
- **Reports**: nothing leaves the phone unless the person asks for it.
  Apport keeps crash reports on the phone (`/var/crash`); whoopsie, which
  sends them to Ubuntu's error tracker, is off (`whoopsie.path` disabled;
  Settings, Privacy, Diagnostics turns it on). Ubuntu
  Insights has no consent file (it then neither keeps nor sends a report;
  a "no" would send a notice of the refusal) and its timers are off:
  `ubuntu-insights consent -s true` and
  `systemctl --user enable --now ubuntu-insights-collect.timer ubuntu-insights-upload.timer`
  share the hardware report.
- **The first run**: GDM's `gnome-initial-setup` (pages skipped in
  `etc/gnome-initial-setup/vendor.conf`, the privacy and reports pages
  among them): language, Wi-Fi, the time zone, name and PIN. Then, at the first login, `a13-first-run` (GTK4,
  libadwaita, fits 540x1204 points): text size 100-160 % with a sample,
  the language package (Russian: `a13-lang-pack` installs `a13-lang-ru`
  as soon as the phone is online, else it waits for the network), the
  mobile network note (first attach up to 15 minutes, a locked SIM), and
  where the rest is in Settings. Done when `~/.config/a13-first-run-done`
  is there.

`image/profile-check.sh [REF]` shows, without root and without a build,
the packages and overlay files of each profile (in `out/profile-check/`),
and checks the lists, the scripts and the build script (no apostrophe in
its namespace script); with REF it checks that the owner profile takes the
same packages and overlay files as REF.

## The archive it comes from

Every build takes Ubuntu's packages from the archive as it was at one
time, a snapshot of snapshot.ubuntu.com: `SNAPSHOT=YYYYMMDDTHHMMSSZ`
(UTC), by default the time the build starts. apt is told so for the
build only (`APT::Snapshot` in a file of `etc/apt/apt.conf.d` removed at
the end; the base's sources for archive.ubuntu.com and security.ubuntu.com
map to the snapshot service by apt's own `Acquire::Snapshots`): the image's
sources stay Ubuntu's archive, as the phone needs for its updates, and the
snapshot's indexes are left out of it. snapshot.ubuntu.com is https only,
so the build machine's CA bundle stands in until the image has its own.
`SNAPSHOT=none` builds from the archive as it is; `KERNEL=samsung` always
does (Ubuntu keeps no public snapshots of ports.ubuntu.com).

Each build writes `out/rootfs.manifest`: the profile, the snapshot and
the build time on three `#` lines, then every installed package, its
version and architecture, sorted. The image keeps the three lines in
`/usr/share/doc/a13/image-build.txt` (the phone's report shows them).
`tools/make-release.sh` checks the manifest against the image and ships it
as `rootfs-TAG.manifest`; with the snapshot it names, a later build gets
the same Ubuntu packages.

## What it holds

- **Packages**: `packages.txt` (the base system, NetworkManager, GNOME,
  sound, Bluetooth, contacts, zram, the sensors), then `packages-desktop.txt`
  with its recommends (Ubuntu Desktop, Plymouth, Russian, Weather; a `-`
  drops a recommend), `packages-x11.txt` for the Samsung kernel only.
  `overlay/etc/apt/preferences.d/a13-port.pref` keeps out kernels, boot
  loaders, initramfs builders, cloud-init, ModemManager and callaudiod,
  needrestart, fwupd, snapd and the snap-only Firefox and Thunderbird.
- **Automatic security updates**: Ubuntu's unattended-upgrades (with
  powermgmt-base), Chrome's repository too if it is there, only on the
  charger and never over a metered connection, tried every 3 hours (at most one run a day),
  the phone kept awake meanwhile
  (`overlay/etc/apt/apt.conf.d/52a13-unattended-upgrades`, the drop-ins of
  `apt-daily-upgrade.service` and `.timer`). Before each run
  `usr/sbin/a13-update-snapshot` keeps the package versions and
  `/etc` in `/var/backups/a13-updates` (the newest 10);
  `usr/sbin/a13-updates` shows what changed and goes back (the old
  versions from the mirror or Ubuntu's snapshot archive, then held).
  The release adds one run on the battery the first time the phone is
  online (`overlay-release/usr/sbin/a13-first-update`, docs/maintenance.md
  "The first update of a new install").
- **Google Chrome** (the dev image only) from Google's repository (the key checked against its
  published fingerprint), with our wrapper `chrome/google-chrome-a13` in
  place of Google's (dpkg-divert: Wayland, the on-screen keyboard, the
  scale of the screen, an Android user agent, the page zoom of
  `/etc/a13/chrome-flags.conf`), the extension "A13 phone identity"
  (`chrome/a13-browsing/`, packed into the overlay by `chrome/pack.sh`) and
  the policies in `overlay/etc/opt/chrome/policies/`.
- **Calls and SMS**: GNOME Calls and Chatty over `a13-mm` and
  `a13-callaudio` (`tools/`), which take the D-Bus names of ModemManager
  and callaudiod; `debs/a13-telephony-provides` keeps the real ones out.
- **Our builds of Ubuntu packages** from `out/local-debs` (`LOCAL_DEBS`):
  libmutter 50.1-0ubuntu2.6+a13.3 (`pkg/mutter/build-libmutter.sh`: the
  touch grab crash and popups that fit nowhere); GNOME Calls, Chatty,
  Clocks and Files (nautilus) +a13.N (`pkg/<source>/build-<source>.sh`
  with `pkg/a13-deb.sh`: Russian texts, grouped numbers, deleting a
  message or a chat, the file chooser's «Отмена» in portrait, Calls'
  favourite contacts, big, at the top of «Контакты», +a13.2); the terminal
  widget vte2.91 +a13.1 (`pkg/vte2.91`: in Ptyxis a finger drag scrolls,
  a flick decelerates, less/htop/vim get the wheel, a long press selects;
  with it libvte-2.91-0 and -common of the same version); all pinned
  by `overlay/etc/apt/preferences.d/a13-local.pref`. Shotwell, the
  gallery, +a13.2 (`pkg/shotwell`: the library window fits the portrait
  screen, a drag moves the thumbnails 1:1), pinned by `a13-shotwell.pref`.
  libcamera +a13.3 (`pkg/libcamera`: the phone's two cameras on the simple
  pipeline and the software ISP, GNOME's «Камера» through PipeWire),
  pinned by `a13-libcamera.pref`; `usr/lib/udev/rules.d/70-a13-dma-heap.rules`
  gives the seat's user the dma-buf system heap the soft ISP needs, and
  `usr/lib/tmpfiles.d/a13-camera.conf` the CAMSV driver's whole frame. Any other .deb put
  there comes along too. The pin holds back Ubuntu's updates of these
  packages, security updates included: when Ubuntu updates one, rebuild
  it with its script (new `UBUNTU_VER` and `SUMS`), or drop it once
  Ubuntu's version has the change.
- **The keyboard's words** (`a13-words`, `pkg/a13-words`, our own C):
  three suggestions over the keys, next-word prediction and typo
  correction for Russian and English, started by D-Bus on the keyboard's
  first call. Built here when the word list `WORDS` (below) is there;
  without it the keyboard has no word strip. The release image has none
  of it: the package `a13-words-ru` (engine and list), which `a13-lang-ru`
  recommends, brings it.
- **Face unlock** (`a13-faced`, `overlay/usr/lib/a13-face`, `pkg/a13-face`,
  our own code): the lock screen's PIN pad also looks for an enrolled
  face with the front camera (only after a PIN since the boot, at most
  24 hours after it, never after five failed tries), with a wink or a
  blink against photos (or a small turn of the head: `LIVE` in
  /etc/a13-face.conf); Settings › «Лицо и разблокировка» (our panel,
  pkg/gnome-control-center) enrolls up to three faces.
  the person's face detection and recognition models (ONNX, added in
  Settings) through `a13-face-engine`, built here against the image's
  OpenCV. The owner's image installs the owner's two models as the
  system's (`owner/face-models.sh`, below); no other image has a model.
- **The assistant** («Ассистент», offline): the app in
  `overlay/usr/lib/a13-assistant`, `llama-server`, `whisper-cli` and
  `a13-asr` built by `pkg/assistant/build.sh`, and its models (below).
- **Our tools**, built from `tools/*.c` (static, aarch64): the modem
  (`a13-mdinit`), calls and SMS (`a13-ril`, `a13-speechd`, `a13-mm`,
  `a13-callaudio`, `a13-dial`), the vendor partition (`a13-lpmap`), the
  panel and touch by hand (`fb-test`, `fb-pan`, `touch-paint`); the
  loudspeaker's compressor and limiter, a LADSPA plugin
  (`tools/a13-speaker-dsp.c`, `/usr/lib/ladspa`) that WirePlumber puts in
  front of the speaker (`overlay/usr/share/wireplumber/wireplumber.conf.d/
  a13-sound.conf`). Scripts: `a13-ringtone` (a song as the ringtone, the
  call's vibration and the taps' ticks, the notification level),
  `a13-sphparam` (below) and `a13-find-phone` («find my phone» by SMS:
  the person's secret word from one of the person's trusted numbers
  rings the phone loudly for 2 minutes and answers with the battery's
  level; a user service, `usr/lib/systemd/user/a13-find-phone.service`; the
  word and the numbers are set on the phone, in
  `~/.config/a13/find-phone.conf`).
- **The overlay**: the GNOME Shell extension `a13-phone@a13` (among the
  rest: a looping video on the lock screen when the account has
  `~/.local/share/a13-wallpaper/frames.a13f` from `tools/a13-make-frames.sh`;
  the call card on the lock screen; notifications kept until cleared and
  a history by day; «Не беспокоить» that vibrates without a sound; ticks
  of the vibrator for keys, long presses and gestures; the word strip
  over the on-screen keyboard; `powerMenu.js`: «Выключить» and
  «Перезагрузить» from the quick settings or a 0.8 s press of the power
  key; `torch.js`: the «Фонарик» tile with eight brightness steps;
  `warmup.js`: the menus, the overview and the keyboard opened unseen
  under the lock screen once per session, so the first opening is fast;
  `screenOff.js`: a woken lock screen stays lit 10 s (the picture
  squeezed into a line as the screen goes off is written, and switched
  off); `proximity.js`: a black cover
  that takes no touches while a call is at the ear; `touchGrabs.js`: a
  drag whose finger another grab took (that cover, a system dialog, the
  lock) is undone, not left waiting for good; `callKeys.js`: a
  volume key silences a ringing call; `android.js`: Android apps through
  Waydroid's windows fill the screen between the bars, keep their size and
  portrait, use only Android's own keyboard, and switch activities without
  another app taking the screen; `topBar.js`: the chip's temperature and
  the load next to the time, a tap opens their panel, and turned
  sideways the date, the next alarm and what is playing, with the root
  helper `usr/libexec/a13-gpu-top` for the graphics processor's load;
  `hiddenApps.js`: apps hidden from the grid, listed in a «Скрытые»
  tile; `menuFit.js`: the grid's long-press menus kept on the screen),
  the udev rules
  `usr/lib/udev/rules.d/63-a13-ear.rules` (the touchscreen's ear detection
  switched by the shell, as the person) and `73-a13-torch.rules` (the
  torch's brightness for the group plugdev, not feedbackd's), GNOME's
  defaults (`usr/share/glib-2.0/schemas/90-a13.gschema.override`: scale,
  text size, the on-screen keyboard, the keyboard layouts, the dash,
  power and sleep), the notification level 80 of 100 for new
  accounts (`etc/skel/.local/state/wireplumber/stream-properties`, GNOME's
  "System sounds" slider; the ringtone always plays at the loudspeaker's
  full level, 3.5 dB over music at full volume, `a13-ring` in a13-sound.conf), the call's vibration and the
  taps' ticks for new accounts (`etc/skel/.config/feedbackd/themes/a13.json`,
  tuned with `a13-ringtone vibra` / `ticks`), GTK's touch style sheets
  (`usr/share/a13/gtk-*/touch.css`, for new accounts through
  `etc/skel/.config/gtk-*/gtk.css`), a system dconf database (the file
  chooser's size, locked), the sound
  devices (ALSA UCM), our services and their drop-ins (the modem, calls,
  Wi-Fi with `a13-wifi-watchdog`, which reconnects a Wi-Fi that stays
  associated but passes nothing, Bluetooth, the vendor partition, the boot count, the automatic
  login), udev rules, memory (zram, sysctl, oomd, lru_gen), the watchdog,
  sleep, logind, journald, UPower, NetworkManager and ssh settings (no
  host keys, no connections).
- **The problem report**: `usr/bin/a13-report` and its entry
  `org.a13.Report.desktop` (Utilities): a file in the person's Documents
  with the versions, the journals, battery and storage, without private
  data (docs/maintenance.md, "Bug reports").
- **The terminal's greeting**: `usr/bin/a13-greeting` (`on` / `off`: a
  line in the account's `~/.bashrc`; off by default).
- **Our translations** (`locale/LANG/DOMAIN.po`, compiled by the build
  machine's `msgfmt`, package gettext): «Камера» (GNOME Snapshot, domain
  `snapshot`) in Russian; Ubuntu's language pack has none for it.
- **Set up by the build**: the units above enabled, the calls daemons for
  every session, the automatic login of the one account and its unlock
  without a password (the group nopasswdlogin and a line in GDM's PAM
  service, `gdm-password.insert`), NoDisplay copies of launchers a phone
  does not need, the locales, ssh for root with `AUTHORIZED_KEYS`.

Waydroid is not in the image yet. The overlay already has what it needs
on this phone: `usr/lib/systemd/system/waydroid-container.service.d/a13.conf`
(the container manager on demand only, and without Samsung's `/vendor`,
whose Mali EGL it would bind-mount into Android) and Waydroid's bridge and
veth left out of NetworkManager (`usr/lib/NetworkManager/conf.d/20-a13.conf`).
Its 32-bit Android processes need `CONFIG_COMPAT_32BIT_TIME` in the kernel.
`usr/sbin/a13-binderfs` (`usr/lib/systemd/system/a13-binderfs.service`,
started before the container manager) mounts the binderfs on the host and
makes Waydroid's three binder devices there: the manager runs in a mount
namespace of its own (the empty `/vendor`), and a binderfs it mounted
itself stayed inside it, so the person's `waydroid app launch` and
`waydroid app install` waited for Android's service manager for ever.

WhatsApp in Waydroid (the units wait for `/usr/bin/waydroid`):
- calls ring, answer and hang up like phone calls (the a13-phone
  extension's `androidCalls.js` on Waydroid's notification bridge), on the
  earpiece or the loudspeaker as WhatsApp chose: Android's audio policy with
  an earpiece (`var/lib/waydroid/overlay/vendor/etc/audio_policy_configuration.xml`)
  and `a13-waydroid-route@UID.service`, started by the shell for the call;
- the phone's camera shots, videos and screenshots for Android's galleries,
  read-only (`a13-waydroid-photos.service`, `etc/default/a13-waydroid-photos`);
- the photos WhatsApp received as `Изображения/WhatsApp`: a read-only,
  idmapped view of Android's "WhatsApp Images" from boot on, needing nothing
  of Android running; listed in `Изображения/.hidden`, so Shotwell's watch of
  the folder skips it, and a bookmark in Files and in the file chooser
  (`a13-waydroid-received.service`);
- always ready: Android starts a minute into the person's session
  (`usr/lib/systemd/user/a13-waydroid-session.service`) and, at each start of
  its container, runs with a CPU weight of 30, WhatsApp on its power
  whitelist and the other installed apps restricted in the background
  (`a13-waydroid-background.service`, `etc/default/a13-waydroid-background`).

## What it fetches

| What | From | Checked |
|---|---|---|
| Ubuntu Base 26.04.1 arm64 | `dl/` (cdimage.ubuntu.com) | by hand, SHA256SUMS |
| Ubuntu packages | the Ubuntu archive at `SNAPSHOT`, snapshot.ubuntu.com (https) | apt (signed: the archive's own Release files) |
| Google Chrome (the dev image only) | dl.google.com/linux/chrome-stable/deb | the key's fingerprint, then apt |
| mutter 50.1-0ubuntu2.6 sources | the Ubuntu archive pool (`pkg/mutter`) | sha256 in the script |
| Calls, Chatty, Clocks, nautilus sources | the Ubuntu archive, `apt-get source` (`pkg/<source>`) | apt (signed), then sha256 in each script |
| llama.cpp, whisper.cpp | github.com/ggml-org, fixed commits (`pkg/assistant`) | git |
| OpenCV headers (`libopencv-*-dev`, for `a13-face-engine`) | the Ubuntu archive, `apt-get download` in the chroot | apt (signed) |

Put in place by hand, never in git:

- `out/assistant/models/`: the owner's image only (`A13_PROFILE=owner`):
  the owner's own assistant models, named and checked by sha256 in
  `owner/assistant-models.sh` (private, never published); without them or
  the programs the image has no assistant.
- `out/a13-face/models/`: the owner's image only: the owner's two face
  models, named and checked by sha256 in `owner/face-models.sh` (private),
  installed as `/usr/share/a13-face/models/detector.onnx` and
  `recognizer.onnx`; without them face unlock waits for the person's.
  No AI model of any kind is in a release image or in a package
  (`tools/a13-leak-check` refuses one); the release image leaves face
  unlock to the package `a13-feature-face`.
- `out/a13-words/words.a13w`: the keyboard's word list (25 MB, CC BY-SA
  4.0), made by `pkg/a13-words/data/build-data.sh` from Tatoeba, Common
  Voice and Russian Wikipedia; checked by sha256 in build-rootfs.sh.
- the lock screen's video frames (`frames.a13f`, from
  `tools/a13-make-frames.sh`): copied into the account by hand; neither
  the video nor the frames are in git (the video's licence is unknown).
- `out/keys/a13-browsing.pem`: the key of the Chrome extension's ID (the
  dev image), only for `chrome/pack.sh` after a change to the extension.

## What stays the phone's own

Nothing of Samsung's or MediaTek's is in the image: no firmware, no
library, no data file. The phone has them, and they are used in place or
taken from the phone's own software at install time:

- the firmware of CONNSYS (Wi-Fi, Bluetooth) in `vendor`, mapped out of
  `super` read-only (`a13-vendor`) and mounted at `/vendor`;
- the calibration in `nvdata` (read-only at `/nvdata`; the Bluetooth
  record through `usr/lib/tmpfiles.d/a13-bluetooth.conf`), the MAC and
  Bluetooth addresses in `efs` (`a13-wifi-mainline`, `a13-bt`);
- the modem's NVRAM: `a13-modem-seed` makes the working copy
  `/var/lib/a13-md` from nvdata/md, protect1, protect2 and nvcfg at the
  first boot;
- the speech parameters of calls, `/var/lib/a13-speech/sph_param.bin`:
  made on the phone by Samsung's audio HAL in an Android chroot and copied
  there by hand (without it the modem's quieter defaults). After copying
  it, make the loudspeaker's own (hands-free echo cancellation and noise
  suppression) from it and the vendor's XML, as root:
  `a13-sphparam /var/lib/a13-speech/sph_param.bin Handsfree
  /var/lib/a13-speech/sph_param-speaker.bin`. Without that file
  loudspeaker calls use the handset's tuning, and the other side hears
  itself;
- the touchscreen's firmware (`tsp_himax/hx83112f_boe_a13ve.bin`, which
  our driver loads into the HX83112F at every power-on): written into
  `out/rootfs.img` at install time from the phone's own stock boot image
  (below);
- the SPM's firmware (`spmfw`), loaded by LK, and the modem's firmware and
  its NVRAM: stock, never read into the image.

## Before it goes onto the phone: the touchscreen's firmware

Samsung's kernel has the touch controller's firmware built in; the image
does not, and without it the touchscreen stays dead. Take it from this
phone's own stock boot image, the one the backup before the first flash
saved (the same file as `STOCK_BOOT` of `mainline/make-boot.sh`), and
write it into the image before the image is written to userdata:

```bash
tools/a13-touch-fw backup/<date>/boot.img --rootfs out/rootfs.img
```

No root is needed (debugfs of e2fsprogs writes into the image file). It
finds the file by its name in the stock kernel's table of built-in
firmware, checks it as the driver does, and says whether it is the
version this port was tested with. Without a backup, the same boot image
is in the stock firmware Samsung's update server gives for the model
(the top README, "The stock firmware"), then `tools/a13-touch-fw <the
AP_*.tar.md5> --rootfs out/rootfs.img` (needs `lz4`). On a phone that runs already, `-o FILE`
writes the file itself, for `/usr/lib/firmware/tsp_himax/` there.

The first boot makes the rest: the account, the language and time zone
(gnome-initial-setup), the host keys, the machine id.
