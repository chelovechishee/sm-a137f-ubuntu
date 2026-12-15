# pkg/shotwell: Shotwell for the phone's portrait screen

Ubuntu's shotwell 0.32.13-2ubuntu1.1 with our patches `shotwell-a13-narrow.patch` and
`shotwell-a13-show.patch` (own code, DEP-3 headers). Built like the other app rebuilds (../a13-deb.sh):

    pkg/shotwell/build-shotwell.sh              # arm64, the phone
    ARCH=amd64 pkg/shotwell/build-shotwell.sh   # amd64, the twin

Result: out/apps/debs-<arch>/shotwell/: `shotwell` and `shotwell-common`
(arch all; shotwell depends on shotwell-common of the same version, so both are
built with BUILD=-b and both go onto the phone). The arm64 pair also goes to
out/local-debs, kept by etc/apt/preferences.d/a13-shotwell.pref (below).

## Why
The library window's minimum width was 717 points (794 with the CSD shadow)
on a 540-point screen, so mutter could neither maximize nor fit it. Measured
with a GTK module that prints the widget tree's width requests (twin, 140 % text):
- GtkMenuBar (7 menus) 742: the widest single thing;
- the page stack's set_size_request(560) (LibraryWindow.PAGE_MIN_WIDTH =
  the largest thumbnail 512 + 2 x 24 gutters);
- the sidebar pane 156 (tree 120, progress bar 152) beside it: 560 + 156 + 1
  handle = 717 for the paned.
No setting changes any of these (display-sidebar, display-toolbar, DPI scale).

## What the patch does (only when the monitor's shorter side < 600 logical px)
See the patch header. In short: header bar with back / sidebar / menu buttons
instead of the menu bar; no page minimum; sidebar as a drawer (hidden at start);
thumbnails fit the width (3 columns portrait); tap opens, long press selects
(back from a photo: the cursor marks it, no selection);
toolbars icon-only with overflow; swipe between photos; Alt+Left (the system
back) steps back; dialogs wrap/stack/scroll; a finger drag moves the grid 1:1
(+a13.2: touch/pointer window coordinates refreshed before GTK handles the
event, see below). SHOTWELL_A13_NARROW=0/1 forces it.

## +a13.2: the grid ran ahead of the finger
GDK 3 on Wayland gives a touch event its window coordinates when it queues the
event (gdkwindow.c proxy_*_event via _gdk_wayland_display_deliver_event), not
when GTK handles it. When handling is slow, touch updates pile up; the scrolled
thumbnails' window moves between queueing and handling, so GtkScrolledWindow's
drag sees the finger further on and the grid runs ahead (feeding on itself).
Ubuntu's stock build has it too. AppWindow.a13_install_event_fix() sets a GDK
event handler that recomputes x/y of touch, button and motion events on child
windows from x_root/y_root and the window's place now, then calls
gtk_main_do_event. Measured on the twin: batch4/L4/REPORT.md.
No new strings.

## +a13.3: open the library on a given photo (`--a13-show FILE`)
For the camera (pkg/gnome-snapshot): its thumbnail opens the newest shot in
the library, where it can be deleted, edited, shared, and swiped to the others.
`shotwell FILE` would start the direct viewer (no library, no delete).
- A hidden option `--a13-show FILE`. A first instance opens the library and
  then that photo's page; a running one gets it forwarded (as "a13-show:URI"
  through the command line Shotwell already sends to its primary instance, the
  path used for camera mounts) and switches to the photo.
- A photo not yet in the library (just taken; the folder watch imports it
  within a few seconds when "watch the library folder" is on) is waited for up
  to 30 s on LibraryPhoto's items-added; the library page shows meanwhile.
- The desktop file says `X-A13-Show=true`, so Snapshot uses the option only
  with this Shotwell (Ubuntu's would take the option for a camera mount).
No new strings.

## +a13.4: the photo just taken at once
+a13.3 waited for the folder watch (3-9 s on the twin from a cold start: the
monitor starts 1 s late, scans the folder, then flushes its queue every 3 s).
- LibraryMonitor.a13_import_now(FILE) imports that one file at once through
  the auto-import's own queue and BatchImport (same metadata, thumbnails,
  event roll). The watch's later notice of the file finds it pending or in the
  library: the flush now also skips files already in the library (a second
  import would see a duplicate and tombstone the file). Only files under the
  library folder; while another import runs (a first start's whole folder) the
  file's own batch goes next.
- Cold start: the window is shown only once the photo's page is up (or after
  3 s, then on the Photos page, still waiting up to 30 s), so it comes up on
  the photo, not the library first. A running Shotwell stays on its page until
  the photo is in, then switches.
- No welcome dialog with --a13-show (on a fresh profile it stood over the
  photo, and its import switched to «Последнее импортированное»); the setting
  stays for the next plain start.
Twin (instance 3, amd64, llvmpipe), Snapshot's thumbnail tap to the photo's
page: cold 0.63-0.74 s (fresh profile 0.63 s, photo already in 0.45 s), warm
0.40 s; no duplicates or new tombstones in photo.db.

## +a13.5: the photo grid scrolls smoothly (shotwell-a13-smooth.patch)
The grid scrolled at 10-20 fps on the phone. Cause: every scroll step called
CheckerboardLayout.need_exposure() -> queue_draw() of the whole layout, so
GtkViewport's pixel cache (which moves the drawn part and draws only the
incoming strip) was thrown away each frame and every visible thumbnail was
repainted, each one converted from its pixbuf (gdk_cairo_set_source_pixbuf)
and scaled 2x with a bilinear filter (pixman: 75% of all instructions).
- A scroll step only updates the exposed items (no redraw); draw() paints the
  items inside the clip (the strips the cache asks for), not the visible page.
  Items one page above and below are exposed too, so thumbnails load ahead
  and the cache's margins are filled; a new thumbnail redraws only its item.
- The viewport's child (the stack) gets the content-view class: an opaque
  background, so GTK keeps an opaque cache (copy instead of clear + blend).
- CheckerboardItem keeps the thumbnail as an RGB24 cairo surface of screen
  pixels, made once per image/scale; on scale 2 it is made from the 360 px
  thumbnail (Thumbnail.unscaled_pixbuf), so the grid is also sharper.
PC measurement (headless weston 540x1204 at scale 2, 3000 generated photos,
1 core, 1500 px/s), main-thread CPU per frame p50: 11.5 ms -> 1.2 ms;
callgrind, main thread, 25 px steps: 246 M -> 9 M instructions per frame.
No new strings.

## apt pin (image/overlay/etc/apt/preferences.d/a13-shotwell.pref)
The version pin must be a regex: apt 3.2 silently ignores the glob form
`Pin: version *+a13.*` (checked 2026-12-01 and on the twin 2026-12-02:
with the glob, `apt-cache policy shotwell` shows the installed +a13.1 at
100, only dpkg's status, so the first Ubuntu update above it would replace
ours; with the regex it shows 1001).

    # shotwell + shotwell-common (same version), pkg/shotwell (+a13.N):
    #  - the library window fits the portrait screen: header bar instead of
    #    the menu bar, sidebar as a drawer, thumbnails fit the width, tap
    #    opens, long press selects, swipe between photos, dialogs fit.
    #  - (+a13.3) --a13-show FILE: the camera's thumbnail opens that photo
    #    (+a13.4: a photo just taken is imported at once).
    #  - (+a13.5) the photo grid scrolls smoothly.
    Package: shotwell shotwell-common
    Pin: version /\+a13\./
    Pin-Priority: 1001

Check: `apt-cache policy shotwell` shows `1001` on the +a13.N line and
that version as the candidate.

Rebuild on a new Ubuntu version: UBUNTU_VER and SUMS in build-shotwell.sh.
