// SPDX-License-Identifier: GPL-2.0-or-later
// The notifications' history (council 1: one full-screen view, two doors):
// every notification is written to ~/.local/share/a13-phone/
// notifications.jsonl (one JSON object a line: time, app, title, text),
// and the view shows the last LOG_DAYS days by day, newest first. It opens
// from «Все уведомления» under the date menu's list and from the
// «Уведомления» launcher, which calls org.a13.Notifications.ShowHistory
// on the session bus. Back (‹, Esc) closes it; so does locking.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {fixMarkup} from 'resource:///org/gnome/shell/misc/util.js';

import {TouchScroll} from './notifications.js';
import {_} from './i18n.js';

const T = {
    all: _('All notifications'),
    title: _('Notifications'),
    empty: _('No notifications'),
    today: _('Today'),
    yesterday: _('Yesterday'),
};

const LOG_DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'a13-phone']);
const LOG = GLib.build_filenamev([LOG_DIR, 'notifications.jsonl']);
const LOG_DAYS = 30;
const LOG_MAX = 2000;            // lines kept
const LOG_TRIM_BYTES = 512 * 1024;
const SHOWN_MAX = 300;

const BUS_NAME = 'org.a13.Notifications';
const BUS_PATH = '/org/a13/Notifications';
const BUS_XML = `<node><interface name="${BUS_NAME}">
  <method name="ShowHistory"/>
</interface></node>`;

// lines waiting for the file (one write at a time, in order)
const pending = [];
let writing = false;

function flush() {
    if (writing || !pending.length)
        return;
    writing = true;
    const bytes = new GLib.Bytes(new TextEncoder().encode(pending.splice(0).join('')));
    GLib.mkdir_with_parents(LOG_DIR, 0o700);
    const file = Gio.File.new_for_path(LOG);
    file.append_to_async(Gio.FileCreateFlags.PRIVATE, GLib.PRIORITY_LOW, null, (f, r) => {
        let stream;
        try {
            stream = f.append_to_finish(r);
        } catch (e) {
            console.warn(`a13-phone: history: ${e.message}`);
            writing = false;
            return;
        }
        stream.write_bytes_async(bytes, GLib.PRIORITY_LOW, null, (s, r2) => {
            try {
                s.write_bytes_finish(r2);
            } catch (e) {
                console.warn(`a13-phone: history: ${e.message}`);
            }
            s.close_async(GLib.PRIORITY_LOW, null, () => {
                writing = false;
                flush();
            });
        });
    });
}

// a notification as it is shown (after notifications.js's rewrite)
export function logNotification(notification) {
    if (notification.isTransient || notification._a13Logged)
        return;
    notification._a13Logged = true;
    const source = notification.source;
    const entry = {
        t: notification.datetime?.to_unix() ?? Math.floor(Date.now() / 1000),
        app: source?.title ?? '',
        title: notification.title ?? '',
        body: notification.body ?? '',
    };
    // (the body's markup, as the list shows it)
    if (notification.useBodyMarkup)
        entry.markup = true;
    pending.push(`${JSON.stringify(entry)}\n`);
    flush();
}

function readLog(done) {
    Gio.File.new_for_path(LOG).load_contents_async(null, (f, r) => {
        let entries = [];
        try {
            const [, contents] = f.load_contents_finish(r);
            entries = new TextDecoder().decode(contents).split('\n').filter(l => l)
                .map(l => {
                    try {
                        return JSON.parse(l);
                    } catch {
                        return null;
                    }
                }).filter(e => e && typeof e.t === 'number');
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                console.warn(`a13-phone: history: ${e.message}`);
        }
        done(entries);
    });
}

// the log kept to LOG_DAYS and LOG_MAX lines (once per start of the Shell)
function trimLog() {
    const file = Gio.File.new_for_path(LOG);
    file.query_info_async('standard::size', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_LOW, null,
        (f, r) => {
            let size = 0;
            try {
                size = f.query_info_finish(r).get_size();
            } catch {
                return;
            }
            if (size < LOG_TRIM_BYTES)
                return;
            readLog(entries => {
                const since = Date.now() / 1000 - LOG_DAYS * 86400;
                const kept = entries.filter(e => e.t >= since).slice(-LOG_MAX);
                const text = kept.map(e => `${JSON.stringify(e)}\n`).join('');
                file.replace_contents_bytes_async(new GLib.Bytes(new TextEncoder().encode(text)),
                    null, false, Gio.FileCreateFlags.PRIVATE, null, (ff, rr) => {
                        try {
                            ff.replace_contents_finish(rr);
                        } catch (e) {
                            console.warn(`a13-phone: history: ${e.message}`);
                        }
                    });
            });
        });
}

function dayName(date, today) {
    const day = GLib.DateTime.new_local(date.get_year(), date.get_month(), date.get_day_of_month(), 0, 0, 0);
    const days = Math.round(today.difference(day) / GLib.TIME_SPAN_DAY);
    if (days === 0)
        return T.today;
    if (days === 1)
        return T.yesterday;
    // «28 ноября» (the locale's month in the genitive: %-d %B)
    return date.format(days < 300 ? '%-d %B' : '%-d %B %Y');
}

class HistoryView {
    constructor(onClosed) {
        this._onClosed = onClosed;
        const dark = St.Settings.get().color_scheme === St.SystemColorScheme.PREFER_DARK;
        this.actor = new St.BoxLayout({
            style_class: dark ? 'a13-history a13-dark' : 'a13-history',
            reactive: true,
            can_focus: true,
        });
        setVertical(this.actor);
        const back = new St.Button({
            style_class: 'a13-history-back',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            can_focus: true,
            child: new St.Label({
                text: `‹   ${T.title}`,
                x_expand: true,
                x_align: Clutter.ActorAlign.START,
                y_align: Clutter.ActorAlign.CENTER,
            }),
        });
        back.connect('clicked', () => this.close());
        this._box = new St.BoxLayout({style_class: 'a13-history-list', x_expand: true});
        setVertical(this._box);
        this._scroll = new St.ScrollView({
            style_class: 'a13-history-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.EXTERNAL,
            x_expand: true,
            y_expand: true,
            child: this._box,
        });
        this.actor.add_child(back);
        this.actor.add_child(this._scroll);
        this._touch = new TouchScroll(this._scroll, this._box);
        this.actor.connect('key-press-event', (a, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        Main.layoutManager.addTopChrome(this.actor);
        this._fit();
        Main.layoutManager.connectObject('monitors-changed', () => this._fit(), this);
        Main.sessionMode.connectObject('updated', () => {
            if (Main.sessionMode.isLocked)
                this.close();
        }, this);
        // (no modal grab: the bottom bar's home swipe and back stay; home
        // shows the overview, which closes the view)
        Main.overview.connectObject('showing', () => this.close(), this);
        this.actor.grab_key_focus();
        readLog(entries => this._fill(entries));
    }

    _fit() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        // (the work area: the top bar and the bottom bar's back and home
        // stay)
        const area = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
        this.actor.set_position(area.x, area.y);
        this.actor.set_size(area.width, area.height);
    }

    _fill(entries) {
        if (!this.actor)
            return;
        this._box.destroy_all_children();
        const since = Date.now() / 1000 - LOG_DAYS * 86400;
        const shown = entries.filter(e => e.t >= since).slice(-SHOWN_MAX).reverse();
        if (!shown.length) {
            this._box.add_child(new St.Label({style_class: 'a13-history-empty', text: T.empty,
                x_align: Clutter.ActorAlign.CENTER}));
            return;
        }
        const now = GLib.DateTime.new_now_local();
        const today = GLib.DateTime.new_local(now.get_year(), now.get_month(), now.get_day_of_month(), 0, 0, 0);
        let day = null;
        for (const e of shown) {
            const date = GLib.DateTime.new_from_unix_local(e.t);
            const name = dayName(date, today);
            if (name !== day) {
                day = name;
                this._box.add_child(new St.Label({style_class: 'a13-history-day', text: name}));
            }
            const row = new St.BoxLayout({style_class: 'a13-history-row', x_expand: true});
            setVertical(row);
            row.add_child(new St.Label({
                style_class: 'a13-history-app',
                text: `${e.app || ''} · ${date.format('%H:%M')}`,
            }));
            if (e.title)
                row.add_child(wrapped(new St.Label({style_class: 'a13-history-title', text: e.title})));
            if (e.body) {
                const body = new St.Label({style_class: 'a13-history-body'});
                if (e.markup)
                    body.clutter_text.set_markup(fixMarkup(e.body, true));
                else
                    body.text = e.body;
                row.add_child(wrapped(body));
            }
            this._box.add_child(row);
        }
    }

    close() {
        if (!this.actor)
            return;
        Main.layoutManager.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        Main.overview.disconnectObject(this);
        this._touch.destroy();
        this.actor.destroy();
        this.actor = null;
        this._onClosed?.();
    }
}

function wrapped(label) {
    label.clutter_text.line_wrap = true;
    label.clutter_text.ellipsize = 0;
    return label;
}

function setVertical(box) {
    if ('orientation' in box)
        box.orientation = Clutter.Orientation.VERTICAL;
    else
        box.vertical = true;
}

export class History {
    constructor(dateMenu) {
        trimLog();
        // «Все уведомления» beside «Очистить»
        const clear = dateMenu?._messageList?._clearButton;
        const controls = clear?.get_parent();
        if (controls) {
            this._button = new St.Button({
                style_class: 'message-list-clear-button button a13-history-button',
                label: T.all,
                can_focus: true,
                x_align: Clutter.ActorAlign.END,
            });
            this._button.connect('clicked', () => {
                dateMenu.menu.close();
                this.show();
            });
            controls.add_child(this._button);
        }
        this._dbus = Gio.DBusExportedObject.wrapJSObject(BUS_XML, this);
        this._dbus.export(Gio.DBus.session, BUS_PATH);
        if (dateMenu)
            dateMenu._a13History = this;
        this._dateMenu = dateMenu;
        this._nameId = Gio.bus_own_name_on_connection(Gio.DBus.session, BUS_NAME,
            Gio.BusNameOwnerFlags.NONE, null, null);
    }

    ShowHistory() {
        this.show();
    }

    show() {
        if (this._view || Main.sessionMode.isLocked || Main.sessionMode.isGreeter)
            return;
        Main.overview.hide();
        Main.panel.closeCalendar?.();
        Main.panel.closeQuickSettings?.();
        this._view = new HistoryView(() => (this._view = null));
    }

    // back.js (B1): one step back closes the view; true if it was open
    close() {
        if (!this._view)
            return false;
        this._view.close();
        return true;
    }

    destroy() {
        if (this._dateMenu?._a13History === this)
            delete this._dateMenu._a13History;
        this._view?.close();
        this._view = null;
        this._button?.destroy();
        this._button = null;
        if (this._nameId)
            Gio.bus_unown_name(this._nameId);
        this._nameId = 0;
        this._dbus?.unexport();
        this._dbus = null;
    }
}
