// SPDX-License-Identifier: GPL-2.0-or-later
// The Galaxy A13's screen for GNOME Shell: a camera notch at the top in
// the middle, 172x65 pixels (Samsung's config_mainBuiltInDisplayCutout,
// 61.2x23.1 dp at 450 dpi), and rounded corners. The clock leaves the
// middle of the top bar for its left end (the date stays out: the clock
// ends before the notch), the bar is 1.5 times GNOME's size (its height,
// the time and the icons; stylesheet.css) and at least 1.5 times as tall
// as Android's status bar (78 pixels), the items at its right end keep
// clear of the notch (a step smaller when they would reach it), and the boxes at its ends keep clear of the corners
// (the panel lays its boxes out over its own padding and their margins:
// padding inside the boxes). The login screen gets the same top bar.
// A phone's screen is narrow (540 points at scale 2) and has no keyboard
// or mouse:
// - the date menu stacks the notifications over the calendar (side by
//   side they are about 960 points wide; a turned screen keeps them side
//   by side), in the middle of the screen, and it opens with less work
//   (its frame is drawn again only when its size changes, the day's
//   events are listed again only when they change or the day does);
// - the app folders fit the screen (GNOME makes them 550 points square,
//   in code), their grids hold as many apps as tiles of their real size
//   fit, on as few pages as the apps fill, with no page arrows; the
//   overview's app grid too, at every text size (appGrid.js);
// - the top bar leaves out the indicators of the accessibility menu and
//   the keyboard layout (the on-screen keyboard has its own language key;
//   both stay in Settings), and GNOME's workspace pill at its left end
//   (the clock starts there, LEFT_PX in); the unread notifications are up
//   to three dots after the time, one per app (GNOME: one dot);
// - the apps' names in the app grid, the folders and the search results
//   take two lines (GNOME cut them to one: 6-8 letters);
// - the windows of applications open maximized and stay so, one app per
//   screen (apps.js);
// - the menus and dialogs unfold out of what opened them, on a spring,
//   and the top bar's menus follow the finger and stay ready while closed,
//   so that an opening paints little (unfold.js);
// - a quick-settings toggle turns the screen (rotate.js), a slider there
//   sets the size of the text, in steps (textSize.js);
// - the on-screen keyboard's layouts, keys and height suit a thumb, and its
//   language key works in a terminal too, and it types into an app's
//   popover (an app's popup grab no longer takes its touches) (keyboard.js);
// - the admin tools go into the Utilities folder of the app grid (once:
//   the folders are the user's own settings afterwards);
// - one-finger swipes and a home handle (gestures.js); the bottom bar's
//   camera and keyboard buttons, its strip coloured like the app above
//   (bottomBar.js);
// - the windows in the overview close with their button, always shown,
//   or with a swipe up (previews.js);
// - notifications are swiped away, banners swiped up (notifications.js);
// - a swipe in from a side edge is "back" (back.js);
// - holding the home handle opens the assistant, an app of its own screen,
//   or goes to it (assistant.js); the phone's own apps can turn the screen
//   over D-Bus
//   (phoneBus.js);
// - the lock screen's curtain slides away, and follows the finger for a
//   user without a password (curtain.js); face unlock on the PIN pad, with
//   a13-faced (faceUnlock.js);
// - the power key works as on a phone (powerKey.js);
// - the screen goes off sooner while the phone lies still, and stays on
//   while someone looks at it (smartStay.js, stayLogic.js, stillness.js);
// - picking the phone up lights the screen, with a13-lift (lift.js);
// - the dark style from sunset to sunrise (darkStyle.js);
// - the screen's events (on, off, the app in front, the brightness) for
//   «Батарея»'s battery use by app (battery.js);
// - the time the date menu and the curtain take, in the journal
//   (timings.js); the mouse pointer hidden while only touch is there
//   (pointer.js); a frame meter for the animations' smoothness, off
//   unless $XDG_RUNTIME_DIR/a13-phone-frames exists (frames.js).
// Sizes are the panel's pixels: on the stage, they are scaled by the
// stage's units per pixel (1 with integer scales, where the stage is
// pixels; 1/scale with fractional ones).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import {Apps} from './apps.js';
import {AppGridFit, GridNames} from './appGrid.js';
import {Assistant} from './assistant.js';
import {Back} from './back.js';
import {BatteryWatch} from './battery.js';
import {BottomBar} from './bottomBar.js';
import {Curtain} from './curtain.js';
import {DarkStyle} from './darkStyle.js';
import {FaceUnlock} from './faceUnlock.js';
import {Gestures} from './gestures.js';
import {Notifications} from './notifications.js';
import {PhoneBus} from './phoneBus.js';
import {PhoneKeyboard, KeyboardRoom, PopupGrabs} from './keyboard.js';
import {TouchPointer} from './pointer.js';
import {TouchGrabs} from './touchGrabs.js';
import {LockNotes} from './lockNotes.js';
import {PowerKey} from './powerKey.js';
import {Previews} from './previews.js';
import {Rotate} from './rotate.js';
import {Landscape} from './landscape.js';
import {TextSize} from './textSize.js';
import {QsPhone} from './qsPhone.js';
import {LocationTile} from './location.js';
import {Frames} from './frames.js';
import * as Timings from './timings.js';
import {Unfold} from './unfold.js';
import {Wallpaper} from './wallpaper.js';
import {ScreenOff} from './screenOff.js';
import {SmartStay} from './smartStay.js';
import {Lift} from './lift.js';
import {Warmup} from './warmup.js';
import {TouchBoost} from './boost.js';
import {MenuFit} from './menuFit.js';
import {HiddenApps} from './hiddenApps.js';
import {TopBar} from './topBar.js';
import {TABLET, has} from './device.js';
import {mm} from './unfold.js';

const PANEL_WIDTH_PX = 1080;
// (Android's 78 pixels, 1.25 times: the user, 12-01/12-02)
const BAR_HEIGHT_PX = 98;
// the camera's notch in the middle of the top edge, and the least room
// between it and the bar's right-hand items
const NOTCH_WIDTH_PX = 172;
const NOTCH_GAP_PX = 4;
// the right-hand items' sizes (times GNOME's; stylesheet.css: the bar's
// font, then .a13-bar-snug and .a13-bar-tight): the first that keeps them
// clear of the notch
const BAR_STEPS = [[1.25, null], [1.1, 'a13-bar-snug'], [1, 'a13-bar-tight']];
// the corner's arc at the height of the bar's items: measured on the
// panel, the icons end up 80 pixels from either edge (on the right the
// buttons' padding is halved by stylesheet.css: 20 pixels more here,
// measured)
const LEFT_PX = 48;
const RIGHT_PX = 68;
// the tablet (device.js; tablet council 1, #8): no notch, no round corners,
// a bar of 36 points (6.8 mm; its own font size: stylesheet.css,
// .a13-tablet), its items 3 mm in from the screen's sides
const TABLET_BAR_PT = 36;
const TABLET_SIDE_MM = 3;
// the top bar's indicators a phone does without (and GNOME's workspace
// pill, 70 points at the bar's left end: it pushed the clock towards the
// notch; the overview has its own ways)
const HIDDEN = ['activities', 'a11y', 'keyboard'];
// the unread notifications after the time: a dot per app, at most
const NOTE_DOTS = 3;
// GNOME's app folder, and its least margin to the screen's edges
const FOLDER_SIZE = 550;
const FOLDER_MARGIN = 20;
// upright: three columns, as many rows as the folder's height holds
// (six: Utilities' fifteen or sixteen apps on one page), as tall as that
// takes
const FOLDER_COLS = 3;
const FOLDER_TALL = 960;
// turned: two rows fit under the title; the folder is as wide as eight
// columns take (sixteen apps on one page)
const FOLDER_WIDE = 1120;
// the least room between two tiles in a folder (GNOME's 32 points did
// not let three columns of two-line tiles fit); the rest of the page is
// spread between the tiles
const FOLDER_GAP = 4;
// the tablet's folders (council 1, #9): at most 4x3 upright, 5x2 turned,
// as large as those take (tiles of 64-point icons and two-line names)
const TABLET_FOLDER = {cols: 4, rows: 3, width: 640, height: 640};
const TABLET_FOLDER_TURNED = {cols: 5, rows: 2, width: 780, height: 520};
// the admin tools (GNOME's Utilities folder holds what is listed in its
// apps or has its categories); Terminal itself is hidden
// (/usr/local/share/applications)
const UTILITIES = [
    'org.gnome.Ptyxis.desktop', 'org.gnome.DiskUtility.desktop',
    'org.gnome.Logs.desktop', 'org.gnome.baobab.desktop',
    'org.gnome.DejaDup.desktop', 'net.nokyan.Resources.desktop',
    'org.gnome.SystemMonitor.desktop', 'org.gnome.font-viewer.desktop',
    'org.gnome.Characters.desktop', 'org.gnome.seahorse.Application.desktop',
    'org.gnome.eog.desktop', 'yelp.desktop', 'org.gnome.Yelp.desktop',
    'software-properties-gtk.desktop', 'update-manager.desktop',
    'org.gnome.PowerStats.desktop', 'gnome-system-monitor.desktop',
    'org.gnome.Sysprof.desktop', 'simple-scan.desktop',
    'org.gnome.SimpleScan.desktop', 'remmina.desktop',
    'org.remmina.Remmina.desktop', 'transmission-gtk.desktop',
    'com.transmissionbt.Transmission.desktop', 'org.a13.Report.desktop',
];
const FOLDERS_STATE = 'a13-phone-folders';
// Samsung's kernel (the 24.04 image) has a13-powerkey for the power key
const A13_POWERKEY = '/usr/bin/a13-powerkey';

// the session starts locked when the Shell is younger than this at the
// extension's first enabling (S3)
const START_AGE_S = 30;
let lockedOnce = false;

// seconds since this process started, or -1
function shellAge() {
    try {
        const [, stat] = GLib.file_get_contents('/proc/self/stat');
        const [, uptime] = GLib.file_get_contents('/proc/uptime');
        const text = new TextDecoder().decode(stat);
        const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
        const startTicks = Number(fields[19]);
        const up = Number(new TextDecoder().decode(uptime).split(' ')[0]);
        return up - startTicks / 100;
    } catch {
        return -1;
    }
}

function findByName(actor, name) {
    if (actor.name === name)
        return actor;
    for (const child of actor.get_children()) {
        const found = findByName(child, name);
        if (found)
            return found;
    }
    return null;
}

// St.BoxLayout: 'orientation' since GNOME 48, 'vertical' before
function setVertical(box, vertical) {
    if ('orientation' in box)
        box.orientation = vertical ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL;
    else
        box.vertical = vertical;
}

export default class A13Phone extends Extension {
    enable() {
        // (the tablet's own sizes in the stylesheet: .a13-tablet; the
        // menus, the lock screen and the overview are all under uiGroup)
        if (TABLET)
            Main.uiGroup.add_style_class_name('a13-tablet');
        this._touchPointer = new TouchPointer();
        this._place();
        this._modeId = Main.sessionMode.connect('updated', () => this._place());
        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => this._style());
        this._style();
        this._fitBar();
        this._injections = new InjectionManager();
        this._centreDateMenu();
        this._centreQuickSettings();
        this._quickerDateMenu();
        this._guardKeyboardEvents();
        this._keyboard = new PhoneKeyboard();
        this._frames = new Frames();
        this._smallerFolders();
        this._appGridFit = new AppGridFit();
        this._twoLineNames();
        this._noteDots();
        this._redPowerOff();
        if (!GLib.file_test(A13_POWERKEY, GLib.FileTest.EXISTS))
            this._powerKey = new PowerKey();
        // (a failure leaves the rest working)
        try {
            this._touchGrabs = new TouchGrabs();
        } catch (e) {
            console.error(`a13-phone: touch grabs: ${e.message}\n${e.stack}`);
        }
        this._gestures = new Gestures();
        this._previews = new Previews();
        this._curtain = new Curtain();
        this._unfold = new Unfold();
        if (!Main.sessionMode.isGreeter) {
            this._darkStyle = new DarkStyle();
            this._apps = new Apps();
            this._keyboardRoom = new KeyboardRoom();
            this._popupGrabs = new PopupGrabs();
            this._rotate = new Rotate();
            this._textSize = new TextSize();
            this._qsPhone = new QsPhone();
            this._location = new LocationTile();
            this._landscape = new Landscape(this._injections);
            this._notifications = new Notifications();
            this._lockNotes = new LockNotes();
            this._faceUnlock = new FaceUnlock();
            this._phoneBus = new PhoneBus(this._rotate);
            if (has('assistant'))
                this._assistant = new Assistant(this._gestures);
            this._back = new Back();
            this._bottomBar = new BottomBar(this._gestures, this._keyboardRoom);
            this._wallpaper = new Wallpaper();
            this._dateHeader();
            this._screenOff = new ScreenOff();
            this._lockAtStart();
            this._warmup = new Warmup();
            this._touchBoost = new TouchBoost();
            this._battery = new BatteryWatch();
            // (a new module: a failure leaves the rest working)
            try {
                this._smartStay = new SmartStay();
            } catch (e) {
                console.error(`a13-phone: stay: ${e.message}\n${e.stack}`);
            }
            try {
                if (has('lift'))
                    this._lift = new Lift(this._powerKey);
            } catch (e) {
                console.error(`a13-phone: lift: ${e.message}\n${e.stack}`);
            }
            try {
                this._menuFit = new MenuFit();
            } catch (e) {
                console.error(`a13-phone: menu fit: ${e.message}\n${e.stack}`);
            }
            try {
                this._hiddenApps = new HiddenApps(this._back);
            } catch (e) {
                console.error(`a13-phone: hidden apps: ${e.message}\n${e.stack}`);
            }
            try {
                this._topBar = new TopBar();
            } catch (e) {
                console.error(`a13-phone: top bar: ${e.message}\n${e.stack}`);
            }
        }
        this._fillUtilities();
    }

    disable() {
        this._topBar?.destroy();
        this._topBar = null;
        this._hiddenApps?.destroy();
        this._hiddenApps = null;
        this._menuFit?.destroy();
        this._menuFit = null;
        this._battery?.destroy();
        this._battery = null;
        this._lift?.destroy();
        this._lift = null;
        this._smartStay?.destroy();
        this._smartStay = null;
        this._touchBoost?.destroy();
        this._touchBoost = null;
        this._warmup?.destroy();
        this._warmup = null;
        this._screenOff?.destroy();
        this._screenOff = null;
        this._noDateHeader();
        this._wallpaper?.destroy();
        this._wallpaper = null;
        this._bottomBar?.destroy();
        this._bottomBar = null;
        this._back?.destroy();
        this._back = null;
        this._assistant?.destroy();
        this._assistant = null;
        this._popupGrabs?.destroy();
        this._popupGrabs = null;
        this._keyboardRoom?.destroy();
        this._keyboardRoom = null;
        this._phoneBus?.destroy();
        this._phoneBus = null;
        this._faceUnlock?.destroy();
        this._faceUnlock = null;
        this._lockNotes?.destroy();
        this._lockNotes = null;
        this._notifications?.destroy();
        this._notifications = null;
        this._location?.destroy();
        this._location = null;
        this._qsPhone?.destroy();
        this._qsPhone = null;
        this._textSize?.destroy();
        this._textSize = null;
        this._rotate?.destroy();
        this._rotate = null;
        this._landscape?.destroy();
        this._landscape = null;
        this._apps?.destroy();
        this._apps = null;
        this._unfold?.destroy();
        this._unfold = null;
        this._curtain?.destroy();
        this._curtain = null;
        this._darkStyle?.destroy();
        this._darkStyle = null;
        this._gestures?.destroy();
        this._gestures = null;
        this._touchGrabs?.destroy();
        this._touchGrabs = null;
        this._previews?.destroy();
        this._previews = null;
        this._powerKey?.destroy();
        this._powerKey = null;
        this._injections?.clear();
        this._injections = null;
        this._unfitFolders();
        this._appGridFit?.destroy();
        this._appGridFit = null;
        this._oneLineNames();
        this._noNoteDots();
        this._frames?.destroy();
        this._frames = null;
        this._keyboard?.destroy();
        this._keyboard = null;
        Main.sessionMode.disconnect(this._modeId);
        Main.layoutManager.disconnect(this._monitorsId);
        this._noFitBar();
        this._stackDateMenu(false);
        for (const role of HIDDEN)
            Main.panel.statusArea[role]?.container.show();
        Main.panel.set_style(null);
        Main.panel._leftBox.set_style(null);
        Main.panel._rightBox.set_style(null);
        this._clockBox?.set_style(null);
        this._clockBox = null;
        const clock = Main.panel.statusArea.dateMenu?.container;
        if (clock && clock.get_parent() === Main.panel._leftBox) {
            Main.panel._leftBox.remove_child(clock);
            Main.panel._centerBox.add_child(clock);
        }
        if (this._clockPad) {
            const [box, pad] = this._clockPad;
            box.insert_child_at_index(pad, 0);
            this._clockPad = null;
        }
        Main.uiGroup.remove_style_class_name('a13-tablet');
        this._touchPointer?.destroy();
        this._touchPointer = null;
    }

    // after the panel has laid out its boxes for the session mode (it
    // shows every indicator of the mode again, and puts the clock back)
    _place() {
        for (const role of HIDDEN)
            Main.panel.statusArea[role]?.container.hide();
        const dateMenu = Main.panel.statusArea.dateMenu;
        const clock = dateMenu?.container;
        if (!clock || clock.get_parent() !== Main.panel._centerBox)
            return;
        Main.panel._centerBox.remove_child(clock);
        Main.panel._leftBox.add_child(clock);
        // the blank as wide as the unread-notifications dot, left of the
        // time, that keeps the time in the middle of the bar: at the left
        // end it only pushes the dot into the notch
        const box = dateMenu._clockDisplay?.get_parent();
        const pad = box?.get_first_child();
        if (pad && pad !== dateMenu._clockDisplay && pad !== dateMenu._indicator) {
            box.remove_child(pad);
            this._clockPad = [box, pad];
        }
    }

    _style() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        // stage units per pixel, and CSS pixels per pixel (the panel's
        // short side: the screen may be turned)
        const unit = Math.min(monitor.width, monitor.height) / PANEL_WIDTH_PX;
        const css = unit / St.ThemeContext.get_for_stage(global.stage).scale_factor;
        // (the tablet: points, and its sides in real millimetres)
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const left = TABLET ? mm(TABLET_SIDE_MM) / scale : LEFT_PX * css;
        const right = TABLET ? mm(TABLET_SIDE_MM) / scale : RIGHT_PX * css;
        const bar = TABLET ? TABLET_BAR_PT / scale : BAR_HEIGHT_PX * css;
        Main.panel.set_style(`min-height: ${Math.ceil(bar)}px;`);
        // a turned screen has room for the notifications beside the
        // calendar, and too little height for them stacked
        this._stackDateMenu(monitor.width < monitor.height);
        // (GNOME's keyboard relayouts on monitors-changed with the method
        // it had when it was made, before keyboard.js replaced it)
        Main.keyboard._keyboard?._relayout();
        // the room before the time is the clock's own (its box's padding,
        // not the left box's): a touch there opens the date menu too, the
        // clock's target runs from the screen's edge (G, 12-01)
        const clockBox = Main.panel.statusArea.dateMenu?._clockDisplay?.get_parent();
        if (clockBox && Main.panel.statusArea.dateMenu.container.get_parent() === Main.panel._leftBox) {
            Main.panel._leftBox.set_style(null);
            clockBox.set_style(`padding-left: ${Math.round(left)}px;`);
            this._clockBox = clockBox;
        } else {
            Main.panel._leftBox.set_style(`padding-left: ${Math.round(left)}px;`);
        }
        Main.panel._rightBox.set_style(`padding-right: ${Math.round(right)}px;`);
    }

    // The top bar's right-hand items (the quick settings' icons, the
    // battery's percent, and what else comes there: a recording, a
    // sharing) at 1.5 times GNOME's size take up to 33 points an icon; the
    // notch leaves them 225 points upright, the right box's padding (the
    // screen's corner) included: three icons and «76%» fit (222),
    // a fourth icon (Bluetooth, the sound off, «Нет SIM») or «100%» does
    // not. Then they are a step smaller (BAR_STEPS) while it lasts, the
    // bar as tall. Measured whenever the right box is laid out anew, at
    // the next frame (a style changed inside a relayout would relayout
    // again); the step that would fit is reckoned from the size now (the
    // padding stays, the rest scales: a little more than it takes, so a
    // step is not taken back and forth), not tried.
    _fitBar() {
        const box = Main.panel._rightBox;
        this._barStep = 0;
        this._barLater = 0;
        const laters = global.compositor.get_laters();
        box.connectObject('queue-relayout', () => {
            if (!this._barLater) {
                this._barLater = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
                    this._barLater = 0;
                    this._fitBarNow();
                    return GLib.SOURCE_REMOVE;
                });
            }
        }, this);
        Main.layoutManager.connectObject('monitors-changed', () => this._fitBarNow(), this);
        this._fitBarNow();
    }

    _fitBarNow() {
        const monitor = Main.layoutManager.primaryMonitor;
        const box = Main.panel._rightBox;
        if (!monitor || !box.get_stage())
            return;
        const unit = Math.min(monitor.width, monitor.height) / PANEL_WIDTH_PX;
        // turned, the notch is at a side (the tablet has none): GNOME's half
        // of the bar is the limit
        const room = monitor.width > monitor.height || !has('notch')
            ? monitor.width / 2
            : (monitor.width - NOTCH_WIDTH_PX * unit) / 2 - NOTCH_GAP_PX * unit;
        const node = box.get_theme_node();
        let fixed = node.get_padding(St.Side.LEFT) + node.get_padding(St.Side.RIGHT);
        let need = fixed;
        for (const child of box.get_children()) {
            // (the empty part that opens the quick settings: gestures.js)
            if (!child.visible || child.x_expand)
                continue;
            need += child.get_preferred_width(-1)[1];
            // (a panel button's padding: -natural-hpadding, PanelMenu.ButtonBox)
            fixed += 2 * (child.get_first_child()?._natHPadding ?? 0);
        }
        const now = BAR_STEPS[this._barStep][0];
        const at = step => fixed + (need - fixed) * BAR_STEPS[step][0] / now;
        let step = this._barStep;
        while (step < BAR_STEPS.length - 1 && at(step) > room)
            step++;
        while (step > 0 && at(step - 1) <= room)
            step--;
        this._setBarStep(step);
    }

    _setBarStep(step) {
        if (step === this._barStep)
            return;
        const [, before] = BAR_STEPS[this._barStep];
        const [, after] = BAR_STEPS[step];
        if (before)
            Main.panel.remove_style_class_name(before);
        if (after)
            Main.panel.add_style_class_name(after);
        this._barStep = step;
    }

    _noFitBar() {
        Main.panel._rightBox.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        if (this._barLater)
            global.compositor.get_laters().remove(this._barLater);
        this._barLater = 0;
        this._setBarStep(0);
    }

    // the notifications, then the calendar, the events and the world
    // clocks (stylesheet.css: .a13-stacked)
    _stackDateMenu(stacked) {
        const menu = Main.panel.statusArea.dateMenu?.menu;
        const area = menu && findByName(menu.box, 'calendarArea');
        if (!area)
            return;
        setVertical(area, stacked);
        if (stacked)
            area.add_style_class_name('a13-stacked');
        else
            area.remove_style_class_name('a13-stacked');
        // the month in the middle of the menu's width, not at its left
        const calendar = Main.panel.statusArea.dateMenu._calendar;
        if (calendar)
            calendar.x_align = stacked ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.FILL;
        // GNOME shows the Clear button until the first notification has
        // come and gone (its binding to the "no notifications" placeholder
        // only follows changes); stacked, the list is as short as the
        // placeholder and the button lay over its text
        const list = Main.panel.statusArea.dateMenu._messageList;
        if (stacked && list?._clearButton && list._placeholder)
            list._clearButton.visible = !list._placeholder.visible;
    }

    // The date menu without the calendar (S2): the time, the weekday and
    // the date in big type at its top, the rest of its height for the
    // notifications. GNOME's calendar column (today's button, the month,
    // the events, the world clocks and the weather) is hidden as a whole:
    // GNOME shows and hides only what is inside it.
    _dateHeader() {
        const dateMenu = Main.panel.statusArea.dateMenu;
        const area = dateMenu && findByName(dateMenu.menu.box, 'calendarArea');
        const column = dateMenu?._date?.get_parent();
        if (!area || !column || this._header)
            return;
        column.hide();
        this._dateColumn = column;
        const header = new St.BoxLayout({style_class: 'a13-dm-header', x_expand: true});
        setVertical(header, true);
        const time = new St.Label({style_class: 'a13-dm-time'});
        const day = new St.Label({style_class: 'a13-dm-day'});
        header.add_child(time);
        header.add_child(day);
        area.insert_child_at_index(header, 0);
        this._header = header;
        const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        const update = () => {
            const now = GLib.DateTime.new_now_local();
            const text = now.format(iface.get_string('clock-format') === '12h' ? '%l:%M %p' : '%H:%M');
            if (time.text !== text.trim())
                time.text = text.trim();
            // (Russian: «Вторник, 1 декабря»: %B is the month's genitive)
            const date = now.format('%A, %-d %B') ?? '';
            const line = date.charAt(0).toUpperCase() + date.slice(1);
            if (day.text !== line)
                day.text = line;
        };
        dateMenu._clock?.connectObject('notify::clock', update, header);
        iface.connectObject('changed::clock-format', update, header);
        // the notifications get all the height under the header, down to
        // the bottom of the screen's work area, however few they are (the
        // list scrolls inside): GNOME sets the menu's max-height to the work
        // area at each opening and closing (panelMenu.js); the same height
        // is the menu's minimum, the menu's content stretches to it and the
        // list (y_expand) takes what the header leaves. GNOME's style is
        // written with the min-height in it at once (a setter of the menu's
        // own): it wrote its max-height alone and ours followed, two new
        // styles at every opening and two at every closing, each one
        // restyling the whole menu (some 200 widgets); now the style, the
        // same each time, is no new style at all
        const bin = area.get_parent();
        this._dateBin = [bin, bin.y_expand, area, area.y_expand];
        bin.y_expand = true;
        // (GNOME's bin layout centres a child that does not expand)
        area.y_expand = true;
        const withMin = style => {
            const max = /max-height:\s*(\d+)px/.exec(style ?? '');
            return max && !style.includes('min-height')
                ? `${style} min-height: ${max[1]}px;` : style;
        };
        const actor = dateMenu.menu.actor;
        Object.defineProperty(actor, 'style', {
            configurable: true,
            get: () => actor.get_style(),
            set: style => {
                style = withMin(style);
                if (style !== actor.get_style())
                    actor.set_style(style);
            },
        });
        this._dateStyled = actor;
        dateMenu.menu.connectObject('open-state-changed', (m, open) => {
            if (open)
                update();
        }, header);
        actor.style = actor.get_style();
        header.connect('destroy', () => {
            dateMenu._clock?.disconnectObject(header);
            iface.disconnectObject(header);
            dateMenu.menu.disconnectObject(header);
        });
        update();
    }

    _noDateHeader() {
        this._header?.destroy();
        this._header = null;
        if (this._dateBin) {
            const [bin, expand, area, areaExpand] = this._dateBin;
            bin.y_expand = expand;
            area.y_expand = areaExpand;
            this._dateBin = null;
            const actor = this._dateStyled;
            this._dateStyled = null;
            if (actor && Object.hasOwn(actor, 'style')) {
                delete actor.style;
                const style = actor.get_style();
                if (style?.includes('min-height'))
                    actor.set_style(style.replace(/\s*min-height:\s*\d+px;/, ''));
            }
        }
        this._dateColumn?.show();
        this._dateColumn = null;
    }

    // The phone starts on the lock screen (S3): GDM's autologin opens the
    // session, which locks itself before its first frame is shown (as
    // GNOME does after a crash of the Shell, lockIfWasLocked). GNOME's
    // lock fades to black and lets gsd-power blank the screen: here the
    // lock screen stays lit (the black is taken off at once, no squeeze)
    // and the screen goes off by itself later, as an unlocked one would.
    _lockAtStart() {
        const first = !lockedOnce;
        lockedOnce = true;
        if (!first || !Main.screenShield || Main.sessionMode.isLocked || Main.sessionMode.isGreeter)
            return;
        // (GNOME enables the extensions once they are loaded: on the twin
        // after the start's animation, so the desktop may show for a
        // moment; only a Shell that has just started locks)
        const age = shellAge();
        if (!Main.layoutManager._startingUp && !(age >= 0 && age < START_AGE_S))
            return;
        try {
            if (this._screenOff.lockLit())
                console.log('a13-phone: locked at the start of the session');
        } catch (e) {
            console.warn(`a13-phone: no lock at the start: ${e.message}`);
        }
    }

    // the date menu in the middle of the screen: GNOME centres it on the
    // clock, which is at the left end here, and the screen's edge stops it
    // there (6 points from the left edge, 34 from the right one). GNOME's
    // own arrow origin is not set on the way: a change of it redraws the
    // menu's frame (Cairo, on the CPU, as large as the menu: 1000x2000
    // pixels), and the two origins took turns at every opening.
    // (the tablet: under the clock at the left end, as GNOME has it, the
    // mirror of the quick settings at the right one; no corner stops it)
    _centreDateMenu() {
        if (TABLET)
            return;
        this._centreMenu(Main.panel.statusArea.dateMenu?.menu?._boxPointer, false);
    }

    // the quick settings in the middle of the screen too: GNOME puts them
    // under their button at the right end, and the screen's edge stopped
    // them 6 points from the right edge, 44 from the left one (turned: 400
    // points from the left edge, 105 from the right one, D5#9)
    // (the tablet: under their button at the right end, as GNOME has them,
    // in both orientations: council 1, #10)
    _centreQuickSettings() {
        if (TABLET)
            return;
        this._centreMenu(Main.panel.statusArea.quickSettings?.menu?._boxPointer, false);
    }

    _centreMenu(boxPointer, portraitOnly) {
        if (!boxPointer)
            return;
        this._injections.overrideMethod(boxPointer, '_reposition',
            reposition => function (allocationBox) {
                const monitor = Main.layoutManager.primaryMonitor;
                if (portraitOnly && monitor && monitor.width > monitor.height) {
                    reposition.call(this, allocationBox);
                    return;
                }
                this.setArrowOrigin = () => {};
                try {
                    reposition.call(this, allocationBox);
                } finally {
                    delete this.setArrowOrigin;
                }
                const side = this._arrowSide;
                if (side !== St.Side.TOP && side !== St.Side.BOTTOM)
                    return;
                const area = this._workArea;
                const [, , width] = this.get_preferred_size();
                const x = area.x + Math.floor((area.width - width) / 2);
                // (the quick settings' parent is GNOME's 0x0 actor: Clutter
                // cannot map a point into an empty box, its offset will do)
                const parent = this.get_parent();
                let [ok, parentX] = parent.transform_stage_point(x, 0);
                if (!ok && parent.width === 0 && parent.height === 0) {
                    parentX = x - parent.get_transformed_position()[0];
                    ok = true;
                }
                if (!ok)
                    return;
                const [sourceX] = this._sourceActor.get_transformed_position();
                const [sourceWidth] = this._sourceActor.get_transformed_size();
                allocationBox.set_origin(Math.floor(parentX), allocationBox.y1);
                this.setArrowOrigin(Math.clamp(sourceX + sourceWidth / 2 - x, 0, width));
            });
        boxPointer.queue_relayout();
    }

    // GNOME lists the day's events anew at every opening of the date menu
    // (new labels: the whole menu is measured again); the list follows the
    // calendars' changes by itself, so a new list is needed only for
    // another day. And the opening's time goes to the journal.
    _quickerDateMenu() {
        const dateMenu = Main.panel.statusArea.dateMenu;
        const events = dateMenu?._eventsItem;
        if (events) {
            this._injections.overrideMethod(events, 'setDate',
                setDate => function (date) {
                    const start = this._startDate;
                    if (start && start.getFullYear() === date.getFullYear() &&
                        start.getMonth() === date.getMonth() &&
                        start.getDate() === date.getDate())
                        return;
                    setDate.call(this, date);
                });
        }
        for (const [role, tag] of [['dateMenu', 'date menu'], ['quickSettings', 'quick settings']]) {
            const menu = Main.panel.statusArea[role]?.menu;
            if (!menu)
                continue;
            this._injections.overrideMethod(menu, 'open',
                open => function (animate) {
                    if (!this.isOpen)
                        Timings.measure(tag, 400);
                    return open.call(this, animate);
                });
        }
    }

    // GNOME's keyboard asks, for every event the lock screen and the
    // dialogs see first, whether it happened on the keyboard; a touch's
    // event without an actor made it throw ("Argument descendant may not
    // be null", keyboard.js) on every touch there
    _guardKeyboardEvents() {
        if (!Main.keyboard?.maybeHandleEvent)
            return;
        this._injections.overrideMethod(Main.keyboard, 'maybeHandleEvent',
            maybeHandleEvent => function (event) {
                if (!global.stage.get_event_actor(event))
                    return false;
                return maybeHandleEvent.call(this, event);
            });
    }

    // folders made from now on (a folder's dialog is made when it first
    // opens, or by unfold.js while the app grid is idle)
    _smallerFolders() {
        this._fitted = new Set();
        this._injections.overrideMethod(AppDisplay.FolderIcon.prototype, '_ensureFolderDialog',
            ensure => {
                const fit = view => this._fitFolder(view);
                return function () {
                    ensure.call(this);
                    const monitor = Main.layoutManager.primaryMonitor;
                    const box = this._dialog?._viewBox;
                    if (!monitor || !box)
                        return;
                    fit(this.view);
                    // At each opening, so a folder made in portrait fits
                    // once turned. Turned, the folder is wide and as tall
                    // as the work area leaves (bottomBar.js keeps the
                    // dialog off the strip); its grid takes the columns
                    // and rows that fit (_fitFolder).
                    const landscape = monitor.width > monitor.height;
                    const area = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
                    if (TABLET) {
                        const size = landscape ? TABLET_FOLDER_TURNED : TABLET_FOLDER;
                        box.width = Math.min(size.width, monitor.width - 2 * FOLDER_MARGIN);
                        box.height = Math.min(size.height, area.height - 2 * FOLDER_MARGIN);
                        return;
                    }
                    box.width = Math.min(landscape ? FOLDER_WIDE : FOLDER_SIZE,
                        monitor.width - 2 * FOLDER_MARGIN);
                    box.height = landscape
                        ? Math.min(FOLDER_SIZE, area.height - 2 * FOLDER_MARGIN)
                        : Math.min(FOLDER_TALL, area.height - 2 * FOLDER_MARGIN);
                };
            });
    }

    // A folder's grid (once per folder):
    // - no page arrows: GNOME kept 10 % of the width (at least an arrow's)
    //   at either side for them, and three tiles did not fit in what was
    //   left, so they slid under the arrow; the dots under the grid and a
    //   swipe turn the pages;
    // - as many columns and rows as tiles of their real size fit (GNOME's
    //   tiles are square: a two-line name makes them 129 points), spread
    //   over the page (the fixed five rows did not fit: the first row went
    //   up under the title);
    // - the apps moved forward to fill the pages: the grid is built with
    //   GNOME's three by three and kept those pages when it grew (sixteen
    //   apps stayed on two pages).
    _fitFolder(view) {
        const layout = view?._grid?.layout_manager;
        const arrows = view?._appGridLayout;
        if (!layout || !arrows || this._fitted.has(view))
            return;
        this._fitted.add(view);
        view.connectObject('destroy', () => this._fitted.delete(view), this);
        arrows._getIndicatorsWidth = () => 0;
        const sync = arrows._syncPageIndicatorsVisibility;
        arrows._syncPageIndicatorsVisibility = function (...args) {
            sync.call(this, ...args);
            for (const arrow of [this._nextPageArrow, this._previousPageArrow]) {
                arrow.remove_transition('opacity');
                arrow.opacity = 0;
                arrow.hide();
            }
        };
        arrows._syncPageIndicatorsVisibility(false);
        const adapt = layout.adaptToSize;
        layout.adaptToSize = function (width, height) {
            const child = this._getChildrenMaxSize();
            if (child > 0) {
                const pad = this.pagePadding;
                const count = (length, padding) => Math.max(1,
                    Math.floor((length - padding + FOLDER_GAP) / (child + FOLDER_GAP)));
                const monitor = Main.layoutManager.primaryMonitor;
                let cols = count(width, pad.left + pad.right);
                let rows = count(height, pad.top + pad.bottom);
                const upright = monitor && monitor.width <= monitor.height;
                if (TABLET) {
                    const size = upright ? TABLET_FOLDER : TABLET_FOLDER_TURNED;
                    cols = Math.min(cols, size.cols);
                    rows = Math.min(rows, size.rows);
                } else if (upright) {
                    cols = Math.min(cols, FOLDER_COLS);
                }
                if (cols !== this._fixedCols || rows !== this._fixedRows) {
                    this._fixedCols = cols;
                    this._fixedRows = rows;
                    // (GNOME's adaptToSize returns early for the same
                    // page size)
                    this._pageWidth = 0;
                }
                // (FILL spreads the room between the tiles: n - 1 gaps)
                const halign = cols > 1 ? Clutter.ActorAlign.FILL : Clutter.ActorAlign.CENTER;
                const valign = rows > 1 ? Clutter.ActorAlign.FILL : Clutter.ActorAlign.START;
                if (this.pageHalign !== halign)
                    this.pageHalign = halign;
                if (this.pageValign !== valign)
                    this.pageValign = valign;
            }
            adapt.call(this, width, height);
        };
        const update = layout._updatePages;
        layout._updatePages = function () {
            update.call(this);
            const before = this._pages.map(page => page.children.length).join();
            // (a page short of items takes them from the next one, and that
            // one from the one after it, on; an emptied page is dropped)
            for (let i = 0; i < this._pages.length - 1; i++)
                this._fillItemVacancies(i);
            if (this._pages.map(page => page.children.length).join() !== before)
                this.layout_changed();
        };
        // made before (a folder's grid gets its size only when it is shown)
        layout._pageWidth = 0;
        view._grid.queue_relayout();
    }

    _unfitFolders() {
        for (const view of this._fitted ?? []) {
            view.disconnectObject(this);
            const layout = view._grid?.layout_manager;
            const arrows = view._appGridLayout;
            for (const name of ['_getIndicatorsWidth', '_syncPageIndicatorsVisibility'])
                delete arrows?.[name];
            for (const name of ['adaptToSize', '_updatePages'])
                delete layout?.[name];
            if (layout) {
                // (GNOME's FolderGrid: three by three)
                layout._fixedCols = layout._fixedRows = 3;
                layout.pageHalign = layout.pageValign = Clutter.ActorAlign.CENTER;
                layout._pageWidth = 0;
            }
            arrows?._syncPageIndicatorsVisibility(false);
            view._grid?.queue_relayout();
        }
        this._fitted?.clear();
        this._fitted = null;
    }

    // the power-off dialog's action (power off, restart, log out: every
    // button after Cancel) in red (stylesheet.css)
    _redPowerOff() {
        const dialog = Main.endSessionDialog;
        if (!dialog?._updateButtons)
            return;
        this._injections.overrideMethod(dialog, '_updateButtons',
            updateButtons => function (...args) {
                updateButtons.call(this, ...args);
                this.buttonLayout?.get_children().slice(1)
                    .forEach(b => b.add_style_class_name('a13-destructive'));
            });
    }

    // the apps' names on two lines (appGrid.js)
    _twoLineNames() {
        this._names = new GridNames();
    }

    _oneLineNames() {
        this._names?.destroy();
        this._names = null;
    }

    // up to NOTE_DOTS dots after the time, one per app with unread
    // notifications; GNOME's indicator (one dot, out of the bar) still
    // counts them (unread ones, not those of the banner on screen), but
    // the dots show during "do not disturb" too: it is silent, and the
    // dots were the only trace of an SMS (E4#5)
    _noteDots() {
        const dateMenu = Main.panel.statusArea.dateMenu;
        const indicator = dateMenu?._indicator;
        const box = indicator?.get_parent();
        if (!box)
            return;
        this._dots = new St.BoxLayout({style_class: 'a13-note-dots', y_align: Clutter.ActorAlign.CENTER});
        for (let i = 0; i < NOTE_DOTS; i++)
            this._dots.add_child(new St.Widget({style_class: 'a13-note-dot', visible: false}));
        box.replace_child(indicator, this._dots);
        this._indicator = [box, indicator];
        const sync = () => {
            const any = (indicator._count ?? (indicator.visible ? 1 : 0)) > 0;
            const apps = any
                ? (indicator._sources ?? []).filter(s => s.unseenCount > 0).length : 0;
            const shown = any ? Math.clamp(apps, 1, NOTE_DOTS) : 0;
            this._dots.get_children().forEach((dot, i) => (dot.visible = i < shown));
        };
        indicator.connectObject('notify::visible', sync, this);
        // (GNOME counts on every change of a source's count; its _sync
        // follows)
        indicator._sync = function () {
            Object.getPrototypeOf(this)._sync.call(this);
            sync();
        };
        sync();
    }

    _noNoteDots() {
        if (!this._indicator)
            return;
        const [box, indicator] = this._indicator;
        this._indicator = null;
        delete indicator._sync;
        indicator.disconnectObject(this);
        if (this._dots.get_parent() === box)
            box.replace_child(this._dots, indicator);
        this._dots.destroy();
        this._dots = null;
        indicator._sync();
    }

    // once per user, in the session: the folder's other apps stay
    _fillUtilities() {
        if (Main.sessionMode.isGreeter || Main.sessionMode.isLocked ||
            global.get_persistent_state('b', FOLDERS_STATE)?.deepUnpack())
            return;
        try {
            const folders = new Gio.Settings({schema_id: 'org.gnome.desktop.app-folders'});
            const children = folders.get_strv('folder-children');
            if (!children.includes('Utilities'))
                folders.set_strv('folder-children', [...children, 'Utilities']);
            const utilities = new Gio.Settings({
                schema_id: 'org.gnome.desktop.app-folders.folder',
                path: '/org/gnome/desktop/app-folders/folders/Utilities/',
            });
            if (!utilities.get_string('name'))
                utilities.set_string('name', 'X-GNOME-Shell-Utilities.directory');
            utilities.set_boolean('translate', true);
            const apps = utilities.get_strv('apps');
            utilities.set_strv('apps', [...apps, ...UTILITIES.filter(a => !apps.includes(a))]);
            global.set_persistent_state(FOLDERS_STATE, new GLib.Variant('b', true));
        } catch (e) {
            console.warn(`a13-phone: folders: ${e.message}`);
        }
    }
}
