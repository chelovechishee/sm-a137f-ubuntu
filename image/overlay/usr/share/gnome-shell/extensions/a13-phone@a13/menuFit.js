// SPDX-License-Identifier: GPL-2.0-or-later
// An app icon's long-press menu stays fully on the screen (the grid, the
// folders, the search results, the dash, our «Скрытые» list).
//
// Why it went off: GNOME opens an overview icon's menu at the icon's side
// (St.Side.LEFT: the menu to the right of the icon). It turns it to the
// other side only when the menu fits there, and it never moves the menu
// sideways to keep it on the screen. The menu is at least 15em wide
// (.popup-menu), 397 points at text size 1.4, while the phone upright is
// 540 points wide: no column has 397 points beside it, so every menu ran
// off the right edge (the third column's too: 369 points to its left).
// Also .app-menu lets a menu grow to 27.25em (long window titles), more than
// the screen's width, and a running app's menu with its windows and actions
// can be taller than the work area turned (448 points).
//
// So:
// - the menu above the icon (St.Side.BOTTOM, as GNOME's dash has it),
//   centred on it and kept inside the work area sideways by GNOME's own
//   code; GNOME puts it under the icon when there is no room above;
// - at most the work area's width (an inline max-width, set when it
//   changes: a turn, another text size);
// - after GNOME's placing, the box is moved into the work area if any edge
//   is still out (the arrow's corner cases, no room above or below);
// - a menu taller than the work area scrolls: its content goes into a
//   scroll view then (only that menu, the first time it is too tall), its
//   height the work area's less the box's own frame (learnt on the next
//   frame when the first guess was over).
//
// The cost: nothing while the grid opens or scrolls; at a long press a few
// comparisons, once per menu an override of its _reposition.
import Meta from 'gi://Meta';
import St from 'gi://St';

import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as AppMenu from 'resource:///org/gnome/shell/ui/appMenu.js';

// points between the menu and the work area's sides (above and below, the
// work area's edge itself: the bars; a margin there pushed a menu over its
// icon when GNOME had placed it just right)
const MARGIN = 8;

function warn(what, e) {
    console.error(`a13-phone: menu fit: ${what}: ${e?.message}\n${e?.stack}`);
}

function workArea() {
    const index = Main.layoutManager.primaryIndex;
    return index >= 0 ? Main.layoutManager.getWorkAreaForMonitor(index) : null;
}

function cssScale() {
    return St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
}

export class MenuFit {
    constructor() {
        this._boxes = new Set();
        const injections = this._injections = new InjectionManager();
        const fit = this;
        // the side, before GNOME makes the icon's menu (it keeps the side
        // the menu was made with)
        injections.overrideMethod(AppDisplay.AppIcon.prototype, 'popupMenu',
            popupMenu => function (...args) {
                try {
                    if (this._popupMenuSide === St.Side.LEFT || this._popupMenuSide === St.Side.RIGHT)
                        this._popupMenuSide = St.Side.BOTTOM;
                    if (this._menu)
                        fit._side(this._menu);
                } catch (e) {
                    warn('side', e);
                }
                return popupMenu.call(this, ...args);
            });
        // the width and the placing at each opening (the menu's items are
        // up to date by then: hiddenApps.js updates its own before)
        injections.overrideMethod(AppMenu.AppMenu.prototype, 'open',
            open => function (...args) {
                try {
                    if (this.sourceActor instanceof AppDisplay.AppIcon)
                        fit._prepare(this);
                } catch (e) {
                    warn('prepare', e);
                }
                return open.call(this, ...args);
            });
    }

    // a menu made before the extension started
    _side(menu) {
        const bp = menu._boxPointer;
        if (!bp || bp._userArrowSide === St.Side.BOTTOM || bp._userArrowSide === St.Side.TOP)
            return;
        menu._arrowSide = St.Side.BOTTOM;
        bp._userArrowSide = St.Side.BOTTOM;
        bp._arrowSide = St.Side.BOTTOM;
    }

    _prepare(menu) {
        const bp = menu._boxPointer;
        const area = workArea();
        if (!bp || !area)
            return;
        this._side(menu);
        const scale = cssScale();
        const width = Math.max(0, area.width - 2 * MARGIN);
        const height = Math.max(0, area.height);
        const style = `max-width: ${(width / scale).toFixed(1)}px;`;
        if (bp.style !== style)
            bp.style = style;
        if (!this._boxes.has(bp)) {
            this._boxes.add(bp);
            bp.connectObject('destroy', () => this._boxes.delete(bp), this);
            const fit = this;
            bp._reposition = function (box) {
                Object.getPrototypeOf(this)._reposition.call(this, box);
                try {
                    fit._keepIn(this, box, menu);
                } catch (e) {
                    warn('place', e);
                }
            };
        }
        // a menu that was too tall: its scroll view's height for this turn
        // (less what the box adds around it: its frame, the arrow's room)
        if (menu._a13Scroll) {
            const room = Math.max(0, height - (menu._a13Around ?? 0));
            const max = `max-height: ${(room / scale).toFixed(1)}px;`;
            if (menu._a13Scroll.style !== max)
                menu._a13Scroll.style = max;
        }
    }

    // the box inside the work area (box: in the menu's parent's
    // coordinates, GNOME's _reposition has set its origin)
    _keepIn(bp, box, menu) {
        const area = bp._workArea ?? workArea();
        const parent = bp.get_parent();
        if (!area || !parent)
            return;
        const [px, py] = parent.get_transformed_position();
        const w = box.get_width();
        const h = box.get_height();
        const clamp = (v, lo, size, room, margin) => (size > room - 2 * margin
            ? lo + margin
            : Math.min(Math.max(v, lo + margin), lo + room - margin - size));
        const x = clamp(box.x1 + px, area.x, w, area.width, MARGIN);
        const y = clamp(box.y1 + py, area.y, h, area.height, 0);
        if (x !== box.x1 + px || y !== box.y1 + py)
            box.set_origin(Math.round(x - px), Math.round(y - py));
        // too tall: scrolled, or the scroll view shorter by what is over
        // (after this allocation: no new layout within one)
        if (h > area.height && !this._scrollLater) {
            const over = h - area.height;
            this._scrollLater = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
                this._scrollLater = 0;
                try {
                    if (menu._a13Scroll) {
                        menu._a13Around = (menu._a13Around ?? 0) + over;
                        this._prepare(menu);
                    } else {
                        this._scroll(menu);
                    }
                } catch (e) {
                    warn('scroll', e);
                }
                return false;
            });
        }
    }

    // the menu's content into a scroll view, the card's look on the view
    // (its corners and frame stay put while the items scroll)
    _scroll(menu) {
        const bp = menu._boxPointer;
        const content = menu.box;
        if (!bp?.bin || !content || menu._a13Scroll || content.get_parent() !== bp.bin)
            return;
        const scroll = new St.ScrollView({
            style_class: 'popup-menu-content a13-menu-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
        });
        bp.bin.set_child(null);
        content.remove_style_class_name('popup-menu-content');
        content.add_style_class_name('a13-menu-scrolled');
        scroll.set_child(content);
        bp.bin.set_child(scroll);
        menu._a13Scroll = scroll;
        this._prepare(menu);
        bp.queue_relayout();
    }

    destroy() {
        this._injections?.clear();
        this._injections = null;
        if (this._scrollLater) {
            global.compositor.get_laters().remove(this._scrollLater);
            this._scrollLater = 0;
        }
        for (const bp of this._boxes) {
            delete bp._reposition;
            bp.style = null;
            bp.disconnectObject(this);
        }
        this._boxes.clear();
    }
}

