// SPDX-License-Identifier: GPL-2.0-or-later
// The overview turned (rotate.js): the same sizes as in portrait.
//
// GNOME sizes the overview from the screen's height: the dash may take at
// most 16 % of it, and the app grid takes the largest icons that still give
// two rows. Over 540 points (the phone turned) both came out at 32 points
// (4.1 mm) where portrait has 48 (dash) and 64 (grid): the "everything is
// smaller when turned" of the person's test. Turned, the overview here
// - drops the strip of screens over the app grid (15 % of the height;
//   portrait too, design review 2 #11: there it took the grid's top 140
//   points, a whole row of icons),
// - drops the grid's page padding at the top and bottom, and the dash's
//   inner padding (stylesheet.css, .a13-landscape),
// so the grid keeps 64-point icons (two rows) and the dash 48.
// The workspace thumbnails over the windows (4 mm tall, too small to hit)
// are not shown in either orientation: the phone's screens are reached by
// the sideways swipe.
// The date menu, side by side when turned (extension.js), was 494 points
// tall in a work area of 476: it lay on the home handle's strip and had no
// room left for the events and world clocks under the month. Turned, it
// leaves out the date over the month (the month marks today).
// Turned, the quick settings go in four columns (two in GNOME): in two
// they were taller than the screen.
// The style class is set on the overview's group, the date menu's and the
// quick settings' boxes only (a class on the whole stage would restyle everything).
//
// Turned, the camera's notch is at the middle of the left or right edge,
// over the apps' first column (Settings' and Files' sidebars, the start of
// a line of text). As Android does with a cutout on a short edge, the
// apps keep off that edge: a black strip as wide as the top bar was tall
// before it grew 1.5 times (rotate.js: notchStripWidth()), a strut like
// the home handle's strip (gestures.js), shown when that one is. Its width
// and top follow the top bar's height, also when the text size changes it
// (a 12-point light stub stayed between the bar and the strip until the
// next turn).
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as OverviewControls from 'resource:///org/gnome/shell/ui/overviewControls.js';
import * as WorkspacesView from 'resource:///org/gnome/shell/ui/workspacesView.js';

import {getTransform, notchStripWidth} from './rotate.js';
import {TABLET, has} from './device.js';

const STYLE = 'a13-landscape';
const TABLET_TURNED = 'a13-tablet-turned';
// mutter's transforms with the camera on the right (90) and on the left
// (270), as rotate.js names them
const CAMERA_RIGHT = 1;
const CAMERA_LEFT = 3;
// the quick settings' columns (GNOME's two), turned (the tablet: two
// either way, one column of 400 points anchored right; its screen is 720
// points tall when turned)
const QS_COLUMNS = 2;
const QS_TURNED_COLUMNS = TABLET ? QS_COLUMNS : 4;

export function isLandscape() {
    const monitor = Main.layoutManager.primaryMonitor;
    return !!monitor && monitor.width > monitor.height;
}

export class Landscape {
    constructor(injections) {
        // the screens' strip over the app grid: none
        const layout = Main.overview._overview.controls.layout_manager;
        injections.overrideMethod(layout.constructor.prototype, '_computeWorkspacesBoxForState',
            compute => function (state, ...args) {
                const box = compute.call(this, state, ...args);
                if (state === OverviewControls.ControlsState.APP_GRID)
                    box.set_size(box.get_width(), 0);
                return box;
            });
        // ... so in the app grid the screens are 0x0, and a 0x0 screen's
        // background (Shell.WorkspaceBackground) computes a NaN box that
        // Clutter refuses ("assertion '!isnan (box->x1) ...' failed"): it
        // kept the box of the last frame of the way in, and its shadow
        // stayed over the grid's right column (twin bugs/appgrid-ghost.md).
        // At rest in the app grid (GNOME's "fit all" mode, used there only)
        // the screens are not shown; on the way in and out they are.
        injections.overrideMethod(WorkspacesView.WorkspacesView.prototype, '_updateVisibility',
            update => function (...args) {
                update.call(this, ...args);
                if (this._fitModeAdjustment.value !== WorkspacesView.FitMode.ALL)
                    return;
                for (const workspace of this._workspaces)
                    workspace.hide();
            });
        // the thumbnails: never shown (an instance override, removed again
        // in destroy())
        this._thumbnails = Main.overview._overview.controls._thumbnailsBox ?? null;
        if (this._thumbnails) {
            this._thumbnails._updateShouldShow = function () {
                if (this._shouldShow === false)
                    return;
                this._shouldShow = false;
                this.notify('should-show');
            };
            this._thumbnails._updateShouldShow();
        }
        // (the tablet has no notch: no strip, no strut, on either side)
        if (has('notch')) {
            this._notch = new St.Widget({name: 'a13NotchArea', style_class: 'a13-safe-area', reactive: true});
            Main.layoutManager.addChrome(this._notch, {affectsStruts: true, trackFullscreen: true});
            const safeArea = Main.layoutManager.uiGroup.get_children().find(a => a.name === 'a13SafeArea');
            safeArea?.bind_property('opacity', this._notch, 'opacity', GObject.BindingFlags.SYNC_CREATE);
            Main.panel.connectObject('notify::height', () => this._placeNotch(), this);
        }
        Main.layoutManager.connectObject('monitors-changed', () => this._sync(), this);
        this._sync();
    }

    async _placeNotch() {
        const monitor = Main.layoutManager.primaryMonitor;
        let transform = 0;
        try {
            transform = await getTransform();
        } catch (e) {
            console.warn(`a13-phone: landscape: ${e.message}`);
        }
        if (!this._notch || !monitor)
            return;
        const top = Main.panel.height;
        const width = notchStripWidth();
        // (no strut in portrait; its visibility is the layout manager's:
        // trackFullscreen)
        if (!width || (transform !== CAMERA_LEFT && transform !== CAMERA_RIGHT)) {
            this._notch.set_size(0, 0);
            return;
        }
        const x = transform === CAMERA_LEFT ? monitor.x : monitor.x + monitor.width - width;
        this._notch.set_position(x, monitor.y + top);
        this._notch.set_size(width, monitor.height - top);
    }

    // (the tablet turned has the room: its overview, date menu and quick
    // settings keep their upright sizes)
    _actors() {
        if (TABLET)
            return [];
        return [Main.layoutManager.overviewGroup, Main.panel.statusArea.dateMenu?.menu.box,
            Main.panel.statusArea.quickSettings?.menu.box]
            .filter(Boolean);
    }

    // Turned, the quick settings in four columns: in two, the phone's
    // header, three sliders and eight toggles are 626 points tall at 125 %
    // in a screen 540 tall, the lower toggles off it. In four the sliders
    // go two by two beside the header, the toggles four by four
    // (stylesheet.css: the grid four toggles wide).
    _columns(landscape) {
        const layout = Main.panel.statusArea.quickSettings?.menu?._grid?.layout_manager;
        const n = landscape ? QS_TURNED_COLUMNS : QS_COLUMNS;
        if (layout && layout.nColumns !== n)
            layout.nColumns = n;
        layout?.layout_changed();
    }

    _sync() {
        const landscape = isLandscape();
        for (const actor of this._actors()) {
            if (landscape)
                actor.add_style_class_name(STYLE);
            else
                actor.remove_style_class_name(STYLE);
        }
        const date = Main.panel.statusArea.dateMenu?._date;
        if (date)
            date.visible = TABLET || !landscape;
        // (the tablet turned: its quick settings a little smaller, to fit
        // the 720 points of height; stylesheet.css)
        const qs = Main.panel.statusArea.quickSettings?.menu.box;
        if (TABLET && landscape)
            qs?.add_style_class_name(TABLET_TURNED);
        else
            qs?.remove_style_class_name(TABLET_TURNED);
        this._columns(landscape);
        Main.overview._overview.controls.layout_manager.layout_changed();
        if (this._notch)
            this._placeNotch();
    }

    destroy() {
        if (this._thumbnails) {
            delete this._thumbnails._updateShouldShow;
            this._thumbnails._updateShouldShow();
            this._thumbnails = null;
        }
        Main.layoutManager.disconnectObject(this);
        Main.panel.disconnectObject(this);
        this._notch?.destroy();
        this._notch = null;
        for (const actor of this._actors())
            actor.remove_style_class_name(STYLE);
        Main.panel.statusArea.quickSettings?.menu.box.remove_style_class_name(TABLET_TURNED);
        this._columns(false);
        const date = Main.panel.statusArea.dateMenu?._date;
        if (date)
            date.visible = true;
    }
}
