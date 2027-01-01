# Changes

Versions are x.y.z: x major updates, y minor (feature) updates, z
security and bug fixes ([docs/maintenance.md](docs/maintenance.md)). A
release candidate is x.y.z~rcN (its git tag and release files say
x.y.z-rcN); x.y.z itself comes after it and replaces it. `tools/a13-repo`
and `tools/make-release.sh` take the version from the newest heading here.

The development before the first release is not listed here; its record
stays with the maintainer.

## 1.0.3 — the phone no longer refuses to charge

An urgent update with one fix, in the kernel: it starts with the next
restart. Nothing else changes. One release candidate (`1.0.3~rc2`) was
tested on the maintainer's phone and never published.

Charging

- The phone could stop charging altogether. Every transfer on one of the
  kernel's internal buses switched 5 V out of the USB port on and off for a
  few milliseconds, and on the maintainer's phone the charging chip was
  once left in the mode that gives power out instead of taking it. The bus
  now leaves the port alone, and the charger's driver reads the chip's mode
  back and writes it again when the chip did not take it. All versions up
  to 1.0.2 have this fault.

If your phone does not charge now

- It does not see the charger, so it does not install updates by itself
  either (they wait for the charger). Take the cable out, turn the torch on
  and off, and put the cable back in: that made the maintainer's phone
  charge again.
- Then install this update at once, in a terminal, and restart the phone:
  `sudo apt update && sudo apt full-upgrade`

Updates

- After this version there will be two branches of updates: stable, which
  every phone stays on by itself, and experimental, for those who want to
  try new functions early. Nothing changes unless you choose it (README.md,
  "Updates").

## 1.0.2 — steady Wi-Fi at 5 GHz, no more stuck overview

Fixes to Wi-Fi, the phone shell and the kernel package. Tested on the
maintainer's phone, but for the drag in a call and the overview held half
shown by a long swipe: those two were reproduced, and their fixes tested,
only on the PC (a headless GNOME Shell with a virtual touchscreen), and so
was a kernel update right after a start.
Three release candidates (`1.0.2~rc1` to `1.0.2~rc3`) were never
published; their changes are in this list.

Calls and the overview

- In a call, a window dragged in the overview while the ear darkened the
  screen no longer stays small where the finger left it. Until now the
  phone then took no touch, no volume key and no power key until a forced
  restart. The drag is now undone as soon as the screen goes dark; the
  same goes for a slider, the screenshot's frame and the pulled-down
  menus, and for a system dialog or the lock screen coming up under a
  drag.
- The overview no longer stays half shown after a home swipe held for a
  long time while a window came to the front: until now swipes and the
  power key could do nothing for minutes. If its state goes wrong in
  another way, it is put right after a second.
- The overview no longer stops halfway between two views after a swipe
  down on its background begun while it was still moving; it stayed there
  until the next tap or swipe. This fault was there since 1.0.0.

Wi-Fi

- Wi-Fi at 5 GHz no longer stops sending every minute or so: the phone
  now uses 20 MHz channels only. In the wide ones (80 MHz) the chip stops
  with frames in its queues; one phone near its router, the same traffic:
  144 stops in 70 minutes at 80 MHz, none in 55 minutes at 20 MHz. The top
  speed is lower than a wide channel's would be. To try the wide channels
  again: `A13_WIFI_HT_OFF=1` in `/etc/default/a13-wifi`, then a restart.
- When Wi-Fi stops sending all the same, the driver's watchdog restarts
  the Wi-Fi chip, at most three times in ten minutes. After a refused
  fourth restart the watchdog stayed off, for hours at times, and Wi-Fi
  could stay stuck. Now the phone connects again instead, and the watchdog
  goes on (123 times in the test above); also after a restart that was
  lost because the phone went to sleep.
- The kernel's log now says which frames the chip holds when sending
  stops for 2 seconds.

Updates

- The kernel package asks for a restart only when one is needed: when it
  has written a new kernel, or when the installed one has not been started
  yet. Until now it asked after every install, also when the phone already
  ran that kernel.
- A kernel update installed in the first two minutes after a start is no
  longer undone: the check that confirms the running kernel took the new
  one, not started yet, for one that had failed, and wrote the old one
  back.

For developers

- `tools/pc-phone-logs.sh` goes on after a fetch of the phone's logs that
  was cut short; until now every later fetch failed.

## 1.0.1 — the loudspeaker at its full level, a smoother unlock

Fixes to the sound and the lock screen. Two release candidates
(`1.0.1~rc1`, `1.0.1~rc2`) were tested on the maintainer's phone and never
published; their changes are in this list.

Sound

- The loudspeaker plays at its full level again. A new install left a
  hidden volume under everything the loudspeaker plays (music, videos,
  notifications, the ringtone) at 6 %, about 24 dB quieter, with no
  slider to raise it; it is now kept at 100 %
  (`a13-speaker-route.lua` in WirePlumber). The earpiece and the
  headphones keep their own volume.
- The ringtone goes through the loudspeaker's own chain, without the
  extra boost it got while the loudspeaker was too quiet: loud, 3.5 dB
  over music at full volume, and clean.
- The ringtone is heard again after the loudspeaker's output was set up
  anew (at a new login, after a change of the sound card's profile):
  until then it stayed silent while music and notifications played. The
  loudspeaker's full level is set before the sound card comes up, so it
  no longer depends on timing.

Lock screen and face unlock

- The unlock runs smoothly: the face unlock's light no longer shares its
  frames with the lock screen's motion. It comes only once the curtain
  and the PIN pad are at rest, and goes only after the unlock has
  finished.
- A new light for face unlock in the dark: in place of the glow along
  the screen's edges, the PIN pad's page turns soft white with dark
  text, and the page and the backlight grow brighter together until the
  camera sees a face, then stay there. When it is over the light fades
  out slowly and evenly (650 ms), with no sudden drop at the end.
- The lock screen's swipe works again after the power key was pressed
  right after the PIN (while the unlock was still under way): the unlock
  now completes first and the phone locks anew.
- The lock screen's swipe also works after an unlock whose last step was
  cut short: the lock screen mends itself at the first touch.
- Face unlock: the light test (a band of light along the screen's edge,
  off since before 1.0.0) is gone, with its `LIGHT=` setting in
  `/etc/a13-face.conf` (an old line is ignored); a small turn of the
  head remains the liveness check. `a13-faced` tells the lock screen once
  per attempt when the camera has found a face.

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
