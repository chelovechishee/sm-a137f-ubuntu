// SPDX-License-Identifier: GPL-2.0-or-later
// The turned top bar (twice as wide: the notch is at a side then) has room
// for more than the time; it shows, besides the chip (topBar.js):
// - the date right after the time, "Sun, 13 Dec" («Вс, 13 дек.»), a part of
//   the clock (a touch there opens the date menu too); it follows the
//   clock's own minute (GNOME's wall clock), no timer of its own;
// - the next alarm at the start of the right-hand items, "⏰ 7:00" (another
//   day's: "Mon 7:00"), only while an alarm is set: GNOME Clocks' alarms as
//   a13-alarm-wake plans them ($XDG_RUNTIME_DIR/a13-alarm-wake.json: the
//   time each rings next, a snoozed one's next ring too); the file is
//   watched (inotify), and an alarm that has rung is dropped at the chip's
//   next reading;
// - what is playing in the middle, "Title — Artist", cut with an ellipsis,
//   only while something plays: the media players' MPRIS (D-Bus) as GNOME's
//   own media message follows them, events only.
// When it all does not fit, what is playing goes first (or is cut shorter),
// then the date. Upright, and on the lock screen, none of them is shown.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Mpris from 'resource:///org/gnome/shell/ui/mpris.js';

import {_} from './i18n.js';
import {isLandscape} from './landscape.js';
import {TABLET} from './device.js';
import {alarmText, dateText, nextAlarm, playingText} from './topBarStats.js';

const PLAN = 'a13-alarm-wake.json';
// points: the least width worth showing a title in, the least room
// between the bar's three parts
const MIN_PLAYING_PT = 140;
const GAP_PT = 24;

const T = {
    alarm: _('Next alarm'),
};

// what a box's items take, without the filler that wants all the rest
// (gestures.js: the bar's empty parts open the menus) and the hidden ones
function itemsWidth(box) {
    const node = box.get_theme_node();
    let width = node.get_padding(St.Side.LEFT) + node.get_padding(St.Side.RIGHT);
    let items = 0;
    for (const child of box.get_children()) {
        if (!child.visible || child.x_expand)
            continue;
        width += child.get_preferred_width(-1)[1];
        items++;
    }
    return width + Math.max(0, items - 1) * (box.layout_manager?.spacing ?? 0);
}

export class LandscapeBar {
    constructor() {
        this._shown = true;
        this._active = true;
        this._turned = false;
        this._later = 0;
        this._alarmAt = null;
        this._iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._iface.connectObject('changed::clock-format', () => this._syncAlarm(), this);

        // the date, in the clock
        const dateMenu = Main.panel.statusArea.dateMenu;
        this._clockLabel = dateMenu?._clockDisplay ?? null;
        this._date = new St.Label({style_class: 'a13-tb-date', y_align: Clutter.ActorAlign.CENTER, visible: false});
        // (whole: the left box's filler gives way, not the date; gestures.js)
        this._date.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._clockLabel?.get_parent()?.insert_child_above(this._date, this._clockLabel);
        dateMenu?._clock?.connectObject('notify::clock', () => this._syncDate(), this);

        // the next alarm, first of the right-hand items
        this._alarm = new St.BoxLayout({style_class: 'a13-tb-alarm', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._alarm.add_child(new St.Icon({icon_name: 'alarm-symbolic', style_class: 'a13-tb-alarm-icon'}));
        this._alarmLabel = new St.Label({style_class: 'a13-tb-alarm-label', y_align: Clutter.ActorAlign.CENTER});
        this._alarmLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._alarm.add_child(this._alarmLabel);
        this._alarm.accessible_name = T.alarm;
        Main.panel._rightBox.insert_child_at_index(this._alarm, 0);
        const plan = Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_runtime_dir(), PLAN]));
        this._plan = plan;
        this._planMonitor = plan.monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, null);
        this._planMonitor.connect('changed', () => this._readPlan());

        // what is playing, in the middle
        this._playing = new St.Bin({style_class: 'a13-tb-playing', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._playingLabel = new St.Label({y_align: Clutter.ActorAlign.CENTER});
        this._playingLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._playing.set_child(this._playingLabel);
        Main.panel._centerBox.add_child(this._playing);
        this._mpris = Main.panel.statusArea.dateMenu?._messageList?._messageView?._mediaSource ?? null;
        if (!this._mpris) {
            this._ownMpris = new Mpris.MprisSource();
            this._mpris = this._ownMpris;
        }
        this._players = new Set();
        this._mpris.connectObject(
            'player-added', (s, p) => this._watchPlayer(p),
            'player-removed', (s, p) => this._unwatchPlayer(p), this);
        for (const p of this._mpris.players)
            this._watchPlayer(p);

        this._syncDate();
        this._readPlan();
        this._syncPlaying();
        this.sync();
    }

    destroy() {
        this._unfit();
        this._iface.disconnectObject(this);
        Main.panel.statusArea.dateMenu?._clock?.disconnectObject(this);
        this._planMonitor.cancel();
        this._planMonitor = null;
        for (const p of this._players)
            p.disconnectObject(this);
        this._players.clear();
        this._mpris.disconnectObject(this);
        this._ownMpris = null;
        this._date.destroy();
        this._alarm.destroy();
        this._playing.destroy();
    }

    // the lock screen and the login screen: nothing
    setShown(shown) {
        this._shown = shown;
        this.sync();
    }

    // the screen on (the chip's readings run)
    setActive(active) {
        this._active = active;
        if (active)
            this._syncAlarm();
    }

    // at every reading of the chip: an alarm that has rung goes
    tick() {
        if (this._alarmAt !== null && this._alarmAt <= Date.now() / 1000)
            this._readPlan();
    }

    sync() {
        const turned = isLandscape() && this._shown;
        if (turned !== this._turned) {
            this._turned = turned;
            if (turned) {
                for (const box of [Main.panel._leftBox, Main.panel._rightBox])
                    box.connectObject('queue-relayout', () => this._queueFit(), this);
            } else {
                this._unfit();
            }
        }
        this._alarm.visible = turned && this._alarmAt !== null;
        if (this._alarm.visible)
            this._placeAlarm();
        // (the date and what is playing: as they fit, _fit())
        if (turned) {
            this._queueFit();
        } else {
            this._date.visible = false;
            this._playing.visible = false;
        }
    }

    // ---- the date

    _syncDate() {
        const text = dateText(GLib.DateTime.new_now_local());
        if (this._date.text !== text) {
            this._date.text = text;
            this.sync();
        }
    }

    // ---- the alarm

    _readPlan() {
        this._plan.load_contents_async(null, (f, r) => {
            let plan = null;
            try {
                const [, bytes] = f.load_contents_finish(r);
                plan = JSON.parse(new TextDecoder().decode(bytes));
            } catch {
                plan = null;
            }
            if (!this._planMonitor)
                return;
            this._alarmAt = nextAlarm(plan, Date.now() / 1000);
            this._syncAlarm();
        });
    }

    _syncAlarm() {
        if (this._alarmAt !== null) {
            const twelve = this._iface.get_string('clock-format') === '12h';
            const text = alarmText(this._alarmAt, Date.now() / 1000, twelve);
            if (this._alarmLabel.text !== text)
                this._alarmLabel.text = text;
        }
        this.sync();
    }

    // first of the right-hand items: after the empty part that opens the
    // quick settings (gestures.js), which would put it in the middle
    _placeAlarm() {
        const box = Main.panel._rightBox;
        const filler = box.get_children().find(c => c !== this._alarm && c.x_expand);
        if (filler && this._alarm.get_previous_sibling() !== filler)
            box.set_child_above_sibling(this._alarm, filler);
    }

    // ---- what is playing

    _watchPlayer(player) {
        if (this._players.has(player))
            return;
        this._players.add(player);
        player.connectObject('changed', () => this._syncPlaying(), this);
        this._syncPlaying();
    }

    _unwatchPlayer(player) {
        player.disconnectObject(this);
        this._players.delete(player);
        this._syncPlaying();
    }

    _syncPlaying() {
        const player = [...this._players].find(p => p.canPlay && p.status === 'Playing');
        const text = player ? playingText(player.trackTitle, player.trackArtists) : '';
        if (this._playingLabel.text !== text) {
            this._playingLabel.text = text;
            this.sync();
        }
    }

    // ---- fitting: what is playing goes first, then the date

    _queueFit() {
        if (this._later)
            return;
        this._later = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._later = 0;
            this._fit();
            return GLib.SOURCE_REMOVE;
        });
    }

    _unfit() {
        Main.panel._leftBox.disconnectObject(this);
        Main.panel._rightBox.disconnectObject(this);
        if (this._later)
            global.compositor.get_laters().remove(this._later);
        this._later = 0;
    }

    _fit() {
        if (!this._turned || !Main.panel.get_stage())
            return;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        // (the monitor's: at monitors-changed the bar still has its old width)
        const monitor = Main.layoutManager.primaryMonitor;
        const width = monitor?.width ?? Main.panel.width;
        const gap = GAP_PT * scale;
        // the left-hand items without the date, then with it
        const box = this._date.get_parent();
        const spacing = box?.layout_manager?.spacing ?? 0;
        const dateWidth = this._date.text ? this._date.get_preferred_width(-1)[1] + spacing : 0;
        let left = itemsWidth(Main.panel._leftBox);
        if (this._date.visible)
            left -= dateWidth;
        const right = itemsWidth(Main.panel._rightBox);
        // (the tablet's clock has its date in both orientations: GNOME's
        // clock-show-date)
        const withDate = !TABLET && !!this._date.text && left + dateWidth + right + gap <= width;
        if (withDate)
            left += dateWidth;
        if (this._date.visible !== withDate)
            this._date.visible = withDate;
        // what is playing: in the middle of the work area, as GNOME's bar
        // puts its centre box (panel.js), so twice the nearer side's room
        let middle = width / 2;
        if (monitor) {
            const area = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
            middle = (width + 2 * (area.x - monitor.x) + area.width - monitor.width) / 2;
        }
        const room = 2 * Math.min(middle - left - gap, width - middle - right - gap);
        const text = this._playingLabel.get_preferred_width(-1)[1];
        const playing = !!this._playingLabel.text && room >= Math.min(text, MIN_PLAYING_PT * scale);
        if (this._playing.visible !== playing)
            this._playing.visible = playing;
        if (playing) {
            const w = Math.floor(Math.min(text, room));
            if (this._playing.width !== w)
                this._playing.set_width(w);
        }
    }
}
