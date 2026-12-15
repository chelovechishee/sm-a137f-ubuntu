# pkg/vte2.91: the terminal under a finger

Ubuntu's vte2.91 0.84.0-2 with one patch of ours (DEP-3 header), built like the other
rebuilds (../a13-deb.sh, profiles nocheck,nodoc,noudeb):

    pkg/vte2.91/build-vte2.91.sh              # arm64, the phone
    ARCH=amd64 pkg/vte2.91/build-vte2.91.sh   # amd64, the twin

Result: out/apps/debs-<arch>/vte2.91/*_0.84.0-2+a13.N_<arch>.deb. Onto the phone:
libvte-2.91-gtk4-0 (the patch: Ptyxis, «Терминал»), libvte-2.91-common and
libvte-2.91-0 (both libraries depend on the common files at = version; the GTK 3 one,
gnome-terminal's, is unchanged but rebuilt). The arm64 three also go into out/local-debs,
kept by the vte2.91 stanza of image/overlay/etc/apt/preferences.d/a13-local.pref.

## Why
VteTerminal (GTK 4) took a touch as the left mouse button: the press claimed the touch
sequence at once (a selection about to start), and in GTK 4 a claim by a child cancels
the gestures of its parents, so the GtkScrolledWindow around the terminal (Ptyxis) never
saw the drag: no scrolling by finger, the on-screen keyboard popping up after every
drag, and in a program with mouse tracking a button press instead of the wheel.

## The patch (d/p/a13/vte-a13-touch.patch; src/widget.cc, widget.hh, vte.cc, vteinternal.hh)
The click gesture leaves touch sequences alone; a touch-only GtkGestureDrag, in the group
of VTE's long press, takes them:
- inside a GtkScrolledWindow the scrollback is the scrolled window's: its own touch drag
  (capture phase, kinetic) claims the sequence once the finger moves past the drag
  threshold, so the content follows the finger 1:1 and a flick glides and bounces at the
  ends as everywhere in GTK;
- when the program takes the wheel (mouse tracking: one wheel step per 3 rows of the
  finger; the alternate screen with alternate scroll mode, as less or man: one cursor key
  per row) or there is no scrolled window (fallback scrolling), the drag is VTE's from
  the start, row for row, then a fling with the scrolled window's deceleration
  (exponential, friction 4/s) on a tick callback; a key, a new touch or a change of
  screen stop it;
- a tap is a left click where the finger went down (focus, the on-screen keyboard, a
  click for the program), as before; a touch that stops a fling is not a tap;
- a long press selects the word under the finger, the finger extends the selection
  (autoscroll at the edges), lifting it copies to PRIMARY and shows the context menu
  (Copy, Paste, ...) pointing at the finger. VTE has no selection handles.

## Change and rebuild
Work in a copy of the unpacked source with Ubuntu's patches applied (a git tree, commit,
`git diff` under the DEP-3 header). Tested on the PC in a headless
GNOME Shell with a virtual touchscreen, a harness like Ptyxis's widget tree).
