// SPDX-License-Identifier: GPL-2.0-or-later
// The screen off at the ear during a call (the user's U1).
//
// The phone has no proximity sensor: its touchscreen's firmware tells an ear
// (a face) near the glass (kernel patch 0091), as an IIO proximity channel
// of the device "hx83112f": in_proximity_raw, in_proximity_nearlevel, and
// in_proximity_ear_detect (0 off, the default; 1 the firmware's call mode),
// which the person may switch (udev, 63-a13-ear.rules). iio-sensor-proxy
// polls the channel while someone claims it and gives net.hadess.SensorProxy
// ProximityNear on the system bus.
//
// While a call is on (dialling, ringing out, talking, held; not while one
// rings in, so that it can be answered) and its sound is on the earpiece
// (a13-callaudio's SpeakerState 0, or no a13-callaudio; the watcher follows
// it: calls.js "speaker"): the ear detection
// is on and claimed. Near: the screen goes black and ignores touches (a
// black cover over everything holding the input, the backlight down to its
// least, the session kept from going idle); far: the screen as it was.
// After the call (or with the loudspeaker on) the detection is off again.
//
// Not by turning the screen off (mutter's power saving): that powers the
// panel down, and the touchscreen's firmware with it, so "far" would never
// come. The power key still turns the screen off; the next start of the
// panel loads the firmware anew, which reports "far" first.
//
// Made by calls.js's watcher, which it follows.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const SENSOR_NAME = 'net.hadess.SensorProxy';
const SENSOR_PATH = '/net/hadess/SensorProxy';
const IIO_DIR = '/sys/bus/iio/devices';
const IIO_NAME = 'hx83112f';
const EAR_MODE = '1';
const INHIBIT_IDLE = 8;
// Calls' states of a call that is on and not ringing in: active, held,
// calling, alerting (calls.js CallState)
const AT_EAR = new Set([1, 2, 3, 4]);

function note(text) {
    console.log(`a13-phone: proximity: ${text}`);
}

function attempt(what, fn) {
    try {
        fn();
    } catch (e) {
        console.error(`a13-phone: proximity: ${what}: ${e.message}\n${e.stack}`);
    }
}

// the ear detection's switch, or null (no such device: the twin without its
// stand-in, an older kernel)
function earSwitch() {
    let dir;
    try {
        dir = Gio.File.new_for_path(IIO_DIR).enumerate_children('standard::name',
            Gio.FileQueryInfoFlags.NONE, null);
    } catch {
        return null;
    }
    let found = null;
    for (let info; !found && (info = dir.next_file(null));) {
        const path = `${IIO_DIR}/${info.get_name()}`;
        try {
            const [, name] = GLib.file_get_contents(`${path}/name`);
            if (new TextDecoder().decode(name).trim() === IIO_NAME)
                found = `${path}/in_proximity_ear_detect`;
        } catch {
        }
    }
    dir.close(null);
    return found;
}

function setEarDetect(on) {
    const path = earSwitch();
    if (!path) {
        note('no ear detection (no IIO device hx83112f)');
        return;
    }
    // (written in place: sysfs has no room for GLib's temporary file)
    try {
        const stream = Gio.File.new_for_path(path).append_to(Gio.FileCreateFlags.NONE, null);
        stream.write_all(new TextEncoder().encode(on ? `${EAR_MODE}\n` : '0\n'), null);
        stream.close(null);
        note(`ear detection ${on ? 'on' : 'off'}`);
    } catch (e) {
        console.warn(`a13-phone: proximity: ear detection ${on ? 'on' : 'off'}: ${e.message}`);
    }
}

export class EarScreen {
    constructor(watch) {
        this._watch = watch;
        this._wanted = false;
        this._near = false;
        this._cover = null;
        this._grab = null;
        this._backlights = null;
        this._inhibitCookie = 0;
        this._cancellable = new Gio.Cancellable();
        this._sensor = null;
        this._claimed = false;
        Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null, SENSOR_NAME, SENSOR_PATH, SENSOR_NAME, this._cancellable, (o, r) => {
                try {
                    this._sensor = Gio.DBusProxy.new_for_bus_finish(r);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.warn(`a13-phone: proximity: no iio-sensor-proxy: ${e.message}`);
                    return;
                }
                this._sensor.connectObject('g-properties-changed', () => this._read(), this);
                this._update();
            });
        watch.connectObject('changed', () => this._update(), this);
    }

    // --- when

    _update() {
        // an Android app's call (WhatsApp): its sound on the earpiece, as
        // a13-waydroid-route says (androidCalls.js "earpiece"), not Calls'
        // loudspeaker
        const atEar = c => AT_EAR.has(c.state) && (c.android ? c.earpiece : !this._watch.speaker);
        const wanted = !!this._sensor && !this._watch.ringingCall &&
            this._watch.calls.some(atEar);
        if (wanted === this._wanted)
            return;
        this._wanted = wanted;
        if (wanted) {
            setEarDetect(true);
            this._claim(true);
        } else {
            this._claim(false);
            setEarDetect(false);
            this._show(false);
        }
    }

    _claim(on) {
        if (!this._sensor || on === this._claimed)
            return;
        this._claimed = on;
        note(on ? 'claimed' : 'released');
        this._sensor.call(on ? 'ClaimProximity' : 'ReleaseProximity', null,
            Gio.DBusCallFlags.NONE, -1, null, (p, r) => {
                try {
                    p.call_finish(r);
                } catch (e) {
                    console.warn(`a13-phone: proximity: ${on ? 'claim' : 'release'}: ${e.message}`);
                }
                if (on)
                    this._read();
            });
    }

    _read() {
        if (!this._claimed || !this._sensor)
            return;
        const has = this._sensor.get_cached_property('HasProximity')?.unpack();
        const near = !!has && !!this._sensor.get_cached_property('ProximityNear')?.unpack();
        this._show(near);
    }

    // --- the black screen

    _show(near) {
        if (near === this._near)
            return;
        this._near = near;
        note(`${near ? 'near: the screen black' : 'far: the screen back'} ` +
            `(action mode ${Main.actionMode}, modals ${Main.modalCount})`);
        if (near) {
            this._cover = new St.Widget({
                name: 'a13-ear-cover',
                style: 'background-color: black;',
                reactive: true,
                x: 0,
                y: 0,
                width: global.stage.width,
                height: global.stage.height,
            });
            // (every touch ends here, the system's own gestures' too)
            this._cover.connect('event', () => Clutter.EVENT_STOP);
            Main.layoutManager.uiGroup.add_child(this._cover);
            Main.layoutManager.uiGroup.set_child_above_sibling(this._cover, null);
            // (a finger's drag under way is undone by this grab: GNOME's
            // swipes by themselves, what holds a grab by touchGrabs.js)
            attempt('the grab', () => (this._grab = Main.pushModal(this._cover,
                {actionMode: Shell.ActionMode.SYSTEM_MODAL})));
            attempt('the backlight', () => this._dim(true));
            this._inhibit(true);
        } else {
            // (each step whatever becomes of the others: a cover or a dark
            // screen left behind would be the end of the phone's use)
            const grab = this._grab;
            const cover = this._cover;
            this._grab = null;
            this._cover = null;
            if (grab)
                attempt('the grab\'s end', () => Main.popModal(grab));
            attempt('the cover\'s end', () => cover?.destroy());
            attempt('the backlight', () => this._dim(false));
            this._inhibit(false);
        }
    }

    // the backlight down to its least while near, back after; GNOME's
    // brightness slider and its OSD do not follow meanwhile
    _dim(on) {
        const manager = Main.brightnessManager;
        if (on) {
            this._backlights = global.backend.get_monitor_manager().get_monitors()
                .filter(m => m.is_active() && m.get_backlight())
                .map(m => [m.get_backlight(), m.get_backlight().brightness]);
            if (manager)
                manager._inhibitUpdates = true;
            for (const [backlight] of this._backlights)
                backlight.brightness = backlight.brightnessMin;
            return;
        }
        if (!this._backlights)
            return;
        for (const [backlight, level] of this._backlights)
            backlight.brightness = level;
        this._backlights = null;
        // (after the backlights' change notifications)
        GLib.idle_add(GLib.PRIORITY_LOW, () => {
            if (manager && !this._near)
                manager._inhibitUpdates = false;
            return GLib.SOURCE_REMOVE;
        });
    }

    _inhibit(on) {
        if (!on) {
            if (this._inhibitCookie) {
                Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager',
                    'org.gnome.SessionManager', 'Uninhibit',
                    new GLib.Variant('(u)', [this._inhibitCookie]), null,
                    Gio.DBusCallFlags.NONE, -1, null, null);
            }
            this._inhibitCookie = 0;
            return;
        }
        Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.gnome.SessionManager', 'Inhibit',
            new GLib.Variant('(susu)', ['a13-phone', 0, 'call at the ear', INHIBIT_IDLE]),
            new GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, -1, null, (c, r) => {
                let cookie = 0;
                try {
                    [cookie] = c.call_finish(r).deepUnpack();
                } catch (e) {
                    console.warn(`a13-phone: proximity: inhibit: ${e.message}`);
                    return;
                }
                if (this._near && !this._inhibitCookie) {
                    this._inhibitCookie = cookie;
                    return;
                }
                // (far again meanwhile, or one held already)
                Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager',
                    'org.gnome.SessionManager', 'Uninhibit', new GLib.Variant('(u)', [cookie]),
                    null, Gio.DBusCallFlags.NONE, -1, null, null);
            });
    }

    destroy() {
        this._watch.disconnectObject(this);
        this._cancellable.cancel();
        this._show(false);
        if (this._wanted) {
            this._claim(false);
            setEarDetect(false);
        }
        this._wanted = false;
        this._sensor?.disconnectObject(this);
        this._sensor = null;
    }
}
