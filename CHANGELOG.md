# Changes

Versions are x.y.z: x major updates, y minor (feature) updates, z
security and bug fixes ([docs/maintenance.md](docs/maintenance.md)). A
release candidate is x.y.z~rcN (its git tag and release files say
x.y.z-rcN); x.y.z itself comes after it and replaces it. `tools/a13-repo`
and `tools/make-release.sh` take the version from the newest heading here.

The development before the first release is not listed here; its record
stays with the maintainer.

## 1.0.0 — the first release

Ubuntu 26.04 on Linux 7.3 for the Samsung Galaxy A13 (SM-A137F, MediaTek
MT6768), with GNOME made for a phone's screen: a phone for everyday use,
calls and messages included. Five release candidates (1.0.0~rc1 to
1.0.0~rc5) were tested on the maintainer's phone and never published;
their changes are in this list.

Install and updates

- Installed from a Linux PC with `./install.sh`: a small system image
  from the release, the parts of Android it needs taken from the
  phone's own stock firmware on the PC, the rest over the internet after
  the first start. `install.sh` warns before installing a release built
  on this PC from sources older than the checkout's; over a phone that
  runs Ubuntu it says at once to use the rescue (`--from-rescue`).
- The system image is built from Ubuntu's archive as it was at one
  time (a snapshot of snapshot.ubuntu.com, named in the release notes);
  `rootfs-1.0.0.manifest` lists every package in it and its version.
- Each phone makes its own: the self-signed certificate of ssl-cert is
  made at the first boot (Ubuntu's `ssl-cert.service`), D-Bus's machine ID
  with systemd's, and `install.sh` gives the file system a UUID and a
  directory hash seed of its own; the image keeps nothing of the PC it
  was built on (the build runs under the host name `a13`), and
  `tools/make-release.sh` refuses an image that does. Our rebuilt Ubuntu
  packages are dated in UTC.
- A new install brings itself up to date once, the first time it is
  online (Wi-Fi, not metered; on the charger or with the battery at half
  or more), without restarting; later updates wait for the charger. It
  waits for the package database and finishes an install that stopped
  half way.
- The phone's own files (`a13-support`) and the kernel (`a13-kernel`) are
  apt packages: a kernel update keeps the last kernel that started in
  RECOVERY (Volume Up + Power), which writes itself back to BOOT.
- Once Ubuntu is installed, the rescue system over USB only restarts the
  phone or erases it for a new install, after a code on its screen.
- Nothing is reported to Ubuntu unless the person turns it on: crash
  files stay on the phone, the error tracker's upload and Ubuntu Insights
  are off.

The first start

- It asks for the language, Wi-Fi, the time zone, a name and a PIN; then
  text size, the mobile network and "Get more apps" (which asks for the
  PIN). There is one welcome, ours.
- Then the phone goes straight on to GNOME's own session (Ubuntu's would
  turn the phone's settings off) and logs in by itself to the lock
  screen, which asks for the PIN, after every restart too
  (`a13-login-setup`).

The phone

- Calls and SMS (GNOME Calls, Chatty), Wi-Fi, Bluetooth, both cameras
  (from the first login), sound on the loudspeaker, the earpiece, the
  headphones and the microphones from the first start, charging with a
  charging screen when the phone is off, the torch, rotation and the
  compass, USB photo transfer (MTP).
- Calls ring and buzz (feedbackd). The ringtone is loud: the amplifier at
  its full level and more compression in its own chain, never above full
  scale; music, videos and notifications play at their usual level, and
  the in-call loudspeaker keeps its own.
- Standby: Wi-Fi's power save stays on over the sleep by default
  (`A13_SLEEP_WIFI_PS_ASLEEP=1` in `/etc/default/a13-sleepd`): about
  85-92 mA asleep on average with Wi-Fi connected, about 2 % of the
  battery an hour (one phone); 130-190 mA with it off. The Wi-Fi driver
  gives back the firmware's notices that came in asleep whatever their
  sequence number (0176); the Wi-Fi device's ownership can be left to its
  firmware while asleep (0177, `A13_SLEEP_WIFI_FWOWN=1`, testing, off by
  default). `a13-sleepd` keeps a power log over the sleep, and
  `a13-power-windows` reads it.
- The kernel filters `/dev/mem` (`STRICT_DEVMEM`, `IO_STRICT_DEVMEM`).

The shell

- The top bar: upright, the chip's temperature and the processor's load
  next to the time (amber when warm, red when hot); a tap opens a panel
  with the chip's and the battery's temperature, the memory, each core's
  load and frequency, the graphics processor's load and the apps that use
  it, with a minute of graphs. Turned sideways the bar also shows the
  date, the next alarm and what is playing.
- Apps can be hidden from the app grid (long press, «Скрыть»); while any
  is hidden a «Скрытые» tile at the end lists them, to open or show
  again. Search still finds them. Long-press menus stay on the screen at
  any text size.
- The lock screen's own backgrounds: Mist and Ripples (moving) and a
  still picture in `/usr/share/a13-wallpaper`, and
  `a13-wallpaper-import`, which makes the person's own video or photo
  into one (Settings › Appearance › Lock screen). A moving one is read a
  frame at a time.
- An app's window closes at once, with no effect; the same for dialogs.
- The mouse pointer shows only while a mouse or touchpad is connected
  (USB OTG, Bluetooth), never on the touch screen alone; libmutter
  50.1-0ubuntu2.6+a13.4 leaves no arrow of a hidden pointer.
- The quick settings' three sliders (volume, brightness, text size) start
  and end at the same place, also when the volume has no other device to
  offer.
- Icons: the apps' round icons of Numix Circle, with GNOME's one-colour
  icons in the top bar (the theme A13); larger icons in the app grid and
  the dock when the phone is upright. The background is Ubuntu's
  wallpaper.
- The person's folders follow a switch of the language with their
  contents (Изображения ↔ Pictures), bookmarks too.
- «Ресурсы» (Resources, 1.10.2-0ubuntu3.1+a13.1) sees the phone's chip:
  both CPU clusters, the Mali-G52 GPU with its clock and the apps' GPU
  memory, the eMMC, the chip's temperature.
- The phone shell knows the device it runs on: the SM-T510 tablet port
  uses the same extension; nothing of the tablet's changes the phone.

Optional features

- From our apt repository (Settings > Extras, the first start's "Get more
  apps"): Office, Maps, Weather, Voice recorder, Music and video, the
  assistant, voice input, face unlock, Android apps (Waydroid), Russian
  (with the keyboard's word suggestions), the screen reader, Chinese,
  Japanese and Korean fonts. Removing one frees its space. Google Chrome
  is not one: who wants it installs Google's own package.
- Voice input (the keyboard's microphone key, dictation, the assistant's
  microphone) is speech recognition on the phone with an AI model you
  add: Settings > Extras > Speech recognition takes a speech model file
  (a ggml file, .bin), checks that it loads, and removes it again. It
  follows the keyboard layout's language where the model takes a hint.
- Face unlock works with two model files you add, the same way: Settings
  > Face and Unlock > Face Models > Add… takes a face detection and a face
  recognition model (ONNX, for OpenCV), checks that they load, and removes
  them again (`a13-face-models` in a terminal does the same). Its fill
  light comes on only when the room is dark.
- No AI model of any kind is shipped: everyone is free to use the models
  they want. Without one the microphone keys and face unlock say what is
  missing and where to add it.

Help

- Problem report (app grid › Utilities, `a13-report`): one file in
  Documents with the versions, the journal of this start and the one
  before, the kernel's messages, battery and storage, for whoever helps;
  numbers, addresses, places, passwords, names and Wi-Fi network names
  are taken out. `./install.sh --logs` copies it to the PC over the USB
  cable when developer access is on.
- README.md has "How to use the phone", in plain words; `a13-greeting on`
  shows the battery, memory and storage at the top of each new terminal
  (English and Russian).

Not yet

- Built, not yet confirmed: microSD, USB OTG drives, alarms that switch
  an off phone on, kernel updates and the closed rescue on a phone.
- Not there: mobile data, MMS, VoLTE, the fingerprint sensor, a GPS fix
  (the receiver works, a fix is not yet reliable).
