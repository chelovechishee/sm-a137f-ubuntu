// SPDX-License-Identifier: GPL-2.0-or-later
// The size of the text, from the quick settings: a slider under the
// brightness one (the sliders at the top of the menu, the first thing the
// thumb reaches), a small letter at its left end and a large one at its
// right, as the brightness slider has its icon. It sets GNOME's
// text-scaling-factor, which the Shell and the apps (Calls, Messages,
// Contacts, Settings...) take their text sizes from, in STEPS: dots on
// the slider's bar mark them. The knob follows the finger; the line under
// the slider shows the step under the finger at that step's size, with
// its percent. On release the knob settles on the nearest step and the
// factor is written then, once: the apps and the Shell lay their text out
// again once, not at every move of the finger. A factor written elsewhere
// (Settings' "Large Text", gsettings) moves the knob too; one between two
// steps puts the knob between them, and the next release settles it.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {_, fmt, pgettext} from './i18n.js';

// Seven even steps from 100 % to 160 % (councils 1 and 2: the designer's
// and the ergonomist's D12/E13 had five to 140 %; the first run offers
// 1.0 / 1.2 / 1.4 / 1.6, so the slider reaches 1.6 too); a factor set
// elsewhere (GNOME's Large Text, 1.25; the gschema's default) sits between
// two of them until the next release settles it.
export const STEPS = [1.0, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6];
const SCHEMA = 'org.gnome.desktop.interface';
const KEY = 'text-scaling-factor';
// the knob's way to the step on release
const SETTLE_MS = 180;
// a change by the keys or a scroll (no finger on the knob) is written
// once it has stood still this long
const QUIET_MS = 700;
// the preview line's height, in its own text's ems at the largest step
const LINE_EM = 1.4;

const T = {
    title: _('Text size'),
    letter: pgettext('text size sample letter', 'A'),
    percent: n => fmt(_('%d%%'), n),
};

function setVertical(box, vertical) {
    if ('orientation' in box)
        box.orientation = vertical ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL;
    else
        box.vertical = vertical;
}

// the knob's place (0..1) for a factor: the steps evenly spaced, a factor
// between two of them in proportion
export function placeOf(factor) {
    const last = STEPS.length - 1;
    if (factor <= STEPS[0])
        return 0;
    if (factor >= STEPS[last])
        return 1;
    let i = 0;
    while (factor > STEPS[i + 1])
        i++;
    return (i + (factor - STEPS[i]) / (STEPS[i + 1] - STEPS[i])) / last;
}

export function nearestStep(place) {
    const last = STEPS.length - 1;
    return Math.round(Math.clamp(place, 0, 1) * last);
}

const TextSizeItem = GObject.registerClass(
class TextSizeItem extends QuickSettings.QuickSlider {
    _init(settings) {
        super._init({});
        this._settings = settings;
        this._dragging = false;
        this._settling = false;
        this._quiet = false;
        this._quietId = 0;
        this._shown = null;

        // QuickSlider's row: [icon] [slider] [menu]; the small letter is
        // the icon, the large one sits where the volume's menu arrow is, so
        // that the track starts and ends where the volume's and the
        // brightness' do (qsPhone.js keeps the brightness' arrow column)
        const row = this.child;
        row.add_style_class_name('a13-text-size-row');
        this._small = new St.Label({
            text: T.letter,
            style_class: 'a13-text-size-small',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._large = new St.Label({
            text: T.letter,
            style_class: 'a13-text-size-large',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._iconButton.set({child: this._small, reactive: false, can_focus: false});
        this._menuButton.set({child: this._large, reactive: false, can_focus: false});
        this._menuButton.show();
        this.slider.accessible_name = T.title;

        // the line under it: the title at the size of the step under the
        // finger, the step's percent at the menu's size; as tall as the
        // largest step's line, so that nothing under it moves
        this._title = new St.Label({
            text: T.title,
            style_class: 'a13-text-size-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._percent = new St.Label({
            style_class: 'a13-text-size-percent',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._line = new St.BoxLayout({
            style_class: 'a13-text-size-line',
            x_expand: true,
        });
        this._line.add_child(this._title);
        this._line.add_child(this._percent);

        this.set_child(null);
        const column = new St.BoxLayout({x_expand: true});
        setVertical(column, true);
        column.add_child(row);
        column.add_child(this._line);
        this.set_child(column);

        this.slider.connectObject(
            'drag-begin', () => this._begin(),
            'drag-end', () => this._end(),
            'notify::value', () => this._moved(),
            this);
        this.slider.connect_after('repaint', area => this._drawSteps(area));
        this._settings.connectObject(`changed::${KEY}`, () => this._sync(), this);
        this.connect('destroy', () => {
            this._gone = true;
            this._stopQuiet();
        });
        this._sync();
    }

    get factor() {
        return this._settings.get_double(KEY);
    }

    // the knob and the line from the setting (not while a finger or the
    // settling owns the knob: the release syncs again)
    _sync() {
        if (this._dragging || this._settling)
            return;
        const factor = this.factor;
        this._current = factor;
        this._quiet = true;
        this.slider.value = placeOf(factor);
        this._quiet = false;
        const largest = Math.max(STEPS.at(-1), factor) / factor;
        this._line.set_style(`height: ${(LINE_EM * largest).toFixed(3)}em;`);
        this._shown = null;
        this._show(factor);
    }

    _show(factor) {
        if (this._shown === factor)
            return;
        this._shown = factor;
        this._title.set_style(`font-size: ${(factor / this._current).toFixed(4)}em;`);
        this._percent.text = T.percent(Math.round(factor * 100));
    }

    _moved() {
        if (this._quiet || this._settling)
            return;
        this._show(STEPS[nearestStep(this.slider.value)]);
        if (this._dragging)
            return;
        // the keys or a scroll: settle once they stop
        this._stopQuiet();
        this._quietId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, QUIET_MS, () => {
            this._quietId = 0;
            this._settle();
            return GLib.SOURCE_REMOVE;
        });
    }

    _stopQuiet() {
        if (this._quietId)
            GLib.source_remove(this._quietId);
        this._quietId = 0;
    }

    _begin() {
        this._stopQuiet();
        if (this._settling) {
            this.slider.remove_transition('value');
            this._settling = false;
        }
        this._dragging = true;
    }

    _end() {
        this._dragging = false;
        this._settle();
    }

    // the knob onto the nearest step, then the factor written (after the
    // knob's way: the Shell's restyle would otherwise take its frames)
    _settle() {
        const i = nearestStep(this.slider.value);
        const place = i / (STEPS.length - 1);
        const done = () => {
            this._settling = false;
            if (!this._gone)
                this._write(STEPS[i]);
        };
        this._show(STEPS[i]);
        if (Math.abs(this.slider.value - place) < 1e-4) {
            done();
            return;
        }
        this._settling = true;
        this.slider.ease_property('value', place, {
            duration: SETTLE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => done(),
        });
    }

    _write(factor) {
        if (Math.abs(factor - this.factor) > 1e-3) {
            console.log(`a13-phone: text size ${factor} (was ${this.factor})`);
            this._settings.set_double(KEY, factor);
        }
        this._sync();
    }

    // a dot on the bar at each step, the knob drawn over (Slider's own
    // repaint has drawn the bar and the knob by now; the dots under the
    // knob are left out)
    _drawSteps(area) {
        const radius = area._handleRadius ?? 0;
        const value = area._value ?? area.value;
        const [width, height] = area.get_surface_size();
        if (!width || radius <= 0)
            return;
        const rtl = area.get_text_direction() === Clutter.TextDirection.RTL;
        const span = width - 2 * radius;
        let knob = radius + span * value;
        if (rtl)
            knob = width - knob;
        const dot = Math.max(2.5, (area._barLevelHeight ?? 6) * 0.6);
        const knobColor = area.get_theme_node().get_foreground_color();
        const cr = area.get_context();
        for (let i = 0; i < STEPS.length; i++) {
            let x = radius + span * i / (STEPS.length - 1);
            if (rtl)
                x = width - x;
            if (Math.abs(x - knob) < radius + dot)
                continue;
            // on the filled part the knob's colour, on the rest the fill's
            const passed = rtl ? x > knob : x < knob;
            const color = passed ? knobColor : area._barLevelActiveColor;
            if (!color)
                continue;
            cr.setSourceColor(color);
            cr.arc(x, height / 2, dot, 0, 2 * Math.PI);
            cr.fill();
        }
        cr.$dispose();
    }
});

export class TextSize {
    constructor() {
        this._settings = new Gio.Settings({schema_id: SCHEMA});
        this._item = new TextSizeItem(this._settings);
        this._tries = 0;
        this._placeId = 0;
        this._place();
    }

    // under the brightness slider (GNOME adds its sliders first, its
    // indicators may still be on their way at startup)
    _place() {
        const qs = Main.panel.statusArea.quickSettings;
        const after = qs?._brightness?.quickSettingsItems?.at(-1);
        const grid = qs?.menu?._grid;
        if ((!after || after.get_parent() !== grid) && this._tries++ < 20) {
            this._placeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                this._placeId = 0;
                this._place();
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        if (!qs?.menu)
            return;
        const sibling = after?.get_parent() === grid ? after.get_next_sibling() : null;
        if (sibling)
            qs.menu.insertItemBefore(this._item, sibling, 2);
        else
            qs.menu.addItem(this._item, 2);
    }

    destroy() {
        if (this._placeId)
            GLib.source_remove(this._placeId);
        this._placeId = 0;
        this._item?.menu?.destroy();
        this._item?.destroy();
        this._item = null;
        this._settings = null;
    }
}
