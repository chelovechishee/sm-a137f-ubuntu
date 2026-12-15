// SPDX-License-Identifier: GPL-2.0-or-later
// The top bar's chip: right after the clock, "33° · 12%", the chip's
// temperature (the one sensor of the SoC, CPU and GPU together) and the
// whole CPU's load. Grey; amber over 60°, red over 75°. A tap opens the
// panel under it (topBarPanel.js): temperatures, RAM, the cores, the GPU
// and its apps, a minute's graphs. The panel is a top-bar menu: it unfolds
// out of the touch on the spring of the other menus and follows the finger
// (unfold.js), a tap outside, a swipe up on it or "back" (back.js) closes
// it.
//
// Cost: closed, the chip reads two small files every READ_CLOSED_S (the
// zone's temp and /proc/stat; no process is started, no D-Bus call), and
// sets its text only when it changed. Open, everything is read every
// READ_OPEN_S, and the GPU's load and apps come from a13-gpu-top (D-Bus,
// root: Panfrost's profiling is on only while some panel asks). Nothing is
// read while the screen is off (mutter's power-save mode), the screen is
// locked, or in the login screen: the timer stops, and starts again with a
// reading at once when the screen comes back.
//
// Turned (the bar is twice as wide), the bar also shows the date, the
// next alarm and what is playing (topBarLand.js).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {_} from './i18n.js';
import {isLandscape} from './landscape.js';
import {StatsPanel} from './topBarPanel.js';
import {LandscapeBar} from './topBarLand.js';
import {History, Sources, chipText, coreGroups, heatBand, loadBetween, testRoot} from './topBarStats.js';
import {followFinger} from './unfold.js';

const ROLE = 'a13Chip';
export const READ_CLOSED_S = 5;
export const READ_OPEN_S = 1;
// the first reading after the screen comes back (a CPU load needs two)
const FIRST_MS = 1000;
const POWER_SAVE_ON = 0;
const GPU_BUS = 'org.a13.GpuTop';
const GPU_PATH = '/org/a13/GpuTop';
const GPU_IFACE = 'org.a13.GpuTop1';
const GPU_TIMEOUT_MS = 3000;

const T = {
    name: _('Chip temperature and processor load'),
};

const Chip = GObject.registerClass(
class A13Chip extends PanelMenu.Button {
    _init() {
        super._init(0.5, T.name);
        this.add_style_class_name('a13-chip');
        this._label = new St.Label({
            style_class: 'a13-chip-label',
            y_align: Clutter.ActorAlign.CENTER,
            text: '',
        });
        // whole, never "30° · …": the left box's filler (gestures.js) wants
        // all the room there is, and a label that may be ellipsized is
        // shrunk with it; one that may not keeps its width
        this._label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this.add_child(this._label);
        this.menu.actor.add_style_class_name('a13-tb-menu');
    }

    setReading(text, band) {
        if (this._label.text !== text)
            this._label.text = text;
        if (this._band !== band) {
            if (this._band)
                this._label.remove_style_class_name(`a13-chip-${this._band}`);
            if (band !== 'ok')
                this._label.add_style_class_name(`a13-chip-${band}`);
            this._band = band === 'ok' ? null : band;
        }
    }
});

export class TopBar {
    constructor() {
        this._sources = new Sources(testRoot());
        this._histories = {temp: new History(), cpu: new History(), gpu: new History()};
        this._stat = null;
        this._statAt = 0;
        this._load = null;
        this._timer = 0;
        this._running = false;
        this._screenOn = true;
        // available: null until the helper's first answer of an opening
        this._gpu = {available: null, load: null, apps: [], busy: false, cancel: null};

        this._chip = new Chip();
        Main.panel.addToStatusArea(ROLE, this._chip, this._chipIndex(), 'left');
        this._panel = new StatsPanel(this._histories);
        this._chip.menu.box.add_child(this._panel.actor);
        this._chip.menu.connectObject('open-state-changed', (m, open) => this._opened(open), this);
        this._unfollow = followFinger(this._chip.menu, 'chip');

        this._land = new LandscapeBar();

        this._cancel = new Gio.Cancellable();
        global.backend.get_monitor_manager().connectObject('power-save-mode-changed',
            () => this._readPower(), this);
        Main.sessionMode.connectObject('updated', () => this._sessionChanged(), this);
        Main.layoutManager.connectObject('monitors-changed', () => this._turned(), this);
        this._sessionChanged();
        this._turned();
        this._readPower();
    }

    destroy() {
        this._cancel.cancel();
        this._stop();
        this._gpuRelease();
        global.backend.get_monitor_manager().disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        this._land?.destroy();
        this._land = null;
        this._unfollow();
        this._chip.menu.disconnectObject(this);
        this._chip.destroy();
        this._chip = null;
    }

    // right after the clock (extension.js puts the clock into the left box
    // at every change of the session's mode, at its end)
    _chipIndex() {
        const clock = Main.panel.statusArea.dateMenu?.container;
        const box = Main.panel._leftBox;
        const i = clock?.get_parent() === box ? box.get_children().indexOf(clock) : -1;
        return i + 1;
    }

    _sessionChanged() {
        const container = this._chip.container;
        const box = Main.panel._leftBox;
        const clock = Main.panel.statusArea.dateMenu?.container;
        if (clock?.get_parent() === box && container.get_parent() === box)
            box.set_child_above_sibling(container, clock);
        const shown = !Main.sessionMode.isLocked && !Main.sessionMode.isGreeter;
        container.visible = shown;
        if (!shown)
            this._chip.menu.close();
        this._land?.setShown(shown);
        this._sync();
    }

    _turned() {
        this._panel.setTurned(isLandscape());
        this._land?.sync();
    }

    // ---- when to read

    _readPower() {
        // (mutter has no getter for the mode: DisplayConfig's property)
        Gio.DBus.session.call('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
            'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', ['org.gnome.Mutter.DisplayConfig', 'PowerSaveMode']),
            new GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, -1, this._cancel, (c, r) => {
                let mode;
                try {
                    mode = c.call_finish(r).deepUnpack()[0].unpack();
                } catch {
                    return;
                }
                this._screenOn = mode === POWER_SAVE_ON;
                this._sync();
            });
    }

    _sync() {
        const run = this._screenOn && !Main.sessionMode.isLocked && !Main.sessionMode.isGreeter;
        if (run === this._running)
            return;
        this._running = run;
        if (run) {
            // (the load since before the screen went off says nothing)
            this._stat = null;
            this._read();
            this._schedule(FIRST_MS);
        } else {
            this._stop();
            this._chip.menu.close();
        }
        this._land?.setActive(run);
    }

    _open() {
        return this._chip?.menu.isOpen ?? false;
    }

    _schedule(ms = (this._open() ? READ_OPEN_S : READ_CLOSED_S) * 1000) {
        this._stop();
        if (!this._running)
            return;
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timer = 0;
            this._read();
            this._schedule();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._timer, '[a13-phone] top bar: chip');
    }

    _stop() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
    }

    _opened(open) {
        if (open) {
            this._read();
            this._schedule();
        } else {
            this._gpuRelease();
            this._gpu.available = null;
            this._gpu.load = null;
            this._gpu.apps = [];
            this._schedule();
        }
    }

    // ---- reading

    _read() {
        const now = GLib.get_monotonic_time() / 1000;
        const temp = this._sources.chipTemp();
        const stat = this._sources.stat();
        const load = this._stat ? loadBetween(this._stat, stat) : null;
        this._stat = stat;
        if (load?.all !== null && load?.all !== undefined)
            this._load = load;
        this._histories.temp.add(now, temp);
        if (load)
            this._histories.cpu.add(now, load.all);
        this._chip.setReading(chipText(temp, this._load?.all ?? null), heatBand(temp));
        this._land?.tick();
        if (this._open())
            this._readMore(now, temp);
        else
            this._trimAll(now);
    }

    _trimAll(now) {
        for (const h of Object.values(this._histories))
            h.trim(now);
    }

    _readMore(now, temp) {
        this._gpuSample(now);
        const s = {
            chip: temp,
            battery: this._sources.batteryTempC(),
            memory: this._sources.memory(),
            cpu: this._load?.all ?? null,
            cores: coreGroups(this._load?.cpus ?? {}, this._sources.clusters),
            clusters: this._sources.clusterFreqs(),
            gpu: this._gpu.load,
            gpuHz: this._sources.gpuHz(),
            gpuTemp: this._sources.gpuTempC(),
            gpuAvailable: this._gpu.available,
            apps: this._gpu.apps,
        };
        this._panel.update(s, now);
    }

    // ---- the GPU: a13-gpu-top, while the panel is open

    _gpuSample(now) {
        if (this._gpu.busy)
            return;
        this._gpu.busy = true;
        this._gpu.cancel = new Gio.Cancellable();
        Gio.DBus.system.call(GPU_BUS, GPU_PATH, GPU_IFACE, 'Sample', null,
            new GLib.VariantType('(s)'), Gio.DBusCallFlags.NONE, GPU_TIMEOUT_MS,
            this._gpu.cancel, (c, r) => {
                this._gpu.busy = false;
                let data;
                try {
                    data = JSON.parse(c.call_finish(r).deepUnpack()[0]);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        if (this._gpu.available || this._gpu.error !== e.message)
                            console.log(`a13-phone: top bar: GPU: ${e.message}`);
                        this._gpu.error = e.message;
                        this._gpu.available = false;
                    }
                    return;
                }
                this._gpu.available = !!data.profiling;
                this._gpu.load = data.load ?? null;
                this._gpu.apps = data.clients ?? [];
                this._gpu.asked = true;
                this._histories.gpu.add(now, this._gpu.load);
            });
    }

    _gpuRelease() {
        this._gpu.cancel?.cancel();
        this._gpu.cancel = null;
        this._gpu.busy = false;
        if (!this._gpu.asked)
            return;
        this._gpu.asked = false;
        Gio.DBus.system.call(GPU_BUS, GPU_PATH, GPU_IFACE, 'Release', null, null,
            Gio.DBusCallFlags.NO_AUTO_START, GPU_TIMEOUT_MS, null, (c, r) => {
                try {
                    c.call_finish(r);
                } catch {}
            });
    }
}
