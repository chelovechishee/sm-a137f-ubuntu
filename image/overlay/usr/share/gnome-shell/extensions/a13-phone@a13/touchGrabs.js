// SPDX-License-Identifier: GPL-2.0-or-later
// A drag whose finger another grab took away ends.
//
// What follows a finger here often holds the stage's grab while it does:
// GNOME's drag and drop (a window's preview in the overview, an app's icon
// in the grid), its sliders, the screenshot's frame, our menus' pull-down
// (unfold.js). When another grab comes over that one (the black cover at
// the ear, proximity.js; a system dialog; the lock screen), Clutter tells
// the holder nothing about the finger, no TOUCH_CANCEL either: only the
// grab's "revoked" changes. The finger's end then goes to the newcomer,
// and once that is gone the old grab is back, waiting for an end that will
// never come. The drag and drop's is a modal in ActionMode.NONE: the
// window stayed small where the finger had left it, no touch went
// anywhere, and the volume and power keys were filtered out, until the
// phone was restarted by force (12-22, three times, in calls).
//
// So: a revoked grab of a finger's is a finger lost, and the drag is
// undone at once, also when the finger is still down and the newcomer
// leaves soon (nobody sees what a finger does under a black screen; a drop
// or a close by a cheek would be a surprise). GNOME's drag flies back to
// where it began; a slider stays at the value it has reached.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

// lost() once another grab lies over `grab`; from an idle, not from inside
// Clutter's change of grabs (lost() dismisses grabs itself). It checks
// that `grab` is still its holder's: the drag may have ended meanwhile.
export function whenRevoked(grab, lost) {
    let pending = false;
    grab.connect('notify::revoked', () => {
        if (pending || !grab.is_revoked())
            return;
        pending = true;
        GLib.idle_add(GLib.PRIORITY_HIGH, () => {
            pending = false;
            lost();
            return GLib.SOURCE_REMOVE;
        });
    });
}

function note(text) {
    console.log(`a13-phone: touch grabs: ${text}`);
}

export class TouchGrabs {
    constructor() {
        this._injections = new InjectionManager();

        // (the draggable's class is not exported: from one made for it)
        const actor = new Clutter.Actor();
        const draggable = Object.getPrototypeOf(DND.makeDraggable(actor));
        actor.destroy();
        this._injections.overrideMethod(draggable, '_grabEvents', grabEvents => function (...args) {
            grabEvents.call(this, ...args);
            const grab = this._grab;
            if (!grab)
                return;
            whenRevoked(grab, () => {
                // (flying back already: that ends by itself)
                if (this._grab !== grab || this._animationInProgress)
                    return;
                note('a drag undone: another grab took its finger');
                this._cancelDrag(global.get_current_time());
            });
        });

        // (GNOME binds a slider's own handlers when it makes the slider, so
        // the sliders already there are reached by what those call)
        this._injections.overrideMethod(Slider.Slider.prototype, '_moveHandle', moveHandle => function (...args) {
            const grab = this._grab;
            if (grab && this._a13Watched !== grab) {
                this._a13Watched = grab;
                whenRevoked(grab, () => {
                    this._a13Watched = null;
                    if (this._grab !== grab)
                        return;
                    note('a slider let go: another grab took its finger');
                    this._onPanEnd();
                });
            }
            return moveHandle.call(this, ...args);
        });

        Main.screenshotUI?._areaSelector?.connectObject('drag-started', selector => {
            const grab = selector._dragGrab;
            if (!grab)
                return;
            whenRevoked(grab, () => {
                if (selector._dragGrab !== grab)
                    return;
                note('the screenshot\'s frame let go: another grab took its finger');
                selector.stopDrag();
            });
        }, this);
    }

    destroy() {
        this._injections.clear();
        Main.screenshotUI?._areaSelector?.disconnectObject(this);
    }
}
