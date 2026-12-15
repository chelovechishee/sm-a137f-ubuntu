// SPDX-License-Identifier: GPL-2.0-or-later
// The panel under the top bar's chip (topBar.js): what the chip's numbers
// come from, at a glance.
// - the chip's temperature, the battery's, the RAM in use of all;
// - the CPU's load, a bar per core: the six little ones, then the two big
//   ones, each group's frequency;
// - the GPU's load and frequency (and its temperature where it has a
//   sensor of its own: the tablet's gpu-thermal), the apps with the most
//   GPU time (then the most GPU memory);
// - a minute's graph each of the chip's temperature, the CPU's load and
//   the GPU's load. While the panel is closed only the chip's
//   temperature and the CPU's load are read, every 5 s: right after
//   opening, those two graphs show the minute before as a line through
//   those readings (12 points), and from then on a point a second; the
//   GPU's graph starts empty and fills from the right (the GPU's load is
//   read only while the panel is open).
// Upright one column; turned two (the screen is 540 points tall there).
// Graphs are painted only while the panel is open.
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {_, RUSSIAN} from './i18n.js';
import {gpuCaption, heatBand, WARM_C, HOT_C} from './topBarStats.js';

const T = {
    chip: _('Chip'),
    battery: _('Battery'),
    ram: _('RAM'),
    cpu: _('CPU'),
    gpu: _('GPU'),
    little: _('Little cores'),
    big: _('Big cores'),
    apps: _('Apps on the GPU'),
    noApps: _('No app uses the GPU now'),
    noGpu: _('The GPU\'s load is not available'),
    minute: _('The last minute'),
    gb: _('GB'),
    mb: _('MB'),
    mhz: _('MHz'),
    ghz: _('GHz'),
};

const SPAN_MS = 60000;
const GRAPH_COLOURS = {
    temp: [1.0, 0.64, 0.28],
    cpu: [0.38, 0.63, 0.92],
    gpu: [0.34, 0.89, 0.54],
};
const BAND_COLOURS = {ok: null, warm: [1.0, 0.76, 0.28], hot: [1.0, 0.42, 0.36]};

function num(value, digits = 1) {
    const text = value.toFixed(digits);
    return RUSSIAN ? text.replace('.', ',') : text;
}

export function formatBytes(bytes) {
    if (bytes >= 1024 ** 3)
        return `${num(bytes / 1024 ** 3)} ${T.gb}`;
    return `${Math.round(bytes / 1024 ** 2)} ${T.mb}`;
}

export function formatPercent(share) {
    return share === null || share === undefined ? '—' : `${Math.round(share * 100)}%`;
}

export function formatTemp(celsius) {
    return celsius === null || celsius === undefined ? '—' : `${Math.round(celsius)}°`;
}

function formatKhz(khz) {
    if (!khz)
        return '—';
    return khz >= 1000000 ? `${num(khz / 1000000)} ${T.ghz}` : `${Math.round(khz / 1000)} ${T.mhz}`;
}

function setRgba(cr, [r, g, b], a) {
    cr.setSourceRGBA(r, g, b, a);
}

// A minute of one value: a line with a soft fill under it
class Graph {
    constructor(kind, history, range) {
        this._kind = kind;
        this._history = history;
        this._range = range;
        this.actor = new St.DrawingArea({style_class: 'a13-tb-graph', x_expand: true});
        this.actor.connect('repaint', area => this._paint(area));
        this._now = 0;
    }

    update(now) {
        this._now = now;
        this.actor.queue_repaint();
    }

    _paint(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const points = this._history.points.filter(([t]) => this._now - t <= SPAN_MS);
        const [lo, hi, marks] = this._range(points.map(p => p[1]));
        const x = t => w * (1 - (this._now - t) / SPAN_MS);
        const y = v => h - 2 - (h - 4) * Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
        // the frame: a faint baseline and the marks (60° and 75°, 50 %)
        cr.setLineWidth(1);
        cr.setSourceRGBA(1, 1, 1, 0.12);
        cr.moveTo(0, h - 0.5);
        cr.lineTo(w, h - 0.5);
        cr.stroke();
        for (const [v, colour] of marks) {
            if (v <= lo || v >= hi)
                continue;
            if (colour)
                setRgba(cr, colour, 0.35);
            else
                cr.setSourceRGBA(1, 1, 1, 0.1);
            cr.setDash([3, 3], 0);
            cr.moveTo(0, Math.round(y(v)) + 0.5);
            cr.lineTo(w, Math.round(y(v)) + 0.5);
            cr.stroke();
            cr.setDash([], 0);
        }
        if (points.length) {
            const colour = GRAPH_COLOURS[this._kind];
            cr.moveTo(x(points[0][0]), y(points[0][1]));
            for (const [t, v] of points.slice(1))
                cr.lineTo(x(t), y(v));
            const [lastT] = points[points.length - 1];
            if (points.length === 1)
                cr.lineTo(x(lastT) - 2, y(points[0][1]));
            cr.setLineWidth(2);
            setRgba(cr, colour, 0.95);
            cr.strokePreserve();
            cr.lineTo(x(lastT), h);
            cr.lineTo(x(points[0][0]), h);
            cr.closePath();
            setRgba(cr, colour, 0.18);
            cr.fill();
        }
        cr.$dispose();
    }
}

// the temperature's scale: at least 20° tall, on 5° steps, around the
// minute's values; the marks at 60° and 75°
function tempRange(values) {
    if (!values.length)
        return [20, 50, []];
    let lo = Math.floor((Math.min(...values) - 3) / 5) * 5;
    let hi = Math.ceil((Math.max(...values) + 3) / 5) * 5;
    if (hi - lo < 20)
        hi = lo + 20;
    return [lo, hi, [[WARM_C, BAND_COLOURS.warm], [HOT_C, BAND_COLOURS.hot]]];
}

function shareRange() {
    return [0, 1, [[0.5, null]]];
}

// a bar per core: the little ones, a gap, the big ones
class CoreBars {
    constructor() {
        this.actor = new St.DrawingArea({style_class: 'a13-tb-cores', x_expand: true});
        this.actor.connect('repaint', area => this._paint(area));
        this._groups = [];      // [[share | null, ...], ...]
    }

    update(groups) {
        this._groups = groups;
        this.actor.queue_repaint();
    }

    _paint(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const n = this._groups.reduce((a, g) => a + g.length, 0);
        if (n) {
            const gap = Math.round(w * 0.06);
            const slot = (w - gap * (this._groups.length - 1)) / n;
            const bar = slot * 0.7;
            const r = Math.min(bar / 2, 4);
            let left = 0;
            for (const group of this._groups) {
                for (const share of group) {
                    const x = left + (slot - bar) / 2;
                    // the track, then the load from the bottom
                    cr.setSourceRGBA(1, 1, 1, 0.1);
                    roundRect(cr, x, 0, bar, h, r);
                    cr.fill();
                    if (share !== null) {
                        const fill = Math.max(r * 2, h * share);
                        setRgba(cr, GRAPH_COLOURS.cpu, 0.95);
                        roundRect(cr, x, h - fill, bar, fill, r);
                        cr.fill();
                    }
                    left += slot;
                }
                left += gap;
            }
        }
        cr.$dispose();
    }
}

function roundRect(cr, x, y, w, h, r) {
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
    cr.closePath();
}

function label(text, style, params = {}) {
    const l = new St.Label({text, style_class: style, y_align: Clutter.ActorAlign.CENTER, ...params});
    l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return l;
}

function vbox(style, params = {}) {
    return new St.BoxLayout({style_class: style, orientation: Clutter.Orientation.VERTICAL, ...params});
}

function hbox(style, params = {}) {
    return new St.BoxLayout({style_class: style, orientation: Clutter.Orientation.HORIZONTAL, ...params});
}

// a caption over a large value
function cell(caption) {
    const box = vbox('a13-tb-cell', {x_expand: true});
    const value = label('—', 'a13-tb-value');
    box.add_child(label(caption, 'a13-tb-caption'));
    box.add_child(value);
    return [box, value];
}

export class StatsPanel {
    // histories: {temp, cpu, gpu} (topBarStats.js History)
    constructor(histories) {
        this._histories = histories;
        // reactive: a touch on it is the menu's (the swipe that folds it,
        // unfold.js), not a touch outside that closes it
        this.actor = new St.BoxLayout({style_class: 'a13-tb-panel', x_expand: true, reactive: true});

        // temperatures and RAM
        const top = hbox('a13-tb-cells');
        let chipCell, batteryCell, ramCell;
        [chipCell, this._chip] = cell(T.chip);
        [batteryCell, this._battery] = cell(T.battery);
        [ramCell, this._ram] = cell(T.ram);
        top.add_child(chipCell);
        top.add_child(batteryCell);
        top.add_child(ramCell);
        const minute = hbox('a13-tb-graph-head');
        minute.add_child(label(T.minute, 'a13-tb-caption', {x_expand: true}));
        this._tempGraph = new Graph('temp', histories.temp, tempRange);

        // the CPU
        const cpuHead = hbox('a13-tb-head');
        this._cpu = label('—', 'a13-tb-value');
        cpuHead.add_child(label(T.cpu, 'a13-tb-title'));
        cpuHead.add_child(this._cpu);
        cpuHead.add_child(new St.Widget({x_expand: true}));
        this._cores = new CoreBars();
        this._coreCaptions = hbox('a13-tb-core-captions');
        this._littleCaption = label(T.little, 'a13-tb-caption', {x_expand: true});
        this._bigCaption = label(T.big, 'a13-tb-caption a13-tb-right');
        this._coreCaptions.add_child(this._littleCaption);
        this._coreCaptions.add_child(this._bigCaption);
        this._cpuGraph = new Graph('cpu', histories.cpu, shareRange);

        // the GPU
        const gpuHead = hbox('a13-tb-head');
        this._gpu = label('—', 'a13-tb-value');
        this._gpuFreq = label('', 'a13-tb-caption a13-tb-right', {x_expand: true});
        gpuHead.add_child(label(T.gpu, 'a13-tb-title'));
        gpuHead.add_child(this._gpu);
        gpuHead.add_child(this._gpuFreq);
        this._gpuGraph = new Graph('gpu', histories.gpu, shareRange);
        this._appsTitle = label(T.apps, 'a13-tb-caption');
        this._apps = vbox('a13-tb-apps');

        this._left = vbox('a13-tb-column', {x_expand: true});
        this._right = vbox('a13-tb-column', {x_expand: true});
        this._left.add_child(top);
        this._left.add_child(minute);
        this._left.add_child(this._tempGraph.actor);
        this._left.add_child(cpuHead);
        this._left.add_child(this._cores.actor);
        this._left.add_child(this._coreCaptions);
        this._left.add_child(this._cpuGraph.actor);
        this._right.add_child(gpuHead);
        this._right.add_child(this._gpuGraph.actor);
        this._right.add_child(this._appsTitle);
        this._right.add_child(this._apps);
        this.actor.add_child(this._left);
        this.actor.add_child(this._right);
        this.setTurned(false);
    }

    setTurned(turned) {
        this.actor.orientation = turned ? Clutter.Orientation.HORIZONTAL : Clutter.Orientation.VERTICAL;
        if (turned)
            this.actor.add_style_class_name('a13-tb-turned');
        else
            this.actor.remove_style_class_name('a13-tb-turned');
    }

    // s: {chip, battery, memory, cpu, cores: [[share...], [share...]],
    // clusters: [{big, khz}], gpu, gpuHz, gpuTemp (null: no zone of its
    // own), gpuAvailable, apps: [...]}, now in ms
    update(s, now) {
        this._chip.text = formatTemp(s.chip);
        for (const band of ['warm', 'hot'])
            this._chip.remove_style_class_name(`a13-tb-${band}`);
        const band = heatBand(s.chip);
        if (band !== 'ok')
            this._chip.add_style_class_name(`a13-tb-${band}`);
        this._battery.text = formatTemp(s.battery);
        this._ram.text = s.memory
            ? `${num((s.memory.total - s.memory.available) / 1024 ** 3)} / ${num(s.memory.total / 1024 ** 3)} ${T.gb}`
            : '—';
        this._cpu.text = formatPercent(s.cpu);
        this._cores.update(s.cores);
        const little = s.clusters.find(c => !c.big);
        const big = s.clusters.find(c => c.big);
        const nLittle = s.cores[0]?.length ?? 0;
        const nBig = s.cores[1]?.length ?? 0;
        this._littleCaption.text = `${T.little} ×${nLittle} · ${formatKhz(little?.khz)}`;
        this._bigCaption.text = nBig ? `${T.big} ×${nBig} · ${formatKhz(big?.khz)}` : '';
        // (gpuAvailable: true, false, or null while the first answer is
        // on its way: then no word on it yet)
        this._gpu.text = s.gpuAvailable ? formatPercent(s.gpu) : '—';
        this._gpuFreq.text = gpuCaption(s.gpuTemp, s.gpuHz, T.mhz);
        this._setApps(s.gpuAvailable, s.apps ?? []);
        this._tempGraph.update(now);
        this._cpuGraph.update(now);
        this._gpuGraph.update(now);
    }

    _setApps(available, apps) {
        const rows = this._apps.get_children();
        const wanted = available ? Math.max(apps.length, 1) : 1;
        while (rows.length < wanted) {
            const row = hbox('a13-tb-app');
            row.add_child(label('', 'a13-tb-app-name', {x_expand: true}));
            row.add_child(label('', 'a13-tb-app-busy a13-tb-right'));
            row.add_child(label('', 'a13-tb-app-mem a13-tb-right'));
            this._apps.add_child(row);
            rows.push(row);
        }
        rows.forEach((row, i) => (row.visible = i < wanted));
        const [name, busy, mem] = rows[0].get_children();
        if (!available || !apps.length) {
            name.text = available ? T.noApps : available === false ? T.noGpu : '';
            busy.text = mem.text = '';
            return;
        }
        apps.forEach((app, i) => {
            const [n, b, m] = rows[i].get_children();
            n.text = app.name;
            b.text = app.busy === null ? '' : formatPercent(app.busy);
            m.text = formatBytes(app.memory);
        });
    }
}
