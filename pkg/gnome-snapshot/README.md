# pkg/gnome-snapshot: «Камера» (GNOME Snapshot) for the phone

Ubuntu's gnome-snapshot 50.0-0ubuntu1 with our patches (own code, DEP-3
headers), built like the other app rebuilds (../a13-deb.sh):

    pkg/gnome-snapshot/build-gnome-snapshot.sh              # arm64, the phone
    ARCH=amd64 pkg/gnome-snapshot/build-gnome-snapshot.sh   # amd64, the twin

Result: out/apps/debs-<arch>/gnome-snapshot/gnome-snapshot_50.0-0ubuntu1+a13.N_<arch>.deb
(the arm64 one also into out/local-debs, kept by the gnome-snapshot stanza of
image/overlay/etc/apt/preferences.d/a13-local.pref). Snapshot is Rust: the
crates come vendored in Ubuntu's source (debian/missing-sources, Ubuntu's
use-vendored-crates.patch), so after the build dependencies (cargo, rustc,
GTK 4, libadwaita, GStreamer, glycin) nothing is fetched. Under qemu-user
(arm64) the release build with LTO takes long: see build-time.txt.

## The patches (in this order, d/p/a13/)
- `snapshot-a13-names.patch`: IMG_20261207_184719.jpg and
  VID_20261207_184719.mp4 (.webm without an H.264 encoder), as a phone camera
  names them; _1, _2 for a second file in the same second.
- `snapshot-a13-trash.patch`: the gallery's «Удалить» moves the file to the
  Trash (g_file_trash) and the toast «Снимок в корзине» offers
  «Отменить» (7 s), which moves it back from trash:// and into the gallery.
- `snapshot-a13-shotwell.patch`: the camera's thumbnail opens the newest
  picture in Shotwell's library (`shotwell --a13-show FILE`, only when the
  installed Shotwell's desktop file says X-A13-Show=true: ours from +a13.3,
  pkg/shotwell). A video, or no such Shotwell, opens Snapshot's own viewer
  (it plays videos, swipes to older shots, deletes to the Trash); so does
  the thumbnail while a video records (Shotwell would cover the recording).
- `snapshot-a13-modes.patch`: «Фото» «Видео» as words above the shutter on a
  dark capsule; QR as an icon button at the row's end. The words hide while a
  video records.
- `snapshot-a13-no-ru-mo.patch`: ru out of po/LINGUAS. The phone's Russian is
  ours, image/locale/ru/snapshot.po (build-rootfs.sh compiles it into
  /usr/share/locale/ru/LC_MESSAGES/snapshot.mo); the package would otherwise
  overwrite it with upstream's on every install. New strings of the patches are
  translated there.
- `snapshot-a13-still.patch` (+a13.2): photos at the sensor's full size. When
  libcamera (+a13.4) offers its still socket
  ($XDG_RUNTIME_DIR/a13-camera/still.sock) and /usr/local/bin/a13-still is
  there, the shutter asks the soft ISP for the raw frame it is processing
  (after a running autofocus scan) and runs `a13-still RAW FILE` (tools/
  a13-still.c: 4080x3072 on the rear camera). The shutter is free again once
  the raw frame is there; the thumbnail follows with the JPEG. Without the
  socket, or on any error: the old capture, one frame of the viewfinder.
  Video: openh264 at 10 Mbit/s (was 2), 4 threads with a slice each,
  complexity low, a key frame every second.
  A tap on the picture focuses there: "focus X Y" on the same socket
  (X, Y in 0..1 of the upright, unmirrored picture); a square marks the
  point, white while the lens moves, yellow when sharp, red when there is
  nothing to focus on.
  +a13.3: nothing in the window waits on the camera. A spinner on the
  gallery button while a photo is being made (a tap then opens that photo
  once it is in); a13-still runs at nice 10; a focus request may take 10 s
  (libcamera answers by 8 s); one Shotwell start per tap (further taps wait
  until Shotwell has the focus, 20 s at most); a close request hides the
  window at once, lets a photo still waiting for its raw frame get it
  (hidden, 8 s at most), then stops the camera and closes.

Sizes on the phone come from image/overlay/usr/share/a13/gtk-4.0/touch.css
(the user sheet wins over the app's CSS): the words 40 points tall and 88
wide, the QR button 44, the shutter 88.

## Change and rebuild
Work in a copy of the unpacked source with its Ubuntu patches applied (a git
tree), one commit per patch, and export each with `git diff A..B` under its
DEP-3 header. On a new Ubuntu version: UBUNTU_VER and SUMS in
build-gnome-snapshot.sh, refresh the patches.
