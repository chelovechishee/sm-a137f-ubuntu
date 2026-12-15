// SPDX-License-Identifier: GPL-2.0-or-later
// Apps taken off the app grid by the person (an icon's long press ›
// «Скрыть»).
//
// A hidden app leaves the grid and its folders at once (the pages close
// up). It is still found by search, launched from there, from the dash
// when pinned, from notifications and anything else: only the grid and the
// folders leave it out. It comes back by:
// - its menu in the search results: «Показать в приложениях»;
// - «Скрытые», the grid's last item while at least one app is hidden: a
//   folder-like tile that opens the list of the hidden apps; a tap there
//   launches, a long press offers «Показать в приложениях».
//
// The list: org.a13.phone hidden-apps (desktop file ids), the person's
// dconf, as the stay and the lift switches. It is kept through reboots,
// Shell restarts and package upgrades; an id stays when its app is removed,
// so an app installed again is still hidden. It is not written into
// ~/.local/share/applications (NoDisplay copies would hide the app from
// search too and go stale when the package changes it).
//
// How the grid leaves them out: GNOME's AppDisplay and FolderView build
// their icons from the apps that ParentalControlsManager.shouldShowApp()
// lets through; while they build (and only then) our override of it says
// no to a hidden app. So no icon is made for it, the folders' categories
// skip it, and search, which asks the same function at other times, still
// finds it. A folder whose apps are all hidden leaves the grid with them,
// and comes back with the first one.
//
// «Скрытые» is our item at the end of the grid's last page (moved there
// after each of GNOME's rebuilds: its 'view-loaded'); it is never saved in
// GNOME's app-picker-layout. Its list is a dialog like a folder's, known
// to GNOME's AppDisplay as a folder dialog (addFolderDialog), so a page
// turn and back.js's Back close it as they close a folder.
//
// The cost: nothing at the grid's opening. A rebuild of the grid (an app
// installed, a folder changed) asks one Set per app more; a hide or a show
// rebuilds the grid once, as an app's install does.
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as AppMenu from 'resource:///org/gnome/shell/ui/appMenu.js';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as GrabHelper from 'resource:///org/gnome/shell/ui/grabHelper.js';
import * as IconGrid from 'resource:///org/gnome/shell/ui/iconGrid.js';
import * as Layout from 'resource:///org/gnome/shell/ui/layout.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Search from 'resource:///org/gnome/shell/ui/search.js';
import * as ParentalControlsManager from 'resource:///org/gnome/shell/misc/parentalControlsManager.js';

import {_} from './i18n.js';

const SCHEMA = 'org.a13.phone';
const KEY = 'hidden-apps';
// the grid's item; GNOME's ids are desktop file ids and folder ids
const TILE_ID = 'a13-hidden-apps';
// the tile's picture: four icons, each this part of the tile's icon
const PREVIEW_PART = 0.4;
// the list's card as a folder's (extension.js): width upright and turned,
// the room kept from the work area's edges
const CARD_WIDTH = 550;
const CARD_WIDE = 1120;
const CARD_MARGIN = 20;
const CARD_PAD_BOTTOM = 24;
const COLUMNS_UPRIGHT = 3;
// between the list's tiles (a folder's, extension.js)
const GAP = 4;
const OPEN_MS = 250;
const CLOSE_MS = 200;
const SHADE = new Cogl.Color({red: 0, green: 0, blue: 0, alpha: 204});
const NO_SHADE = new Cogl.Color({red: 0, green: 0, blue: 0, alpha: 0});
// a menu's close, at most, before the grid changes under it
const MENU_WAIT_MS = 1000;

function warn(what, e) {
    console.error(`a13-phone: hidden apps: ${what}: ${e?.message}\n${e?.stack}`);
}

function lookupSettings() {
    const schema = Gio.SettingsSchemaSource.get_default()?.lookup(SCHEMA, true);
    if (!schema?.has_key(KEY))
        return null;
    return new Gio.Settings({settings_schema: schema});
}

// where an app icon is: 'grid', 'folder', 'search', 'hidden' or null (the
// dash, anything else)
function placeOf(icon) {
    for (let actor = icon.get_parent(); actor; actor = actor.get_parent()) {
        if (actor instanceof AppDisplay.FolderView)
            return 'folder';
        if (actor instanceof AppDisplay.AppDisplay)
            return 'grid';
        if (actor instanceof HiddenDialog)
            return 'hidden';
        if (actor instanceof Search.SearchResultsView)
            return 'search';
        if (actor === Main.layoutManager.uiGroup)
            break;
    }
    return null;
}

// the grid's «Скрытые» item: a folder's look, no drag, no drop
const HiddenTile = GObject.registerClass(
class A13HiddenTile extends AppDisplay.AppViewItem {
    _init(owner) {
        super._init({
            style_class: 'overview-tile app-folder a13-hidden-tile',
            button_mask: St.ButtonMask.ONE,
            can_focus: true,
        }, false, false);
        this._owner = owner;
        this._id = TILE_ID;
        this._name = _('Hidden');
        this.icon = new IconGrid.BaseIcon(this._name, {
            createIcon: size => owner._preview(size),
            setSizeManually: true,
        });
        this.set_child(this.icon);
        this.label_actor = this.icon.label;
    }

    vfunc_clicked() {
        this._owner._open(this);
    }

    _canAccept() {
        return false;
    }
});

// the list of the hidden apps, over the grid as a folder is
const HiddenDialog = GObject.registerClass({
    Signals: {'open-state-changed': {param_types: [GObject.TYPE_BOOLEAN]}},
}, class A13HiddenDialog extends St.Bin {
    _init(owner) {
        super._init({
            visible: false,
            reactive: true,
            x_expand: true,
            y_expand: true,
            accessible_name: _('Hidden'),
        });
        this._owner = owner;
        this._isOpen = false;
        this._source = null;
        this._delegate = this;
        this.add_constraint(new Layout.MonitorConstraint({primary: true, workArea: true}));

        this._card = new St.BoxLayout({
            style_class: 'app-folder-dialog a13-hidden-card',
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: true,
        });
        this._card.set_pivot_point(0.5, 0.5);
        this.set_child(this._card);

        this._head = new St.BoxLayout({style_class: 'folder-name-container'});
        this._head.add_child(new St.Label({
            style_class: 'folder-name-label',
            text: _('Hidden'),
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
        }));
        this._card.add_child(this._head);

        this._layout = new Clutter.GridLayout({
            column_spacing: GAP,
            row_spacing: GAP,
            orientation: Clutter.Orientation.HORIZONTAL,
        });
        this._grid = new St.Viewport({
            style_class: 'icon-grid a13-hidden-grid',
            layout_manager: this._layout,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
        });
        this._scroll = new St.ScrollView({
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
            child: this._grid,
        });
        this._card.add_child(this._scroll);

        // a tap beside the card closes it
        const click = new Clutter.ClickGesture();
        click.connect('may-recognize', () => {
            const coords = click.get_coords_abs();
            const [ok, x, y] = this.transform_stage_point(coords.x, coords.y);
            return ok && !this._card.allocation.contains(x, y);
        });
        click.connect('recognize', () => this.popdown());
        this.add_action(click);

        global.focus_manager.add_group(this);
        this._grab = new GrabHelper.GrabHelper(this, {actionMode: Shell.ActionMode.POPUP});
        this.connect('destroy', () => {
            if (this._isOpen) {
                this._isOpen = false;
                this._grab?.ungrab({actor: this});
            }
            this._owner._back?._detach(this);
            this._grab = null;
        });
    }

    // the icons of `apps` (Shell.App), in rows that fit the card
    fill(apps) {
        this._grid.destroy_all_children();
        const monitor = Main.layoutManager.primaryMonitor;
        const area = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
        if (!monitor || !area)
            return;
        const landscape = monitor.width > monitor.height;
        const width = Math.min(landscape ? CARD_WIDE : CARD_WIDTH, area.width - 2 * CARD_MARGIN);
        // (the tiles as the grid's, of a fixed size: their own is known
        // only once they are shown)
        const iconSize = this._owner._iconSize();
        const tile = this._owner._tileSize();
        const columns = landscape
            ? Math.max(COLUMNS_UPRIGHT, Math.floor((width - 2 * CARD_MARGIN + GAP) / (tile + GAP)))
            : COLUMNS_UPRIGHT;
        apps.forEach((app, i) => {
            const icon = new AppDisplay.AppIcon(app, {isDraggable: false, expandTitleOnHover: false});
            icon.icon.setIconSize(iconSize);
            icon.set_size(tile, tile);
            this._layout.attach(icon, i % columns, Math.floor(i / columns), 1, 1);
        });
        const rows = Math.ceil(apps.length / columns);
        this._card.width = width;
        const [, head] = this._head.get_preferred_height(width);
        this._card.height = Math.min(area.height - 2 * CARD_MARGIN,
            head + rows * tile + (rows - 1) * GAP + CARD_PAD_BOTTOM);
    }

    get count() {
        return this._grid.get_n_children();
    }

    popup(source) {
        if (this._isOpen || !this._grab)
            return;
        this._isOpen = this._grab.grab({
            actor: this,
            focus: this._card,
            onUngrab: () => this.popdown(),
        });
        if (!this._isOpen)
            return;
        this._source = source;
        this.get_parent()?.set_child_above_sibling(this, null);
        this.remove_all_transitions();
        this._card.remove_all_transitions();
        this.background_color = NO_SHADE;
        this._card.set({opacity: 0, scale_x: 0.85, scale_y: 0.85});
        this.show();
        this.ease({
            background_color: SHADE,
            duration: OPEN_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        this._card.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            duration: OPEN_MS,
            mode: Clutter.AnimationMode.EASE_OUT_EXPO,
        });
        this._owner._back?._attach(this);
        this.emit('open-state-changed', true);
    }

    popdown() {
        if (!this._isOpen)
            return;
        this._isOpen = false;
        this._grab?.ungrab({actor: this});
        this._owner._back?._detach(this);
        this.ease({
            background_color: NO_SHADE,
            duration: CLOSE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        this._card.ease({
            opacity: 0,
            scale_x: 0.9,
            scale_y: 0.9,
            duration: CLOSE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => {
                if (!this._isOpen)
                    this.hide();
            },
        });
        this.emit('open-state-changed', false);
    }
});

export class HiddenApps {
    // back: back.js's Back (its edge swipe works on the list), or null
    constructor(back) {
        this._back = back ?? null;
        this._settings = lookupSettings();
        this._view = Main.overview._overview?._controls?._appDisplay ?? null;
        if (!this._settings || !this._view?._pageManager)
            return;
        this._hidden = new Set(this._settings.get_strv(KEY));
        this._scoped = 0;
        this._tile = null;
        this._tileKey = '';
        this._dialog = null;
        this._waitMenu = null;
        this._waitId = 0;
        this._injections = new InjectionManager();
        this._filter();
        this._menus();
        this._keepOutOfLayout();
        this._view.connectObject('view-loaded', () => this._keepLast(), this);
        this._settings.connectObject(`changed::${KEY}`, () => this._changed(), this);
        Main.overview.connectObject('hiding', () => this._dialog?.popdown(), this);
        Main.layoutManager.connectObject('monitors-changed', () => this._dialog?.popdown(), this);
        if (this._hidden.size)
            this._refresh();
    }

    // GNOME's grid and folders build without the hidden apps
    _filter() {
        const self = this;
        const parental = ParentalControlsManager.getDefault();
        this._injections.overrideMethod(parental, 'shouldShowApp',
            shouldShowApp => function (appInfo) {
                if (self._scoped > 0) {
                    try {
                        if (self._hidden.has(appInfo?.get_id()))
                            return false;
                    } catch {
                        // (an invalid file name: GNOME's own check drops it)
                    }
                }
                return shouldShowApp.call(this, appInfo);
            });
        this._injections.overrideMethod(AppDisplay.FolderView.prototype, '_loadApps',
            loadApps => function (...args) {
                self._scoped++;
                try {
                    return loadApps.call(this, ...args);
                } finally {
                    self._scoped--;
                }
            });
        this._injections.overrideMethod(AppDisplay.AppDisplay.prototype, '_loadApps',
            loadApps => function (...args) {
                // (a folder emptied earlier stays shown until the list below
                // leaves it out: GNOME destroys a hidden one here and then
                // fails to take it off the grid, a throw)
                if (this === self._view) {
                    try {
                        self._unhideEmptyFolders(this);
                    } catch (e) {
                        warn('folders', e);
                    }
                }
                let icons;
                self._scoped++;
                try {
                    icons = loadApps.call(this, ...args);
                } finally {
                    self._scoped--;
                }
                if (this !== self._view)
                    return icons;
                try {
                    return self._afterLoad(this, icons);
                } catch (e) {
                    warn('load', e);
                    return icons;
                }
            });
    }

    _unhideEmptyFolders(view) {
        for (const [id, item] of view._items) {
            if (item instanceof AppDisplay.FolderIcon && !item.visible &&
                item.view?.getAllItems().length === 0 && id === item.id)
                item.visible = true;
        }
    }

    // GNOME's list of items: without empty folders, with our tile last
    _afterLoad(view, icons) {
        const out = icons.filter(icon => {
            if (icon === view._placeholder || icon === this._tile)
                return false;
            if (!(icon instanceof AppDisplay.FolderIcon) || icon.view?.getAllItems().length > 0)
                return true;
            view._folderIcons = view._folderIcons.filter(f => f !== icon);
            // (one made just now and not on the grid: GNOME's own would be
            // gone already; one on the grid: GNOME's rebuild takes it off)
            if (view._items.get(icon.id) !== icon)
                icon.destroy();
            return false;
        });
        const apps = this._hiddenApps();
        if (apps.length) {
            if (!this._tile) {
                this._tile = new HiddenTile(this);
                this._tile.connect('destroy', () => {
                    this._tile = null;
                    this._tileKey = '';
                });
                this._tileKey = apps.map(app => app.get_id()).join();
            }
            const key = apps.map(app => app.get_id()).join();
            if (key !== this._tileKey) {
                this._tileKey = key;
                this._tile.icon.update();
            }
            out.push(this._tile);
        }
        if (view._placeholder && icons.includes(view._placeholder))
            out.push(view._placeholder);
        return out;
    }

    // the hidden apps that are installed and allowed, by name
    _hiddenApps() {
        const system = Shell.AppSystem.get_default();
        const parental = ParentalControlsManager.getDefault();
        const apps = [];
        for (const id of this._hidden) {
            const app = system.lookup_app(id);
            if (app && parental.shouldShowApp(app.get_app_info()))
                apps.push(app);
        }
        return apps.sort((a, b) => a.get_name().localeCompare(b.get_name()));
    }

    // the tile's picture: the first four hidden apps
    _preview(size) {
        const layout = new Clutter.GridLayout({row_homogeneous: true, column_homogeneous: true});
        const picture = new St.Widget({
            layout_manager: layout,
            x_align: Clutter.ActorAlign.CENTER,
            style: `width: ${size}px; height: ${size}px;`,
        });
        const part = Math.floor(PREVIEW_PART * size);
        let apps = [];
        try {
            apps = this._hiddenApps().slice(0, 4);
        } catch (e) {
            warn('preview', e);
        }
        const rtl = picture.get_text_direction() === Clutter.TextDirection.RTL;
        for (let i = 0; i < 4; i++) {
            const cell = new St.Bin({style: `width: ${part}px; height: ${part}px;`});
            if (apps[i])
                cell.child = apps[i].create_icon_texture(part);
            const column = i % 2;
            layout.attach(cell, rtl ? 1 - column : column, Math.floor(i / 2), 1, 1);
        }
        return picture;
    }

    // the grid's icon size, for the list's icons
    _iconSize() {
        const layout = this._view?._grid?.layout_manager;
        return layout?._iconSize > 0 ? layout._iconSize
            : layout?.fixedIconSize > 0 ? layout.fixedIconSize : 96;
    }

    // the grid's tiles' size (points)
    _tileSize() {
        let size = 0;
        try {
            size = this._view?._grid?.layout_manager?._getChildrenMaxSize() ?? 0;
        } catch {
            size = 0;
        }
        return size > 0 ? size : 155;
    }

    // the tile at the end of the last page (GNOME places an item it has no
    // saved place for on the second page)
    _keepLast() {
        try {
            const tile = this._tile;
            const view = this._view;
            if (!tile || view._items.get(TILE_ID) !== tile)
                return;
            const pages = view._grid.layout_manager._pages;
            const last = pages?.[pages.length - 1]?.children;
            if (!last || last[last.length - 1] === tile)
                return;
            view._moveItem(tile, -1, -1);
        } catch (e) {
            warn('last', e);
        }
    }

    // GNOME saves the grid's order (app-picker-layout) at a drag's end:
    // without our tile
    _keepOutOfLayout() {
        const manager = this._view._pageManager;
        let proto = Object.getPrototypeOf(manager);
        let accessor = null;
        while (proto && !accessor) {
            accessor = Object.getOwnPropertyDescriptor(proto, 'pages');
            proto = Object.getPrototypeOf(proto);
        }
        if (!accessor?.get || !accessor?.set)
            return;
        Object.defineProperty(manager, 'pages', {
            configurable: true,
            get() {
                return accessor.get.call(this);
            },
            set(pages) {
                try {
                    pages = pages.map(page => {
                        if (!(TILE_ID in page))
                            return page;
                        const rest = {...page};
                        delete rest[TILE_ID];
                        return rest;
                    });
                } catch (e) {
                    warn('layout', e);
                }
                accessor.set.call(this, pages);
            },
        });
        this._pagesShadowed = true;
    }

    // «Скрыть» / «Показать в приложениях» in an app icon's menu
    _menus() {
        const self = this;
        this._injections.overrideMethod(AppMenu.AppMenu.prototype, 'open',
            open => function (...args) {
                try {
                    if (this.sourceActor instanceof AppDisplay.AppIcon)
                        self._menuItem(this, this.sourceActor);
                } catch (e) {
                    warn('menu', e);
                }
                return open.call(this, ...args);
            });
    }

    _menuItem(menu, icon) {
        const id = icon.app?.get_id();
        const place = placeOf(icon);
        const hidden = this._hidden.has(id);
        let hide = null;
        if ((place === 'grid' || place === 'folder') && !hidden)
            hide = true;
        else if ((place === 'search' || place === 'hidden') && hidden)
            hide = false;
        let item = menu._a13HideItem;
        if (!item) {
            if (hide === null)
                return;
            item = new PopupMenu.PopupMenuItem('');
            const items = menu._getMenuItems();
            const after = items.indexOf(menu._toggleFavoriteItem);
            menu.addMenuItem(item, after >= 0 ? after + 1 : undefined);
            item.connect('activate', () => {
                try {
                    this._toggle(menu, item._a13Id, item._a13Hide);
                } catch (e) {
                    warn('toggle', e);
                }
            });
            menu._a13HideItem = item;
            // (GNOME keeps an icon's menu when the icon goes: this one goes
            // with it, as the icon does after a hide or a show)
            icon.connect('destroy', () => GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                try {
                    if (menu.isOpen)
                        menu.close(BoxPointer.PopupAnimation.NONE);
                    menu.destroy();
                } catch (e) {
                    warn('menu gone', e);
                }
                return GLib.SOURCE_REMOVE;
            }));
        }
        item.visible = hide !== null;
        if (hide === null)
            return;
        item._a13Id = id;
        item._a13Hide = hide;
        item.label.text = hide ? _('Hide from apps') : _('Show in apps');
    }

    // the list changes now; the grid after the menu has closed
    _toggle(menu, id, hide) {
        if (!id)
            return;
        const list = this._settings.get_strv(KEY).filter(other => other !== id);
        if (hide)
            list.push(id);
        this._wait(menu);
        this._settings.set_strv(KEY, list);
    }

    _wait(menu) {
        this._endWait();
        this._waitMenu = menu;
        menu.connectObject('menu-closed', () => this._endWait(true), this);
        this._waitId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, MENU_WAIT_MS, () => {
            this._waitId = 0;
            this._endWait(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    _endWait(refresh = false) {
        if (this._waitId) {
            GLib.source_remove(this._waitId);
            this._waitId = 0;
        }
        const waited = this._waitMenu;
        this._waitMenu = null;
        waited?.disconnectObject(this);
        if (waited && refresh)
            this._refresh();
    }

    _changed() {
        this._hidden = new Set(this._settings.get_strv(KEY));
        if (!this._waitMenu)
            this._refresh();
    }

    // the grid, the folders' pictures and the list again
    _refresh() {
        const view = this._view;
        if (!view)
            return;
        // an open folder whose apps are all hidden now: closed first (the
        // folder leaves the grid)
        const dialog = view._currentDialog;
        if (dialog instanceof AppDisplay.AppFolderDialog && dialog._isOpen && !this._refreshing) {
            const ids = dialog._view?.getAllItems().map(item => item.id) ?? [];
            if (ids.length && ids.every(id => this._hidden.has(id))) {
                this._refreshing = true;
                let done = false;
                const run = () => {
                    if (done)
                        return;
                    done = true;
                    this._refreshing = false;
                    this._refresh();
                };
                dialog.popdown(run);
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, MENU_WAIT_MS, () => {
                    run();
                    return GLib.SOURCE_REMOVE;
                });
                return;
            }
        }
        try {
            view._redisplay();
        } catch (e) {
            warn('grid', e);
        }
        for (const folder of view._folderIcons ?? []) {
            try {
                folder.icon.update();
            } catch (e) {
                warn('folder', e);
            }
        }
        this._syncDialog();
    }

    _syncDialog() {
        const dialog = this._dialog;
        if (!dialog?._isOpen)
            return;
        try {
            const apps = this._hiddenApps();
            if (!apps.length) {
                dialog.popdown();
                return;
            }
            dialog.fill(apps);
        } catch (e) {
            warn('list', e);
        }
    }

    _open(tile) {
        try {
            const apps = this._hiddenApps();
            if (!apps.length)
                return;
            if (!this._dialog) {
                this._dialog = new HiddenDialog(this);
                this._view.addFolderDialog(this._dialog);
            }
            this._dialog.fill(apps);
            this._dialog.popup(tile);
        } catch (e) {
            warn('open', e);
        }
    }

    destroy() {
        if (!this._injections)
            return;
        this._endWait();
        this._settings?.disconnectObject(this);
        Main.overview.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        this._view?.disconnectObject(this);
        this._injections.clear();
        this._injections = null;
        if (this._pagesShadowed) {
            delete this._view._pageManager.pages;
            this._pagesShadowed = false;
        }
        this._dialog?.destroy();
        this._dialog = null;
        this._hidden = new Set();
        // the grid with every app again (our tile goes: GNOME's list has
        // it no more)
        try {
            this._view?._redisplay();
        } catch (e) {
            warn('grid back', e);
        }
        this._tile?.destroy();
        this._tile = null;
    }
}
