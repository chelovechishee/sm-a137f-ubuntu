// SPDX-License-Identifier: GPL-2.0-or-later
// The quick settings and the top bar's indicators for a phone:
// - one «Поворот» tile: GNOME's «Автоповорот» tile is hidden (rotate.js's
//   tile has the choices);
// - the mobile tile is «Сеть» (GNOME's «Мобильная / Мобильное
//   широкополосное» was cut at every text size), its second line the
//   network's state from ModemManager (a13-mm): the operator, «Роуминг»,
//   «Нет SIM-карты», «SIM-карта заблокирована», «Поиск сети»;
// - «Не беспокоить» is a plain on/off tile (the user, 11-30: no "until
//   7:00"; an older "until" left in the Shell's state is cleared);
// - «Фонарик» with its brightness (torch.js);
// - the power button of the top row opens the power menu, «Выключить»
//   and «Перезагрузить» (powerMenu.js; GNOME's menu under it showed only
//   «Ждущий режим» on the phone);
// - the three sliders' tracks start and end at the same x: the brightness
//   row keeps the column of the volume's menu arrow free (the volume
//   keeps it too when it has no other device to offer), the text size's
//   letters sit in the icon and arrow columns (textSize.js);
// - turned, the sliders are one column (with the battery and the buttons
//   above them) and the tiles the other, two to a row; the panel is in the
//   middle of the screen (extension.js), a submenu slides over the tiles
//   (unfold.js);
// - top bar: the volume's icon only when the sound is off, the battery's
//   percent never cut, the cellular network: bars, «R» while roaming,
//   «Нет SIM», «SIM заблокирована», and «Нет сети» when there is no
//   connection at all (Wi-Fi off or out of reach, no mobile data);
// - a warning at 15 % and at 10 % of the battery, once each while it
//   discharges;
// - the panel never taller than the screen's work area: the tiles and
//   sliders are in a scroll view that a finger drags (a large text size
//   turned made the panel's bottom unreachable).
// - the Wi-Fi list's spinner turns only for its first search after the
//   list opens: GNOME searched again every 15 s with the spinner turning
//   each time (1.5-3 s), and a turning spinner has the screen painted at
//   every frame (the twin: 75 frames a second with nothing else
//   changing); the later searches still refresh the list, quietly.
//   Closing the list stops the spinner at once (the search under way went
//   on turning it in the closed menu, which still painted). The warm-up's
//   opening of the list (warmup.js) searches nothing.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';

import {openPowerMenu} from './powerMenu.js';
import {Torch} from './torch.js';
import {has} from './device.js';
import {_, fmt} from './i18n.js';

const T = {
    network: _('Network'),
    roaming: _('Roaming'),
    noSim: _('No SIM card'),
    noSimShort: _('No SIM'),
    locked: _('SIM card locked'),
    lockedShort: _('SIM locked'),
    searching: _('Searching'),
    noService: _('No service'),
    off: _('Off'),
    noNetwork: _('No network'),
    power: _('Power Off'),
    battery: _('Battery low'),
    batteryLeft: n => fmt(_('%d%% left. Plug in the charger.'), n),
    touchVibra: _('Vibration'),
    touchVibraSub: _('on touch'),
};

// (the timed «Не беспокоить» of before kept its end here)
const DND_STATE = 'a13-phone-dnd-until';
const BATTERY_WARN = [15, 10];
const UPOWER_DISCHARGING = 2;

const MM = 'org.freedesktop.ModemManager1';
const MM_MODEM = `${MM}.Modem`;
const MM_3GPP = `${MM}.Modem.Modem3gpp`;
// ModemManager's states and reasons (ModemManager-enums.h)
const STATE_FAILED = -1;
const STATE_LOCKED = 2;
const STATE_DISABLED = 3;
const STATE_SEARCHING = 7;
const STATE_REGISTERED = 8;
const FAILED_SIM_MISSING = 2;
const LOCK_NONE = 1;
const REG_HOME = 1;
const REG_ROAMING = 5;
const BARS = ['none', 'weak', 'ok', 'good', 'excellent'];

// the cellular network as the person needs to know it
export class Cellular {
    constructor(onChange) {
        this._onChange = onChange;
        this._cancel = new Gio.Cancellable();
        this.status = null;
        Gio.DBusObjectManagerClient.new_for_bus(Gio.BusType.SYSTEM,
            Gio.DBusObjectManagerClientFlags.NONE, MM, '/org/freedesktop/ModemManager1',
            null, this._cancel, (o, result) => {
                try {
                    this._manager = Gio.DBusObjectManagerClient.new_for_bus_finish(result);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.warn(`a13-phone: cellular: ${e.message}`);
                    return;
                }
                this._manager.connectObject(
                    'object-added', () => this._sync(),
                    'object-removed', () => this._sync(),
                    'interface-added', () => this._sync(),
                    'interface-removed', () => this._sync(),
                    'interface-proxy-properties-changed', () => this._sync(),
                    'notify::name-owner', () => this._sync(),
                    this);
                this._sync();
            });
    }

    _sync() {
        this.status = this._read();
        this._onChange(this.status);
    }

    _read() {
        if (!this._manager?.name_owner)
            return null;
        const object = this._manager.get_objects().find(o => o.get_interface(MM_MODEM));
        if (!object)
            return null;
        const modem = object.get_interface(MM_MODEM);
        const gpp = object.get_interface(MM_3GPP);
        const prop = (proxy, name) => proxy?.get_cached_property(name)?.deepUnpack();
        const state = prop(modem, 'State') ?? 0;
        const reason = prop(modem, 'StateFailedReason') ?? 0;
        const unlock = prop(modem, 'UnlockRequired') ?? LOCK_NONE;
        const [quality = 0] = prop(modem, 'SignalQuality') ?? [];
        const registration = prop(gpp, 'RegistrationState') ?? 0;
        const tech = prop(modem, 'AccessTechnologies') ?? 0;
        const operator = prop(gpp, 'OperatorName') ?? '';
        if (state === STATE_FAILED && reason === FAILED_SIM_MISSING)
            return {kind: 'nosim'};
        if (state === STATE_LOCKED || (unlock > LOCK_NONE && state < STATE_REGISTERED))
            return {kind: 'locked'};
        if (state === STATE_DISABLED)
            return {kind: 'off'};
        if (state >= STATE_REGISTERED &&
            (registration === REG_HOME || registration === REG_ROAMING)) {
            const bars = quality <= 0 ? 0 : Math.min(4, 1 + Math.floor(quality / 25));
            return {kind: 'ok', bars, roaming: registration === REG_ROAMING, operator,
                generation: generationOf(tech)};
        }
        if (state === STATE_SEARCHING || state >= STATE_REGISTERED)
            return {kind: 'searching'};
        return {kind: 'noservice'};
    }

    destroy() {
        this._cancel.cancel();
        this._manager?.disconnectObject(this);
        this._manager = null;
    }
}

// ModemManager's access technologies (bits) as the generation people know
function generationOf(tech) {
    if (tech & (1 << 15))
        return '5G';
    if (tech & (1 << 14))
        return '4G';
    if (tech & 0x3fe0)
        return '3G';
    if (tech & 0x1e)
        return '2G';
    return '';
}

// the line under «Сеть»
function networkSubtitle(status) {
    switch (status?.kind) {
    case 'ok':
        return [status.roaming ? T.roaming : status.operator, status.generation]
            .filter(Boolean).join(' · ') || null;
    case 'nosim':
        return T.noSim;
    case 'locked':
        return T.locked;
    case 'off':
        return T.off;
    case 'searching':
        return T.searching;
    case 'noservice':
        return T.noService;
    default:
        return null;
    }
}

const CellularIndicator = GObject.registerClass(
class A13CellularIndicator extends QuickSettings.SystemIndicator {
    _init() {
        super._init();
        this._icon = this._addIndicator();
        this._label = new St.Label({
            style_class: 'a13-cellular-label',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this.add_child(this._label);
        this._none = new St.Label({
            style_class: 'a13-cellular-label',
            text: T.noNetwork,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._none.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this.add_child(this._none);
        this._icon.visible = false;
    }

    sync(status, connected) {
        let icon = null;
        let label = null;
        switch (status?.kind) {
        case 'ok':
            icon = `network-cellular-signal-${BARS[status.bars]}-symbolic`;
            label = status.roaming ? 'R' : null;
            break;
        case 'nosim':
            icon = 'network-cellular-disabled-symbolic';
            label = T.noSimShort;
            break;
        case 'locked':
            icon = 'network-cellular-disabled-symbolic';
            label = T.lockedShort;
            break;
        case 'searching':
        case 'noservice':
            icon = 'network-cellular-signal-none-symbolic';
            break;
        case 'off':
            icon = 'network-cellular-offline-symbolic';
            break;
        }
        this._icon.visible = !!icon;
        if (icon)
            this._icon.icon_name = icon;
        this._label.visible = !!label;
        if (label)
            this._label.text = label;
        // nothing reaches the internet (and no SIM line says why already)
        this._none.visible = !connected && !label;
    }
});

// «Вибрация при нажатии»: the ticks of haptics.js on or off. The setting is
// feedbackd's own per-app profile of org.a13.Phone ("silent" = off; the
// same as `a13-ringtone touch on|off`), no schema of ours.
const FEEDBACKD_APP = 'org.sigxcpu.feedbackd.application';

// a scroll view no taller than its cap (actor pixels; none: Infinity)
const CapScroll = GObject.registerClass(
class A13CapScroll extends St.ScrollView {
    constructor(params) {
        super(params);
        this._a13Cap = Infinity;
    }

    setCap(cap) {
        // (a room not known yet, NaN: no cap, as a max-height of "NaNpx"
        // was no rule)
        if (!Number.isFinite(cap))
            cap = Infinity;
        if (cap === this._a13Cap)
            return;
        this._a13Cap = cap;
        this.queue_relayout();
    }

    vfunc_get_preferred_height(forWidth) {
        const [min, natural] = super.vfunc_get_preferred_height(forWidth);
        return [Math.min(min, this._a13Cap), Math.min(natural, this._a13Cap)];
    }
});

const TouchVibraToggle = GObject.registerClass(
class TouchVibraToggle extends QuickSettings.QuickToggle {
    _init(settings) {
        super._init({
            title: T.touchVibra,
            subtitle: T.touchVibraSub,
            // (Adwaita has no input-touchscreen-symbolic: the tile showed
            // an empty square; our own drawing)
            gicon: Gio.FileIcon.new(Gio.File.new_for_uri(import.meta.url).get_parent()
                .get_child('icons').get_child('a13-vibrate-symbolic.svg')),
            toggleMode: false,
        });
        this._settings = settings;
        this._settings.connectObject('changed::profile', () => this._sync(), this);
        this.connect('clicked', () => {
            if (this.checked)
                this._settings.set_string('profile', 'silent');
            else
                this._settings.reset('profile');
        });
        this._sync();
    }

    _sync() {
        this.checked = this._settings.get_string('profile') !== 'silent';
    }

    destroy() {
        this._settings?.disconnectObject(this);
        this._settings = null;
        super.destroy();
    }
});

const TouchVibra = GObject.registerClass(
class TouchVibra extends QuickSettings.SystemIndicator {
    _init(settings) {
        super._init();
        this.quickSettingsItems.push(new TouchVibraToggle(settings));
        Main.panel.statusArea.quickSettings.addExternalIndicator(this);
    }

    destroy() {
        this.quickSettingsItems.forEach(item => item.destroy());
        this.quickSettingsItems = [];
        super.destroy();
    }
});

export class QsPhone {
    constructor() {
        this._qs = Main.panel.statusArea.quickSettings;
        this._grid = this._qs?.menu?._grid;
        if (!this._grid)
            return;
        this._adopted = new Map();
        this._grid.connectObject(
            'child-added', (g, child) => {
                this._adopt(child);
                this._watchChild(child);
                this._arrangeSoon();
            },
            'child-removed', () => this._arrangeSoon(), this);
        for (const child of this._grid.get_children()) {
            this._adopt(child);
            this._watchChild(child);
        }
        // the indicators GNOME makes later (network, bluetooth...)
        this._lateId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
            this._lateId = 0;
            this._grid?.get_children().forEach(c => this._adopt(c));
            this._powerButton();
            return GLib.SOURCE_REMOVE;
        });
        Main.layoutManager.connectObject('monitors-changed', () => this._arrange(), this);
        this._arrange();
        this._capPanel();
        this._topBar();
        this._dnd();
        this._battery();
        // (the tablet: no vibrator, no torch; device.js)
        if (has('touchVibra'))
            this._touchVibra();
        if (has('torch'))
            this._torch = new Torch();
        // (GNOME makes its system row after the other indicators: also
        // tried 3 s later and at every opening)
        this._powerButton();
        this._qs.menu.connectObject('open-state-changed', (_menu, open) => {
            if (open)
                this._powerButton();
        }, this);
    }

    // the top row's power button: the power menu (GNOME's button stays,
    // hidden: its menu's items follow gnome-session's CanShutdown, which
    // left only «Ждущий режим» on the phone)
    _powerButton() {
        if (this._power || !this._grid)
            return;
        const row = this._qs._system?._systemItem?.child;
        const gnome = row?.get_children().find(c => c.constructor?.name === 'ShutdownItem');
        if (!row || !gnome)
            return;
        this._gnomePower = gnome;
        const hide = () => {
            if (gnome.visible)
                gnome.hide();
        };
        gnome.connectObject('notify::visible', hide, this);
        hide();
        this._power = new St.Button({
            style_class: 'icon-button',
            can_focus: true,
            child: new St.Icon({icon_name: 'system-shutdown-symbolic'}),
            accessible_name: T.power,
        });
        this._power.connect('clicked', () => {
            Main.panel.closeQuickSettings();
            openPowerMenu();
        });
        row.insert_child_above(this._power, gnome);
    }

    _touchVibra() {
        if (!Gio.SettingsSchemaSource.get_default()?.lookup(FEEDBACKD_APP, true))
            return;
        this._vibra = new TouchVibra(new Gio.Settings({
            schema_id: FEEDBACKD_APP,
            path: '/org/sigxcpu/feedbackd/application/org-a13-phone/',
        }));
    }

    destroy() {
        if (!this._grid)
            return;
        if (this._lateId)
            GLib.source_remove(this._lateId);
        this._lateId = 0;
        this._grid.disconnectObject(this);
        this._grid.get_children().forEach(c => c.disconnectObject(this._watched ?? {}));
        if (this._arrangeId)
            global.compositor.get_laters().remove(this._arrangeId);
        this._arrangeId = 0;
        Main.layoutManager.disconnectObject(this);
        this._arrange(true);
        this._uncapPanel();
        for (const undo of this._adopted.values())
            undo();
        this._adopted.clear();
        this._cellular?.destroy();
        this._cellular = null;
        this._nmClient?.disconnectObject(this);
        this._nmClient = null;
        this._indicator?.destroy();
        this._indicator = null;
        for (const undo of this._undoTop ?? [])
            undo();
        this._undoTop = [];
        this._upowerCancel?.cancel();
        this._upower?.disconnectObject(this);
        this._upower = null;
        this._source?.destroy();
        this._source = null;
        this._vibra?.destroy();
        this._vibra = null;
        this._qs.menu.disconnectObject(this);
        this._torch?.destroy();
        this._torch = null;
        this._power?.destroy();
        this._power = null;
        if (this._gnomePower) {
            this._gnomePower.disconnectObject(this);
            this._gnomePower._sync?.();
            this._gnomePower = null;
        }
        this._grid = null;
    }

    // a tile shown or hidden changes the turned order
    _watchChild(child) {
        child.connectObject('notify::visible', () => this._arrangeSoon(), this._watched ??= {});
    }

    _arrangeSoon() {
        if (!this._landscape || this._arrangeId)
            return;
        this._arrangeId = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._arrangeId = 0;
            this._arrange();
            return GLib.SOURCE_REMOVE;
        });
    }

    // a tile or slider GNOME (or an indicator) added
    _adopt(child) {
        if (this._adopted.has(child))
            return;
        const name = child.constructor?.name;
        let undo = null;
        // (GNOME's «Сеть» of a modem: none on a device without calls,
        // whatever ModemManager finds there)
        if (name === 'RotationToggle' || (name === 'NMModemToggle' && !has('cellular'))) {
            const hide = () => {
                if (child.visible)
                    child.hide();
            };
            child.connectObject('notify::visible', hide, this);
            hide();
            undo = () => {
                child.disconnectObject(this);
                child._sync?.();
            };
        } else if (name === 'NMModemToggle') {
            child.connectObject('notify::title', () => this._syncModemTile(), this);
            child.connectObject('notify::subtitle', () => this._syncModemTile(), this);
            this._modemTile = child;
            this._syncModemTile();
            undo = () => {
                child.disconnectObject(this);
                this._modemTile = null;
                child._sync?.();
            };
        } else if (name === 'DoNotDisturbToggle') {
            this._dndTile = child;
            this._syncDndTile();
            undo = () => {
                this._dndTile = null;
                child.subtitle = null;
            };
        } else if (name === 'NMWirelessToggle' && child._scanningSpinner &&
                   typeof child._scanDevice === 'function') {
            undo = this._quietScans(child);
        } else if (name === 'BrightnessItem' && child._menuButton) {
            // the arrow's column kept, empty
            const button = child._menuButton;
            const keep = () => {
                if (!button.visible)
                    button.show();
            };
            button.set({opacity: 0, reactive: false});
            button.connectObject('notify::visible', keep, this);
            keep();
            undo = () => {
                button.disconnectObject(this);
                button.set({opacity: 255, reactive: true, visible: child.menuEnabled});
            };
        } else if ((name === 'OutputStreamSlider' || name === 'InputStreamSlider') &&
                   child._menuButton) {
            // the arrow's column kept also when there is no other device
            // to choose (the tablet without headphones: its volume track
            // ran into the column and was longer than the others, 12-14)
            const button = child._menuButton;
            const keep = () => {
                const on = !!child.menuEnabled;
                button.set({opacity: on ? 255 : 0, reactive: on});
                if (!button.visible)
                    button.show();
            };
            button.connectObject('notify::visible', keep, this);
            child.connectObject('notify::menu-enabled', keep, this);
            keep();
            undo = () => {
                button.disconnectObject(this);
                child.disconnectObject(this);
                button.set({opacity: 255, reactive: true, visible: child.menuEnabled});
            };
        } else {
            return;
        }
        this._adopted.set(child, undo);
    }

    // the Wi-Fi searches: the spinner for the first after the list opens
    _quietScans(tile) {
        const spinner = tile._scanningSpinner;
        const qsMenu = this._qs.menu;
        let searches = 0;
        // (GNOME's own handler, connected first, has started the first
        // search by now; this one runs after it)
        tile.menu.connectObject('open-state-changed', (m, open) => {
            if (!open) {
                searches = 0;
                spinner.stop();
            }
        }, this);
        tile._scanDevices = async function () {
            if (qsMenu._a13WarmUp || !this._client?.wireless_enabled)
                return;
            if (searches++ === 0) {
                await Object.getPrototypeOf(this)._scanDevices.call(this);
                return;
            }
            await Promise.all([...this._items.keys()].map(d => this._scanDevice(d)));
        };
        return () => {
            tile.menu.disconnectObject(this);
            delete tile._scanDevices;
        };
    }

    _syncModemTile() {
        const tile = this._modemTile;
        if (!tile || this._syncingModem)
            return;
        this._syncingModem = true;
        if (tile.title !== T.network)
            tile.title = T.network;
        const subtitle = networkSubtitle(this._cellular?.status);
        if (subtitle && tile.subtitle !== subtitle)
            tile.subtitle = subtitle;
        else if (!subtitle && tile.subtitle && tile.subtitle.length > 14)
            tile.subtitle = null;
        this._syncingModem = false;
    }

    // Turned: the sliders (and the battery row) one column, the tiles the
    // other, two to a row: GNOME's grid of four columns lays its children
    // out row by row, a slider over two columns, a tile over one; so the
    // children are put in the order [left, tile, tile, left, tile, tile...].
    // Tiles left over once the left column has run out (the phone: nine
    // tiles beside four rows) keep to their column: an empty spacer over
    // the two left columns in each such row (GNOME's layout fills rows in
    // order: the ninth tile, «Поворот», went to the left under the
    // sliders).
    // Upright GNOME's order comes back: the battery row and the sliders
    // first, then the tiles (each group in its own order, which the turned
    // order keeps), its "background apps" row last.
    _arrange(restore = false) {
        const monitor = Main.layoutManager.primaryMonitor;
        // (the tablet: GNOME's order turned too, one column 400 points wide
        // under the button, the screen 720 points tall)
        const landscape = !restore && has('notch') && monitor && monitor.width > monitor.height;
        const grid = this._grid;
        if (!grid)
            return;
        const layout = grid.layout_manager;
        const span = c => layout.get_child_meta(grid, c)?.columnSpan ?? 1;
        const last = c => c.constructor?.name === 'BackgroundAppsToggle' || c === layout._overlay;
        const children = grid.get_children();
        let order;
        if (!landscape) {
            if (!this._landscape)
                return;
            this._landscape = false;
            for (const spacer of this._spacers ?? [])
                spacer.hide();
            const wide = children.filter(c => !last(c) && !c._a13Spacer && span(c) > 1);
            const rest = children.filter(c => !last(c) && !c._a13Spacer && span(c) === 1);
            order = [...wide, ...rest, ...children.filter(last)];
            for (const c of children) {
                if (c._a13Align !== undefined) {
                    c.y_align = c._a13Align;
                    delete c._a13Align;
                }
            }
        } else {
            this._landscape = true;
            const item = c => c.visible && !last(c) && !c._a13Spacer;
            const wide = children.filter(c => item(c) && span(c) > 1);
            const tiles = children.filter(c => item(c) && span(c) === 1);
            // (a tile beside the text size's two lines keeps its own height)
            for (const tile of tiles) {
                tile._a13Align ??= tile.y_align;
                tile.y_align = Clutter.ActorAlign.START;
            }
            order = [];
            let spacers = 0;
            while (wide.length || tiles.length) {
                if (wide.length)
                    order.push(wide.shift());
                else
                    order.push(this._spacer(spacers++));
                order.push(...tiles.splice(0, 2));
            }
            (this._spacers ?? []).forEach((spacer, i) => {
                spacer.visible = i < spacers;
            });
            order.push(...grid.get_children().filter(c => !order.includes(c)));
        }
        order.forEach((c, i) => {
            if (grid.get_child_at_index(i) !== c)
                grid.set_child_at_index(c, i);
        });
        if (restore) {
            for (const spacer of this._spacers ?? [])
                spacer.destroy();
            this._spacers = null;
        }
    }

    // the i-th empty spacer over the grid's two left columns
    _spacer(i) {
        this._spacers ??= [];
        let spacer = this._spacers[i];
        if (!spacer) {
            spacer = new St.Widget({reactive: false, x_expand: true});
            spacer._a13Spacer = true;
            this._grid.add_child(spacer);
            this._grid.layout_manager.child_set_property(this._grid, spacer, 'column-span', 2);
            this._spacers[i] = spacer;
        }
        return spacer;
    }

    // The grid in a scroll view (St's needs a scrollable child: a box),
    // capped at each opening to the room left under the panel's top in
    // the work area. The cap is the scroll view's own (CapScroll), not a
    // max-height in its style: a new style restyled the whole panel (some
    // 200 widgets), and the first opening after the start and after every
    // unlock set a new one (the room differs under the lock screen): on
    // the twin 10 of the opening's 14 ms; a new cap only lays it out again.
    _capPanel() {
        const menu = this._qs.menu;
        const grid = this._grid;
        const parent = grid.get_parent();
        if (!parent || !menu._boxPointer)
            return;
        this._capBox = new St.BoxLayout({x_expand: true});
        if ('orientation' in this._capBox)
            this._capBox.orientation = Clutter.Orientation.VERTICAL;
        else
            this._capBox.vertical = true;
        this._cap = new CapScroll({
            style_class: 'a13-qs-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.EXTERNAL,
            x_expand: true,
            child: this._capBox,
        });
        const index = parent.get_children().indexOf(grid);
        parent.remove_child(grid);
        this._capBox.add_child(grid);
        parent.insert_child_at_index(this._cap, index);
        menu.connectObject('open-state-changed', (m, open) => {
            if (open)
                this._syncCap();
        }, this._capWatch = {});
        Main.layoutManager.connectObject('monitors-changed', () => this._syncCap(),
            this._capWatch);
        // a finger drags the panel when it is cut (a submenu open holds its
        // own grab: then the touches are the submenu's)
        const pan = new Clutter.PanGesture({pan_axis: Clutter.PanAxis.Y});
        pan.set_begin_threshold(12);
        let start = null;
        pan.connect('may-recognize', () => this._capped);
        pan.connect('recognize', g => {
            start = {y: g.get_centroid_abs().y, value: this._cap.vadjustment.value};
        });
        pan.connect('pan-update', g => {
            if (!start)
                return;
            const adj = this._cap.vadjustment;
            adj.value = Math.clamp(start.value - (g.get_centroid_abs().y - start.y),
                adj.lower, Math.max(adj.lower, adj.upper - adj.page_size));
        });
        pan.connect('end', () => (start = null));
        pan.connect('cancel', () => (start = null));
        this._cap.add_action(pan);
        this._syncCap();
    }

    // the room: from the grid's top to the work area's bottom, less the
    // box's padding under the grid (as much as above it)
    _syncCap() {
        const cap = this._cap;
        const bp = this._qs.menu._boxPointer;
        const monitor = Main.layoutManager.primaryMonitor;
        if (!cap || !monitor)
            return;
        const area = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
        // (the box pointer sits under the top bar whether shown or not, and
        // keeps its last allocation closed (parked): its top to the grid's
        // is the menu's padding, as much again under the grid)
        const [, by] = bp.get_transformed_position();
        if (cap.has_allocation()) {
            const [, cy] = cap.get_transformed_position();
            if (Number.isFinite(cy) && cy > by)
                this._capInset = Math.round(cy - by);
        }
        const top = Math.max(by, area.y);
        const inset = this._capInset ?? 26;
        const room = Math.floor(area.y + area.height - top - 2 * inset);
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        cap.setCap(Math.floor(Math.max(room, 100) / scale) * scale);
        cap.vadjustment.value = 0;
    }

    get _capped() {
        const adj = this._cap?.vadjustment;
        return !!adj && adj.upper - adj.page_size > 1;
    }

    _uncapPanel() {
        if (!this._cap)
            return;
        this._qs.menu.disconnectObject(this._capWatch);
        Main.layoutManager.disconnectObject(this._capWatch);
        const parent = this._cap.get_parent();
        const index = parent?.get_children().indexOf(this._cap) ?? -1;
        this._capBox.remove_child(this._grid);
        if (parent)
            parent.insert_child_at_index(this._grid, index);
        this._cap.destroy();
        this._cap = null;
        this._capBox = null;
    }

    // the top bar's indicators
    _topBar() {
        this._undoTop = [];
        const qs = this._qs;
        if (qs._system) {
            this._topBarReady();
            return;
        }
        // GNOME makes its indicators asynchronously (after importing the
        // network's module), the system's (battery) last: at the shell's
        // start the extension is enabled before they exist
        const box = qs._indicators;
        box?.connectObject('child-added', (b, child) => {
            if (child !== qs._system)
                return;
            box.disconnectObject(this._waitTop);
            this._topBarReady();
        }, this._waitTop = {});
        this._undoTop.push(() => box?.disconnectObject(this._waitTop));
    }

    _topBarReady() {
        this._powerButton();
        const qs = this._qs;
        // the volume's icon only when the sound is off
        const volume = qs._volumeOutput;
        const output = volume?._output;
        if (output && volume._indicator) {
            const sync = () => {
                const icon = output.getIcon?.();
                volume._indicator.visible = !!icon && icon.includes('muted');
            };
            output.connectObject('stream-updated', sync, this);
            volume._indicator.connectObject('notify::visible', () => {
                if (volume._indicator.visible && !output.getIcon?.()?.includes('muted'))
                    volume._indicator.hide();
            }, this);
            sync();
            this._undoTop.push(() => {
                output.disconnectObject(this);
                volume._indicator.disconnectObject(this);
                const icon = output.getIcon?.();
                volume._indicator.visible = !!icon;
            });
        }
        // the percent whole; the number at the bar's size, the sign right
        // after it and smaller («76%», as Android writes it: GNOME's «76 %»
        // at the bar's 1.5 times did not fit beside the notch)
        const percent = qs._system?._percentageLabel;
        if (percent) {
            const before = percent.clutter_text.ellipsize;
            percent.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            const short = () => {
                // (GNOME's binding sets the text, which drops the markup)
                const number = /^(\d+)[\s\u00a0\u202f\u2009]*%$/.exec(percent.text ?? '')?.[1];
                if (number && !percent.clutter_text.use_markup)
                    percent.clutter_text.set_markup(`${number}<span size="65%">%</span>`);
            };
            percent.connectObject('notify::text', short, this);
            short();
            this._undoTop.push(() => {
                percent.disconnectObject(this);
                percent.clutter_text.ellipsize = before;
                const title = qs._system?._systemItem?.powerToggle?.title;
                if (title)
                    percent.text = title;
            });
        }
        // the cellular network, before the battery (a device with a modem)
        if (!has('cellular'))
            return;
        this._indicator = new CellularIndicator();
        const box = qs._indicators;
        const system = qs._system;
        if (box && system?.get_parent() === box)
            box.insert_child_below(this._indicator, system);
        else
            box?.add_child(this._indicator);
        const sync = () => {
            this._indicator?.sync(this._cellular?.status ?? null, this._connected());
            this._syncModemTile();
        };
        this._cellular = new Cellular(sync);
        this._nmClient = qs._network?._client ?? null;
        this._nmClient?.connectObject('notify::primary-connection', sync, this);
        if (!this._nmClient && qs._network) {
            // (GNOME makes its NM client asynchronously)
            this._nmId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
                this._nmClient = qs._network?._client ?? null;
                if (!this._nmClient && this._nmTries++ < 10)
                    return GLib.SOURCE_CONTINUE;
                this._nmId = 0;
                this._nmClient?.connectObject('notify::primary-connection', sync, this);
                sync();
                return GLib.SOURCE_REMOVE;
            });
            this._nmTries = 0;
            this._undoTop.push(() => {
                if (this._nmId)
                    GLib.source_remove(this._nmId);
                this._nmId = 0;
            });
        }
        sync();
    }

    _connected() {
        const client = this._nmClient;
        if (!client)
            return true;
        return !!client.primary_connection;
    }

    // «Не беспокоить»: GNOME's own on/off tile (show-banners), nothing
    // more; an "until" of the timed version before is forgotten
    _dnd() {
        global.set_persistent_state(DND_STATE, null);
        this._syncDndTile();
    }

    _syncDndTile() {
        if (this._dndTile?.subtitle)
            this._dndTile.subtitle = null;
    }

    // a warning at 15 % and at 10 % while discharging (once each per
    // discharge)
    _battery() {
        this._warned = new Set();
        this._upowerCancel = new Gio.Cancellable();
        Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.DO_NOT_CONNECT_SIGNALS,
            null, 'org.freedesktop.UPower', '/org/freedesktop/UPower/devices/DisplayDevice',
            'org.freedesktop.UPower.Device', this._upowerCancel, (o, result) => {
                try {
                    this._upower = Gio.DBusProxy.new_for_bus_finish(result);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.warn(`a13-phone: battery: ${e.message}`);
                    return;
                }
                this._upower.connectObject('g-properties-changed', () => this._syncBattery(), this);
                this._syncBattery();
            });
    }

    _syncBattery() {
        const get = name => this._upower?.get_cached_property(name)?.unpack();
        const percent = get('Percentage');
        const state = get('State');
        const present = get('IsPresent');
        if (typeof percent !== 'number' || present === false)
            return;
        if (state !== UPOWER_DISCHARGING) {
            this._warned.clear();
            this._battery_note?.destroy();
            return;
        }
        // (the levels already passed when the phone started count as warned
        // only for the higher one)
        const level = BATTERY_WARN.filter(l => percent <= l).at(-1);
        if (level === undefined || this._warned.has(level))
            return;
        BATTERY_WARN.filter(l => l >= level).forEach(l => this._warned.add(l));
        this._notifyBattery(Math.round(percent));
    }

    _notifyBattery(percent) {
        if (!this._source) {
            this._source = new MessageTray.Source({
                title: T.battery,
                iconName: 'battery-level-10-symbolic',
                policy: new MessageTray.NotificationGenericPolicy(),
            });
            this._source.connect('destroy', () => (this._source = null));
            Main.messageTray.add(this._source);
        }
        this._battery_note?.destroy();
        const notification = new MessageTray.Notification({
            source: this._source,
            title: T.battery,
            body: T.batteryLeft(percent),
            iconName: 'battery-level-10-symbolic',
            urgency: MessageTray.Urgency.HIGH,
            isTransient: false,
        });
        notification.connect('destroy', () => {
            if (this._battery_note === notification)
                this._battery_note = null;
        });
        this._battery_note = notification;
        this._source.addNotification(notification);
    }
}
