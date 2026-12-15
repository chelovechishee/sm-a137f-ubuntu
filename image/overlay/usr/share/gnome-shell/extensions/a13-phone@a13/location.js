// SPDX-License-Identifier: GPL-2.0-or-later
// «Геопозиция»: a quick-settings tile for the location services (12-09).
// - A tap turns them on or off: org.gnome.system.location enabled, the
//   same switch as Settings › Конфиденциальность › Местоположение (the
//   Shell's GeoClue agent then lets apps have a position, or none). The
//   tile follows the switch wherever it is changed; its second line says
//   «Используется» while an app is getting a position (GeoClue's InUse, as
//   the top bar's location icon).
// - A long press on the tile opens that Settings page
//   (gnome-control-center privacy location); the quick settings close. No
//   arrow: with one, «Геопозиция» was cut to «Геопози…» at the phone's
//   text size (140 %, the twin), as «Не беспокоить» would be.
// - Off, from here or from Settings, also turns the phone's GPS receiver
//   off at once. The receiver runs only while GeoClue is connected to
//   a13-location (socket-activated, claude/maps), which lingers 15 s after
//   GeoClue has let go. Once GeoClue reports no app in use (or after
//   STOP_WAIT_MS), the tile stops a13-location.service (polkit:
//   usr/share/polkit-1/rules.d/60-a13-location.rules lets the seat's person stop
//   that one unit); its socket stays, and the next app that asks, with
//   location on, starts it again. Without that service (an image without
//   the bridge) there is nothing to stop.
// - Network geolocation (nearby Wi-Fi networks and cells looked up online)
//   is off in GeoClue's own configuration
//   (etc/geoclue/conf.d/80-a13-no-network.conf), whatever the tile says:
//   the tile allows or stops only the phone's own GPS.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {getGeoclueAgent} from 'resource:///org/gnome/shell/ui/status/location.js';
import {_} from './i18n.js';

const T = {
    title: _('Location'),
    inUse: _('In use'),
};

const ICON_ON = 'location-services-active-symbolic';
const ICON_OFF = 'location-services-disabled-symbolic';
const UNIT = 'a13-location.service';
// GeoClue drops its clients a moment after the agent's level goes to none;
// the bridge's connection should close from GeoClue's side first (GeoClue
// marks a source whose service went away as broken for a while)
const STOP_WAIT_MS = 4000;
// a long press, as St's
const HOLD_MS = 500;
// a tap that ends a long press is not a tap
const AFTER_HOLD_US = 1000 * 1000;
const SETTINGS_CMD = 'gnome-control-center privacy location';
const SYSTEMD = ['org.freedesktop.systemd1', '/org/freedesktop/systemd1',
    'org.freedesktop.systemd1.Manager'];

function systemd(method, args, sig) {
    return new Promise((resolve, reject) => {
        Gio.DBus.system.call(...SYSTEMD, method, args, new GLib.VariantType(sig),
            Gio.DBusCallFlags.NONE, 5000, null, (bus, res) => {
                try {
                    resolve(bus.call_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
    });
}

const LocationToggle = GObject.registerClass(
class LocationToggle extends QuickSettings.QuickToggle {
    _init() {
        super._init({
            title: T.title,
            iconName: ICON_OFF,
            toggleMode: false,
        });
        this._agent = getGeoclueAgent();
        this._agent.connectObject(
            'notify::enabled', () => {
                this._sync();
                if (!this._agent.enabled)
                    this._stopSoon(this._agent.inUse ? STOP_WAIT_MS : 0);
            },
            'notify::in-use', () => {
                this._sync();
                if (!this._agent.inUse && this._stopId)
                    this._stopSoon(0);
            }, this);
        this._heldAt = 0;
        this.connect('clicked', () => {
            if (GLib.get_monotonic_time() - this._heldAt < AFTER_HOLD_US)
                return;
            this._agent.enabled = !this._agent.enabled;
        });
        const hold = new Clutter.LongPressGesture({
            name: 'a13-phone location hold',
            long_press_duration_ms: HOLD_MS,
        });
        hold.connect('recognize', () => {
            this._heldAt = GLib.get_monotonic_time();
            this._openSettings();
        });
        this.add_action(hold);
        this._sync();
    }

    _sync() {
        const on = this._agent.enabled;
        this.checked = on;
        this.iconName = on ? ICON_ON : ICON_OFF;
        this.subtitle = on && this._agent.inUse ? T.inUse : null;
    }

    _openSettings() {
        Main.panel.closeQuickSettings();
        try {
            Gio.AppInfo.create_from_commandline(SETTINGS_CMD, null, Gio.AppInfoCreateFlags.NONE)
                .launch([], global.create_app_launch_context(0, -1));
        } catch (e) {
            console.warn(`a13-phone: location: ${e.message}`);
        }
    }

    // location off: the receiver too, once GeoClue has let go
    _stopSoon(ms) {
        if (this._stopId)
            GLib.source_remove(this._stopId);
        this._stopId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._stopId = 0;
            if (!this._agent.enabled)
                this._stopReceiver().catch(e => console.warn(`a13-phone: location: ${e.message}`));
            return GLib.SOURCE_REMOVE;
        });
    }

    async _stopReceiver() {
        try {
            // (not loaded: not running, or no bridge in this image)
            await systemd('GetUnit', new GLib.Variant('(s)', [UNIT]), '(o)');
        } catch {
            return;
        }
        try {
            await systemd('StopUnit', new GLib.Variant('(ss)', [UNIT, 'replace']), '(o)');
            console.log('a13-phone: location: off, the GPS receiver stopped');
        } catch (e) {
            console.warn(`a13-phone: location: stopping ${UNIT}: ${e.message}`);
        }
    }

    destroy() {
        if (this._stopId)
            GLib.source_remove(this._stopId);
        this._stopId = 0;
        this._agent?.disconnectObject(this);
        this._agent = null;
        super.destroy();
    }
});

export const LocationTile = GObject.registerClass(
class LocationTile extends QuickSettings.SystemIndicator {
    _init() {
        super._init();
        this.quickSettingsItems.push(new LocationToggle());
        Main.panel.statusArea.quickSettings.addExternalIndicator(this);
    }

    destroy() {
        this.quickSettingsItems.forEach(item => item.destroy());
        this.quickSettingsItems = [];
        super.destroy();
    }
});
