// SPDX-License-Identifier: GPL-2.0-or-later
// The notifications on the lock screen (the curtain), large and with what
// they say, as on Android: per app a card with its icon and name, then
// its newest notifications (up to MAX_NOTES), each with its title (the
// sender) in bold and two or three lines of its text, readable at arm's
// length. GNOME shows what they say only for the apps whose
// details-in-lock-screen is on (org.gnome.desktop.notifications.
// application, on by default here: 90-a13.gschema.override, so Settings
// still turns it off per app); the others keep GNOME's card (icon,
// app) made as large, with "N уведомлений" under the app's name (GNOME
// showed a bare count, from two on: a single one showed the app alone).
// The lock screen's hint (GNOME: "Click or press a key to unlock" in bold
// whenever the seat is not in touch mode, one line ~600 points wide that
// stretched the clock's column off the screen) is always the touch text,
// wrapped and smaller (stylesheet.css .a13-lock-hint); the date wraps too
// when the text size makes it wider than the screen. GNOME builds the list each time the screen locks
// (UnlockDialog's NotificationsBox, a class it does not export).
//
// How it is reached (new8): nothing of GNOME's lock screen is replaced.
// When a lock screen (an UnlockDialog) is added to the screen shield, it
// is left to finish building; before its first frame the card makers of
// that one list (the instance, not the class) are wrapped and its cards
// made again. The cards' column is kept within the screen by the list's
// own width (stylesheet.css) and by centring the list in the column GNOME
// gives it (x_align: one property, no relayout loop). Every hook catches
// its errors ("a13-phone: lock notes: ..." in the journal) and falls back
// to GNOME's own cards.
// Council 2 (new19):
// - Every notification still in the list shows (GNOME showed only those
//   not yet seen as a banner: an SMS read as a banner was gone from the
//   lock screen), up to MAX_NOTES per app, newest first; a tap on one
//   lifts the curtain and opens it (as a tap on it in the list would).
// - «Зарядка · 40 %» under the date while the charger is in (UPower's
//   display device): «Заряжено» when full.
// - Turned (landscape), two columns: the clock, the date and the
//   charging line on the left 40 %, the notes on the right 60 %, top
//   aligned (in one column the cards were cut by the bottom edge).
// - A ringing call or alarm (calls.js) covers the lock screen with its
//   card: the caller's name (the number under it) with «Отклонить» on the
//   left and «Ответить» on the right; the time, large, and the alarm's name
//   with «Отложить» (grey) on the left and «Остановить» (accent) on the
//   right; buttons 152 px tall, 32 px apart. Answer accepts the call
//   (Calls' Accept on the bus) and the phone stays locked (lock-call,
//   below); Decline hangs up; Stop and Snooze are Clocks' own buttons
//   of its notification, so the phone stays locked. The card comes up
//   from the bottom on a soft spring (ω 16, ζ 0.8) and goes back down the
//   same way, its two buttons breathe (scale 1.03, 1.2 s) until touched.
//   calls.js keeps the screen on meanwhile, rotate.js keeps it portrait
//   for a call.
// - lock-call (the owner's decisions of 12-11): a call that is on
//   (talking, dialling, held; calls.js liveCall) has its card on the lock
//   screen, so it can be ended without the PIN: whether it was answered
//   here, placed before the screen locked (the power key, the idle time)
//   or is the emergency dialer's (emergency.js; its own dialog stays over
//   it while it lasts). The caller's name, the number under it, and above
//   them the call's time ticking (00:42), «Вызов…» while it is dialled,
//   «Удержание» while held; under them the loudspeaker («Динамик») and
//   the mute («Без звука») toggles, 120 px tall, lit when on, and
//   «Завершить», red, full width, 152 px: the largest target. The toggles
//   are Calls' own (a13-callaudio through calls.js), so they show what
//   Calls shows and the other way round. All three are plain buttons as
//   the ringing card's: they act on a release over them, never on a touch
//   that slides off (a brush while the phone is handled); at the ear the
//   black cover (proximity.js) takes every touch first. Answer turns the
//   ringing card into this one in place: the buttons rise and settle on a
//   spring with a little give, nothing flies in anew. A tap on the name
//   opens Calls (an Android call's app) through the usual unlock, the PIN
//   pad if there is a PIN. At the end «Вызов завершён» for 1.8 s, then the
//   card goes down. An Android app's call (WhatsApp) gets «Завершить» only
//   if its notification has that button, and no toggles: its sound is
//   Android's. Turned, the buttons keep to 560 px in the middle.
// These live in the dialog's main box: its layout manager is ours for as
// long as we have the dialog (GNOME's places everything in portrait and
// is asked to do so first in every case; ours then places the columns
// or the card), GNOME's back when we let go.
// new7 replaced UnlockDialog._init and the class's card makers (so they
// ran inside GNOME's constructor on every later lock, unguarded) and
// fitted the column from 'notify::allocation' with a restyle per frame;
// the phone's lock screen then lost its swipe.
// Swiped away (batch 4): a sideways swipe on a card removes what it shows,
// as a swipe in the date menu's list does (gone from both), locked: it
// reveals nothing. The finger on a notification of a card with several
// moves that one; on a card with one, or on the app's name, the card (all
// of the app's notifications, as the list's closed stack). It follows the
// finger 1:1, tilting a little and fading; let go past SWIPE_SHARE of its
// width, or flicked, it flies off on the finger's speed and the gap closes
// on a soft spring; let go earlier, it springs back. A mostly vertical drag
// stays the curtain's (the swipe starts only once the finger has gone
// 2 mm, more sideways than up), a tap still opens.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gettext from 'gettext';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import St from 'gi://St';

import Gio from 'gi://Gio';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as UnlockDialog from 'resource:///org/gnome/shell/ui/unlockDialog.js';

import * as Calls from './calls.js';
import {unlockThen} from './curtain.js';
import {BAR_HEIGHT} from './gestures.js';
import {Spring, OPEN, animationsOn, mm} from './unfold.js';
import {pick} from './device.js';
import {tick} from './haptics.js';
import {_, fmt, ngettext, pgettext} from './i18n.js';

const MAX_NOTES = 10;           // per app, the newest (GNOME keeps 10 at most)
const BODY_CHARS = 140;         // about three lines of the card's text
const CARDS_WIDTH = pick(500, 576); // px at most (stylesheet.css has the same)
const SIDE_MARGIN = 12;         // px from the screen's sides at least
const HINT_TEXT = Gettext.domain('gnome-shell').gettext('Swipe up to unlock');
const T = {
    charging: _('Charging'), full: _('Charged'), incoming: _('Incoming call'), answer: _('Answer'),
    decline: _('Decline'), alarm: _('Alarm'), stop: _('Stop'), snooze: _('Snooze'),
    // a call that is on (the lock screen's own words: short, for big buttons)
    calling: pgettext('lock screen call', 'Calling…'), held: pgettext('lock screen call', 'On hold'),
    ended: pgettext('lock screen call', 'Call ended'), end: pgettext('lock screen call', 'End call'),
    speaker: pgettext('lock screen call', 'Speaker'), mute: pgettext('lock screen call', 'Mute'),
};
const LEFT_COLUMN = 0.4;        // turned: the clock's share of the width
const SIDE_PAD = 24;            // px, the columns' and the card's sides
const ALERT_SPRING = {omega: 16, zeta: 0.8};
const SWAP_SPRING = {omega: 14, zeta: 0.62};   // a little give: the buttons settle
const SWAP_RISE = 40;           // px the new buttons come up from
const SWAP_SCALE = 0.92;        // and the size they grow from
const ENDED_MS = 1800;          // «Вызов завершён» stays this long
const ENDED_FADE_MS = 250;      // its buttons fade meanwhile
const LIVE_MAX_WIDTH = 560;     // px, a call's card turned: its buttons' width
const BREATHE_MS = 1200;
const ALARM_TIME_SCALE = 2.5;   // the alarm's time against the lock clock's

// UPower's display device: the battery as the top bar shows it
const UPOWER_IFACE = `<node><interface name="org.freedesktop.UPower.Device">
  <property name="State" type="u" access="read"/>
  <property name="Percentage" type="d" access="read"/>
  <property name="IsPresent" type="b" access="read"/>
</interface></node>`;
const UPowerProxy = Gio.DBusProxy.makeProxyWrapper(UPOWER_IFACE);
const UP_CHARGING = 1;
const UP_FULL = 4;

// "1 notification", "5 notifications" (Russian: three forms, in the .po)
function notesText(n) {
    return fmt(ngettext('%d notification', '%d notifications', n), n);
}

// a tap on `actor` lifts the curtain and opens the notification `which()`
// gives (if it is still there)
function tapOpens(actor, which) {
    actor.reactive = true;
    const click = new Clutter.ClickGesture({name: 'a13-phone lock note'});
    click.connect('recognize', () => {
        const n = which();
        if (!n)
            return;
        console.log(`a13-phone: lock notes: opening «${n.title}»`);
        actor.add_style_pseudo_class('active');
        unlockThen(() => {
            if (!n._destroyed && n.source)
                n.activate();
        });
    });
    actor.add_action(click);
}

const SWIPE_BEGIN_MM = 2;
const SWIPE_SHARE = 0.35;       // of the width: let go past it, it goes
const SWIPE_FLICK = 0.35;       // points per ms
const SWIPE_FLICK_MIN_MM = 4;
const SWIPE_TILT = 5;           // degrees at a whole width
const SWIPE_FADE = 0.9;         // of the width: faded to SWIPE_MIN_OPACITY
const SWIPE_MIN_OPACITY = 0.3;
const SWIPE_FLY_MIN_MS = 90;
const SWIPE_FLY_MAX_MS = 200;
const GAP_SPRING = {omega: 18, zeta: 0.82};

// the cards with a swipe (card -> its gesture), for _release()
const swipeCards = new Map();

function swiped(actor, dx) {
    const width = Math.max(1, actor.width);
    const share = Math.clamp(Math.abs(dx) / (width * SWIPE_FADE), 0, 1);
    actor.translation_x = dx;
    actor.rotation_angle_z = Math.clamp(dx / width, -1.5, 1.5) * SWIPE_TILT;
    actor.opacity = Math.round(255 * (1 - (1 - SWIPE_MIN_OPACITY) * share));
}

// the list's scroll view and the list clip their content: while a card
// moves sideways it is clipped only above and below (else it is cut 20 px
// short of the screen's side)
function sideClip(actor, on) {
    if (!!actor._a13Unclipped === on)
        return;
    let view = actor._a13Unclipped;
    if (on) {
        view = actor.get_parent();
        while (view && !(view instanceof St.ScrollView))
            view = view.get_parent();
        if (!view)
            return;
    }
    actor._a13Unclipped = on ? view : null;
    try {
        view._a13Unclips = Math.max(0, (view._a13Unclips ?? 0) + (on ? 1 : -1));
        // (and the list itself, an St.Viewport, clips to its view)
        const list = view.child;
        if (view._a13Unclips) {
            const side = global.stage.width;
            view.set_clip(-side, 0, view.width + 2 * side, view.height);
            if (list && 'clip_to_view' in list)
                list.clip_to_view = false;
        } else {
            view.remove_clip();
            if (list && 'clip_to_view' in list)
                list.clip_to_view = true;
        }
    } catch {
        // (the lock screen going: its list with it)
    }
}

function swipeStop(actor) {
    actor._a13Swipe?.stop();
    actor._a13RoomClose?.();
    actor._a13Swipe = null;
    actor.remove_transition('translation-x');
    actor.remove_transition('rotation-angle-z');
    actor.remove_transition('opacity');
}

function swipeReset(actor) {
    swipeStop(actor);
    actor.set({translation_x: 0, rotation_angle_z: 0, opacity: 255, margin_top: 0, margin_bottom: 0});
    if (actor._a13Hidden) {
        // (it stayed: GNOME kept it, its notifications gone or not)
        actor._a13Hidden = false;
        actor.show();
    }
    actor.set_height(-1);
    actor.clip_to_allocation = false;
    sideClip(actor, false);
}

// a short swipe: back, on the menus' soft spring (one small rebound)
function swipeBack(actor) {
    const x0 = actor.translation_x;
    if (!animationsOn() || !x0) {
        swipeReset(actor);
        return;
    }
    swipeStop(actor);
    actor._a13Swipe = new Spring(p => swiped(actor, x0 * (1 - p)));
    actor._a13Swipe.progress = 0;
    actor._a13Swipe.settle(1, OPEN, () => swipeReset(actor));
}

// the next visible sibling of `actor` (dir 1: below it, -1: above it)
function nextShown(actor, dir) {
    let a = dir > 0 ? actor.get_next_sibling() : actor.get_previous_sibling();
    while (a && !a.visible)
        a = dir > 0 ? a.get_next_sibling() : a.get_previous_sibling();
    return a;
}

// off the side at the finger's speed; then its room closes on a spring and
// `done` removes what it showed
function swipeOff(actor, velocity, done) {
    swipeStop(actor);
    const sign = Math.sign(actor.translation_x || velocity) || 1;
    const target = sign * (actor.width + mm(6));
    const fly = Math.abs(velocity) > 0.05
        ? Math.clamp(Math.abs(target - actor.translation_x) / Math.abs(velocity),
            SWIPE_FLY_MIN_MS, SWIPE_FLY_MAX_MS)
        : SWIPE_FLY_MAX_MS;
    const close = () => {
        sideClip(actor, false);
        if (actor._a13Dead) {
            done();
            return;
        }
        if (!animationsOn()) {
            actor.hide();
            done();
            return;
        }
        // the gap: its height and the box's spacing beside it. A margin
        // can't be negative (Clutter refuses it), so the room is handed to
        // a neighbour: the card (already flown off, unseen) leaves the
        // layout, and the card below it (or above it, for the last one)
        // takes its height and the spacing as its own top (bottom) margin,
        // which closes on the spring; a card alone just shrinks
        const height = actor.height;
        const gap = actor.get_parent()?.layout_manager?.spacing ?? 0;
        const below = nextShown(actor, 1);
        const neighbour = below ?? nextShown(actor, -1);
        const side = below ? 'margin_top' : 'margin_bottom';
        const base = neighbour ? neighbour[side] : 0;
        const room = height + gap;
        let neighbourGone = false;
        const goneId = neighbour?.connect('destroy', () => (neighbourGone = true)) ?? 0;
        if (neighbour) {
            actor.hide();
            actor._a13Hidden = true;
            neighbour[side] = base + room;
        } else {
            actor.clip_to_allocation = true;
        }
        const setRoom = p => {
            const q = Math.clamp(p, 0, 1);
            if (!neighbour)
                actor.height = Math.max(0, height * q);
            else if (!neighbourGone)
                neighbour[side] = base + Math.round(room * q);
        };
        // (the room closed at once, also when the spring is stopped early)
        const closed = () => {
            actor._a13RoomClose = null;
            setRoom(0);
            if (goneId && !neighbourGone)
                neighbour.disconnect(goneId);
        };
        actor._a13RoomClose = closed;
        actor._a13Swipe = new Spring(setRoom);
        actor._a13Swipe.progress = 1;
        actor._a13Swipe.settle(0, GAP_SPRING, () => {
            closed();
            actor._a13Swipe = null;
            done();
        }, undefined, p => p <= 0.002);
    };
    if (!animationsOn()) {
        close();
        return;
    }
    actor.ease({
        translation_x: target,
        rotation_angle_z: sign * SWIPE_TILT * 1.4,
        opacity: 0,
        duration: fly,
        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        onComplete: close,
    });
}

// what the finger on `card` swipes: [actor, its notifications]
function swipeTarget(card, source, pan) {
    const notes = (card._a13Notes ?? []).filter(([note]) => !note._a13Dead && note.visible);
    if (notes.length > 1) {
        const at = pan.get_begin_centroid_abs();
        for (const [note, n] of notes) {
            const [ok, x, y] = note.transform_stage_point(at.x, at.y);
            if (ok && x >= 0 && y >= 0 && x < note.width && y < note.height)
                return [note, [n]];
        }
    }
    return [card, [...source.notifications]];
}

function dismiss(notifications) {
    for (const n of notifications) {
        if (n._destroyed || n._a13Gone)
            continue;
        try {
            n.destroy(MessageTray.NotificationDestroyedReason.DISMISSED);
        } catch (e) {
            fail(`dismissing «${n.title}»`, e);
        }
    }
}

// a sideways swipe on a card (GNOME keeps the card's box over its rebuilds)
function swipeAway(card, source) {
    if (swipeCards.has(card))
        return;
    const pan = new Clutter.PanGesture({
        name: 'a13-phone lock note swipe',
        pan_axis: Clutter.PanAxis.X,
        max_n_points: 1,
    });
    pan.set_begin_threshold(mm(SWIPE_BEGIN_MM));
    let moving = null;
    let gone = null;
    pan.connect('may-recognize', () => {
        const delta = pan.get_accumulated_delta();
        return Math.abs(delta.get_x()) > Math.abs(delta.get_y()) && !card._a13Going;
    });
    pan.connect('recognize', () => {
        try {
            [moving, gone] = swipeTarget(card, source, pan);
        } catch (e) {
            fail('swipe', e);
            [moving, gone] = [card, [...source.notifications]];
        }
        swipeStop(moving);
        moving.set_pivot_point(0.5, 0.5);
        sideClip(moving, true);
        debug(`swipe: ${moving === card ? 'card' : 'note'} of ${source.title}`);
    });
    pan.connect('pan-update', () => {
        if (moving && !moving._a13Dead)
            swiped(moving, pan.get_accumulated_delta().get_x());
    });
    pan.connect('end', () => {
        const actor = moving;
        const notifications = gone;
        moving = gone = null;
        if (!actor || actor._a13Dead)
            return;
        const dx = pan.get_accumulated_delta().get_x();
        const vx = pan.get_velocity().get_x();
        const flick = Math.abs(vx) > SWIPE_FLICK && Math.abs(dx) > mm(SWIPE_FLICK_MIN_MM) &&
            Math.sign(vx) === Math.sign(dx);
        if (Math.abs(dx) <= actor.width * SWIPE_SHARE && !flick) {
            swipeBack(actor);
            return;
        }
        if (actor === card)
            card._a13Going = true;
        console.log(`a13-phone: lock notes: swiped away ${notifications.length} of ${source.title}`);
        swipeOff(actor, flick ? vx : 0, () => {
            dismiss(notifications);
            card._a13Going = false;
            // (the card stays while the app has others; a note GNOME made
            // again is a new actor)
            if (!actor._a13Dead)
                swipeReset(actor);
        });
    });
    pan.connect('cancel', () => {
        const actor = moving;
        moving = gone = null;
        if (actor && !actor._a13Dead)
            swipeBack(actor);
    });
    card.reactive = true;
    card.add_action(pan);
    swipeCards.set(card, pan);
    card.connect('destroy', () => {
        card._a13Dead = true;
        swipeStop(card);
        sideClip(card, false);
        swipeCards.delete(card);
    });
}

function unswipe(card) {
    const pan = swipeCards.get(card);
    if (!pan)
        return;
    swipeCards.delete(card);
    card.remove_action(pan);
    card._a13Going = false;
    swipeReset(card);
}

// GNOME's card of an app whose notifications are not shown: its count, in
// words, on a line of its own under the app's name, from one on
function countedCard(source, box, cardMaker) {
    box.add_style_class_name('a13-lock-card');
    if (!box._a13Tap) {
        box._a13Tap = true;
        tapOpens(box, () => source.notifications.at(-1) ?? null);
    }
    const [title, count] = cardMaker(source, box);
    const text = count?.get_parent();
    if (!title || !count || !text)
        return [title, count];
    text.orientation = Clutter.Orientation.VERTICAL;
    text.style_class = 'a13-lock-text';
    title.add_style_class_name('a13-lock-app');
    count.style_class = 'a13-lock-count';
    count.x_align = Clutter.ActorAlign.START;
    const sync = () => {
        // (GNOME sets the count's text to the number of unseen ones, shown
        // from two on: here every one still in the list)
        if (/^[0-9]+$/.test(count.text)) {
            count.text = notesText(source.notifications.length);
            return;
        }
        if (!count.visible && source.notifications.length > 0)
            count.visible = true;
    };
    count.connect('notify::text', sync);
    count.connect('notify::visible', sync);
    sync();
    return [title, count];
}

function fail(what, e) {
    console.error(`a13-phone: lock notes: ${what}: ${e?.message ?? e}`);
}

// a journal line per lock screen taken, only while the file
// $XDG_RUNTIME_DIR/a13-phone-debug exists (as keyboard.js)
const DEBUG_FILE = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'a13-phone-debug']);
function debug(text) {
    if (GLib.file_test(DEBUG_FILE, GLib.FileTest.EXISTS))
        console.log(`a13-phone: debug: lock notes: ${text}`);
}

function plain(text) {
    return (text ?? '').replace(/\s+/g, ' ').trim();
}

function shortened(text, max) {
    return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function wrapped(label, lines) {
    const t = label.clutter_text;
    t.line_wrap = lines > 1;
    t.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    t.ellipsize = Pango.EllipsizeMode.END;
    return label;
}

// a card's content for an app whose notifications may be shown
function detailedCard(source, box) {
    box.add_style_class_name('a13-lock-card');
    const icon = new St.Icon({
        style_class: 'unlock-dialog-notification-icon a13-lock-icon',
        fallback_icon_name: 'application-x-executable',
        y_align: Clutter.ActorAlign.START,
    });
    source.bind_property('icon', icon, 'gicon', GObject.BindingFlags.SYNC_CREATE);
    box.add_child(icon);
    const text = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        style_class: 'a13-lock-text',
        x_expand: true,
    });
    box.add_child(text);
    const app = wrapped(new St.Label({style_class: 'unlock-dialog-notification-label a13-lock-app'}), 1);
    source.bind_property_full('title', app, 'text', GObject.BindingFlags.SYNC_CREATE,
        (bind, value) => [true, plain(value)], null);
    text.add_child(app);
    const notes = source.notifications;
    // (a swipe moves one of several; swipeTarget())
    box._a13Notes = [];
    for (const n of notes.slice(-MAX_NOTES).reverse()) {
        const note = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'a13-lock-note'});
        note.connect('destroy', () => {
            note._a13Dead = true;
            sideClip(note, false);
        });
        box._a13Notes.push([note, n]);
        tapOpens(note, () => n);
        note.add_child(wrapped(new St.Label({style_class: 'a13-lock-title', text: plain(n.title)}), 1));
        let body = plain(n.body);
        // (Calls sends "<b>name</b>" without saying the body is markup)
        if (body && (n.useBodyMarkup || /<\/(b|i|u|span)>/.test(body))) {
            try {
                body = plain(Pango.parse_markup(body, -1, '')[2]);
            } catch {
                body = plain(body.replace(/<[^>]*>/g, ''));
            }
        }
        if (body)
            note.add_child(wrapped(new St.Label({style_class: 'a13-lock-body', text: shortened(body, BODY_CHARS)}), 3));
        text.add_child(note);
    }
    if (notes.length > MAX_NOTES) {
        text.add_child(new St.Label({
            style_class: 'a13-lock-more',
            text: `+${notes.length - MAX_NOTES}`,
        }));
    }
    box.visible = notes.length > 0;
    return [app, null];
}

// GNOME's own way to make a source's card again (with whatever card makers
// the list has now)
function rebuild(box) {
    for (const [source, obj] of box._sources ?? []) {
        if (!obj?.sourceBox)
            continue;
        try {
            obj.sourceBox.destroy_all_children();
            obj.sourceBox.remove_style_class_name('a13-lock-card');
            obj.titleLabel = obj.countLabel = null;
            box._showSource(source, obj, obj.sourceBox);
        } catch (e) {
            fail(`card of ${source?.title}`, e);
        }
    }
    try {
        box._updateVisibility();
    } catch (e) {
        fail('visibility', e);
    }
}

// the list's width: the stylesheet's, less on a screen too narrow for it
function listStyle() {
    const monitor = Main.layoutManager.primaryMonitor;
    if (!monitor)
        return null;
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    const room = Math.floor(monitor.width / scale) - 2 * SIDE_MARGIN;
    return room < CARDS_WIDTH ? `width: ${Math.max(room, 200)}px;` : null;
}

const MAKERS = ['_makeNotificationDetailedSource', '_makeNotificationSource'];
// GNOME's: a source's card shown only with unseen notifications; ours:
// with any still in the list
const SHOWERS = ['_showSource', '_countChanged', '_visibleChanged'];

function showAll(box, source, obj) {
    if (!obj?.sourceBox)
        return;
    const shown = !!obj.visible && source.notifications.length > 0;
    if (obj.sourceBox.visible !== shown)
        obj.sourceBox.visible = shown;
    box._updateVisibility();
}

function isLandscape() {
    const monitor = Main.layoutManager.primaryMonitor;
    return !!monitor && monitor.width > monitor.height;
}

function setBox(actor, x1, y1, x2, y2) {
    const box = new Clutter.ActorBox();
    box.x1 = Math.round(x1);
    box.y1 = Math.round(y1);
    box.x2 = Math.round(Math.max(x1, x2));
    box.y2 = Math.round(Math.max(y1, y2));
    actor.allocate(box);
}

// The lock screen's main box: GNOME's layout first (it places the clock,
// the notes and the menu buttons in one column), then, turned, the clock
// left and the notes right, and a ringing call's or alarm's card over all
const PhoneLockLayout = GObject.registerClass(
class PhoneLockLayout extends Clutter.LayoutManager {
    _init(gnome, dialog, alert) {
        super._init();
        this._gnome = gnome;
        this._dialog = dialog;
        this._alert = alert;
    }

    vfunc_get_preferred_width(container, forHeight) {
        return this._gnome.vfunc_get_preferred_width(container, forHeight);
    }

    vfunc_get_preferred_height(container, forWidth) {
        return this._gnome.vfunc_get_preferred_height(container, forWidth);
    }

    vfunc_allocate(container, box) {
        this._gnome.vfunc_allocate(container, box);
        const dialog = this._dialog;
        const [width, height] = box.get_size();
        const top = Main.panel.height;
        const bottom = BAR_HEIGHT + 8;
        if (this._alert.get_parent() === container) {
            // the whole screen, dimmed; its content clear of the bars
            // (AlertCard._pad())
            setBox(this._alert, 0, 0, width, height);
            if (this._alert.visible)
                return;
        }
        if (width <= height || dialog._promptBox?.visible)
            return;
        // turned: two columns
        const stack = dialog._stack;
        const notes = dialog._notificationsBox;
        const left = Math.floor(width * LEFT_COLUMN);
        const [, , stackWidth] = stack.get_preferred_size();
        const columnWidth = Math.min(stackWidth, left - 2 * SIDE_PAD);
        const [, stackHeight] = stack.get_preferred_height(columnWidth);
        const stackX = Math.floor((left - columnWidth) / 2);
        const stackY = Math.max(top, Math.floor(top + (height - top - bottom - stackHeight) / 2));
        setBox(stack, stackX, stackY, stackX + columnWidth, stackY + stackHeight);
        if (notes?.visible) {
            const notesWidth = width - left - SIDE_PAD;
            const [, notesHeight] = notes.get_preferred_height(notesWidth);
            const y1 = top + 8;
            setBox(notes, left, y1, left + notesWidth, Math.min(height - bottom, y1 + notesHeight));
        }
    }
});

function alertButton(label, icon, style) {
    const content = new St.BoxLayout({
        style_class: 'a13-alert-button-box',
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
    });
    if (icon)
        content.add_child(new St.Icon({icon_name: icon, style_class: 'a13-alert-button-icon'}));
    content.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
    const button = new St.Button({
        style_class: `a13-alert-button ${style}`,
        child: content,
        x_expand: true,
        can_focus: true,
        accessible_name: label,
    });
    button.set_pivot_point(0.5, 0.5);
    return button;
}

// a call's time: 00:42, 1:02:03
function callTime(since) {
    const s = Math.max(0, Math.floor((GLib.get_monotonic_time() - since) / 1e6));
    const two = n => String(n).padStart(2, '0');
    const [h, m] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
    return h ? `${h}:${two(m)}:${two(s % 60)}` : `${two(m)}:${two(s % 60)}`;
}

// A ringing call's or alarm's card over the lock screen, or the card of a
// call that is on
const AlertCard = GObject.registerClass(
class AlertCard extends St.BoxLayout {
    _init(dialog, watch) {
        super._init({
            style_class: 'a13-lock-alert',
            orientation: Clutter.Orientation.VERTICAL,
            visible: false,
            reactive: true,
        });
        this._dialog = dialog;
        this._watch = watch;
        this._kind = null;          // 'call PATH' | 'alarm' | 'live PATH' | 'ended' | null
        this._live = null;          // the call that is on, as shown
        this._liveButtons = null;   // which buttons it has ('calls', 'android ...')
        this._tickTimer = 0;
        this._endedTimer = 0;
        this.add_child(new St.Widget({y_expand: true}));
        this._subtitle = new St.Label({style_class: 'a13-alert-subtitle', x_align: Clutter.ActorAlign.CENTER});
        this._title = new St.Label({style_class: 'a13-alert-title', x_align: Clutter.ActorAlign.CENTER});
        this._detail = new St.Label({style_class: 'a13-alert-detail', x_align: Clutter.ActorAlign.CENTER});
        for (const label of [this._title, this._detail]) {
            label.clutter_text.line_wrap = true;
            label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
            label.clutter_text.line_alignment = Pango.Alignment.CENTER;
        }
        // the text on its own scrim: the lock screen's video stays bright
        // around it, the white letters never sit on its bright ring
        this._text = new St.BoxLayout({
            style_class: 'a13-alert-text',
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            reactive: true,
        });
        this._text.add_child(this._subtitle);
        this._text.add_child(this._title);
        this._text.add_child(this._detail);
        this.add_child(this._text);
        // a call that is on: a tap on its name opens Calls (or the Android
        // app) through the usual unlock, the PIN pad if there is a PIN
        const open = new Clutter.ClickGesture({name: 'a13-phone lock call'});
        open.connect('recognize', () => this._openLive());
        this._text.add_action(open);
        this.add_child(new St.Widget({y_expand: true}));
        this._buttons = new St.BoxLayout({style_class: 'a13-alert-buttons', x_expand: true});
        this._buttons.set_pivot_point(0.5, 0.5);
        this.add_child(this._buttons);
        // the card in from the bottom and back down; the clock and the
        // notes under it fade the other way
        this._spring = new Spring(p => {
            this.translation_y = (1 - p) * (this.height || global.stage.height);
            this.opacity = Math.round(255 * Math.clamp(p * 1.5, 0, 1));
            this._under(Math.round(255 * Math.clamp(1 - p * 1.5, 0, 1)));
        });
        // one content for another (Answer: the ringing card becomes the
        // call's): the buttons come up and settle with a little give, the
        // text brightens again
        this._swap = new Spring(p => {
            const q = Math.clamp(p, 0, 1);
            this._buttons.opacity = Math.round(255 * q);
            this._buttons.translation_y = (1 - p) * SWAP_RISE;
            this._buttons.set_scale(SWAP_SCALE + (1 - SWAP_SCALE) * p, SWAP_SCALE + (1 - SWAP_SCALE) * p);
            this._text.opacity = Math.round(255 * (0.5 + 0.5 * q));
        });
        this._clockText = null;
        watch.connectObject('changed', () => this.sync(), this);
        this.connect('destroy', () => {
            this._spring.stop();
            this._swap.stop();
            this._stopTick();
            if (this._endedTimer)
                GLib.source_remove(this._endedTimer);
            this._endedTimer = 0;
            watch.disconnectObject(this);
            this._clockText?.disconnect(this._clockTextId);
        });
        this.sync();
    }

    // the clock and the notes under the card
    _under(opacity) {
        for (const actor of [this._dialog._stack, this._dialog._notificationsBox]) {
            if (actor)
                actor.opacity = opacity;
        }
    }

    _setButtons(buttons) {
        this._liveButtons = null;
        this._speakerButton = this._muteButton = this._endButton = null;
        this._buttons.destroy_all_children();
        this._buttons.orientation = Clutter.Orientation.HORIZONTAL;
        // (two halves of one width, whatever their words)
        this._buttons.layout_manager.homogeneous = true;
        for (const [label, icon, style, action] of buttons) {
            const button = alertButton(label, icon, style);
            button.connect('clicked', () => {
                this._stopBreathing();
                try {
                    action();
                } catch (e) {
                    fail(`${label}`, e);
                }
            });
            button.connect('notify::pressed', () => this._stopBreathing());
            this._buttons.add_child(button);
        }
    }

    _breathe() {
        // (a call that is on: its buttons stay still)
        if (!animationsOn() || !this._kind?.startsWith('call ') && this._kind !== 'alarm')
            return;
        for (const button of this._buttons.get_children()) {
            button.ease({
                scale_x: 1.03,
                scale_y: 1.03,
                duration: BREATHE_MS / 2,
                mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
                repeatCount: -1,
                autoReverse: true,
            });
        }
    }

    _stopBreathing() {
        for (const button of this._buttons.get_children()) {
            button.remove_all_transitions();
            button.set_scale(1, 1);
        }
    }

    sync() {
        const call = this._watch.ringingCall;
        const alarm = call ? null : this._watch.ringingAlarm;
        const live = call || alarm ? null : this._watch.liveCall;
        let kind = call ? `call ${call.path}` : alarm ? 'alarm' : live ? `live ${live.path}` : null;
        // the call that was on is over: «Вызов завершён» a moment, then the
        // card goes
        if (!kind && this._live && (this._kind?.startsWith('live ') || this._kind === 'ended'))
            kind = 'ended';
        if (kind === this._kind) {
            if (call)
                this._showCall(call, false);
            else if (live)
                this._showLive(live);
            return;
        }
        const swap = !!this._kind && this.visible;
        this._kind = kind;
        this._title.remove_style_class_name('a13-alert-time');
        this._subtitle.remove_style_class_name('a13-alert-status');
        this._title.clutter_text.line_wrap = true;     // a caller's name may wrap
        this._title.set_style(null);
        this._clockText?.disconnect(this._clockTextId);
        this._clockText = null;
        this._stopTick();
        if (kind !== 'ended') {
            if (this._endedTimer)
                GLib.source_remove(this._endedTimer);
            this._endedTimer = 0;
        }
        if (!live && kind !== 'ended')
            this._live = null;
        if (call)
            this._showCall(call, true);
        else if (alarm)
            this._showAlarm(alarm);
        else if (live)
            this._showLive(live);
        else if (kind === 'ended')
            this._showEnded();
        this._show(!!kind, swap);
        if (alarm)
            this._fitTime();
    }

    _showCall(call, fresh) {
        this._subtitle.text = T.incoming;
        this._title.text = call.name;
        this._detail.text = call.name !== call.number ? call.number : '';
        this._detail.visible = !!this._detail.text;
        if (!fresh)
            return;
        const path = call.path;
        this._setButtons([
            [T.decline, 'call-stop-symbolic', 'a13-alert-decline', () => this._watch.hangup(path)],
            [T.answer, 'call-start-symbolic', 'a13-alert-accept', () => {
                this._watch.accept(path);
                // the phone stays locked: the card becomes the call's
                // (lock-call); an Android call without an Answer button is
                // answered on the app's own call screen, behind the unlock
                if (call.android && !call.canAnswer) {
                    unlockThen(() => {
                        const window = Calls.windowFor(call);
                        if (window)
                            Main.activateWindow(window);
                    });
                }
            }],
        ]);
    }

    // --- a call that is on

    _showLive(live) {
        this._live = live;
        this._subtitle.add_style_class_name('a13-alert-status');
        this._title.text = live.name;
        this._detail.text = live.name !== live.number ? live.number : '';
        this._detail.visible = !!this._detail.text;
        this._liveControls(live);
        this._syncToggles();
        this._tick();
    }

    // what the call's state says, or its time
    _status(live) {
        if (live.state === Calls.CallState.HELD)
            return T.held;
        if (live.state !== Calls.CallState.ACTIVE)
            return T.calling;
        return live.since ? callTime(live.since) : callTime(GLib.get_monotonic_time());
    }

    // the time, every second on the second of the call
    _tick() {
        this._stopTick();
        const live = this._live;
        if (!live || !this._kind?.startsWith('live '))
            return;
        this._subtitle.text = this._status(live);
        if (live.state !== Calls.CallState.ACTIVE || !live.since)
            return;
        const ms = 1000 - Math.floor((GLib.get_monotonic_time() - live.since) / 1000) % 1000;
        this._tickTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms + 5, () => {
            this._tickTimer = 0;
            this._tick();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._tickTimer, '[a13-phone] lock screen call time');
    }

    _stopTick() {
        if (this._tickTimer)
            GLib.source_remove(this._tickTimer);
        this._tickTimer = 0;
    }

    // The call's buttons: the loudspeaker and the microphone side by side
    // (Calls' call), «Завершить» under them, the largest. An Android app's
    // call: «Завершить» only if its notification has the button; its sound
    // is Android's, not Calls' (calls.js).
    _liveControls(live) {
        const which = live.android ? `android ${!!live.canHangup}` : 'calls';
        if (which === this._liveButtons)
            return;
        this._stopBreathing();
        this._buttons.destroy_all_children();
        this._liveButtons = which;
        this._speakerButton = this._muteButton = this._endButton = null;
        this._buttons.orientation = Clutter.Orientation.VERTICAL;
        this._buttons.layout_manager.homogeneous = false;
        if (!live.android) {
            const row = new St.BoxLayout({style_class: 'a13-alert-toggles', x_expand: true});
            row.layout_manager.homogeneous = true;
            this._speakerButton = alertButton(T.speaker, 'audio-speakers-symbolic', 'a13-alert-toggle');
            this._muteButton = alertButton(T.mute, 'microphone-sensitivity-muted-symbolic', 'a13-alert-toggle');
            this._speakerButton.connect('clicked', () => this._toggle(this._speakerButton,
                on => this._watch.setSpeaker(on)));
            this._muteButton.connect('clicked', () => this._toggle(this._muteButton,
                on => this._watch.setMuted(on)));
            row.add_child(this._speakerButton);
            row.add_child(this._muteButton);
            this._buttons.add_child(row);
        }
        if (!live.android || live.canHangup) {
            const end = alertButton(T.end, 'call-stop-symbolic', 'a13-alert-decline a13-alert-end');
            end.connect('clicked', () => {
                if (!this._live || !this._kind?.startsWith('live '))
                    return;
                tick('confirm');
                try {
                    this._watch.hangup(this._live.path);
                } catch (e) {
                    fail('end call', e);
                }
            });
            this._buttons.add_child(end);
            this._endButton = end;
        }
    }

    // a toggle shows its new state at once; the watcher's 'changed' then
    // shows what a13-callaudio says (also when it refused)
    _toggle(button, set) {
        if (!this._kind?.startsWith('live '))
            return;
        tick('key');
        const on = !button.checked;
        button.checked = on;
        try {
            set(on);
        } catch (e) {
            fail('the call\'s sound', e);
            this._syncToggles();
        }
    }

    // the toggles as Calls' own: the same a13-callaudio state
    _syncToggles() {
        const can = this._watch.audio;
        for (const [button, on] of [[this._speakerButton, this._watch.speaker],
            [this._muteButton, this._watch.muted]]) {
            if (!button)
                continue;
            button.checked = on;
            button.reactive = can;
            button.opacity = can ? 255 : 110;
        }
    }

    _showEnded() {
        // (the next call's buttons are made anew)
        this._liveButtons = null;
        this._subtitle.add_style_class_name('a13-alert-status');
        this._subtitle.text = T.ended;
        for (const button of [this._speakerButton, this._muteButton, this._endButton]) {
            if (button)
                button.reactive = false;
        }
        this._buttons.ease({
            opacity: 0,
            duration: ENDED_FADE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        this._endedTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ENDED_MS, () => {
            this._endedTimer = 0;
            this._live = null;
            this.sync();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._endedTimer, '[a13-phone] lock screen call ended');
    }

    // a tap on the call's name: Calls' window (the Android app's), unlocked
    // the usual way
    _openLive() {
        const live = this._live;
        if (!live || !this._kind?.startsWith('live '))
            return;
        console.log('a13-phone: lock notes: the call\'s card: opening its app');
        unlockThen(() => {
            const window = Calls.windowFor(live);
            if (window)
                Main.activateWindow(window);
        });
    }

    _showAlarm(alarm) {
        this._subtitle.text = alarm.title || T.alarm;
        // the time, as the lock clock has it, larger
        const clock = this._dialog._clock?._time;
        this._title.add_style_class_name('a13-alert-time');
        if (clock) {
            this._clockText = clock;
            this._clockTextId = clock.connect('notify::text', () => (this._title.text = clock.text));
            this._title.text = clock.text;
        } else {
            this._title.text = GLib.DateTime.new_now_local().format('%H:%M');
        }
        this._detail.text = alarm.body ?? '';
        this._detail.visible = !!this._detail.text;
        const buttons = [];
        if (alarm.snooze)
            buttons.push([T.snooze, null, 'a13-alert-snooze', () => alarm.snooze()]);
        buttons.push([T.stop, null, 'a13-alert-stop', () => alarm.stop()]);
        this._setButtons(buttons);
    }

    // the alarm's time ALARM_TIME_SCALE times as tall as the lock clock's,
    // or as large as the width allows
    _fitTime() {
        const clock = this._dialog._clock?._time;
        const monitor = Main.layoutManager.primaryMonitor;
        if (!clock || !monitor)
            return;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        // the time stays on one line: never «19:5» over «3»
        this._title.clutter_text.line_wrap = false;
        // the width left by the card's sides and the text scrim's own padding
        const textPad = this._text.get_theme_node().get_horizontal_padding();
        const room = Math.floor(monitor.width / scale) - 2 * SIDE_PAD - 16 - Math.ceil(textPad / scale);
        // the height left by the bars, the buttons and the two lines of text
        const [, buttonsHeight] = this._buttons.get_preferred_height(-1);
        const [, subtitleHeight] = this._subtitle.get_preferred_height(-1);
        const [, detailHeight] = this._detail.get_preferred_height(-1);
        const roomHeight = Math.floor(monitor.height / scale) - Main.panel.height - BAR_HEIGHT - 8 -
            buttonsHeight - subtitleHeight - detailHeight - 24;
        // (measured at 100 px: the style applied at once, as the card may
        // not be painted yet)
        this._title.set_style('font-size: 100px;');
        this._title.ensure_style();
        clock.ensure_style();
        const [, natWidth] = this._title.clutter_text.get_preferred_width(-1);
        const [, natHeight] = this._title.clutter_text.get_preferred_height(-1);
        const [, clockHeight] = clock.clutter_text.get_preferred_height(-1);
        if (natWidth <= 0 || natHeight <= 0 || clockHeight <= 0)
            return;
        const size = Math.floor(Math.min(100 * ALARM_TIME_SCALE * clockHeight / natHeight,
            100 * room / natWidth, 100 * roomHeight / natHeight));
        let px = Math.clamp(size, 40, 400);
        this._title.set_style(`font-size: ${px}px;`);
        // measured again at that size (the text scale and the font's hinting
        // do not grow quite in proportion): smaller until it fits the width
        for (let i = 0; i < 4; i++) {
            this._title.ensure_style();
            const [, width] = this._title.clutter_text.get_preferred_width(-1);
            if (width <= room || px <= 40)
                break;
            px = Math.max(40, Math.floor(px * room / width) - 1);
            this._title.set_style(`font-size: ${px}px;`);
        }
    }

    // the content clear of the top bar and the home handle's strip; a
    // call's card turned keeps its buttons to LIVE_MAX_WIDTH, centred
    _pad() {
        let side = SIDE_PAD;
        const monitor = Main.layoutManager.primaryMonitor;
        if (this._kind?.startsWith('live ') || this._kind === 'ended') {
            const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
            if (monitor && isLandscape())
                side = Math.max(SIDE_PAD, Math.floor((monitor.width / scale - LIVE_MAX_WIDTH) / 2));
        }
        const padding = `padding: ${Main.panel.height}px ${side}px ${BAR_HEIGHT + 8}px ${side}px;`;
        if (this.style !== padding)
            this.style = padding;
    }

    // the card in (from the bottom, on a soft spring) or out (back down the
    // same way); `swap`: it is up already and only its content changes
    _show(on, swap = false) {
        this._pad();
        if (!on) {
            this._stopBreathing();
            this._swap.stop();
            if (!this.visible)
                return;
            if (!animationsOn()) {
                this._hidden();
                return;
            }
            this._spring.settle(0, ALERT_SPRING, () => this._hidden(), this._spring.velocity,
                p => p < 0.01);
            return;
        }
        this._buttons.remove_all_transitions();
        if (swap && animationsOn()) {
            this._swap.progress = 0;
            this._swap.settle(1, SWAP_SPRING, () => this._breathe());
        } else {
            this._swap.progress = 1;
        }
        const wasVisible = this.visible;
        this.visible = true;
        if (!animationsOn()) {
            this._spring.progress = 1;
            this._breathe();
            return;
        }
        // (on its way out: back up from where it is)
        if (!wasVisible)
            this._spring.progress = 0;
        this._spring.settle(1, ALERT_SPRING, swap ? null : () => this._breathe());
    }

    _hidden() {
        this._spring.stop();
        this.visible = false;
        this.translation_y = 0;
        this.opacity = 255;
        this._under(255);
        this._buttons.opacity = 255;
    }

    relayout() {
        this._pad();
        if (this._kind === 'alarm')
            this._fitTime();
    }
});

export class LockNotes {
    constructor() {
        this._boxes = new Map();        // NotificationsBox -> its x_align
        this._hints = new Map();        // UnlockDialog -> its clock
        this._laters = new Set();
        this._taken = new Map();        // UnlockDialog -> {mainBox, gnome, alert, charge}
        this._watch = Calls.acquire();
        this._power = null;
        try {
            this._power = new UPowerProxy(Gio.DBus.system, 'org.freedesktop.UPower',
                '/org/freedesktop/UPower/devices/DisplayDevice', (proxy, error) => {
                    if (error) {
                        console.warn(`a13-phone: lock notes: no UPower: ${error.message}`);
                        return;
                    }
                    this._syncCharge();
                });
            this._powerId = this._power.connect('g-properties-changed', () => this._syncCharge());
        } catch (e) {
            fail('UPower', e);
        }
        try {
            // a lock screen is added to the shield's group as its first
            // step; it is taken once it has finished (before its first frame)
            Main.screenShield?._lockDialogGroup?.connectObject('child-added',
                (group, child) => this._dialogAdded(child), this);
            Main.layoutManager.connectObject('monitors-changed', () => {
                for (const box of this._boxes.keys())
                    this._restyle(box);
                for (const {alert} of this._taken.values())
                    alert.relayout();
            }, this);
            // locked already (the extension came while locked)
            const dialog = Main.screenShield?._dialog;
            if (dialog)
                this._take(dialog);
        } catch (e) {
            fail('setup', e);
        }
    }

    destroy() {
        const laters = global.compositor.get_laters();
        for (const id of this._laters)
            laters.remove(id);
        this._laters.clear();
        Main.screenShield?._lockDialogGroup?.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        for (const box of [...this._boxes.keys()])
            this._release(box);
        for (const [dialog, clock] of [...this._hints])
            this._untouchHint(dialog, clock);
        this._hints.clear();
        for (const dialog of [...this._taken.keys()])
            this._untake(dialog);
        if (this._powerId)
            this._power.disconnect(this._powerId);
        this._power = null;
        Calls.release();
        this._watch = null;
    }

    // «Зарядка · 40 %» under the date
    _chargeText() {
        const power = this._power;
        if (!power?.IsPresent)
            return '';
        const percent = fmt(_('%d%%'), Math.round(power.Percentage ?? 0));
        if (power.State === UP_CHARGING)
            return `${T.charging} · ${percent}`;
        if (power.State === UP_FULL)
            return `${T.full} · ${percent}`;
        return '';
    }

    _syncCharge() {
        const text = this._chargeText();
        for (const {charge} of this._taken.values()) {
            if (!charge)
                continue;
            charge.text = text;
            charge.visible = !!text;
        }
    }

    // the dialog's main box: our layout, the alert card, the charging line
    _takeLayout(dialog) {
        const mainBox = dialog._stack?.get_parent();
        const gnome = mainBox?.layout_manager;
        if (!mainBox || !gnome || typeof gnome.vfunc_allocate !== 'function' || this._taken.has(dialog))
            return;
        const taken = {mainBox, gnome, alert: null, charge: null};
        this._taken.set(dialog, taken);
        dialog.connectObject('destroy', () => this._taken.delete(dialog), this._taken);
        try {
            const clock = dialog._clock;
            if (clock?._date) {
                taken.charge = new St.Label({
                    style_class: 'a13-lock-charge',
                    x_align: Clutter.ActorAlign.CENTER,
                    visible: false,
                });
                clock.insert_child_above(taken.charge, clock._date);
            }
            taken.alert = new AlertCard(dialog, this._watch);
            mainBox.add_child(taken.alert);
            mainBox.layout_manager = new PhoneLockLayout(gnome, dialog, taken.alert);
            // GNOME's scroll bar: none (touch)
            const scroll = dialog._notificationsBox?._scrollView;
            if (scroll) {
                taken.scrollPolicy = scroll.vscrollbar_policy;
                scroll.vscrollbar_policy = St.PolicyType.EXTERNAL;
            }
            this._syncCharge();
        } catch (e) {
            fail('the layout, GNOME\'s instead', e);
            this._untake(dialog);
        }
    }

    _untake(dialog) {
        const taken = this._taken.get(dialog);
        this._taken.delete(dialog);
        if (!taken)
            return;
        try {
            dialog.disconnectObject(this._taken);
            if (taken.mainBox.layout_manager !== taken.gnome)
                taken.mainBox.layout_manager = taken.gnome;
            taken.alert?.destroy();
            taken.charge?.destroy();
            for (const actor of [dialog._stack, dialog._notificationsBox]) {
                if (actor)
                    actor.opacity = 255;
            }
            const scroll = dialog._notificationsBox?._scrollView;
            if (scroll && taken.scrollPolicy !== undefined)
                scroll.vscrollbar_policy = taken.scrollPolicy;
        } catch (e) {
            fail('giving the layout back', e);
        }
    }

    _dialogAdded(child) {
        if (!(child instanceof UnlockDialog.UnlockDialog))
            return;
        const laters = global.compositor.get_laters();
        const id = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._laters.delete(id);
            this._take(child);
            return false;
        });
        this._laters.add(id);
    }

    _take(dialog) {
        const box = dialog?._notificationsBox;
        // (a dialog GNOME could not finish, or one already gone)
        if (!box || this._boxes.has(box) || !dialog.get_parent())
            return;
        try {
            this._boxes.set(box, box.x_align);
            box.connectObject('destroy', () => this._boxes.delete(box), this);
            for (const name of MAKERS) {
                const gnome = box[name];
                if (typeof gnome !== 'function')
                    throw new Error(`no ${name}`);
                const ours = name === MAKERS[0]
                    ? detailedCard
                    : (source, sourceBox) => countedCard(source, sourceBox,
                        (...args) => gnome.call(box, ...args));
                box[name] = function (source, sourceBox) {
                    try {
                        const made = ours(source, sourceBox);
                        try {
                            swipeAway(sourceBox, source);
                        } catch (e) {
                            fail(`swipe on ${source?.title}`, e);
                        }
                        return made;
                    } catch (e) {
                        fail(`card of ${source?.title}, GNOME's instead`, e);
                        sourceBox.destroy_all_children();
                        sourceBox.remove_style_class_name('a13-lock-card');
                        return gnome.call(this, source, sourceBox);
                    }
                };
            }
            for (const name of SHOWERS) {
                const gnome = box[name];
                if (typeof gnome !== 'function')
                    continue;
                box[name] = function (source, obj, ...rest) {
                    const result = gnome.call(this, source, obj, ...rest);
                    try {
                        showAll(this, source, obj);
                    } catch (e) {
                        fail(`showing ${source?.title}`, e);
                    }
                    return result;
                };
            }
            box.add_style_class_name('a13-lock-notes');
            this._touchHint(dialog);
            this._takeLayout(dialog);
            this._restyle(box);
            // GNOME gives the list the column of the clock, which can be
            // wider than the screen: the list keeps its own width, centred
            box.x_align = Clutter.ActorAlign.CENTER;
            rebuild(box);
            const cards = box._notificationBox.get_children().filter(c => c.visible).length;
            debug(`took the list: ${box._sources?.size ?? 0} apps, ${cards} cards shown`);
        } catch (e) {
            fail('taking the lock screen\'s list, GNOME\'s cards instead', e);
            this._release(box);
            this._untake(dialog);
        }
    }

    // the hint always says to swipe (the phone has no mouse; its keys do
    // not make it a desktop), wrapped
    _touchHint(dialog) {
        const clock = dialog._clock;
        const hint = clock?._hint;
        if (!hint || typeof clock._updateHint !== 'function' || this._hints.has(dialog))
            return;
        try {
            hint.add_style_class_name('a13-lock-hint');
            const text = hint.clutter_text;
            text.line_wrap = true;
            text.line_wrap_mode = Pango.WrapMode.WORD;
            text.line_alignment = Pango.Alignment.CENTER;
            // the date too, at the largest text sizes (textSize.js)
            if (clock._date) {
                clock._date.add_style_class_name('a13-lock-date');
                const date = clock._date.clutter_text;
                date.line_wrap = true;
                date.line_wrap_mode = Pango.WrapMode.WORD;
                date.ellipsize = Pango.EllipsizeMode.NONE;
                date.line_alignment = Pango.Alignment.CENTER;
            }
            clock._updateHint = function () {
                this._hint.text = HINT_TEXT;
            };
            clock._updateHint();
            this._hints.set(dialog, clock);
            dialog.connectObject('destroy', () => this._hints.delete(dialog), this._hints);
        } catch (e) {
            fail('hint', e);
        }
    }

    _untouchHint(dialog, clock) {
        try {
            dialog.disconnectObject(this._hints);
            delete clock._updateHint;
            clock._hint.remove_style_class_name('a13-lock-hint');
            clock._hint.clutter_text.line_wrap = false;
            if (clock._date) {
                clock._date.remove_style_class_name('a13-lock-date');
                clock._date.clutter_text.line_wrap = false;
                clock._date.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            }
            clock._updateHint();
        } catch (e) {
            fail('hint back', e);
        }
    }

    _restyle(box) {
        try {
            const list = box._notificationBox;
            const style = listStyle();
            if (list && list.style !== style)
                list.style = style;
        } catch (e) {
            fail('width', e);
        }
    }

    // GNOME's list again, as it made it
    _release(box) {
        const xAlign = this._boxes.get(box);
        this._boxes.delete(box);
        try {
            box.disconnectObject(this);
            for (const obj of box._sources?.values() ?? []) {
                if (obj?.sourceBox) {
                    unswipe(obj.sourceBox);
                    delete obj.sourceBox._a13Notes;
                }
            }
            for (const name of [...MAKERS, ...SHOWERS]) {
                if (Object.prototype.hasOwnProperty.call(box, name))
                    delete box[name];
            }
            box.remove_style_class_name('a13-lock-notes');
            box._notificationBox?.set_style(null);
            if (xAlign !== undefined)
                box.x_align = xAlign;
            rebuild(box);
        } catch (e) {
            fail('giving the list back', e);
        }
    }
}
