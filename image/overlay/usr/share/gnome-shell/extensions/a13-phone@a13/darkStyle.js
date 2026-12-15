// SPDX-License-Identifier: GPL-2.0-or-later
// The dark style from sunset to sunrise. The sun's times come from the
// place of the time zone (its main city's coordinates in the system's
// zone1970.tab), computed here: no network, no location service. The
// style is checked every minute, when the time zone changes and when the
// phone wakes up. A style set by hand (quick settings, Settings) holds
// until the next sunrise or sunset, then the sun takes over again.
// Without a known place (UTC, a zone without coordinates) nothing changes.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GnomeDesktop from 'gi://GnomeDesktop';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as LoginManager from 'resource:///org/gnome/shell/misc/loginManager.js';

const ZONEINFO = '/usr/share/zoneinfo';
const SCHEME_KEY = 'color-scheme';
const DARK = 'prefer-dark';
const LIGHT = 'default';
// until when a style set by hand holds (ms since the epoch), across
// restarts of the Shell
const MANUAL_STATE = 'a13-phone-dark-manual';
const DAY_MS = 24 * 3600 * 1000;

const rad = d => d * Math.PI / 180;
const deg = r => r * 180 / Math.PI;

// ISO 6709 as in zone1970.tab: +DDMM+DDDMM or +DDMMSS+DDDMMSS
export function parseCoordinates(text) {
    const m = /^([+-])(\d{2})(\d{2})(\d{2})?([+-])(\d{3})(\d{2})(\d{2})?$/.exec(text);
    if (!m)
        return null;
    const part = (sign, d, mi, s) =>
        (sign === '-' ? -1 : 1) * (Number(d) + Number(mi) / 60 + Number(s ?? 0) / 3600);
    return [part(m[1], m[2], m[3], m[4]), part(m[5], m[6], m[7], m[8])];
}

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? new TextDecoder().decode(bytes) : '';
    } catch {
        return '';
    }
}

// the zone's coordinates; a link (Europe/Kiev) by its target (Europe/Kyiv)
export function zoneCoordinates(zone, dir = ZONEINFO) {
    if (!zone)
        return null;
    for (let hops = 0; hops < 4; hops++) {
        for (const table of ['zone1970.tab', 'zone.tab']) {
            for (const line of readText(`${dir}/${table}`).split('\n')) {
                if (line.startsWith('#'))
                    continue;
                const [, coordinates, name] = line.split('\t');
                if (name === zone)
                    return parseCoordinates(coordinates);
            }
        }
        const link = readText(`${dir}/tzdata.zi`).split('\n')
            .map(l => l.split(' '))
            .find(([kind, , name]) => kind === 'L' && name === zone);
        if (!link)
            return null;
        zone = link[1];
    }
    return null;
}

// the local time zone's name: GLib's, else /etc/localtime's link, else
// /etc/timezone
export function localZone(timeZone = GLib.TimeZone.new_local()) {
    const id = timeZone?.get_identifier() ?? '';
    if (id.includes('/') && !id.startsWith('/'))
        return id;
    try {
        const target = GLib.file_read_link('/etc/localtime');
        const i = target.indexOf('zoneinfo/');
        if (i >= 0)
            return target.slice(i + 'zoneinfo/'.length);
    } catch {
    }
    return readText('/etc/timezone').trim() || null;
}

// sunrise and sunset of the day nearest the Julian day number n (the
// sunrise equation, NOAA's constants; the sun's upper limb at the horizon
// with refraction, -0.833 degrees): [rise, set] in ms since the epoch, or
// 'night'/'day' for a day without either
function sunDay(n, lat, lon) {
    const j = n - lon / 360;
    const m = (357.5291 + 0.98560028 * j) % 360;
    const c = 1.9148 * Math.sin(rad(m)) + 0.02 * Math.sin(rad(2 * m)) +
        0.0003 * Math.sin(rad(3 * m));
    const lambda = (m + c + 180 + 102.9372) % 360;
    const transit = 2451545 + j + 0.0053 * Math.sin(rad(m)) - 0.0069 * Math.sin(rad(2 * lambda));
    const declination = Math.asin(Math.sin(rad(lambda)) * Math.sin(rad(23.4397)));
    const cosOmega = (Math.sin(rad(-0.833)) - Math.sin(rad(lat)) * Math.sin(declination)) /
        (Math.cos(rad(lat)) * Math.cos(declination));
    if (cosOmega > 1)
        return 'night';
    if (cosOmega < -1)
        return 'day';
    const omega = deg(Math.acos(cosOmega));
    const ms = jd => (jd - 2440587.5) * DAY_MS;
    return [ms(transit - omega / 360), ms(transit + omega / 360)];
}

// whether it is dark at `now`, and the next sunrise or sunset (null in a
// polar day or night that lasts beyond tomorrow)
export function sunPhase(lat, lon, now) {
    const today = Math.round(now / DAY_MS + 2440587.5 - 2451545 + 0.0008);
    const events = [];
    let polar = null;
    for (let k = -2; k <= 2; k++) {
        const day = sunDay(today + k, lat, lon);
        if (typeof day === 'string') {
            if (k === 0)
                polar = day;
            continue;
        }
        events.push({time: day[0], dark: false}, {time: day[1], dark: true});
    }
    events.sort((a, b) => a.time - b.time);
    const last = events.filter(e => e.time <= now).pop();
    const next = events.find(e => e.time > now) ?? null;
    const dark = last ? last.dark : polar === 'night';
    return {dark, next: next?.time ?? null};
}

export class DarkStyle {
    constructor() {
        this._settings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._clock = new GnomeDesktop.WallClock();
        this._ours = null;
        this._place = undefined;
        const manual = global.get_persistent_state('x', MANUAL_STATE);
        this._manualUntil = manual ? Number(manual.deepUnpack()) : 0;

        this._settings.connectObject(`changed::${SCHEME_KEY}`, () => this._changed(), this);
        this._clock.connectObject(
            'notify::clock', () => this._check(),
            'notify::timezone', () => {
                this._place = undefined;
                this._check();
            }, this);
        LoginManager.getLoginManager().connectObject('prepare-for-sleep',
            (_manager, aboutToSuspend) => {
                if (!aboutToSuspend)
                    this._check();
            }, this);
        this._check();
    }

    destroy() {
        this._settings.disconnectObject(this);
        this._clock.disconnectObject(this);
        this._clock.run_dispose();
        this._clock = null;
        LoginManager.getLoginManager().disconnectObject(this);
    }

    // (the tests replace it)
    _now() {
        return Date.now();
    }

    _placeOfZone() {
        if (this._place === undefined) {
            this._place = zoneCoordinates(localZone(this._clock?.timezone));
            if (!this._place)
                console.log('a13-phone: dark style: no place for the time zone, the style stays');
        }
        return this._place;
    }

    _check() {
        const place = this._placeOfZone();
        if (!place)
            return;
        const now = this._now();
        const {dark, next} = sunPhase(...place, now);
        this._next = next ?? now + DAY_MS;
        if (this._manualUntil) {
            if (now < this._manualUntil)
                return;
            this._setManualUntil(0);
        }
        this._apply(dark);
    }

    _apply(dark) {
        const isDark = this._settings.get_string(SCHEME_KEY) === DARK;
        if (isDark === dark)
            return;
        const left = Math.round((this._next - this._now()) / 60000);
        console.log(`a13-phone: dark style: ${dark ? 'dark' : 'light'} by the sun, ` +
            `the next change in ${Math.floor(left / 60)} h ${left % 60} min`);
        if (!Main.sessionMode.isLocked && !Main.layoutManager._startingUp)
            Main.layoutManager.screenTransition?.run();
        this._ours = dark ? DARK : LIGHT;
        this._settings.set_string(SCHEME_KEY, this._ours);
        this._yaru(dark);
    }

    // Ubuntu's Yaru theme has a dark variant of its own, which Ubuntu's
    // dark style toggle sets along with the color scheme
    _yaru(dark) {
        if (!St.Settings.get().gtkTheme?.startsWith('Yaru'))
            return;
        const toggle = Main.panel.statusArea.quickSettings?._darkMode?.quickSettingsItems?.[0];
        try {
            toggle?._setYaruSettings?.(dark);
        } catch (e) {
            console.warn(`a13-phone: dark style: Yaru: ${e.message}`);
        }
    }

    // a change not made here was made by hand: it holds until the next
    // sunrise or sunset
    _changed() {
        const scheme = this._settings.get_string(SCHEME_KEY);
        if (this._ours !== null && scheme === this._ours) {
            this._ours = null;
            return;
        }
        this._ours = null;
        if (!this._placeOfZone())
            return;
        const now = this._now();
        const {next} = sunPhase(...this._place, now);
        this._setManualUntil(next ?? now + DAY_MS);
        console.log('a13-phone: dark style: set by hand, held until the next sunrise or sunset');
    }

    _setManualUntil(time) {
        this._manualUntil = time;
        global.set_persistent_state(MANUAL_STATE, time ? new GLib.Variant('x', time) : null);
    }
}
