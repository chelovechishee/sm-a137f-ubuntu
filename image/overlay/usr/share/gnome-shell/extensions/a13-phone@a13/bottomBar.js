// SPDX-License-Identifier: GPL-2.0-or-later
// The bottom bar's sides and its strip's colour (the user's design,
// 2026-11-27).
// - Three zones side by side along the bottom strip (gestures.js,
//   barZones): the camera on the left, the home handle in the middle (its
//   zone 1.3 times the handle's width), the keyboard on the right; the
//   sides take the rest of the width. Each side has a mark drawn like the
//   handle (its colour, a thin stroke, no image): a circle, a lens, for
//   the camera; a bracket open at the top, the letter ш without its
//   middle stroke, for the keyboard. The marks keep the same distance
//   from the handle in landscape as in portrait, so the three read as one
//   bar.
// - The keyboard: a tap shows the on-screen keyboard, or hides it when it
//   is up (KeyboardRoom.toggle in keyboard.js: for any app, also one that
//   never asks for it, and the app's window still ends exactly at the
//   keyboard's top). A pull up does the same once past PULL_MM: the mark
//   follows the finger with a rubber band's give, stretching up and
//   thinning, and springs back into the bar when let go. While an Android
//   app has the focus (android.js: it draws its own keyboard) the mark is
//   dimmed as the camera's and a tap does nothing.
// - The camera: a tap opens GNOME's «Камера» (Snapshot; libcamera's own
//   build, both cameras), or brings it to the front. Should the app be
//   missing, the mark is dimmed and a tap shows «Камера пока не работает»
//   in GNOME's OSD (no window, no focus change).
// - A touch on either answers at once: the mark grows and brightens
//   (80 ms), as the handle does.
// - The strip stays a strip (GTK apps know no insets: their bottom
//   controls, Chatty's send button, the Calls keypad, would go under the
//   bar), but it takes the colour of what is just above it, so it reads as
//   the app going on: the app's bottom row, the keyboard's colour while the
//   keyboard is up; nothing at all (the wallpaper) on the overview, the
//   home screen and with no window above. The marks are light on a dark
//   strip and dark on a light one.
// - The colour is read back from the screen rarely: one row, 1 point tall,
//   the width of the screen (Shell.Screenshot.screenshot_area), after a
//   change (another window, a resize, the keyboard, the overview gone, a
//   turn) and once more when the window above has drawn since and then
//   been still for a moment (at most every SAMPLE_EVERY_S). Never per
//   frame, and no timer at all while nothing draws, the screen is off or
//   the session locked. With the debug flag
//   ($XDG_RUNTIME_DIR/a13-phone-debug) each read is timed in the journal
//   ("a13-phone: debug: bar: ...").
// - The strip is the bar's own in every state (the user's test,
//   2026-11-28: in the app grid the dash lay on the bar): windows keep off
//   it by its strut; GNOME's overview (window picker, app grid, the dash,
//   search, the page dots, the workspaces' slide) by a bottom padding of
//   the overview as tall as the strip (GNOME places the dash at the
//   overview's bottom, not the work area's), so the dash's tiles end at
//   the strip's top and its pill GNOME's 12 points above it; an open
//   folder's dialog and its shade by a bottom margin as tall. In the
//   overview the strip stays clear (the wallpaper); the keyboard still
//   sits on the bar.
import Clutter from 'gi://Clutter';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {BAR_HEIGHT, MARK_MM, MARK_WIDTH, barZones} from './gestures.js';
import {androidInFront} from './android.js';
import {debug, debugging} from './keyboard.js';
import {mm, Spring, OPEN, animationsOn, rubber} from './unfold.js';
import * as Frames from './frames.js';
import {TABLET, HW} from './device.js';
import {_} from './i18n.js';

// the camera app's desktop id (null, or not installed: the button is
// dimmed and says so); the tablet's own camera app there (device.js)
const CAMERA_APP = HW.cameraApp;
const CAMERA_TEXT = _('The camera does not work yet');
// (0.6: 2.9:1 on the black strip; 0.4 was 1.8:1)
const DIMMED = 0.6;
// the marks (points): the circle, the bracket; the stroke (2.5) is in the
// CSS; sized for the 36-point strip (new13; were 14x14 and 18x11)
const CAMERA_MARK = [18, 18];
const KEYS_MARK = [24, 14];
const PRESS_MS = 80;
const RELEASE_MS = 200;
const PRESS_SCALE = 1.25;
// the pull: it starts after PULL_START_MM up, counts once past PULL_MM;
// the mark rises with the finger (a third of its way, a rubber band past
// PULL_MM), up to half again as tall and a little thinner
const PULL_START_MM = 1;
const PULL_MM = 4;
const RISE_SHARE = 1 / 3;
const STRETCH = [0.12, 0.5];
// the colour's reads: after a change (and once more a little later, as
// apps draw their new size late), and when the window above has drawn
// since the last read and been still STILL_MS, at most every
// SAMPLE_EVERY_S
const SAMPLE_SOON_MS = 90;
const SAMPLE_LATER_MS = 700;
const SAMPLE_EVERY_S = 4;
const STILL_MS = 400;
// a light strip (CIE L* above this) gets dark marks
const LIGHT_L = 62;

// GNOME's keyboard actor, unless it was destroyed (at the Shell's exit it is
// destroyed before our handlers go: reading it then logs "already disposed")
const keyboardsSeen = new WeakSet();
const keyboardsGone = new WeakSet();
function liveKeyboard() {
    const keyboard = Main.keyboard._keyboard;
    if (!keyboard || keyboardsGone.has(keyboard))
        return null;
    if (!keyboardsSeen.has(keyboard)) {
        keyboardsSeen.add(keyboard);
        keyboard.connect('destroy', () => keyboardsGone.add(keyboard));
    }
    return keyboard;
}

function keyboardVisible() {
    return !!liveKeyboard() && Main.keyboard.visible;
}

function inSession() {
    return !Main.sessionMode.isLocked && !Main.sessionMode.isGreeter &&
        Main.sessionMode.hasOverview;
}

// the screen is dark (the shield is up while it blanks, also before the
// lock)
function screenOff() {
    return !!Main.screenShield?.active;
}

// the camera: the app once there is one, else the notice
function launchCamera() {
    const app = CAMERA_APP && Shell.AppSystem.get_default().lookup_app(CAMERA_APP);
    if (app) {
        app.activate();
        return 'launched';
    }
    Main.osdWindowManager.showOne(Main.layoutManager.primaryIndex,
        new Gio.ThemedIcon({name: 'camera-disabled-symbolic'}), CAMERA_TEXT, null);
    return 'notice';
}

// «Камера» opens in photo mode with no timer, as a stock phone's camera
// does. Snapshot keeps the last mode and timer (org.gnome.Snapshot) and
// shows neither but by a red shutter: left in video it recorded where a
// photo was meant, and a forgotten 10 s timer looks like a shutter that
// does not work. Its window follows these keys live, so this may come just
// after it has started.
function cameraAsNew() {
    const schema = Gio.SettingsSchemaSource.get_default()?.lookup('org.gnome.Snapshot', true);
    if (!schema)
        return;
    const settings = new Gio.Settings({settings_schema: schema});
    if (settings.get_string('capture-mode') !== 'picture')
        settings.set_string('capture-mode', 'picture');
    if (settings.get_int('countdown') !== 0)
        settings.set_int('countdown', 0);
}

// CIE L* (0..100) of an sRGB colour (0..255 channels)
function lightness([r, g, b]) {
    const lin = c => {
        c /= 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const y = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    return y > 0.008856 ? 116 * Math.cbrt(y) - 16 : 903.3 * y;
}

// the most common colour of a row of pixels (text and icons in it do not
// count: they are a minority of its pixels): channels and its share
function rowColour(pixbuf) {
    const data = pixbuf.get_pixels();
    const n = pixbuf.get_n_channels();
    const width = pixbuf.get_width();
    const buckets = new Map();
    for (let i = 0; i < width; i++) {
        const o = i * n;
        const [r, g, b] = [data[o], data[o + 1], data[o + 2]];
        const key = (r >> 4) << 8 | (g >> 4) << 4 | b >> 4;
        const bucket = buckets.get(key) ?? [0, 0, 0, 0];
        bucket[0] += r;
        bucket[1] += g;
        bucket[2] += b;
        bucket[3]++;
        buckets.set(key, bucket);
    }
    let best = null;
    for (const bucket of buckets.values()) {
        if (!best || bucket[3] > best[3])
            best = bucket;
    }
    if (!best)
        return null;
    return {rgb: best.slice(0, 3).map(c => Math.round(c / best[3])), share: best[3] / width};
}

export class BottomBar {
    constructor(gestures, keyboardRoom) {
        this._gestures = gestures;
        this._room = keyboardRoom;
        this._strip = gestures.safeArea;
        this._rgb = null;         // the strip's colour now, null: none
        this._dark = false;       // dark marks
        this._screenshot = new Shell.Screenshot();
        this._sampleIds = [];
        this._sampling = false;
        this._above = null;       // the window whose bottom is the strip's top
        this._drawnAt = 0;        // when it last drew, and was read
        this._readAt = 0;
        this._checkId = 0;        // the read after it drew
        this._folders = new Set();  // the folders' dialogs kept off the strip

        this._camera = this._button('a13BarCamera', 'a13-bar-camera', CAMERA_MARK);
        this._camera.mark.opacity = CAMERA_APP && Shell.AppSystem.get_default().lookup_app(CAMERA_APP)
            ? 255 : Math.round(255 * DIMMED);
        const cameraTap = new Clutter.ClickGesture();
        cameraTap.connect('recognize', () => {
            const what = launchCamera();
            debug(`bar: camera: ${what}`);
        });
        this._pressOn(cameraTap, this._camera);
        this._camera.add_action(cameraTap);
        // each start of the camera app, from this button, the grid or
        // anywhere: photo mode, no timer
        const cameraApp = Shell.AppSystem.get_default().lookup_app(CAMERA_APP);
        this._cameraRunning = !!cameraApp && cameraApp.state !== Shell.AppState.STOPPED;
        Shell.AppSystem.get_default().connectObject('app-state-changed', (_system, app) => {
            if (app.get_id() === CAMERA_APP && app.state !== Shell.AppState.STOPPED &&
                !this._cameraRunning) {
                debug('bar: camera started: photo mode, no timer');
                cameraAsNew();
            }
            if (app.get_id() === CAMERA_APP)
                this._cameraRunning = app.state !== Shell.AppState.STOPPED;
        }, this);

        this._keys = this._button('a13BarKeys', 'a13-bar-keys', KEYS_MARK);
        const keysTap = new Clutter.ClickGesture();
        keysTap.connect('recognize', () => {
            Frames.pulse('keyboard button tap');
            this._toggle('tap');
        });
        this._pressOn(keysTap, this._keys);
        this._keys.add_action(keysTap);
        // (at the Shell's exit the stage destroys them before the display's
        // last work-area change: no placing after that)
        for (const actor of [this._camera, this._keys])
            actor.connect('destroy', () => (this._chromeGone = true));
        this._pullSpring = new Spring(p => this._showPull(p));
        this._pullGesture(this._keys);

        Main.layoutManager.connectObject('monitors-changed', () => {
            this._place();
            this._reserve();
            this._queueSample();
        }, this);
        Main.sessionMode.connectObject('updated', () => this._sync(), this);
        Main.screenShield?.connectObject('active-changed', () => this._sync(), this);
        Main.overview.connectObject(
            'showing', () => {
                this._syncKeys();
                this._syncStrip();
            },
            'hidden', () => {
                this._syncKeys();
                this._queueSample();
            }, this);
        Main.keyboard.connectObject('visibility-changed', () => {
            this._syncKeys();
            this._syncStrip();
            if (!keyboardVisible())
                this._queueSample();
        }, this);
        global.display.connectObject(
            // the handle's middle follows the work area (gestures.js barZones)
            'workareas-changed', () => this._place(),
            'notify::focus-window', () => {
                this._syncKeys();
                this._queueSample();
            },
            'restacked', () => this._queueSample(), this);
        global.window_manager.connectObject('switch-workspace', () => this._queueSample(), this);
        if ('color-scheme' in St.Settings.get())
            St.Settings.get().connectObject('notify::color-scheme', () => this._queueSample(), this);
        St.ThemeContext.get_for_stage(global.stage).connectObject('notify::scale-factor',
            () => this._reserve(), this);
        Main.layoutManager.overviewGroup.connectObject('child-added',
            (_group, actor) => this._keepFolderOff(actor), this);
        for (const actor of Main.layoutManager.overviewGroup.get_children())
            this._keepFolderOff(actor);
        gestures.stripLook = () => this._syncStrip();
        this._place();
        this._reserve();
        this._sync();
    }

    destroy() {
        this._uncheck();
        this._unqueue();
        Main.layoutManager.overviewGroup.disconnectObject(this);
        Shell.AppSystem.get_default().disconnectObject(this);
        St.ThemeContext.get_for_stage(global.stage).disconnectObject(this);
        Main.overview._overview?.set_style(null);
        for (const dialog of this._folders)
            dialog.margin_bottom = 0;
        this._folders.clear();
        Main.layoutManager.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        Main.screenShield?.disconnectObject(this);
        Main.overview.disconnectObject(this);
        Main.keyboard.disconnectObject(this);
        global.display.disconnectObject(this);
        global.window_manager.disconnectObject(this);
        St.Settings.get().disconnectObject(this);
        this._watch(null);
        this._pullSpring.stop();
        for (const button of [this._camera, this._keys]) {
            Main.layoutManager.removeChrome(button);
            button.destroy();
        }
        this._setDark(false);
        this._strip.set_style(null);
        this._gestures.stripLook = null;
        this._gestures = null;
        this._room = null;
    }

    _button(name, markClass, [width, height]) {
        const button = new St.Widget({name, reactive: true});
        const mark = new St.Widget({
            style_class: `a13-bar-mark ${markClass}`,
            width,
            height,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        button.add_child(mark);
        button.mark = mark;
        Main.layoutManager.addTopChrome(button, {
            affectsStruts: false,
            trackFullscreen: true,
        });
        return button;
    }

    // the overview ends at the strip's top (CSS pixels: points over the
    // theme's scale)
    _reserve() {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        Main.overview._overview?.set_style(`padding-bottom: ${BAR_HEIGHT / scale}px;`);
    }

    // an app folder's dialog (and its shade) ends at the strip's top too
    _keepFolderOff(actor) {
        if (!(actor instanceof AppDisplay.AppFolderDialog) || this._folders.has(actor))
            return;
        this._folders.add(actor);
        actor.margin_bottom = BAR_HEIGHT;
        actor.connectObject('destroy', () => this._folders.delete(actor), this);
    }

    // the sides of the bar, their marks as far from the handle in any turn
    _place() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor || this._chromeGone)
            return;
        const [left, centre, right] = barZones(monitor);
        const middle = (centre[0] + centre[1]) / 2;
        const short = Math.min(monitor.width, monitor.height);
        const half = (centre[1] - centre[0]) / 2;
        const offset = half + (short / 2 - half) / 2;
        const y = monitor.y + monitor.height - BAR_HEIGHT;
        // (the tablet: each mark MARK_MM in from its side edge, its button
        // from the edge to past it: gestures.js barZones)
        for (const [button, [from, to], x] of [
            [this._camera, left, TABLET ? left[0] + mm(MARK_MM) : middle - offset],
            [this._keys, right, TABLET ? right[1] - mm(MARK_MM) : middle + offset],
        ]) {
            button.set_position(from, y);
            button.set_size(to - from, BAR_HEIGHT);
            const mark = button.mark;
            mark.set_position(Math.round(x - from - mark.width / 2),
                Math.floor((BAR_HEIGHT - mark.height) / 2));
        }
    }

    _sync() {
        const on = inSession();
        this._camera.visible = on;
        this._keys.visible = on;
        this._syncKeys();
        this._syncStrip();
        if (!on || screenOff())
            this._uncheck();
        this._queueSample();
    }

    // the keyboard's mark: lit while the keyboard is up, dimmed for an
    // Android app's window
    _syncKeys() {
        if (this._chromeGone)
            return;
        const up = keyboardVisible();
        if (up)
            this._keys.mark.add_style_class_name('a13-bar-on');
        else
            this._keys.mark.remove_style_class_name('a13-bar-on');
        this._keys.mark.opacity = !up && androidInFront() ? Math.round(255 * DIMMED) : 255;
    }

    _toggle(how) {
        const what = this._room ? this._room.toggle() : 'no keyboard room';
        debug(`bar: keyboard ${how}: ${what}`);
    }

    // the touch answers at once: the mark grows and brightens
    _pressOn(gesture, button) {
        gesture.connect('notify::state', () => {
            const state = gesture.state;
            this._press(button, state === Clutter.GestureState.POSSIBLE ||
                state === Clutter.GestureState.RECOGNIZING);
        });
    }

    _press(button, on) {
        if (on === !!button.pressed || (button === this._keys && this._pulling))
            return;
        button.pressed = on;
        const mark = button.mark;
        const scale = on ? PRESS_SCALE : 1;
        mark.ease({
            scale_x: scale,
            scale_y: scale,
            duration: on ? PRESS_MS : RELEASE_MS,
            mode: on ? Clutter.AnimationMode.EASE_OUT_QUAD : Clutter.AnimationMode.EASE_OUT_BACK,
        });
        if (on)
            mark.add_style_pseudo_class('active');
        else
            mark.remove_style_pseudo_class('active');
    }

    // a pull up on the keyboard's button: the mark follows the finger
    _pullGesture(button) {
        const pan = new Clutter.PanGesture({
            name: 'a13-phone keyboard pull',
            pan_axis: Clutter.PanAxis.Y,
            max_n_points: 1,
        });
        pan.set_begin_threshold(mm(PULL_START_MM));
        pan.connect('should-handle-sequence', (gesture, event) => {
            if (gesture.get_n_points() > 0)
                return false;
            this._pullFrom = event.get_coords()[1];
            return true;
        });
        // up only: a pull down is nothing
        pan.connect('may-recognize', () => this._pullFrom - pan.get_centroid_abs().y > 0);
        pan.connect('recognize', () => {
            this._pulling = true;
            Frames.begin('keyboard button pull');
            button.mark.remove_all_transitions();
            this._pullUpdate(pan);
        });
        pan.connect('pan-update', () => this._pullUpdate(pan));
        pan.connect('end', () => this._pullEnd(pan, true));
        pan.connect('cancel', () => this._pullEnd(pan, false));
        button.add_action(pan);
        this._pan = pan;
    }

    _pullUpdate(pan) {
        const way = Math.max(0, this._pullFrom - pan.get_centroid_abs().y);
        const p = way / mm(PULL_MM);
        this._pullSpring.progress = p;
        const taken = p >= 1;
        if (taken !== !!this._taken) {
            this._taken = taken;
            const mark = this._keys.mark;
            if (taken)
                mark.add_style_pseudo_class('active');
            else
                mark.remove_style_pseudo_class('active');
        }
    }

    // p: the finger's way up in PULL_MM
    _showPull(p) {
        const mark = this._keys.mark;
        // (below 0 as it springs back: a little squashed, soft)
        const q = p < 0 ? p : rubber(p);
        const grow = Math.min(q, 1.3);
        const press = 1 + (PRESS_SCALE - 1) * Math.min(1, Math.abs(p) / 0.25);
        mark.translation_y = -Math.round(q * mm(PULL_MM) * RISE_SHARE);
        mark.scale_x = press * (1 - STRETCH[0] * grow);
        mark.scale_y = press * (1 + STRETCH[1] * grow);
    }

    _pullEnd(pan, released) {
        if (!this._pulling)
            return;
        this._pulling = false;
        Frames.end('keyboard button pull');
        const taken = released && this._taken;
        this._taken = false;
        this._keys.pressed = false;
        this._keys.mark.remove_style_pseudo_class('active');
        if (taken)
            this._toggle('pull');
        // back into the bar on a soft spring (from the finger's speed)
        const speed = -pan.get_velocity().get_y() * 1000 / mm(PULL_MM);
        const done = () => this._keys.mark.set({translation_y: 0, scale_x: 1, scale_y: 1});
        if (!animationsOn()) {
            this._pullSpring.progress = 0;
            done();
            return;
        }
        this._pullSpring.settle(0, OPEN, done, speed);
    }

    // the window whose bottom is the strip's top (the topmost such)
    _windowAbove() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return null;
        const top = monitor.y + monitor.height - BAR_HEIGHT;
        const index = Main.layoutManager.primaryIndex;
        const windows = global.display.sort_windows_by_stacking(
            global.workspace_manager.get_active_workspace().list_windows()).reverse();
        return windows.find(w => {
            if (w.minimized || !w.showing_on_its_workspace() || w.get_monitor() !== index ||
                !w.get_compositor_private() || w.is_fullscreen())
                return false;
            const type = w.get_window_type();
            if (type !== Meta.WindowType.NORMAL && type !== Meta.WindowType.DIALOG &&
                type !== Meta.WindowType.MODAL_DIALOG)
                return false;
            const r = w.get_frame_rect();
            return r.y + r.height >= top - 1 && r.x < monitor.x + monitor.width &&
                r.x + r.width > monitor.x;
        }) ?? null;
    }

    // what the strip shows: 'clear' (what is behind: the overview, the
    // wallpaper), 'keyboard' (its colour), 'window' (the colour read)
    _mode() {
        if (!inSession() || Main.overview.visible || Main.overview.animationInProgress)
            return 'clear';
        if (keyboardVisible())
            return 'keyboard';
        return this._windowAbove() ? 'window' : 'clear';
    }

    _syncStrip() {
        const mode = this._mode();
        if (mode === 'clear') {
            this._strip.opacity = 0;
            // the overview's background is dark; the wallpaper is read
            if (!inSession() || Main.overview.visible || Main.overview.animationInProgress)
                this._setDark(false);
            return;
        }
        if (mode === 'keyboard') {
            const keyboard = liveKeyboard();
            const c = keyboard?.get_stage() ? keyboard.get_theme_node().get_background_color() : null;
            if (c)
                this._paint([c.red, c.green, c.blue], false);
            return;
        }
        // 'window': the colour last read (until the next read)
        if (this._rgb)
            this._paint(this._rgb, false);
        else
            this._strip.opacity = 255;
    }

    _paint(rgb, remember = true) {
        if (remember)
            this._rgb = rgb;
        this._strip.set_style(`background-color: rgb(${rgb.join(',')});`);
        this._strip.opacity = 255;
        this._setDark(lightness(rgb) > LIGHT_L);
    }

    _setDark(dark) {
        if (dark === this._dark)
            return;
        this._dark = dark;
        for (const actor of [this._gestures?.bar, this._camera?.mark, this._keys?.mark]) {
            if (!actor)
                continue;
            if (dark)
                actor.add_style_class_name('a13-bar-dark');
            else
                actor.remove_style_class_name('a13-bar-dark');
        }
    }

    // a read soon after a change, and one more a little later
    _queueSample() {
        this._unqueue();
        this._syncStrip();
        for (const ms of [SAMPLE_SOON_MS, SAMPLE_LATER_MS]) {
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                this._sampleIds = this._sampleIds.filter(i => i !== id);
                this._sample('change');
                return GLib.SOURCE_REMOVE;
            });
            this._sampleIds.push(id);
        }
    }

    _unqueue() {
        for (const id of this._sampleIds)
            GLib.source_remove(id);
        this._sampleIds = [];
    }

    // the window above: when it last drew
    _watch(window) {
        if (window === this._above)
            return;
        this._above?.get_compositor_private()?.disconnectObject(this);
        this._above?.disconnectObject(this);
        this._above = window;
        this._drawnAt = GLib.get_monotonic_time();
        if (!window)
            return;
        window.get_compositor_private()?.connectObject('damaged', () => this._drawn(), this);
        window.connectObject(
            'size-changed', () => this._queueSample(),
            'unmanaged', () => this._watch(null), this);
    }

    // a read after the window above drew: only once it has been still
    // STILL_MS, at most every SAMPLE_EVERY_S; one timer while it draws,
    // none after the read (nor with the screen off or the session locked)
    _drawn() {
        this._drawnAt = GLib.get_monotonic_time();
        if (!this._checkId && this._readWanted())
            this._check();
    }

    _readWanted() {
        return inSession() && !screenOff() && !Main.overview.visible &&
            !keyboardVisible() && !!this._above;
    }

    _check() {
        const now = GLib.get_monotonic_time();
        const at = Math.max(this._drawnAt + STILL_MS * 1000, this._readAt + SAMPLE_EVERY_S * 1e6);
        const ms = Math.max(50, Math.ceil((at - now) / 1000));
        this._checkId = GLib.timeout_add(GLib.PRIORITY_LOW, ms, () => {
            this._checkId = 0;
            if (!this._readWanted() || this._drawnAt <= this._readAt)
                return GLib.SOURCE_REMOVE;
            const t = GLib.get_monotonic_time();
            if (t - this._drawnAt < STILL_MS * 1000 || t - this._readAt < SAMPLE_EVERY_S * 1e6)
                this._check();
            else if (!this._sampleIds.length && this._mode() === 'window')
                this._sample('timer');
            return GLib.SOURCE_REMOVE;
        });
    }

    _uncheck() {
        if (this._checkId)
            GLib.source_remove(this._checkId);
        this._checkId = 0;
    }

    // (the keyboard sliding down is over the row read)
    _busy() {
        return Main.overview.animationInProgress || !!Main.wm._workspaceAnimation?._switchData ||
            this._pulling || !!liveKeyboard()?.get_transition('translation-y');
    }

    // one row of the screen just above the strip
    _sample(why) {
        const mode = this._mode();
        const window = mode === 'window' ? this._windowAbove() : null;
        this._watch(window);
        if (mode === 'keyboard' || this._sampling)
            return;
        if (mode === 'clear' && (!inSession() || Main.overview.visible))
            return;
        // dark: read when it is lit again (_sync)
        if (screenOff())
            return;
        if (this._busy()) {
            this._queueSample();
            return;
        }
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        const y = monitor.y + monitor.height - BAR_HEIGHT - 2;
        const stream = Gio.MemoryOutputStream.new_resizable();
        const start = GLib.get_monotonic_time();
        this._sampling = true;
        this._readAt = start;
        let callMs = 0;
        try {
            this._screenshot.screenshot_area(monitor.x, y, monitor.width, 1, stream, (o, res) => {
                this._sampling = false;
                let found = null;
                try {
                    o.screenshot_area_finish(res);
                    stream.close(null);
                    const bytes = stream.steal_as_bytes();
                    const pixbuf = GdkPixbuf.Pixbuf.new_from_stream(
                        Gio.MemoryInputStream.new_from_bytes(bytes), null);
                    found = rowColour(pixbuf);
                } catch (e) {
                    console.warn(`a13-phone: bar: the strip's colour not read: ${e.message}`);
                }
                if (debugging()) {
                    const ms = ((GLib.get_monotonic_time() - start) / 1000).toFixed(1);
                    debug(`bar: read (${why}, ${mode}${window ? ` ${window.get_wm_class()}` : ''}) ` +
                        `in ${ms} ms (${callMs} ms in the call): ` +
                        `${found ? `rgb(${found.rgb.join(',')}) ${Math.round(found.share * 100)} %` : 'nothing'}`);
                }
                if (!found || !this._gestures)
                    return;
                // still what it was read for
                if (this._mode() !== mode)
                    return;
                if (mode === 'window')
                    this._paint(found.rgb);
                else
                    this._setDark(lightness(found.rgb) > LIGHT_L);
            });
            callMs = ((GLib.get_monotonic_time() - start) / 1000).toFixed(1);
        } catch (e) {
            this._sampling = false;
            console.warn(`a13-phone: bar: the strip's colour not read: ${e.message}`);
        }
    }
}
