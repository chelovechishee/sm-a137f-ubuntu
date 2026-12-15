// SPDX-License-Identifier: GPL-2.0-or-later
// The windows in the overview, for a touch screen:
// - the close button of a window's preview stays shown (GNOME shows it
//   while the pointer hovers the preview, and a finger never hovers);
// - a swipe up on a preview closes the window, as on Android: the preview
//   follows the finger up and fades, and flies off once let go past a
//   quarter of its height (or flicked up); let go earlier, it springs
//   back. A drag sideways or down stays GNOME's drag, to another
//   workspace: the swipe only starts going up;
// - the window's × and its app's badge stay off the search field and the
//   dash (the designer's review 4 #19, review 5 #12): GNOME puts the ×
//   half above the window's top corner and the badge 30 % below its
//   bottom, and counts that room only between windows: with one window
//   the × lay over the search field's corner and the badge touched the
//   dash. The windows' area keeps room for them: the × TOP_GAP below the
//   search field, the badge BADGE_GAP above the dash.
// - the overview's windows are made once and kept (KeptWindows): GNOME
//   made its whole view of the screens anew at every opening of the
//   overview (a background and a preview per screen and window) and
//   destroyed it when the overview closed: on the phone most of the 60 ms
//   its opening took before its first moving frame.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WindowPreview from 'resource:///org/gnome/shell/ui/windowPreview.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

const BEGIN_THRESHOLD = 4;     // points up before the swipe starts (GNOME's
                               // drag starts at 8 in any direction)
const CLOSE_SHARE = 0.25;      // of the preview's height
const FLICK_VELOCITY = 0.5;    // points per ms, up
const FLICK_MIN = 24;          // points: a flick that short is a tap
const FADE_SHARE = 0.7;        // of the preview's height: fully faded
const RUBBER = 0.25;           // a pull down moves the preview this much
const FLY_MS = 200;
const BACK_MS = 250;
const STILL_OPEN_MS = 1500;    // the app did not close (it asks first): back
const TOP_GAP = 4;             // points: the × below the search field
const BADGE_GAP = 8;           // points: the badge above the dash (16 pixels)
const ICON_OVERLAP = 0.7;      // GNOME's: the badge's share over the window
const SPACING_RATIO = 0.02;    // GNOME's room between the overview's parts

// the close button shown unless GNOME has the overlay off (the overview
// moves, another workspace) or the preview is being dragged or swiped
function syncCross(preview) {
    const button = preview._closeButton;
    if (!button)
        return;
    const shown = preview.overlayEnabled && !preview.inDrag && !preview._a13Swiping &&
        preview._windowCanClose();
    if (shown) {
        button.remove_transition('opacity');
        button.opacity = 255;
        button.show();
    } else if (!preview._overlayShown) {
        button.remove_transition('opacity');
        button.hide();
    }
}

// a gesture's point: a Graphene.Point, or [x, y] as out arguments
function coords(point) {
    return Array.isArray(point) ? point.slice(-2) : [point.x, point.y];
}

// the previews with a swipe, for disable()
const swipes = new Map();

function setUp(preview) {
    preview.connectObject(
        'destroy', () => {
            if (preview._a13StillId)
                GLib.source_remove(preview._a13StillId);
            preview._a13StillId = 0;
            swipes.delete(preview);
        },
        'notify::overlay-enabled', () => syncCross(preview),
        'drag-end', () => syncCross(preview),
        'drag-cancelled', () => syncCross(preview),
        preview);
    syncCross(preview);

    const pan = new Clutter.PanGesture({
        name: 'a13-phone preview swipe',
        pan_axis: Clutter.PanAxis.Y,
        max_n_points: 1,
    });
    pan.set_begin_threshold(BEGIN_THRESHOLD);
    // up only; sideways and down are the drag to another workspace
    const swipeable = () => preview.overlayEnabled && !preview.inDrag &&
        preview._windowCanClose();
    const upward = (dx, dy) => dy < 0 && Math.abs(dy) > Math.abs(dx);
    pan.connect('may-recognize', () => {
        const delta = pan.get_accumulated_delta();
        return swipeable() && upward(delta.get_x(), delta.get_y());
    });
    // GNOME's drag, which may see the same motion first, leaves a move up
    // to the swipe
    const dnd = preview._draggable?._dndGesture;
    dnd?.connectObject('may-recognize', () => {
        if (dnd.get_n_points() !== 1 || !swipeable())
            return true;
        const [x0, y0] = coords(dnd.get_point_begin_coords(0));
        const [x, y] = coords(dnd.get_point_coords(0));
        return !upward(x - x0, y - y0);
    }, preview);
    pan.connect('recognize', () => {
        preview._a13Swiping = true;
        preview.remove_transition('translation-y');
        preview.remove_transition('opacity');
        preview.hideOverlay(false);
        syncCross(preview);
    });
    pan.connect('pan-update', () => {
        const dy = pan.get_accumulated_delta().get_y();
        const height = Math.max(1, preview.height);
        preview.translation_y = dy < 0 ? dy : dy * RUBBER;
        preview.opacity = 255 * (1 - Math.clamp(-dy / (height * FADE_SHARE), 0, 0.8));
    });
    pan.connect('end', () => {
        const dy = pan.get_accumulated_delta().get_y();
        const vy = pan.get_velocity().get_y();
        const height = Math.max(1, preview.height);
        if (-dy > height * CLOSE_SHARE || (vy < -FLICK_VELOCITY && -dy > FLICK_MIN))
            flyOff(preview, vy);
        else
            springBack(preview);
    });
    pan.connect('cancel', () => springBack(preview));
    preview.add_action(pan);
    swipes.set(preview, pan);
}

function springBack(preview) {
    preview.ease({
        translation_y: 0,
        opacity: 255,
        duration: BACK_MS,
        mode: Clutter.AnimationMode.EASE_OUT_BACK,
        onStopped: () => {
            preview._a13Swiping = false;
            syncCross(preview);
        },
    });
}

function flyOff(preview, velocity) {
    const [, y] = preview.get_transformed_position();
    const distance = y + preview.height + preview.translation_y;
    // as fast as the finger went, at least
    const duration = velocity < 0
        ? Math.clamp(distance / -velocity, 80, FLY_MS) : FLY_MS;
    preview.ease({
        translation_y: preview.translation_y - distance,
        opacity: 0,
        duration,
        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        onComplete: () => {
            if (preview._destroyed)
                return;
            preview._deleteAll();
            // the preview goes with its window; one still here asked first
            preview._a13StillId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, STILL_OPEN_MS, () => {
                preview._a13StillId = 0;
                springBack(preview);
                return GLib.SOURCE_REMOVE;
            });
        },
    });
}

// the windows' area less the × above and the badge below (GNOME's room
// above the area is at least 0.6 of its spacing, below it the spacing)
function keepRoom(box, preview) {
    const controls = Main.overview._overview?._controls;
    const spacing = Math.round((controls?.height ?? 0) * SPACING_RATIO);
    const [, closeHeight] = preview._closeButton.get_preferred_height(-1);
    const [, iconHeight] = preview._icon.get_preferred_height(-1);
    const top = Math.max(0, Math.ceil(closeHeight / 2 + TOP_GAP - Math.round(spacing * 0.6)));
    const bottom = Math.max(0, Math.ceil(iconHeight * (1 - ICON_OVERLAP) + BADGE_GAP - spacing));
    if (box.get_height() > 2 * (top + bottom)) {
        box.y1 += top;
        box.y2 -= bottom;
    }
}

// GNOME's view of the screens in the overview (WorkspacesDisplay's
// WorkspacesView: a Workspace per screen, a WindowPreview per window, each
// screen's background), kept while the overview is hidden: GNOME destroyed
// it as the overview closed (WorkspacesDisplay.vfunc_hide, from the
// controls' unmap) and made it anew as it opened (_updateWorkspacesViews).
// Kept, it stays up to date as GNOME's view does while shown: it follows
// the screens and windows that come and go. When the overview opens it is
// put back; what GNOME's leaving undid is set up again (each screen's
// watch on its windows' skip-taskbar), and its windows are checked once
// against what GNOME would show (a window's app id comes late on Wayland:
// Android's keyboard, android.js, is told apart by it). One monitor only;
// another monitor, a turn or a new monitor size: made anew, as GNOME does.
class KeptWindows {
    constructor() {
        const display = Main.overview?._overview?._controls?._workspacesDisplay;
        if (!display || typeof display._updateWorkspacesViews !== 'function' ||
            !Array.isArray(display._workspacesViews))
            return;
        this._display = display;
        this._kept = null;
        this._injections = new InjectionManager();
        const self = this;
        // (the controls' unmap hides the display, and its vfunc_hide
        // destroys the views it holds: they are taken out first)
        this._injections.overrideMethod(display, 'hide', hide => function (...args) {
            self._keep(this);
            return hide.call(this, ...args);
        });
        this._injections.overrideMethod(display, '_updateWorkspacesViews',
            update => function (...args) {
                if (self._putBack(this))
                    return undefined;
                self._drop();
                return update.call(this, ...args);
            });
        Main.layoutManager.connectObject('monitors-changed', () => this._drop(), this);
    }

    destroy() {
        if (!this._display)
            return;
        this._injections.clear();
        Main.layoutManager.disconnectObject(this);
        this._drop();
        this._display = null;
    }

    _monitorKey() {
        const monitors = Main.layoutManager.monitors;
        const m = Main.layoutManager.primaryMonitor;
        return monitors.length === 1 && m ? `${m.x},${m.y} ${m.width}x${m.height}` : null;
    }

    _keep(display) {
        const views = display._workspacesViews;
        const key = this._monitorKey();
        if (this._kept || !key || views.length !== 1)
            return;
        const [view] = views;
        if (!Array.isArray(view._workspaces))
            return;
        display._workspacesViews = [];
        this._kept = {view, key};
        view.connectObject('destroy', () => {
            if (this._kept?.view === view)
                this._kept = null;
        }, this);
    }

    _putBack(display) {
        const kept = this._kept;
        if (!kept || kept.key !== this._monitorKey() || display._workspacesViews.length ||
            kept.view.get_parent() !== display)
            return false;
        this._kept = null;
        kept.view.disconnectObject(this);
        display._primaryIndex = Main.layoutManager.primaryIndex;
        display._workspacesViews = [kept.view];
        kept.view.visible = display._primaryVisible;
        for (const workspace of kept.view._workspaces)
            this._resync(workspace);
        return true;
    }

    // a kept screen's windows as GNOME would make them now
    _resync(workspace) {
        if (!workspace._skipTaskbarSignals || !Array.isArray(workspace._windows))
            return;
        for (const preview of [...workspace._windows]) {
            const window = preview.metaWindow;
            if (!window || !workspace._isMyWindow(window) || !workspace._isOverviewWindow(window))
                workspace._doRemoveWindow(window);
            else if (!preview._a13Swiping)
                preview.set({translation_y: 0, opacity: 255});
        }
        for (const actor of global.get_window_actors()) {
            const window = actor.meta_window;
            if (!workspace._isMyWindow(window))
                continue;
            if (!workspace.containsMetaWindow(window)) {
                // (GNOME's own adding: its watch and its preview)
                workspace._doAddWindow(window);
            } else if (!workspace._skipTaskbarSignals.has(window)) {
                // GNOME's leaving dropped this watch: the same again
                workspace._skipTaskbarSignals.set(window,
                    window.connect('notify::skip-taskbar', () => {
                        if (window.skip_taskbar)
                            workspace._doRemoveWindow(window);
                        else
                            workspace._doAddWindow(window);
                    }));
            }
        }
        // (a window gone while hidden froze the layout for GNOME's pointer
        // check: the remaining windows take their places now)
        if (workspace._layoutFrozenId) {
            GLib.source_remove(workspace._layoutFrozenId);
            workspace._layoutFrozenId = 0;
        }
        if (workspace._container?.layout_manager)
            workspace._container.layout_manager.layout_frozen = false;
    }

    _drop() {
        const kept = this._kept;
        this._kept = null;
        if (!kept)
            return;
        kept.view.disconnectObject(this);
        kept.view.destroy();
    }
}

export class Previews {
    constructor() {
        this._kept = new KeptWindows();
        this._injections = new InjectionManager();
        const proto = WindowPreview.WindowPreview.prototype;
        // previews made from now on (the overview makes them as it opens)
        this._injections.overrideMethod(proto, '_init',
            init => function (...args) {
                init.call(this, ...args);
                setUp(this);
            });
        // room for the × and the badge (GNOME's spacing, of the
        // overview's height, is between the windows' area and the search
        // field above and the dash below)
        this._injections.overrideMethod(Workspace.WorkspaceLayout.prototype, '_adjustSpacingAndPadding',
            adjust => function (rowSpacing, colSpacing, containerBox) {
                const result = adjust.call(this, rowSpacing, colSpacing, containerBox);
                const box = result[2];
                const preview = this._sortedWindows?.[0];
                if (box && preview?._closeButton && preview._icon)
                    keepRoom(box, preview);
                return result;
            });
        // GNOME hides the button as the pointer leaves
        this._injections.overrideMethod(proto, 'hideOverlay',
            hideOverlay => function (animate) {
                hideOverlay.call(this, animate);
                syncCross(this);
            });
    }

    destroy() {
        this._kept.destroy();
        this._injections.clear();
        for (const [preview, pan] of swipes) {
            preview.disconnectObject(preview);
            preview.remove_action(pan);
            if (preview._a13StillId)
                GLib.source_remove(preview._a13StillId);
            preview._a13StillId = 0;
            preview.remove_all_transitions();
            preview.translation_y = 0;
            preview.opacity = 255;
            preview._a13Swiping = false;
        }
        swipes.clear();
    }
}
