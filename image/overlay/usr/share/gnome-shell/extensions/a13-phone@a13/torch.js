// SPDX-License-Identifier: GPL-2.0-or-later
// «Фонарик»: a quick-settings tile for the phone's torch (U6, 11-30). A tap
// turns it on or off; its menu (the arrow) holds the brightness, 8 steps
// (the SM5714's white:flash LED: max_brightness 8, 50-225 mA); the second
// line says the step while it is on. The last step is remembered (the
// Shell's persistent state) and the next tap lights at it.
// - The LED: /sys/class/leds/white:flash, writable by the seat's person
//   through image/overlay/usr/lib/udev/rules.d/73-a13-torch.rules (its
//   brightness file group plugdev, g+w). Without that LED there is no tile.
// - A test stand-in (the twin has no LED): the folder
//   $XDG_RUNTIME_DIR/a13-phone-torch with the files brightness and
//   max_brightness, used only when the real LED is missing.
// - The driver may refuse a switch-on (dmesg "torch: the chip did not take
//   mode 3", every second one on 11-30): a refused write is tried once more
//   after 150 ms.
// - Writes go out asynchronously (the LED driver talks I2C), the newest
//   one last; the tile follows what was asked, and reads the LED back
//   whenever the quick settings open (something else may have switched it).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';
import {_, fmt} from './i18n.js';

const T = {
    title: _('Torch'),
    brightness: _('Brightness'),
    // (the tile's second line: «Яркость 4 из 8» was cut)
    step: n => fmt(_('Brightness %d'), n),
};

const LED = '/sys/class/leds/white:flash';
const MOCK = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'a13-phone-torch']);
const LEVEL_STATE = 'a13-phone-torch-level';
const DEFAULT_LEVEL = 4;
const RETRY_MS = 150;

// (Adwaita, the phone's icon theme, has no torch: our own drawing)
const ICON = Gio.FileIcon.new(Gio.File.new_for_uri(import.meta.url).get_parent()
    .get_child('icons').get_child('a13-torch-symbolic.svg'));

function readInt(path) {
    try {
        const [, bytes] = GLib.file_get_contents(path);
        const n = parseInt(new TextDecoder().decode(bytes), 10);
        return Number.isFinite(n) ? n : null;
    } catch {
        return null;
    }
}

// the LED's folder: the real one, else the test stand-in
function ledDir() {
    if (GLib.file_test(`${LED}/brightness`, GLib.FileTest.EXISTS))
        return LED;
    if (GLib.file_test(`${MOCK}/brightness`, GLib.FileTest.EXISTS))
        return MOCK;
    return null;
}

const TorchToggle = GObject.registerClass(
class TorchToggle extends QuickSettings.QuickMenuToggle {
    _init() {
        super._init({
            title: T.title,
            gicon: ICON,
            toggleMode: false,
        });
        this._dir = null;
        this._max = 8;
        this._on = false;
        this._writing = false;
        this._pending = null;
        this._retryId = 0;
        const saved = global.get_persistent_state('i', LEVEL_STATE)?.deepUnpack();
        this._level = Number.isInteger(saved) && saved > 0 ? saved : DEFAULT_LEVEL;

        this.menu.setHeader(ICON, T.title, T.brightness);
        const item = new PopupMenu.PopupBaseMenuItem({activate: false});
        this._slider = new Slider.Slider(0);
        this._slider.x_expand = true;
        this._slider.accessible_name = T.brightness;
        item.add_child(new St.Icon({icon_name: 'display-brightness-symbolic', style_class: 'popup-menu-icon'}));
        item.add_child(this._slider);
        this.menu.addMenuItem(item);
        this._slider.connectObject('notify::value', () => this._onSlider(), this);
        this._slider.connectObject('drag-end', () => this._syncSlider(), this);

        this.connect('clicked', () => this._set(!this._on));
        this.refresh();
    }

    // the LED found again and read back (the quick settings opening)
    refresh() {
        this._dir = ledDir();
        this.visible = !!this._dir;
        if (!this._dir)
            return;
        this._max = Math.max(1, readInt(`${this._dir}/max_brightness`) ?? 8);
        this._level = Math.min(this._level, this._max);
        if (!this._writing && !this._pending) {
            const now = readInt(`${this._dir}/brightness`) ?? 0;
            this._on = now > 0;
            if (now > 0)
                this._level = now;
        }
        this._sync();
    }

    _set(on) {
        this._on = on;
        this._write(on ? this._level : 0);
        this._sync();
    }

    _onSlider() {
        if (this._syncing)
            return;
        const level = 1 + Math.round(this._slider.value * (this._max - 1));
        if (level === this._level && this._on)
            return;
        this._level = level;
        global.set_persistent_state(LEVEL_STATE, new GLib.Variant('i', level));
        // (moving the brightness lights the torch)
        this._on = true;
        this._write(level);
        this._sync(false);
    }

    _sync(slider = true) {
        this.checked = this._on;
        this.subtitle = this._on ? T.step(this._level, this._max) : null;
        if (slider)
            this._syncSlider();
    }

    _syncSlider() {
        this._syncing = true;
        this._slider.value = this._max > 1 ? (this._level - 1) / (this._max - 1) : 1;
        this._syncing = false;
    }

    // one write at a time, the newest value last
    _write(value, retry = true) {
        if (!this._dir)
            return;
        if (this._writing) {
            this._pending = value;
            return;
        }
        this._writing = true;
        const file = Gio.File.new_for_path(`${this._dir}/brightness`);
        const done = error => {
            this._writing = false;
            if (error && value > 0 && retry && this._pending === null) {
                console.warn(`a13-phone: torch: ${error}; once more`);
                this._retryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RETRY_MS, () => {
                    this._retryId = 0;
                    this._write(value, false);
                    return GLib.SOURCE_REMOVE;
                });
                return;
            }
            if (error)
                console.warn(`a13-phone: torch: ${error}`);
            if (this._pending !== null) {
                const next = this._pending;
                this._pending = null;
                this._write(next);
            }
        };
        // (not replace_contents: sysfs takes a write into the file itself)
        file.open_readwrite_async(GLib.PRIORITY_DEFAULT, null, (f, result) => {
            let stream;
            try {
                stream = f.open_readwrite_finish(result);
            } catch (e) {
                done(e.message);
                return;
            }
            // (write_bytes: GJS's write_all_async failed on sysfs with
            // EINVAL, 13:10 on the twin)
            const out = stream.get_output_stream();
            const bytes = new GLib.Bytes(new TextEncoder().encode(`${value}\n`));
            out.write_bytes_async(bytes, GLib.PRIORITY_DEFAULT, null,
                (o, res) => {
                    let error = null;
                    try {
                        o.write_bytes_finish(res);
                    } catch (e) {
                        error = e.message;
                    }
                    try {
                        stream.close(null);
                    } catch (e) {
                        error ??= e.message;
                    }
                    done(error);
                });
        });
    }

    destroy() {
        if (this._retryId)
            GLib.source_remove(this._retryId);
        this._retryId = 0;
        this._slider?.disconnectObject(this);
        super.destroy();
    }
});

export const Torch = GObject.registerClass(
class Torch extends QuickSettings.SystemIndicator {
    _init() {
        super._init();
        this._toggle = new TorchToggle();
        this.quickSettingsItems.push(this._toggle);
        const qs = Main.panel.statusArea.quickSettings;
        qs.addExternalIndicator(this);
        qs.menu.connectObject('open-state-changed', (_menu, open) => {
            if (open)
                this._toggle.refresh();
        }, this);
    }

    destroy() {
        Main.panel.statusArea.quickSettings?.menu?.disconnectObject(this);
        this.quickSettingsItems.forEach(item => item.destroy());
        this.quickSettingsItems = [];
        super.destroy();
    }
});
