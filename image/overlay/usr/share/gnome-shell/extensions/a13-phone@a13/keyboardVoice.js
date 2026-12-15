// SPDX-License-Identifier: GPL-2.0-or-later
// Voice typing (VOICE): a microphone key at the right end of the keyboard's
// top strip (keyboardText.js's EditRow). A tap: the keys give way to a
// panel, «Говорите…», a soft blob that swells with the voice; the person
// speaks Russian; the end of speech (or a tap on the panel or the key)
// stops it, «Распознаю…», and the text goes into the field as typed text,
// joined to what is before the cursor (voiceText.js). «Отмена» types
// nothing. Nothing is heard here: org.a13.Dictation (the assistant's
// speech recognition, /usr/libexec/a13-dictation, D-Bus activated, gone a
// minute after the last use) listens and recognises on the phone, offline.
// - The key only for plain text and web addresses or searches: never for a
//   password, a PIN, hidden or sensitive text, numbers, phone numbers,
//   dates, e-mail, the terminal; not on the lock or login screens, not in
//   the assistant's own window (it has its microphone), and only when the
//   service is installed.
// - The service is started (D-Bus) only by a tap on the key; its signals
//   are taken from its unique name alone, and it sends them to the Shell
//   alone. The microphone is open only while the panel says «Говорите…».
// - Another field or window, the keyboard going down, the lock screen:
//   cancelled, nothing typed.
// - Motion: the panel comes up on a spring (it overshoots a little and
//   stretches with its speed), the blob follows the voice on a loose
//   spring and squashes and stretches as it moves; no fixed scale and fade.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {debug} from './keyboard.js';
import {isAssistant} from './assistant.js';
import {tick} from './haptics.js';
import {Spring, OPEN, CLOSE} from './unfold.js';
import {joinDictated} from './voiceText.js';
import {_} from './i18n.js';

const P = Clutter.InputContentPurpose;
const H = Clutter.InputContentHintFlags;

// the purposes with the key: text (a URL field is also Chrome's search)
const VOICE_PURPOSES = [P.NORMAL, P.ALPHA, P.NAME, P.URL].filter(p => p !== undefined);
const SECRET = H.HIDDEN_TEXT | H.SENSITIVE_DATA;

const BUS_NAME = 'org.a13.Dictation';
const BUS_PATH = '/org/a13/Dictation';
const IFACE = 'org.a13.Dictation1';

const CHECK_EVERY = 60000;    // ms: is the service installed (at most this often)
const START_TIMEOUT = 20000;  // ms: D-Bus activation and Start
const MESSAGE_FOR = 2600;     // ms: an error shown, then the keys back
const BREATH_EVERY = 650;     // ms: the blob breathes while it waits

// the blob: loose (it wobbles after a loud syllable), the panel: OPEN/CLOSE
const BLOB = {omega: 13, zeta: 0.32};
const BLOB_IN = {omega: 15, zeta: 0.45};

const MESSAGES = {
    'no-speech': _('Nothing heard.\nPlease try again.'),
    'not-recognised': _('Could not make it out.\nPlease try again.'),
    'no-mic': _('The microphone does not work.'),
    'no-model': _('Voice recognition needs an AI speech model:\nadd one in Settings → Extras.'),
    'error': _('That did not work.\nPlease try again.'),
};

function now() {
    return GLib.get_monotonic_time() / 1000;
}

function dbusCall(dest, path, iface, method, args, type, timeout, cancellable) {
    return Gio.DBus.session.call(dest, path, iface, method, args,
        type ? new GLib.VariantType(type) : null, Gio.DBusCallFlags.NONE, timeout, cancellable);
}

// a tap on an actor (mouse or touch), as the word slots take theirs:
// pressed while down, fn() when the finger lifts on it
function onTap(actor, fn) {
    let touch = null;
    const press = () => actor.add_style_pseudo_class('active');
    const release = run => {
        actor.remove_style_pseudo_class('active');
        if (run)
            fn();
    };
    actor.connect('button-press-event', () => {
        press();
        return Clutter.EVENT_STOP;
    });
    actor.connect('button-release-event', () => {
        release(true);
        return Clutter.EVENT_STOP;
    });
    actor.connect('touch-event', (_a, event) => {
        const type = event.type();
        const s = event.get_event_sequence()?.get_slot();
        if (type === Clutter.EventType.TOUCH_BEGIN && touch === null) {
            touch = s;
            press();
        } else if ((type === Clutter.EventType.TOUCH_END || type === Clutter.EventType.TOUCH_CANCEL) &&
                   (touch === null || touch === s)) {
            touch = null;
            release(type === Clutter.EventType.TOUCH_END);
        }
        return Clutter.EVENT_STOP;
    });
    actor.connect('notify::mapped', () => {
        if (!actor.mapped) {
            touch = null;
            actor.remove_style_pseudo_class('active');
        }
    });
}

// The panel over the keys: the blob, what is happening, «Отмена».
class ListenPanel {
    constructor(onTapPanel, onCancel) {
        this.actor = new St.Widget({
            style_class: 'a13-voice-panel',
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
            reactive: true,
            visible: false,
        });
        this.actor.set_pivot_point(0.5, 1);
        const column = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            style_class: 'a13-voice-column',
        });
        this.actor.add_child(column);
        // the blob in a fixed square, so that its swelling moves nothing
        this._blobBox = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_align: Clutter.ActorAlign.CENTER,
            y_expand: true,
        });
        this._blob = new St.Widget({
            style_class: 'a13-voice-blob',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._blob.set_pivot_point(0.5, 0.5);
        this._blobBox.add_child(this._blob);
        column.add_child(this._blobBox);
        this._title = new St.Label({style_class: 'a13-voice-title', x_align: Clutter.ActorAlign.CENTER});
        this._title.clutter_text.line_wrap = true;
        column.add_child(this._title);
        this._hint = new St.Label({style_class: 'a13-voice-hint', x_align: Clutter.ActorAlign.CENTER});
        column.add_child(this._hint);
        this._cancel = new St.Button({
            style_class: 'keyboard-key default-key a13-voice-cancel',
            label: _('Cancel'),
            can_focus: false,
            reactive: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        column.add_child(this._cancel);
        onTap(this._cancel, onCancel);
        onTap(this.actor, onTapPanel);

        this._level = 0;
        this._breath = 0;
        this._breathId = 0;
        this._state = null;
        this._blobSpring = new Spring(x => this._applyBlob(x));
        this._showSpring = new Spring(p => this._applyShow(p));
        this._compact = false;
    }

    destroy() {
        this._stopBreath();
        this.actor.get_parent()?.disconnectObject(this);
        this._blobSpring.stop();
        this._showSpring.stop();
        this.actor.destroy();
        this.actor = null;
    }

    get shown() {
        return !!this.actor?.visible;
    }

    // the blob's square from the keys' height (the panel's own would grow
    // with what it holds): smaller when turned, and no hint line there
    // (turned: about 210 points for the blob, the line and «Отмена»)
    _fit() {
        const h = this.actor?.get_parent()?.height ?? 0;
        if (h <= 0)
            return;
        this._compact = h < 260;
        const size = Math.round(Math.clamp(h * (this._compact ? 0.28 : 0.34), 40, 112));
        const room = Math.round(size * (this._compact ? 1.25 : 1.5));
        this._blobBox.set_size(room, room);
        this._blob.set_size(size, size);
        this._blob.set_style(`border-radius: ${Math.round(size / 2)}px;`);
        this._hint.visible = !this._compact && !!this._hint.text;
    }

    // swells with the level, squashes and stretches with its speed
    _applyBlob(x) {
        if (!this.actor)
            return;
        const v = this._blobSpring.velocity;
        const s = Math.max(0.05, 0.78 + 0.5 * x);
        const k = Math.clamp(v * 0.035, -0.2, 0.2);
        this._blob.set_scale(s * (1 - k), s * (1 + k));
    }

    // comes up from a little lower, stretched by its speed while it moves
    _applyShow(p) {
        if (!this.actor)
            return;
        const h = this.actor.height || 200;
        this.actor.opacity = Math.round(Math.clamp(p * 1.6, 0, 1) * 255);
        this.actor.translation_y = (1 - p) * h * 0.22;
        const v = this._showSpring.velocity;
        this.actor.set_scale(1, 1 + Math.clamp(v * 0.015, -0.06, 0.06));
    }

    show(parent) {
        if (this.actor.get_parent() !== parent) {
            const old = this.actor.get_parent();
            old?.disconnectObject(this);
            old?.remove_child(this.actor);
            parent.add_child(this.actor);
            parent.connectObject('notify::height', () => this._fit(), this);
        }
        parent.set_child_above_sibling(this.actor, null);
        if (!this.actor.visible) {
            this.actor.show();
            this._fit();
            this._showSpring.progress = 0;
            this._blobSpring.progress = -1.4;     // (it grows out of nothing)
        }
        this._showSpring.settle(1, OPEN);
        this._blobSpring.settle(0, BLOB_IN);
    }

    hide(done = null) {
        this._stopBreath();
        if (!this.actor?.visible) {
            done?.();
            return;
        }
        this._showSpring.settle(0, CLOSE, () => {
            this.actor?.hide();
            this._blobSpring.stop();
            done?.();
        }, undefined, p => p <= 0.02);
    }

    // starting | listening | recognising | message
    setState(state, text = '') {
        this._state = state;
        const blob = this._blob;
        for (const c of ['listening', 'recognising', 'message'])
            blob.remove_style_class_name(`a13-voice-blob-${c}`);
        blob.add_style_class_name(`a13-voice-blob-${state === 'starting' ? 'recognising' : state}`);
        this._cancel.visible = state !== 'message';
        this._hint.visible = !this._compact && state === 'listening';
        switch (state) {
        case 'starting':
            this._title.text = _('Turning the microphone on…');
            this._hint.text = '';
            this._startBreath();
            break;
        case 'listening':
            this._title.text = _('Speak…');
            this._hint.text = _('Tap to finish');
            this._startBreath();
            break;
        case 'recognising':
            this._title.text = _('Recognising…');
            this._hint.text = '';
            this._level = 0;
            this._startBreath();
            break;
        case 'message':
            this._title.text = text;
            this._hint.text = '';
            this._stopBreath();
            this._blobSpring.settle(-0.45, BLOB);
            break;
        }
    }

    // 0..1, about 20 a second while listening
    level(v) {
        if (this._state !== 'listening')
            return;
        // (speech is mostly 0.1-0.5 of full scale: the root spreads it)
        this._level = Math.min(1, Math.sqrt(Math.max(0, v)) * 1.15);
        this._target();
    }

    _target() {
        const base = this._state === 'listening' ? 0 : -0.25;
        this._blobSpring.settle(Math.max(this._level, base + this._breath), BLOB);
    }

    // a slow wobble while nothing is said, or while it recognises
    _startBreath() {
        if (this._breathId)
            return;
        this._breathId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, BREATH_EVERY, () => {
            this._breath = this._breath > 0 ? 0 : 0.1;
            if (this._level > 0.02)
                this._level *= 0.5;    // (no Level for a while: back down)
            this._target();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopBreath() {
        if (this._breathId)
            GLib.source_remove(this._breathId);
        this._breathId = 0;
        this._breath = 0;
    }
}

export class VoiceInput {
    // edit: the EditRow (the key goes in its strip); words: the WordStrip
    constructor(edit, words) {
        this._edit = edit;
        this._words = words;
        this._kb = null;
        this._available = false;
        this._checkedAt = -Infinity;
        this._checking = false;
        this._session = null;    // {serial, state, owner, sub, watch, cancellable, done}
        this._messageId = 0;
        this.stats = {starts: 0, done: 0, failed: 0, cancelled: 0, last: null};

        this._icon = new St.Icon({icon_name: 'audio-input-microphone-symbolic'});
        this._key = new St.Button({
            style_class: 'keyboard-key default-key a13-voice-key',
            child: this._icon,
            can_focus: false,
            reactive: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.END,
            accessible_name: _('Voice input'),
        });
        onTap(this._key, () => this._keyTapped());
        edit.addVoiceKey(this._key);

        this._panel = new ListenPanel(() => this._panelTapped(), () => this.cancel('the cancel button'));

        // gdm's greeter: no key, no calls
        if (Main.sessionMode.isGreeter)
            return;
        Main.keyboard.connectObject('visibility-changed', () => {
            if (Main.keyboard.visible) {
                this._check();
                this._sync();
            } else {
                this.cancel('the keyboard went down');
            }
        }, this);
        Main.inputMethod.connectObject(
            'notify::content-purpose', () => this._sync(),
            'notify::content-hints', () => this._sync(),
            this);
        Main.sessionMode.connectObject('updated', () => {
            if (Main.sessionMode.isLocked)
                this.cancel('the lock screen');
            this._sync();
        }, this);
        this._check();
    }

    destroy() {
        this.cancel('the extension off');
        Main.keyboard.disconnectObject(this);
        Main.inputMethod.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        if (this._messageId)
            GLib.source_remove(this._messageId);
        this._messageId = 0;
        this._panel.destroy();
        this._panel = null;
        this._key.destroy();
        this._key = null;
        this._kb = null;
    }

    // GNOME's keyboard (made anew when the touchscreen comes and goes)
    attach(kb) {
        if (this._kb !== kb) {
            this.cancel('a new keyboard');
            this._kb = kb;
        }
        this._sync(false);
    }

    // another field (keyboard.js, FieldWatch): what was being said is dropped
    newField() {
        this.cancel('another field');
        this._sync();
    }

    // is the service installed: D-Bus can start it
    _check() {
        if (this._checking || now() - this._checkedAt < CHECK_EVERY || Main.sessionMode.isGreeter)
            return;
        this._checking = true;
        dbusCall('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'ListActivatableNames', null, '(as)', 5000, null).then(reply => {
            const [names] = reply.deepUnpack();
            this._available = names.includes(BUS_NAME);
        }).catch(e => {
            debug(`keyboard voice: no list of services: ${e.message}`);
            this._available = false;
        }).finally(() => {
            this._checking = false;
            this._checkedAt = now();
            if (this._key)
                this._sync();
        });
    }

    // the field's purpose, or null: no key
    _mode() {
        if (!this._available || !Main.inputMethod.currentFocus)
            return null;
        if (Main.sessionMode.isLocked || Main.sessionMode.isGreeter)
            return null;
        const purpose = this._kb?._keyboardController?.purpose ?? Main.inputMethod.content_purpose;
        const hints = Main.inputMethod.content_hints ?? 0;
        if (!VOICE_PURPOSES.includes(purpose) || (hints & SECRET))
            return null;
        // (the assistant listens by itself; the Shell's own fields over it do not)
        if (!(global.stage.key_focus instanceof Clutter.Text) && isAssistant(global.display.focus_window))
            return null;
        return purpose;
    }

    _sync(relayout = true) {
        if (!this._key)
            return;
        const on = this._mode() !== null;
        if (!on && this._session)
            this.cancel('not a field for voice');
        this._edit.setVoice(on || !!this._session, relayout);
    }

    _keyTapped() {
        const s = this._session;
        if (!s) {
            this._start();
            return;
        }
        // (while the microphone is being switched on, a tap does nothing)
        if (s.state === 'listening')
            this._stop();
    }

    _panelTapped() {
        const s = this._session;
        if (s && s.state === 'listening')
            this._stop();
        else if (!s && this._messageId)
            this._closeMessage();
    }

    async _start() {
        const kb = this._kb;
        if (!kb || this._mode() === null)
            return;
        if (this._messageId)
            this._closeMessage(false);
        tick('key');
        const s = {serial: 0, state: 'starting', owner: null, sub: 0, watch: 0,
            cancellable: new Gio.Cancellable(), early: [], t0: now()};
        this._session = s;
        this.stats.starts++;
        this._key.add_style_class_name('a13-voice-key-on');
        this._panel.setState('starting');
        this._panel.show(kb._aspectContainer);
        debug('keyboard voice: start');
        try {
            await dbusCall('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
                'StartServiceByName', new GLib.Variant('(su)', [BUS_NAME, 0]), '(u)', START_TIMEOUT, s.cancellable);
            const [owner] = (await dbusCall('org.freedesktop.DBus', '/org/freedesktop/DBus',
                'org.freedesktop.DBus', 'GetNameOwner', new GLib.Variant('(s)', [BUS_NAME]), '(s)', 5000,
                s.cancellable)).deepUnpack();
            if (this._session !== s)
                return;
            s.owner = owner;
            // its signals from that unique name alone
            s.sub = Gio.DBus.session.signal_subscribe(owner, IFACE, null, BUS_PATH, null,
                Gio.DBusSignalFlags.NONE, (_c, _sender, _path, _iface, name, params) =>
                    this._signal(s, name, params.deepUnpack()));
            s.watch = Gio.bus_watch_name_on_connection(Gio.DBus.session, owner,
                Gio.BusNameWatcherFlags.NONE, null, () => {
                    if (this._session === s)
                        this._failed(s, 'error', 'the service went away');
                });
            const [serial] = (await dbusCall(owner, BUS_PATH, IFACE, 'Start', null, '(u)', START_TIMEOUT,
                s.cancellable)).deepUnpack();
            if (this._session !== s) {
                dbusCall(owner, BUS_PATH, IFACE, 'Cancel', new GLib.Variant('(u)', [serial]), null, 5000, null)
                    .catch(() => {});
                return;
            }
            s.serial = serial;
            debug(`keyboard voice: serial ${serial}, ${Math.round(now() - s.t0)} ms to start`);
            // (a signal before the serial was known)
            for (const [name, args] of s.early.splice(0))
                this._signal(s, name, args);
        } catch (e) {
            if (this._session !== s || e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                return;
            this._failed(s, 'error', e.message);
        }
    }

    _signal(s, name, args) {
        if (this._session !== s)
            return;
        if (!s.serial) {
            s.early.push([name, args]);
            return;
        }
        if (args[0] !== s.serial)
            return;
        switch (name) {
        case 'Level':
            this._panel.level(args[1]);
            break;
        case 'State':
            if (args[1] === 'listening' || args[1] === 'recognising') {
                // (a tap on stop already showed «Распознаю…»)
                if (!(s.state === 'recognising' && args[1] === 'listening')) {
                    s.state = args[1];
                    this._panel.setState(args[1]);
                }
                if (args[1] === 'listening')
                    debug(`keyboard voice: listening, ${Math.round(now() - s.t0)} ms after the tap`);
            } else if (args[1] === 'idle' && !s.done) {
                this._end(s, 'cancelled');
            }
            break;
        case 'Done':
            s.done = true;
            this._insert(args[1]);
            this.stats.done++;
            this.stats.last = {result: 'done', ms: Math.round(now() - s.t0), chars: [...args[1]].length};
            tick('confirm');
            this._end(s);
            break;
        case 'Failed':
            this._failed(s, args[1], 'the service');
            break;
        }
    }

    // the text into the field, as the keyboard's keys put theirs
    _insert(text) {
        const controller = this._kb?._keyboardController;
        // (not through the word strip's checks: those are for one key)
        const commit = controller?._a13Words?.commit ?? controller?.commit;
        if (!commit || !Main.inputMethod.currentFocus || this._mode() === null) {
            debug('keyboard voice: the field is gone, nothing typed');
            return;
        }
        const before = this._words?.textBefore() ?? null;
        const str = joinDictated(before, text, this._mode() === P.URL);
        if (!str)
            return;
        commit.call(controller, str)?.catch?.(logError);
        this._words?.typedElsewhere(str);
        debug(`keyboard voice: ${[...str].length} characters typed`);
    }

    _stop() {
        const s = this._session;
        if (!s?.serial)
            return;
        tick('key');
        s.state = 'recognising';
        this._panel.setState('recognising');
        dbusCall(s.owner, BUS_PATH, IFACE, 'Stop', new GLib.Variant('(u)', [s.serial]), null, 5000, null)
            .catch(e => debug(`keyboard voice: stop: ${e.message}`));
    }

    // nothing typed: the keyboard went down, another field, «Отмена»...
    cancel(why = '') {
        const s = this._session;
        if (!s) {
            if (this._messageId)
                this._closeMessage();
            return;
        }
        debug(`keyboard voice: cancelled (${why})`);
        if (s.serial && s.owner) {
            dbusCall(s.owner, BUS_PATH, IFACE, 'Cancel', new GLib.Variant('(u)', [s.serial]), null, 5000, null)
                .catch(() => {});
        }
        this._end(s, 'cancelled');
    }

    _failed(s, reason, where) {
        if (this._session !== s)
            return;
        debug(`keyboard voice: failed: ${reason} (${where})`);
        this.stats.failed++;
        this.stats.last = {result: reason, ms: Math.round(now() - s.t0)};
        if (s.serial && s.owner && reason === 'error') {
            dbusCall(s.owner, BUS_PATH, IFACE, 'Cancel', new GLib.Variant('(u)', [s.serial]), null, 5000, null)
                .catch(() => {});
        }
        this._end(s, 'message');
        this._panel.setState('message', MESSAGES[reason] ?? MESSAGES.error);
        this._messageId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, MESSAGE_FOR, () => {
            this._messageId = 0;
            this._closeMessage();
            return GLib.SOURCE_REMOVE;
        });
    }

    _closeMessage(hide = true) {
        if (this._messageId)
            GLib.source_remove(this._messageId);
        this._messageId = 0;
        if (hide)
            this._panel?.hide(() => this._sync());
    }

    // the session over; the panel goes (unless a message stays on it)
    _end(s, how = 'done') {
        if (this._session !== s)
            return;
        this._session = null;
        s.cancellable.cancel();
        if (s.sub)
            Gio.DBus.session.signal_unsubscribe(s.sub);
        if (s.watch)
            Gio.bus_unwatch_name(s.watch);
        s.sub = s.watch = 0;
        if (how === 'cancelled') {
            this.stats.cancelled++;
            this.stats.last = {result: 'cancelled', ms: Math.round(now() - s.t0)};
        }
        this._key?.remove_style_class_name('a13-voice-key-on');
        if (how !== 'message') {
            if (this._messageId)
                this._closeMessage(false);
            this._panel?.hide(() => this._sync());
        }
    }
}
