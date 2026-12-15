// SPDX-License-Identifier: GPL-2.0-or-later
// Notifications swiped away (the ergonomist's G-N):
// - in the date menu's list, a notification follows the finger sideways
//   and fades; let go past 40 % of its width, or flicked, it flies off on
//   the finger's speed and is dismissed (GNOME then folds its row away; a
//   closed stack of an app's notifications goes as a whole, GNOME's rule
//   for its close button); let go earlier, it springs back with a soft
//   rebound;
// - a banner at the top: up hides it (it stays in the list), sideways
//   dismisses it, a tap still opens it.
// A swipe starts only once the finger has gone 2 mm, mostly along its
// direction: taps stay taps and the list still scrolls.
// And what they say, for a phone (council 1 and 2, D4#7, E4#5, E4#11,
// D5#14):
// - the date menu's list scrolls under the finger, flicks on, and gives at
//   its ends like a rubber band (TouchScroll);
// - Calls' missed call: «Пропущенный вызов» over «Иван Иванов · 10:15» (Calls
//   sends Pango markup that GNOME 50 shows raw);
// - Chatty: the sender as the title and the last message's text instead of
//   «N сообщений» (read from Chatty's own history), «Копировать код» on a
//   4-8 digit code;
// - a burst of an app's notifications replaces the banner's text in place,
//   with a count, instead of a queue of banners 4 s each;
// - no banner from Clocks while its window (the ringing alarm) is in front;
// - a new message sounds and buzzes (feedbackd, haptics.js messageAlert):
//   GNOME 50 sounds only what names its own sound, never Chatty's SMS;
//   a missed call buzzes too (feedbackd's phone-missed-call);
// - the newest card in the date menu shows its actions;
// - every notification is written to a log (notifications.jsonl) that the
//   history view shows by day: «Все уведомления» under the list, and the
//   «Уведомления» launcher (D-Bus org.a13.Notifications.ShowHistory).
// Notifications stay until the user clears them (request 4): a swipe, the
// list's «Очистить», or a tap that opens them (that one only). GNOME removes
// them by itself in other ways, all closed here:
// - an app's 11th notification dropped its oldest (MAX_NOTIFICATIONS_PER_
//   SOURCE): no cap;
// - a "transient" one went with its banner: it stays in the list;
// - the app withdrew it (Chatty when its chat is read, Calls' missed call
//   when the call list is seen, GApplication's withdraw_notification, the
//   freedesktop CloseNotification): it stays; the app is not told
//   otherwise. A withdrawn alarm of Clocks (stopped in its window or
//   snoozed) loses its buttons (calls.js);
// - the app quit (its D-Bus name gone): its notifications stay;
// - a tap on one of a freedesktop app's notifications removed all of them:
//   only the tapped one goes.
// A banner still slides away after its time; the notification stays in the
// list under the clock and on the lock screen. Apps' own updates of a
// notification (the same id) still replace it.
// gsd-power's «suspend soon» warning is dropped before GNOME sees it.
// gsd-power's low battery notices sound and buzz (feedbackd battery-low,
// battery-caution).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageList from 'resource:///org/gnome/shell/ui/messageList.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as NotificationDaemon from 'resource:///org/gnome/shell/ui/notificationDaemon.js';
import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import {mm, Spring, OPEN, CLOSE, animationsOn} from './unfold.js';
import {History, logNotification} from './history.js';
import {QuietFollowsDnd, HideRingOutput, messageAlert, stopAlerts} from './haptics.js';
import {_} from './i18n.js';

const BEGIN_MM = 2;
const DISMISS_SHARE = 0.4;      // of the notification's width
const FLICK = 0.35;             // points per ms
const FLICK_MIN_MM = 4;
const FADE_SHARE = 0.9;         // of the width: faded to MIN_OPACITY
const MIN_OPACITY = 0.3;
const HIDE_MM = 6;              // a banner up this far hides
const RUBBER = 0.25;            // a banner pulled down moves this much
const FLY_MIN_MS = 80;
const FLY_MAX_MS = 180;

// the swiped notifications, for destroy()
const swipes = new Map();

function fade(message, distance) {
    const width = Math.max(1, message.width);
    const share = Math.clamp(Math.abs(distance) / (width * FADE_SHARE), 0, 1);
    message.opacity = Math.round(255 * (1 - (1 - MIN_OPACITY) * share));
}

// back where it was, on the menus' soft spring (one small rebound)
function springBack(message) {
    const x0 = message.translation_x;
    const y0 = message.translation_y;
    const o0 = message.opacity;
    if (!animationsOn() || (!x0 && !y0)) {
        message.set({translation_x: 0, translation_y: 0, opacity: 255});
        return;
    }
    message._a13Back?.stop();
    message._a13Back = new Spring(p => {
        message.translation_x = x0 * (1 - p);
        message.translation_y = y0 * (1 - p);
        message.opacity = Math.round(Math.clamp(o0 + (255 - o0) * p, 0, 255));
    });
    message._a13Back.progress = 0;
    message._a13Back.settle(1, OPEN, () => (message._a13Back = null));
}

// off the screen's side at the finger's speed, then `done`
function flyOff(message, velocity, done) {
    message._a13Back?.stop();
    const sign = Math.sign(message.translation_x || velocity) || 1;
    const target = sign * (message.width + mm(4));
    const distance = Math.abs(target - message.translation_x);
    const duration = Math.abs(velocity) > 0.05
        ? Math.clamp(distance / Math.abs(velocity), FLY_MIN_MS, FLY_MAX_MS) : FLY_MAX_MS;
    message.ease({
        translation_x: target,
        opacity: 0,
        duration,
        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        onComplete: done,
    });
}

// a sideways swipe (and for a banner, up) on `message`
function setUp(message, banner = false) {
    if (swipes.has(message) || !message.canClose?.())
        return;
    const pan = new Clutter.PanGesture({
        name: 'a13-phone notification swipe',
        pan_axis: banner ? Clutter.PanAxis.BOTH : Clutter.PanAxis.X,
        max_n_points: 1,
    });
    pan.set_begin_threshold(mm(BEGIN_MM));
    let axis = null;
    pan.connect('may-recognize', () => {
        const delta = pan.get_accumulated_delta();
        const [dx, dy] = [delta.get_x(), delta.get_y()];
        if (Math.abs(dx) > Math.abs(dy)) {
            axis = 'x';
            return true;
        }
        axis = 'y';
        return banner && dy < 0;
    });
    pan.connect('recognize', () => {
        message._a13Back?.stop();
        message.remove_transition('translation-x');
        message.remove_transition('opacity');
    });
    pan.connect('pan-update', () => {
        const delta = pan.get_accumulated_delta();
        if (axis === 'x') {
            message.translation_x = delta.get_x();
            fade(message, delta.get_x());
        } else {
            const dy = delta.get_y();
            message.translation_y = dy < 0 ? dy : dy * RUBBER;
            fade(message, Math.min(dy, 0) * 3);
        }
    });
    pan.connect('end', () => {
        const delta = pan.get_accumulated_delta();
        const velocity = pan.get_velocity();
        if (axis === 'x') {
            const dx = delta.get_x();
            const vx = velocity.get_x();
            const flick = Math.abs(vx) > FLICK && Math.abs(dx) > mm(FLICK_MIN_MM) &&
                Math.sign(vx) === Math.sign(dx);
            if (Math.abs(dx) > message.width * DISMISS_SHARE || flick)
                flyOff(message, flick ? vx : 0, () => message.close());
            else
                springBack(message);
        } else {
            const dy = delta.get_y();
            const vy = velocity.get_y();
            if (-dy > mm(HIDE_MM) || (vy < -FLICK && -dy > mm(BEGIN_MM)))
                hideBanner(message);
            else
                springBack(message);
        }
    });
    pan.connect('cancel', () => springBack(message));
    message.add_action(pan);
    swipes.set(message, pan);
    message.connectObject('destroy', () => {
        message._a13Back?.stop();
        swipes.delete(message);
    }, swipes);
}

// a banner's text on two lines (GNOME: one until it is expanded; design
// review 2): its body's expander open, to 2 lines; expanded, GNOME's 6
const BANNER_LINES = 2;
function bannerLines(message) {
    const layout = message._bodyBin?.layout_manager;
    if (!layout || !('expandLines' in layout) || message._a13Lines)
        return;
    message._a13Lines = true;
    const fold = () => {
        message._bodyBin.remove_transition('@layout.expansion');
        layout.expandLines = BANNER_LINES;
        layout.expansion = 1;
    };
    message.connectObject(
        'expanded', () => (layout.expandLines = 6),
        'unexpanded', fold, layout);
    if (!message.expanded)
        fold();
}

// GNOME's banner hidden as if its time were up: it stays in the list
function hideBanner(message) {
    const tray = Main.messageTray;
    if (tray._banner !== message) {
        springBack(message);
        return;
    }
    tray._expireNotification?.();
}

// (the patterns read other apps' notifications, in either language)
const T = {
    copyCode: _('Copy code'),
    fromRe: /^(?:New message from|Новое сообщение от)\s+(.+)$/,
    countRe: /^\d+\s+(?:messages?\b|сообщени)/,
    calledRe: /\s(?:from|от)\s+(.+)$/,
};

// The list under the finger: it follows it, flicks on, and past an end
// gives like a rubber band (a soft resistance, at most OVER_MM), then
// springs back. St's scroll view takes only the wheel.
const OVER_MM = 12;
const FLING_TAU_MS = 325;       // a flick goes on this long, decaying
const FLING_MIN = 0.15;         // points per ms
const FLING_MIN_MS = 120;

export class TouchScroll {
    // `view`: the St.ScrollView; `content`: what moves past the ends
    constructor(view, content) {
        this._view = view;
        this._content = content;
        this._over = 0;
        this._back = new Spring(p => (content.translation_y = Math.round(this._over * p)));
        const pan = new Clutter.PanGesture({
            name: 'a13-phone list scroll',
            pan_axis: Clutter.PanAxis.Y,
            max_n_points: 1,
        });
        pan.set_begin_threshold(mm(BEGIN_MM));
        let start = null;
        pan.connect('recognize', () => {
            this.stop();
            // (caught while past an end: from where it is drawn)
            start = {value: view.vadjustment.value - this._undamp(content.translation_y)};
        });
        pan.connect('pan-update', () => {
            if (!start)
                return;
            this._to(start.value - pan.get_accumulated_delta().get_y());
        });
        pan.connect('end', () => {
            start = null;
            this._release(-pan.get_velocity().get_y());
        });
        pan.connect('cancel', () => {
            start = null;
            this._release(0);
        });
        view.add_action(pan);
        this._pan = pan;
    }

    get _max() {
        const adj = this._view.vadjustment;
        return Math.max(adj.lower, adj.upper - adj.page_size);
    }

    _damp(o) {
        const m = mm(OVER_MM);
        return m * Math.tanh(o / (2 * m));
    }

    _undamp(t) {
        const m = mm(OVER_MM);
        const r = Math.clamp(t / m, -0.99, 0.99);
        return 2 * m * Math.atanh(r);
    }

    // the list at `raw` (its scroll value), past an end with the rubber
    _to(raw) {
        const adj = this._view.vadjustment;
        const max = this._max;
        const value = Math.clamp(raw, adj.lower, max);
        adj.value = value;
        // (past the top the content comes down: + y)
        this._content.translation_y = Math.round(this._damp(value - raw));
    }

    _release(velocity) {
        const t = this._content.translation_y;
        if (t) {
            this._over = t;
            this._back.progress = 1;
            this._back.settle(0, CLOSE, () => (this._content.translation_y = 0));
            return;
        }
        if (Math.abs(velocity) < FLING_MIN || !animationsOn())
            return;
        const adj = this._view.vadjustment;
        const target = Math.clamp(adj.value + velocity * FLING_TAU_MS, adj.lower, this._max);
        const distance = Math.abs(target - adj.value);
        if (distance < 1)
            return;
        // (ease-out-quad starts at 2 d / T: the finger's speed)
        adj.ease(target, {
            duration: Math.max(FLING_MIN_MS, 2 * distance / Math.abs(velocity)),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    stop() {
        this._view.vadjustment.remove_transition('value');
        this._back.stop();
    }

    destroy() {
        this.stop();
        this._view.remove_action(this._pan);
        this._content.translation_y = 0;
    }
}

const CALLS = 'org.gnome.Calls';
const CHATTY = 'sm.puri.Chatty';
const WHATSAPP = 'waydroid.com.whatsapp';
const CLOCKS = 'org.gnome.clocks';
const CHATTY_DB = GLib.build_filenamev([GLib.get_home_dir(), '.purple', 'chatty', 'db',
    'chatty-history.db']);
// the last message received in a conversation (`id`: Chatty's notification
// id, the conversation's name), read-only; Python's sqlite3 (no SQLite
// binding in the Shell)
const LAST_TEXT = `import sqlite3, sys
c = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True, timeout=1)
r = c.execute('select m.body from messages m join threads t on m.thread_id = t.id '
              'where t.name = ? and m.direction = 1 order by m.id desc limit 1',
              (sys.argv[2],)).fetchone()
sys.stdout.write(r[0] if r else '')`;
// a code: 4 to 8 digits on their own (not a phone number's)
const CODE = /(?<![\d+\-])\d{4,8}(?![\d\-])/;

function appIdOf(source) {
    return source?._appId ?? source?.app?.get_id?.()?.replace(/\.desktop$/, '') ?? null;
}

// what markup says, without the markup
function plain(text) {
    if (!text || !/[<&]/.test(text))
        return text;
    try {
        return Pango.parse_markup(text, -1, '')[2];
    } catch {
        return text.replace(/<[^>]*>/g, '');
    }
}

// Markup in an app's text (Calls: «Пропущенный вызов от <b>Иван Иванов</b>»): the
// body shows the notification spec's markup as GNOME shows it for
// freedesktop apps (util.js fixMarkup: <b>, <i>, <u>; anything else
// escaped, shown as it is written); <a href> keeps its text. GNOME 50 shows
// a GApplication's body as plain text, tags and all. A title has no
// markup: its tags go.
const MARKUP = /<\/?(?:[biu]|a(?:\s[^>]*)?)>/i;

function withMarkup(notification) {
    const title = notification.title ?? '';
    if (/<[^>]+>/.test(title))
        notification.title = plain(title);
    const body = notification.body ?? '';
    if (notification.useBodyMarkup || !MARKUP.test(body))
        return;
    notification.body = body.replace(/<a(?:\s[^>]*)?>|<\/a>/gi, '');
    notification.useBodyMarkup = true;
}

function hhmm(datetime) {
    return (datetime ?? GLib.DateTime.new_now_local()).format('%H:%M');
}

function copyCode(notification, text) {
    const code = CODE.exec(text ?? '')?.[0];
    if (!code || notification._a13Code)
        return;
    notification._a13Code = code;
    notification.addAction(T.copyCode,
        () => St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, code));
}

function lastText(id, done) {
    try {
        const proc = Gio.Subprocess.new(['python3', '-I', '-c', LAST_TEXT, CHATTY_DB, id],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        proc.communicate_utf8_async(null, null, (p, result) => {
            let text = '';
            try {
                [, text] = p.communicate_utf8_finish(result);
            } catch (e) {
                console.warn(`a13-phone: notifications: Chatty's history: ${e.message}`);
            }
            done(text?.trim() || null);
        });
    } catch (e) {
        console.warn(`a13-phone: notifications: Chatty's history: ${e.message}`);
        done(null);
    }
}

// What an app's notification says, made plain before it is shown; `logged`
// once its final text is known
function rewrite(notification, logged) {
    const app = appIdOf(notification.source);
    const body = notification.body ?? '';
    if (app === CALLS) {
        const text = plain(body);
        const who = T.calledRe.exec(text)?.[1];
        // «Пропущенный вызов» / «Иван Иванов · 10:15»
        if (who)
            notification.body = `${who} · ${hhmm(notification.datetime)}`;
        withMarkup(notification);
    } else if (app === CHATTY) {
        const who = T.fromRe.exec(notification.title ?? '')?.[1];
        if (who)
            notification.title = who;
        if (T.countRe.test(body) && notification.id) {
            lastText(notification.id, text => {
                if (text && !notification._a13Gone)
                    notification.body = text;
                copyCode(notification, notification.body);
                logged();
            });
            return;
        }
        copyCode(notification, body);
    } else {
        // (Chatty's text is the message itself, never markup)
        withMarkup(notification);
    }
    logged();
}

// The apps whose notifications tell of a message, and feedbackd's event for
// it. Calls rings and Clocks plays its alarm by themselves; other apps'
// notifications sound as GNOME sounds them (their own sound, with the banner).
// Calls' only notification is a missed call (calls-notifier.c), and Calls
// asks feedbackd for none: its weak buzz (the a13 theme) comes from here.
const ALERTS = new Map([
    [CHATTY, 'message-new-sms'],
    [CALLS, 'phone-missed-call'],
    ['org.gnome.Geary', 'message-new-email'],
    ['org.gnome.Evolution', 'message-new-email'],
    ['org.mozilla.Thunderbird', 'message-new-email'],
    ['thunderbird', 'message-new-email'],
    // an Android app in Waydroid (its notifications come through Waydroid's
    // bridge as a freedesktop app "waydroid.<package>"); Android's own sound
    // for it is off (WhatsApp's settings: tone «Без звука», a test call)
    [WHATSAPP, 'message-new-instant'],
]);

// Calls reports a call the person declined as missed too (the modem's
// call ends the same way, a13-mm: state 7, reason 4, whoever ended it), and
// sends «Пропущенный вызов» at once. A person who touched the phone (or
// pressed a key) a moment before it came declined it, silenced it or saw it
// end: the notification stays, without its buzz. A call missed in a pocket
// buzzes as before.
const SEEN_CALL_MS = 4000;

function justUsed() {
    const idle = global.backend.get_core_idle_monitor?.()?.get_idletime?.();
    return typeof idle === 'number' && idle < SEEN_CALL_MS;
}

// a new message's sound: each one, banner or not, locked or not
function alertFor(source, notification) {
    const app = appIdOf(source);
    const event = ALERTS.get(app);
    const policy = source.policy;
    const fdo = notification._a13Fdo ?? pendingFdo;
    if (fdo && (fdo.category === 'call' || fdo.suppressSound))
        return;
    if (!event || notification.sound || notification._a13Gone ||
        notification.urgency === MessageTray.Urgency.LOW ||
        (policy && (!policy.enable || !policy.enableSound)))
        return;
    if (app === CALLS && justUsed()) {
        console.log('a13-phone: notifications: a missed call just seen or declined: no buzz');
        return;
    }
    messageAlert(app, event);
}

// Clocks' window in front: it rings there, a banner would cover its time
function clocksInFront() {
    const app = Shell.WindowTracker.get_default().focus_app;
    return !!app && app.get_id() === `${CLOCKS}.desktop` && !Main.overview.visible &&
        !Main.sessionMode.isLocked;
}

// A banner's count (a burst of one app's notifications: the latest shown
// in place, how many in a chip)
function countChip(banner, count) {
    const content = banner._header?.get_children()
        .find(c => c.has_style_class_name?.('message-header-content'));
    if (!content)
        return;
    const chip = new St.Label({
        style_class: 'a13-burst-chip',
        text: String(count),
        y_align: Clutter.ActorAlign.CENTER,
    });
    content.insert_child_at_index(chip, 1);
    banner._a13Count = count;
}

const SHOWN = [MessageTray.State.SHOWING, MessageTray.State.SHOWN];

// GNOME keeps this many notifications of a source and drops the oldest
// (messageTray.js MAX_NOTIFICATIONS_PER_SOURCE, not exported)
const GNOME_CAP = 10;

// 'withdrawn' (notification): its app withdrew it, it stays (calls.js)
export const withdrawals = new Signals.EventEmitter();

function withdraw(notification) {
    if (!notification || notification._a13Withdrawn || notification._a13Gone)
        return;
    notification._a13Withdrawn = true;
    // (the app only: a title is a caller's or a sender's name, and the
    // journal goes to the PC)
    console.log(`a13-phone: notifications: kept, withdrawn by ${appIdOf(notification.source)}`);
    withdrawals.emit('withdrawn', notification);
}

// Waydroid's bridge (an Android app's notification) as a freedesktop app:
// desktop-entry "waydroid.<package>", Android's category ("call" for a
// ringing or ongoing call of WhatsApp), its actions' ids and labels,
// suppress-sound (Android's silent ones). They are kept on the notification
// (_a13Fdo) once GNOME made it, and told to calls.js ('notify', notification),
// for new ones and updates alike; during GNOME's own handling (its
// 'notification-added') they are pendingFdo. A call's notification is made
// critical: its banner stays while it rings and shows under «Не беспокоить»
// too (calls.js rings and buzzes for it as for a phone call).
export const fdoNotes = new Signals.EventEmitter();
let pendingFdo = null;

function androidInfo(params) {
    const [appName, , , , , actions, hints] = params ?? [];
    const entry = hint(hints, 'desktop-entry');
    if (typeof entry !== 'string' || !entry.startsWith('waydroid.'))
        return null;
    const ids = [], labels = [];
    for (let i = 0; i + 1 < (actions?.length ?? 0); i += 2) {
        if (actions[i] === 'default')
            continue;
        ids.push(actions[i]);
        labels.push(actions[i + 1]);
    }
    return {
        app: entry,
        appName,
        category: hint(hints, 'category') ?? '',
        resident: !!hint(hints, 'resident'),
        transient: !!hint(hints, 'transient'),
        suppressSound: !!hint(hints, 'suppress-sound'),
        urgency: hint(hints, 'urgency'),
        actionIds: ids,
        actionLabels: labels,
    };
}

// gsd-power's warning before the idle suspend (the phone suspends after
// 5 min idle on battery) has no use on a phone: it is never shown, listed,
// logged or sounded. It is told by what gsd-power 50 gives it
// (gsd-power-manager.c show_sleep_warning, create_notification), not by its
// translated text: desktop-entry gnome-power-panel, urgency critical, no
// image; gsd-power's battery notices all carry an icon (battery-low/
// caution/action) and stay. (gsd-power shows none on a chassis "handset";
// the phone's is not.) Its id is answered as usual, and its
// CloseNotification later as GNOME would (NotificationClosed, "closed by
// the app").
const dropped = new Set();

function hint(hints, name) {
    const value = hints?.[name];
    return value instanceof GLib.Variant ? value.deepUnpack() : value;
}

function sleepWarning(hints) {
    return hint(hints, 'desktop-entry') === 'gnome-power-panel' &&
        hint(hints, 'urgency') === 2 &&
        !hint(hints, 'image-path') && !hint(hints, 'image_path') &&
        !hint(hints, 'image-data') && !hint(hints, 'image_data') && !hint(hints, 'icon_data');
}

// gsd-power's low battery notices (UPower's PercentageLow 20 %, then
// PercentageCritical 5 % and the action's last warning) show silently: GNOME
// sounds only a notification that names its own sound, and gsd-power's
// canberra "battery-caution" has no file in the Yaru or freedesktop sound
// themes. Told by their icon (gsd-power-manager.c engine_charge_low/
// critical/action: battery-low-symbolic, battery-caution-symbolic,
// battery-action-symbolic), not by their translated text; a peripheral's
// (a mouse, headphones) has its own device icon and stays silent.
// feedbackd's battery-low and battery-caution: a sound and 2 or 3 buzzes
// (the a13 theme, a13-ringtone setup), only the buzzes under «Не беспокоить».
const POWER_APP = 'org.gnome.SettingsDaemon.Power';

function batteryEvent(appIcon, hints) {
    if (hint(hints, 'desktop-entry') !== 'gnome-power-panel')
        return null;
    const icon = [appIcon, hint(hints, 'image-path'), hint(hints, 'image_path')]
        .find(name => typeof name === 'string' && name.startsWith('battery-'));
    if (icon?.startsWith('battery-low'))
        return 'battery-low';
    if (icon?.startsWith('battery-caution') || icon?.startsWith('battery-action'))
        return 'battery-caution';
    return null;
}

// GNOME's ways of removing notifications without the user, closed
function keepNotifications(injections) {
    // GtkNotificationDaemonAppSource: the app's withdraw_notification
    injections.overrideMethod(NotificationDaemon.GtkNotificationDaemonAppSource.prototype,
        'removeNotification', () => function (notificationId) {
            withdraw(this._notifications?.[notificationId]);
        });
    // freedesktop apps: CloseNotification (the daemon's own D-Bus object,
    // whose methods are looked up on each call)
    const fdo = Main.notificationDaemon?._fdoNotificationDaemon;
    if (fdo && typeof fdo.CloseNotification === 'function') {
        injections.overrideMethod(fdo, 'CloseNotification', () => function (id) {
            if (dropped.delete(id)) {
                this._emitNotificationClosed?.(id, 3);
                return;
            }
            withdraw(this._notifications?.get(id));
        });
    }
    if (fdo && typeof fdo.NotifyAsync === 'function') {
        injections.overrideMethod(fdo, 'NotifyAsync', notify => function (params, invocation) {
            const [, replacesId, appIcon, , , , hints] = params ?? [];
            const battery = batteryEvent(appIcon, hints);
            if (battery) {
                // (an update of a notice it shows: no second alert)
                if (!(replacesId && this._notifications?.has(replacesId))) {
                    console.log(`a13-phone: notifications: gsd-power's ${battery}`);
                    messageAlert(POWER_APP, battery);
                }
                return notify.call(this, params, invocation);
            }
            const android = androidInfo(params);
            if (android) {
                if (android.category === 'call' && hints)
                    hints.urgency = new GLib.Variant('y', 2);
                const id = replacesId && this._notifications?.has(replacesId)
                    ? replacesId : this._nextNotificationId;
                pendingFdo = android;
                try {
                    return notify.call(this, params, invocation);
                } finally {
                    pendingFdo = null;
                    const notification = this._notifications?.get(id);
                    if (notification) {
                        notification._a13Fdo = android;
                        fdoNotes.emit('notify', notification);
                    }
                }
            }
            if (!sleepWarning(hints) || (replacesId && this._notifications?.has(replacesId)))
                return notify.call(this, params, invocation);
            const id = replacesId && dropped.has(replacesId) ? replacesId : this._nextNotificationId++;
            dropped.add(id);
            console.log('a13-phone: notifications: gsd-power\'s idle suspend warning dropped');
            return invocation.return_value(GLib.Variant.new('(u)', [id]));
        });
    }
    // a freedesktop app gone from the bus (sources made from now on; GNOME
    // binds this at a source's start): its notifications stay
    const FdoSource = NotificationDaemon.FdoNotificationDaemonSource.prototype;
    injections.overrideMethod(FdoSource, '_onNameVanished', vanished => function () {
        if (this.notifications.length)
            return;
        vanished.call(this);
    });
    // a tap on one opens the app and removes that one only (GNOME: all of
    // the app's)
    injections.overrideMethod(FdoSource, 'open', () => function () {
        this.openApp();
    });
}

export class Notifications {
    constructor() {
        this._injections = new InjectionManager();
        // the list's notifications from now on
        this._injections.overrideMethod(MessageList.NotificationMessageGroup.prototype,
            '_addNotification', addNotification => function (notification) {
                addNotification.call(this, notification);
                const message = this._notificationToMessage?.get(notification);
                if (message)
                    setUp(message);
            });
        // and the ones it has
        const dateMenu = Main.panel.statusArea.dateMenu;
        const list = dateMenu?._messageList;
        if (list) {
            const walk = actor => {
                if (actor instanceof MessageList.NotificationMessage)
                    setUp(actor);
                else
                    actor.get_children().forEach(walk);
            };
            walk(list);
        }
        keepNotifications(this._injections);
        this._quiet = new QuietFollowsDnd();
        this._ringOutput = new HideRingOutput();
        const tray = Main.messageTray;
        // what they say: the ones GNOME brought back at its start too
        for (const source of tray.getSources()) {
            for (const n of source.notifications) {
                n._a13Logged = true;
                rewrite(n, () => {});
            }
        }
        // what they say, a burst, Clocks, the log
        this._injections.overrideMethod(MessageTray.Source.prototype, 'addNotification',
            addNotification => function (notification) {
                notification.connect('destroy', () => (notification._a13Gone = true));
                // (it stays after its banner)
                if (notification.isTransient)
                    notification.isTransient = false;
                rewrite(notification, () => logNotification(notification));
                const quiet = appIdOf(this) === CLOCKS && clocksInFront();
                const urgency = notification.urgency;
                if (quiet)
                    notification.urgency = MessageTray.Urgency.LOW;
                // past GNOME's cap it would drop the oldest: it sees none
                // while it adds this one
                const kept = !this.notifications.includes(notification) &&
                    this.notifications.length >= GNOME_CAP ? this.notifications : null;
                if (kept)
                    this.notifications = [];
                // (a new one: not an update, nor one GNOME brought back)
                const fresh = !notification.acknowledged &&
                    !(kept ?? this.notifications).includes(notification);
                try {
                    addNotification.call(this, notification);
                } finally {
                    if (kept) {
                        this.notifications = kept.concat(this.notifications);
                        this.countUpdated();
                    }
                }
                if (quiet)
                    notification.urgency = urgency;
                if (fresh)
                    alertFor(this, notification);
                // the banner shows another of this app's: this one in its place
                const shown = tray._notification;
                if (shown && shown !== notification && shown.source === notification.source &&
                    tray._banner && SHOWN.includes(tray._notificationState) &&
                    tray._notificationQueue.includes(notification) &&
                    notification.urgency !== MessageTray.Urgency.CRITICAL) {
                    tray._a13Burst = (tray._banner._a13Count ?? 1) + 1;
                    // (first in the queue: it follows at once)
                    tray._notificationQueue.splice(tray._notificationQueue.indexOf(notification), 1);
                    tray._notificationQueue.unshift(notification);
                    tray._hideNotification(false);
                }
            });
        // the banners
        this._injections.overrideMethod(tray, '_updateShowingNotification',
            update => function () {
                // (a burst's next banner where the last one was, not sliding in)
                if (this._a13Burst && this._bannerBin) {
                    this._bannerBin.y = 0;
                    this._bannerBin.opacity = 255;
                }
                update.call(this);
            });
        this._injections.overrideMethod(tray, '_showNotification',
            showNotification => function () {
                showNotification.call(this);
                if (this._banner) {
                    setUp(this._banner, true);
                    bannerLines(this._banner);
                    if (this._a13Burst)
                        countChip(this._banner, this._a13Burst);
                }
                delete this._a13Burst;
            });
        if (list?._scrollView && list._messageView) {
            this._scroll = new TouchScroll(list._scrollView, list._messageView);
            dateMenu.menu.connectObject('open-state-changed', (m, open) => {
                if (open)
                    this._expandNewest(list._messageView);
                else
                    this._scroll?.stop();
            }, this);
        }
        this._history = new History(dateMenu);
    }

    // the newest card with actions shows them (they were behind its ⌄):
    // «Перезвонить» under a missed call
    _expandNewest(view) {
        let newest = null;
        const walk = actor => {
            if (actor instanceof MessageList.NotificationMessage) {
                const time = actor.notification?.datetime?.to_unix() ?? 0;
                if (actor.notification && actor._actionBin?.child && (!newest || time > newest[1]))
                    newest = [actor, time];
                return;
            }
            actor.get_children().forEach(walk);
        };
        walk(view);
        const message = newest?.[0];
        if (this._expanded && this._expanded !== message && this._expanded._a13Auto)
            this._expanded.unexpand?.(false);
        this._expanded = message ?? null;
        if (message && message._actionBin?.child && !message.expanded) {
            message._a13Auto = true;
            message.expand(false);
        }
    }

    destroy() {
        this._injections.clear();
        dropped.clear();
        this._quiet?.destroy();
        this._quiet = null;
        stopAlerts();
        this._ringOutput?.destroy();
        this._ringOutput = null;
        delete Main.messageTray._a13Burst;
        Main.panel.statusArea.dateMenu?.menu?.disconnectObject(this);
        this._scroll?.destroy();
        this._scroll = null;
        this._history?.destroy();
        this._history = null;
        this._expanded = null;
        for (const [message, pan] of swipes) {
            message.disconnectObject(swipes);
            message.remove_action(pan);
            message._a13Back?.stop();
            message._a13Back = null;
            message.remove_transition('translation-x');
            message.remove_transition('opacity');
            message.set({translation_x: 0, translation_y: 0, opacity: 255});
        }
        swipes.clear();
    }
}
