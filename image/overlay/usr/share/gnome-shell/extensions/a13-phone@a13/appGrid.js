// SPDX-License-Identifier: GPL-2.0-or-later
// The overview's app grid on a narrow screen, at every text size.
//
// GNOME counts the grid's rows and columns from the first tile's size,
// but lays every tile out in a square as large as the largest tile
// (IconGridLayout._getChildrenMaxSize): a two-line name makes a tile
// 129 points tall at 125 % (135 at 140 %, 143 at 160 %) where the first
// tile, "Календарь" in one line, is 104. Six rows were counted and six
// rows of 129 did not fit: GNOME squeezed the gaps to 4-12 points. At
// 160 % the first tile's width left room for two columns only, beside
// the 72 points GNOME keeps at either side for the page arrows.
// GNOME also keeps the pages the user's layout (app-picker-layout) had:
// apps moved into folders leave holes, and while there are two pages new
// apps go to the second. On the phone (11-29) page 1 held five apps and
// page 2 twelve, at every text size, with a page arrow at the right edge.
// Here:
// - no page arrows (the dots under the grid and a swipe turn the pages),
//   and SIDE points at either side instead of the arrows' 72;
// - as many columns (three at most upright) and rows as squares of the
//   real tile size fit, GAP points apart at least (the rest of the page is
//   spread between them, as GNOME does; one row or column at the top or
//   in the middle); counted again when the text size changes;
// - the apps moved forward to fill the pages, in their order, after each
//   rebuild of the grid and each change of its rows or columns: one page
//   whenever they fit, an emptied page dropped. The layout setting is not
//   written (a drag and drop saves what is shown, as in GNOME);
// - the icons at a fixed size: GRID_ICON (84 points) upright (the owner
//   12-12: GNOME's 64 looked small, with the round icons even more),
//   GNOME's largest grid size (Main.defaultIconSize, 64 points) turned,
//   where two rows of 84 do not fit. GNOME takes a smaller size whenever
//   two rows of the larger do not fit the page, and the page is shorter
//   while the dots under the grid show, that is while there are two
//   pages. Turned, with more apps than one page of 64-point tiles holds
//   (18 on the twin, 8 x 2 a page), that was a loop, three frames a
//   round for as long as the grid was up (12-08, "the all-apps tab goes
//   mad, flickering"): two pages -> dots -> page 272 points tall instead
//   of 288 -> GNOME's 48-point icons -> 10 columns -> one page -> no dots
//   -> 288 -> 64-point icons -> 8 columns -> two pages ... With the size
//   fixed, a shorter page can only give fewer rows, so more pages, and
//   the dots stay: it settles at once. (Turned at 160 % text, where two
//   rows of 64-point tiles do not fit, the grid has one row: the same
//   sizes as upright, as landscape.js wants.)
// The dash (council 2): the favourites only, in their fixed places, at
// DASH_ICON points upright (128 pixels on the phone; the owner 12-12: a
// third larger than the 48 before, the pill taller, stylesheet.css) and
// DASH_ICON_TURNED turned (the dash has 80 points of height there), at
// every text size. GNOME added every running app after the favourites and made
// all the icons smaller as they came (64 -> 44 pixels with 12 apps, 32 with
// 13): a tap where an app had just been opened another (the ergonomist's
// wrong launch). The running apps are in the overview's windows. Only if
// the favourites do not fit the width at that size does GNOME's own
// sizing come back.
//
// The apps' names (the grid, the folders, the search results), see
// GridNames below.
//
// Opening an app from its icon and its closing: launch.js,
// made here.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import Pango from 'gi://Pango';

import * as IconGrid from 'resource:///org/gnome/shell/ui/iconGrid.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import {LaunchMotion} from './launch.js';
import {TABLET, pick} from './device.js';

const SIDE = 16;
const GAP = 4;
const UPRIGHT_COLS = 3;
// the dash's icons, points: upright, turned (GNOME's Main.iconSizes has
// 48 and 64); the tablet: 64 either way (12 mm; tablet council 1, #5)
const DASH_ICON = 64;
const DASH_ICON_TURNED = pick(48, 64);
// the grid's icons upright, points (turned: Main.defaultIconSize); the
// tablet: 64 points (12 mm) either way
const GRID_ICON = pick(84, 64);
// the tablet's grid (council 1, #9): at most 5 x 6 upright, 8 x 3 turned
const TABLET_GRID = {upright: [5, 6], turned: [8, 3]};

function upright() {
    const monitor = Main.layoutManager.primaryMonitor;
    return !monitor || monitor.width <= monitor.height;
}
// an app's name: at most this wide, in its font's em (stylesheet.css has
// the same max-width for the label)
const NAME_EM = 7;

// The app grid mapped while the overview is up and idle, and only then.
// GNOME sets the grid's visibility at each step of a state change from
// where the change began and where it ends: one that left the overview from
// the grid ended with the grid still visible, so the next opening of the
// overview at its windows mapped the whole grid again, every page, icon and
// folder, in its first frame (on the twin 4 of the 9-12 ms that opening
// took; the phone, about 4 times slower, showed its first moving frame
// 60-80 ms after the tap); one that left from the windows hid it, so the
// grid's opening mapped it in its first frame. Here the grid is hidden
// once the overview is gone, and shown again once the overview is up and
// touch has been still for GRID_IDLE_MS: below the screen (GNOME's place
// for it outside the grid's state), so nothing paints it, but it is mapped
// and laid out when the grid is asked for. While the overview goes it
// stays as it is (no unmapping in the closing's first frame).
const GRID_IDLE_MS = 250;

class GridReady {
    constructor(view) {
        const controls = Main.overview._overview?._controls;
        if (!view || typeof controls?._updateAppDisplayVisibility !== 'function')
            return;
        this._view = view;
        this._monitor = global.backend.get_core_idle_monitor();
        this._timeoutId = 0;
        this._watch = 0;
        this._injections = new InjectionManager();
        this._injections.overrideMethod(controls, '_updateAppDisplayVisibility',
            update => function (...args) {
                if (Main.overview.animationInProgress && !Main.overview.visibleTarget &&
                    !this._searchController?.searchActive)
                    return;
                update.call(this, ...args);
            });
        Main.overview.connectObject(
            'shown', () => this._soon(),
            'hiding', () => this._stop(),
            'hidden', () => {
                this._stop();
                if (view.visible && !Main.overview.visible)
                    view.hide();
            }, this);
    }

    destroy() {
        if (!this._view)
            return;
        this._stop();
        this._injections.clear();
        Main.overview.disconnectObject(this);
        this._view = null;
    }

    _soon() {
        this._stop();
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_LOW, GRID_IDLE_MS, () => {
            this._timeoutId = 0;
            if (this._monitor.get_idletime() >= GRID_IDLE_MS) {
                this._show();
            } else {
                this._watch = this._monitor.add_idle_watch(GRID_IDLE_MS, () => {
                    this._unwatch();
                    this._show();
                });
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _show() {
        const controls = Main.overview._overview?._controls;
        if (!this._view || this._view.visible || !Main.overview.visible ||
            Main.overview.animationInProgress || controls?._searchController?.searchActive)
            return;
        this._view.show();
    }

    _unwatch() {
        if (this._watch)
            this._monitor.remove_watch(this._watch);
        this._watch = 0;
    }

    _stop() {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
        this._unwatch();
    }
}

export class AppGridFit {
    constructor() {
        this._dash = new FixedDash();
        this._launch = Main.sessionMode.isGreeter ? null : new LaunchMotion();
        const view = Main.overview._overview?._controls?._appDisplay;
        this._ready = Main.sessionMode.isGreeter ? null : new GridReady(view);
        this._view = view;
        this._layout = view?._grid?.layout_manager;
        this._arrows = view?._appGridLayout;
        if (!this._layout || !this._arrows || !view._redisplay) {
            this._view = null;
            return;
        }
        const layout = this._layout;
        const arrows = this._arrows;
        this._align = [layout.pageHalign, layout.pageValign];
        this._fixedIconSize = layout.fixedIconSize;
        layout.fixedIconSize = upright() || TABLET ? GRID_ICON : Main.defaultIconSize;
        arrows._getIndicatorsWidth = () => SIDE;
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

        const count = (length, padding, child) => Math.max(1,
            Math.floor((length - padding + GAP) / (child + GAP)));
        const fill = () => this._fill();
        const adapt = layout.adaptToSize;
        layout.adaptToSize = function (width, height) {
            // the icons' size for the orientation (the page's size
            // changes when the screen turns), then GNOME's: the icon
            // size, and its own counts
            const size = upright() || TABLET ? GRID_ICON : Main.defaultIconSize;
            if (this.fixedIconSize !== size)
                this.fixedIconSize = size;
            adapt.call(this, width, height);
            const child = this._getChildrenMaxSize();
            if (!(child > 0))
                return;
            const pad = this.pagePadding;
            let cols = count(width, pad.left + pad.right, child);
            let rows = count(height, pad.top + pad.bottom, child);
            if (TABLET) {
                const [most, mostRows] = upright() ? TABLET_GRID.upright : TABLET_GRID.turned;
                cols = Math.min(cols, most);
                rows = Math.min(rows, mostRows);
            } else if (upright()) {
                cols = Math.min(cols, UPRIGHT_COLS);
            }
            // (GNOME spreads the room over n - 1 gaps: with one row or
            // column that divides by zero, NaN allocations, a crash; GNOME
            // itself never counts fewer than two)
            const halign = cols > 1 ? Clutter.ActorAlign.FILL : Clutter.ActorAlign.CENTER;
            const valign = rows > 1 ? Clutter.ActorAlign.FILL : Clutter.ActorAlign.START;
            if (this.pageHalign !== halign)
                this.pageHalign = halign;
            if (this.pageValign !== valign)
                this.pageValign = valign;
            if (cols === this.columns_per_page && rows === this.rows_per_page)
                return;
            this.columns_per_page = cols;
            this.rows_per_page = rows;
            // GNOME moves the surplus on before the next frame when its own
            // counts changed; for ours, the same
            if (this._updateIconSizesLaterId === 0) {
                this._updateIconSizesLaterId = global.compositor.get_laters().add(
                    Meta.LaterType.BEFORE_REDRAW, () => {
                        this._updateIconSizesLaterId = 0;
                        this._updatePages();
                        return GLib.SOURCE_REMOVE;
                    });
            }
        };
        const update = layout._updatePages;
        layout._updatePages = function () {
            update.call(this);
            fill();
        };
        const redisplay = view._redisplay;
        view._redisplay = function (...args) {
            redisplay.call(this, ...args);
            fill();
        };

        // the tiles' size follows the text size; GNOME counts again only
        // when the page's size changes
        this._theme = St.ThemeContext.get_for_stage(global.stage);
        this._theme.connectObject('changed', () => this._recount(), this);
        this._recount();
        fill();
    }

    // (a page short of items takes them from the next one, and that one
    // from the one after it, on; an emptied page is dropped)
    _fill() {
        const layout = this._layout;
        const pages = layout?._pages;
        if (!pages || pages.length < 2)
            return;
        const before = pages.map(page => page.children.length).join();
        for (let i = 0; i < layout._pages.length - 1; i++)
            layout._fillItemVacancies(i);
        if (layout._pages.map(page => page.children.length).join() !== before) {
            layout.layout_changed();
            // (on a page that is gone)
            const view = this._view;
            if (view._grid.currentPage >= view._grid.nPages)
                view.goToPage(view._grid.nPages - 1, false);
        }
    }

    _recount() {
        if (!this._layout)
            return;
        this._layout._pageWidth = 0;
        this._view._grid.queue_relayout();
    }

    destroy() {
        this._ready?.destroy();
        this._ready = null;
        this._launch?.destroy();
        this._launch = null;
        this._dash?.destroy();
        this._dash = null;
        this._theme?.disconnectObject(this);
        this._theme = null;
        if (!this._view)
            return;
        const view = this._view;
        delete view._redisplay;
        for (const name of ['_getIndicatorsWidth', '_syncPageIndicatorsVisibility'])
            delete this._arrows[name];
        for (const name of ['adaptToSize', '_updatePages'])
            delete this._layout[name];
        this._arrows._syncPageIndicatorsVisibility(false);
        [this._layout.pageHalign, this._layout.pageValign] = this._align;
        this._layout.fixedIconSize = this._fixedIconSize;
        this._layout._pageWidth = 0;
        view._grid.queue_relayout();
        this._view = this._layout = this._arrows = null;
    }
}

// The dash: favourites only, at DASH_ICON (see the top). GNOME's Dash
// lists `this._appSystem.get_running()` after the favourites in its
// redisplay (bound when it was made, so it is not replaced: what it asks
// for is), and sizes the icons in _adjustIconSize.
class FixedDash {
    constructor() {
        // (no overview at the login screen)
        const dash = Main.overview?._overview?.dash;
        if (!dash?._box || !dash._appSystem || !dash._adjustIconSize) {
            this._dash = null;
            return;
        }
        this._dash = dash;
        this._appSystem = dash._appSystem;
        dash._appSystem = {get_running: () => []};
        const adjust = dash._adjustIconSize;
        dash._adjustIconSize = function () {
            if (!fixedIconSize(this))
                adjust.call(this);
        };
        dash._queueRedisplay();
    }

    destroy() {
        const dash = this._dash;
        if (!dash)
            return;
        this._dash = null;
        dash._appSystem = this._appSystem;
        delete dash._adjustIconSize;
        dash._queueRedisplay();
    }
}

// the dash's icons at DASH_ICON (turned DASH_ICON_TURNED) if they fit its
// width (GNOME's sums: the tiles' padding and spacing out of the width); false: they do not
function fixedIconSize(dash) {
    const items = dash._box.get_children().filter(actor =>
        actor.child?._delegate?.icon && !actor.animatingOut);
    items.push(dash._showAppsIcon);
    if (dash._maxWidth === -1 || dash._maxHeight === -1)
        return true;
    const themeNode = dash.get_theme_node();
    const box = new Clutter.ActorBox({x1: 0, y1: 0, x2: dash._maxWidth, y2: 42});
    const content = themeNode.get_content_box(box);
    const spacing = themeNode.get_length('spacing');
    const size = upright() ? DASH_ICON : DASH_ICON_TURNED;
    // An item added while the dash is off the stage (favourites changed
    // under the lock screen) has no texture yet (BaseIcon makes it on its
    // first style change): measure an icon that has one; with none, set
    // the size and let the next redisplay measure (a throw here stopped
    // the shell's deferred work: the new favourite and the app grid's
    // new apps were never shown)
    const button = items.find(item => item.child._delegate.icon.icon)?.child;
    if (!button) {
        for (const item of items)
            item.child._delegate.icon.setIconSize(size);
        return true;
    }
    const icon = button._delegate.icon;
    icon.icon.ensure_style();
    const [, , iconWidth] = icon.icon.get_preferred_size();
    const [, , buttonWidth] = button.get_preferred_size();
    const room = content.x2 - content.x1 - items.length * (buttonWidth - iconWidth) -
        (items.length - 1) * spacing - dash._background.get_theme_node().get_horizontal_padding();
    if (room / items.length < size)
        return false;
    if (dash.iconSize === size)
        return true;
    dash.iconSize = size;
    dash.emit('icon-size-changed');
    for (const item of items)
        item.child._delegate.icon.setIconSize(size);
    if (dash._separator)
        dash._separator.height = size;
    return true;
}

// The apps' names in the grid, the folders and the search results:
// - always a box of two lines, so every tile of a row is as tall and the
//   icons line up at the top (a one-line name had a smaller tile, set
//   lower: three label baselines in one row, the designer's review 5 #12);
// - the words that fit the width on the first line, the rest on the
//   second, cut at its end; a word is never split (it was, with a hyphen:
//   «Калькулят-ор», «Обновлен-ие»): a first word too long for the line
//   stands alone there and is cut («Калькулят…»).
// ClutterText cannot do this itself (with wrapping and ellipsizing both
// on it measures one line), so the break is put in the text: each line
// is a paragraph that ellipsizes on its own.
// The width is what the icon's square box leaves the name when the name
// has two lines (GNOME's icon box is a square as wide as it is tall, the
// image over the name), and at most NAME_EM of the font: never measured
// from the box itself. In the search results the box was as wide as its
// name, and splitting by its width made the name flip between one and two
// lines every frame (each split changed the box): a relayout on every
// frame for as long as results showed, and a tap on a result never
// landed, its box never keeping an allocation (ergonomist review 3 #11,
// review 5). With the two lines fixed, the box no longer depends on the
// split.
function nameWidth(label, layout, font) {
    const node = label.get_theme_node();
    let width = node.get_max_width();
    if (!(width > 0)) {
        // (points at the text scale's resolution, or pixels)
        const size = font.get_size() / Pango.SCALE;
        const dpi = Clutter.get_default_backend().get_resolution();
        width = Math.round(NAME_EM * (font.get_size_is_absolute() ? size : size * dpi / 72));
    }
    let icon = label.get_parent();
    while (icon && !(icon instanceof IconGrid.BaseIcon))
        icon = icon.get_parent();
    const box = label.get_parent();
    const image = icon?._iconBin;
    if (!image || !box?.layout_manager)
        return width;
    layout.set_text('Ag', -1);
    const line = layout.get_pixel_size()[1];
    const iconNode = icon.get_theme_node();
    const square = image.get_preferred_height(-1)[1] + box.layout_manager.spacing +
        2 * line + node.get_vertical_padding() + iconNode.get_vertical_padding();
    const inside = square - iconNode.get_horizontal_padding() - node.get_horizontal_padding();
    return Math.max(1, Math.floor(Math.min(width, inside)));
}

function splitName(label, name) {
    const font = label.get_theme_node().get_font();
    const layout = Pango.Layout.new(label.clutter_text.get_pango_context());
    layout.set_font_description(font);
    const width = nameWidth(label, layout, font);
    const fits = text => {
        layout.set_text(text, -1);
        return layout.get_pixel_size()[0] <= width;
    };
    const words = name.trim().split(/\s+/);
    let n = 0;
    while (n < words.length && fits(words.slice(0, n + 1).join(' ')))
        n++;
    // (a first word too long for the line: alone, and cut there)
    n = Math.max(1, n);
    return `${words.slice(0, n).join(' ')}\n${words.slice(n).join(' ')}`;
}

// St makes every label keep its text as an image (Clutter's offscreen
// redirect, always: st_label_init). An icon's name is painted again each
// time the grid is shown (the grid is hidden in between): one offscreen
// render pass per name, 13 on the first page, a separate pass each on the
// phone's GPU, for a few glyphs that cost less drawn straight. The names
// are drawn straight; an image only while one is faded (Clutter's
// default).
function nameLines(label) {
    if (label._a13Name === undefined)
        label._a13Name = label.text;
    label.set_offscreen_redirect(Clutter.OffscreenRedirect.AUTOMATIC_FOR_OPACITY);
    const text = label.clutter_text;
    text.line_wrap = false;
    text.ellipsize = Pango.EllipsizeMode.END;
    text.line_alignment = Pango.Alignment.CENTER;
    const update = () => {
        if (!label.get_stage())
            return;
        const shown = splitName(label, label._a13Name);
        if (label.text !== shown) {
            label._a13Shown = shown;
            label.text = shown;
        }
    };
    label.connectObject(
        'style-changed', update,
        'notify::text', () => {
            // GNOME's own change of the name
            if (label.text !== label._a13Shown) {
                label._a13Name = label.text;
                update();
            }
        }, nameLines);
    update();
}

function oneLine(label) {
    label.disconnectObject(nameLines);
    label.set_offscreen_redirect(Clutter.OffscreenRedirect.ALWAYS);
    if (label._a13Name !== undefined && label.text !== label._a13Name)
        label.text = label._a13Name;
    delete label._a13Name;
    delete label._a13Shown;
}

// the labels of the icons under `actor`
function forIcons(actor, fn) {
    if (!actor)
        return;
    if (actor instanceof IconGrid.BaseIcon) {
        if (actor.label)
            fn(actor.label);
        return;
    }
    for (const child of actor.get_children())
        forIcons(child, fn);
}

// extension.js makes it in enable() (it replaces its _twoLineNames)
export class GridNames {
    constructor() {
        this._injections = new InjectionManager();
        this._injections.overrideMethod(IconGrid.BaseIcon.prototype, '_init',
            init => function (...args) {
                init.call(this, ...args);
                if (this.label)
                    nameLines(this.label);
            });
        forIcons(Main.layoutManager.overviewGroup, nameLines);
    }

    destroy() {
        this._injections.clear();
        forIcons(Main.layoutManager.overviewGroup, oneLine);
    }
}
