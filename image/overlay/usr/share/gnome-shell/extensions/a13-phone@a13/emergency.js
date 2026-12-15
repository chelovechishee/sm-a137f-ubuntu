// SPDX-License-Identifier: GPL-2.0-or-later
// «Экстренный вызов» on the lock screen's PIN pad (pinPad.js), as on
// Android: a text button under the digits opens this small dialer over the
// lock screen (a Shell modal, as the SOS dialog: sos.js). It calls 112 and
// the person's SOS numbers (~/.config/a13/sos.conf, a13-sos add) and
// nothing else, and the phone stays locked: no app, no notification, no
// setting opens from here.
// - The dialer: a big red «112», a button per SOS number («SOS 1» and the
//   number), and keys to type a number; the green call key calls what is
//   typed only if it is 112 or an SOS number (8 900…, +7 900… and 900…
//   agree), otherwise it says that only those can be called locked.
// - Every call is asked once more: «Позвонить 112?» with «Позвонить» (red)
//   and «Назад» (a pocket, a child, a slip of the finger).
// - The call: a13-sos dial NUMBER (tools/a13-sos, which checks the number
//   again and refuses any other) places it through ModemManager (a13-mm),
//   the same path as GNOME Calls' calls, on the earpiece; Calls follows it
//   as it follows every call of the modem, so the screen goes dark at the
//   ear (proximity.js) and it stays in Calls' history. The dialog shows how
//   it goes from a13-sos's JSON lines («Звоню…», «Гудки…», «Идёт разговор
//   0:12»), with «Громкая связь» (on/off) and «Завершить вызов»; after the
//   call «Разговор окончен» and the dialog goes by itself back to the pad.
//   «Громкая связь» shows the loudspeaker as Calls has it (calls.js follows
//   a13-callaudio), and the lock screen's card of the call (lockNotes.js,
//   lock-call) is under this dialog, the same call with the same state.
// - Back or Escape: the dialer and the question close (back to the pad);
//   during a call they do nothing, only «Завершить вызов» ends it.
// - While the dialer or the question is up the screen is kept on (the lock
//   screen blanks within seconds otherwise); during a call it is woken at
//   each change of the call only (at the ear it is the proximity's).
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';

import {acquire, release, wakeScreen} from './calls.js';
import {tick} from './haptics.js';
import {Tool, sosNumberList} from './sos.js';
import {_, fmt} from './i18n.js';

const EMERGENCY = '112';
const KEEP_AWAKE_MS = 4000;
const ENDED_CLOSE_MS = 3000;

const T = {
    button: _('Emergency call'),
    title: _('Emergency call'),
    hint: fmt(_('Without unlocking: %s and your SOS numbers'), EMERGENCY),
    notAllowed: fmt(_('From a locked phone: only %s and the SOS numbers'), EMERGENCY),
    sos: i => fmt(_('SOS %d'), i + 1),
    del: _('Delete'),
    call: _('Call'),
    cancel: _('Cancel'),
    back: _('Back'),
    close: _('Close'),
    ask: t => (t.i < 0 ? fmt(_('Call %s?'), EMERGENCY) : fmt(_('Call SOS number %d?'), t.i + 1)),
    speaker: _('Speaker'),
    hangup: _('End call'),
    state: {
        dialing: _('Calling…'),
        ringing: _('Ringing…'),
        active: _('Call in progress'),
        ended: _('Call ended'),
        failed: _('Could not call'),
        refused: _('This number can’t be called from here'),
    },
};

const RED = 'color: #ffffff; background-color: #e01b24;';
const GREEN = 'color: #ffffff; background-color: #2ec27e;';

function note(text) {
    console.log(`a13-phone: emergency: ${text}`);
}

const digitsOf = text => (text ?? '').replace(/\D/g, '');
// a number as its last 10 digits: +7 900…, 8 900… and 900… agree (as
// a13-find-phone's digits())
const last10 = text => {
    const d = digitsOf(text);
    return d.length >= 10 ? d.slice(-10) : d;
};

// what may be called from here: {number, i} (i -1 for 112, else the SOS
// number's place), or null; a13-sos dial checks it again
export function dialTarget(typed, numbers) {
    if (digitsOf(typed) === EMERGENCY)
        return {number: EMERGENCY, i: -1};
    const d = last10(typed);
    if (d.length < 3)
        return null;
    const i = numbers.findIndex(n => last10(n) === d);
    return i < 0 ? null : {number: numbers[i], i};
}

function label(text, style, wrap = false) {
    const l = new St.Label({text, x_align: Clutter.ActorAlign.CENTER, style});
    if (wrap) {
        l.clutter_text.line_wrap = true;
        l.style = `${style} text-align: center;`;
    }
    return l;
}

function button(text, style, onClick, extra = {}) {
    const b = new St.Button({
        style_class: 'modal-dialog-button button a13-emergency-button',
        style,
        label: text,
        x_expand: true,
        can_focus: true,
        reactive: true,
        ...extra,
    });
    b.connect('clicked', () => {
        tick('key');
        onClick();
    });
    return b;
}

let dialog = null;

const EmergencyDialog = GObject.registerClass(
class EmergencyDialog extends ModalDialog.ModalDialog {
    _init() {
        super._init({styleClass: 'a13-emergency', destroyOnClose: true});
        this._numbers = sosNumberList();
        this._typed = '';
        this._target = null;
        this._tool = null;
        this._speaker = false;
        this._since = 0;
        this._timer = 0;
        this._awake = 0;

        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style: 'spacing: 12px; padding: 8px 4px 4px; min-width: 320px;',
        });
        box.add_child(label(T.title, 'font-size: 1.4em; font-weight: bold; color: #e01b24;'));
        this._big = label('', 'font-size: 2.2em; font-weight: bold; min-height: 1.3em;');
        this._big.clutter_text.ellipsize = Pango.EllipsizeMode.START;
        this._text = label(T.hint, 'font-size: 1em; color: rgba(255,255,255,0.75);', true);
        this._quick = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style: 'spacing: 10px;',
        });
        this._quick.add_child(button(EMERGENCY, `${RED} min-height: 64px; font-size: 1.6em;`,
            () => this._ask({number: EMERGENCY, i: -1}), {accessible_name: `${T.call} ${EMERGENCY}`}));
        this._numbers.forEach((n, i) => {
            this._quick.add_child(button(`${T.sos(i)} · ${n}`, 'min-height: 56px; font-size: 1.1em;',
                () => this._ask({number: n, i})));
        });
        this._keys = this._keypad();
        for (const child of [this._big, this._text, this._quick, this._keys])
            box.add_child(child);
        this.contentLayout.add_child(box);

        this._watch = null;
        this.connect('destroy', () => {
            this._stopTimer();
            this._keepAwake(false);
            if (this._watch) {
                this._watch.disconnectObject(this);
                this._watch = null;
                release();
            }
            // (the extension off during a call: the call goes on, a13-sos
            // with it; Calls has it)
            this._tool = null;
        });
        this._dialer();
    }

    _keypad() {
        const keys = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style: 'spacing: 8px;',
        });
        const rows = [['1', '2', '3'], ['4', '5', '6'], ['7', '8', '9'], ['del', '0', 'call']];
        for (const row of rows) {
            const line = new St.BoxLayout({x_expand: true, style: 'spacing: 8px;'});
            line.layout_manager.homogeneous = true;     // three keys of one width
            for (const k of row) {
                let b;
                if (k === 'del') {
                    b = button('', 'min-height: 60px;', () => this._delete(),
                        {accessible_name: T.del});
                    b.set_child(new St.Icon({icon_name: 'edit-clear-symbolic', icon_size: 24}));
                } else if (k === 'call') {
                    b = button('', `${GREEN} min-height: 60px;`, () => this._callTyped(),
                        {accessible_name: T.call});
                    b.set_child(new St.Icon({icon_name: 'call-start-symbolic', icon_size: 26}));
                } else {
                    b = button(k, 'min-height: 60px; font-size: 1.6em;', () => this._type(k));
                }
                line.add_child(b);
            }
            keys.add_child(line);
        }
        return keys;
    }

    // the bar's buttons changed: the key focus on the first one (the old
    // one went with its button, and back's Escape goes to the key focus)
    _focusBar() {
        this.buttonLayout.get_first_child()?.grab_key_focus();
    }

    // --- the dialer
    _dialer() {
        this._state = 'dial';
        this._target = null;
        this._quick.show();
        this._keys.show();
        this._showTyped();
        this.clearButtons();
        this.addButton({label: T.cancel, action: () => this.close(), key: Clutter.KEY_Escape});
        this._focusBar();
        this._keepAwake(true);
    }

    _showTyped(text = null) {
        this._big.text = this._typed;
        this._text.text = text ?? T.hint;
        this._text.show();
    }

    _type(d) {
        if (this._typed.length < 20)
            this._typed += d;
        this._showTyped();
    }

    _delete() {
        this._typed = this._typed.slice(0, -1);
        this._showTyped();
    }

    _callTyped() {
        if (!this._typed)
            return;
        const t = dialTarget(this._typed, this._numbers);
        if (t)
            this._ask(t);
        else
            this._showTyped(T.notAllowed);
    }

    // --- the question
    _ask(target) {
        this._state = 'ask';
        this._target = target;
        this._quick.hide();
        this._keys.hide();
        this._big.text = T.ask(target);
        this._text.text = target.i < 0 ? '' : target.number;
        this._text.visible = target.i >= 0;
        this.clearButtons();
        this.addButton({label: T.back, action: () => this._dialer(), key: Clutter.KEY_Escape});
        const call = this.addButton({label: T.call, action: () => this._call()});
        call.set_style(RED);
        this._focusBar();
    }

    // --- the call
    _call() {
        const target = this._target;
        if (!target || this._tool)
            return;
        this._state = 'call';
        this._keepAwake(false);
        if (!this._watch) {
            this._watch = acquire();
            this._watch.connectObject('changed', () => this._followSpeaker(), this);
        }
        this._big.text = target.i < 0 ? EMERGENCY : T.sos(target.i);
        this._text.text = T.state.dialing;
        this._text.show();
        this._callButtons(false);
        note(`calling ${target.i < 0 ? EMERGENCY : `SOS number ${target.i + 1}`}`);
        try {
            this._tool = new Tool(['dial', target.number], e => this._event(e), () => {
                this._tool = null;
                if (this._state === 'call')
                    this._ended(T.state.failed);
            });
        } catch (e) {
            console.error(`a13-phone: emergency: a13-sos: ${e.message}`);
            this._tool = null;
            this._ended(T.state.failed);
        }
    }

    _callButtons(on) {
        this.clearButtons();
        const speaker = this.addButton({label: T.speaker, action: () => this._toggleSpeaker()});
        speaker.set_style(this._speaker ? 'background-color: rgba(255,255,255,0.35);' : '');
        speaker.reactive = on;
        this._speakerButton = speaker;
        const hangup = this.addButton({label: T.hangup, action: () => this._tool?.send('hangup')});
        hangup.set_style(RED);
        this._focusBar();
    }

    _toggleSpeaker() {
        this._speaker = !this._speaker;
        this._tool?.send(`speaker ${this._speaker ? 'on' : 'off'}`);
        this._speakerButton?.set_style(this._speaker ? 'background-color: rgba(255,255,255,0.35);' : '');
    }

    // the loudspeaker as a13-callaudio has it (Calls, the lock screen's card)
    _followSpeaker() {
        if (this._state !== 'call' || !this._watch?.audio || this._watch.speaker === this._speaker)
            return;
        this._speaker = this._watch.speaker;
        this._speakerButton?.set_style(this._speaker ? 'background-color: rgba(255,255,255,0.35);' : '');
    }

    _event(e) {
        if (e.ev !== 'call' || this._state !== 'call')
            return;
        note(e.state);
        wakeScreen();
        if (e.state === 'ended' || e.state === 'failed' || e.state === 'refused') {
            this._ended(T.state[e.state]);
            return;
        }
        if (e.state === 'active') {
            this._since = GLib.get_monotonic_time();
            this._startTimer();
        } else {
            this._text.text = T.state[e.state] ?? '';
        }
        if (this._speakerButton && (e.state === 'ringing' || e.state === 'active'))
            this._speakerButton.reactive = true;
    }

    _startTimer() {
        this._stopTimer();
        const show = () => {
            const s = Math.floor((GLib.get_monotonic_time() - this._since) / 1e6);
            this._text.text = `${T.state.active} ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
        };
        show();
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            show();
            return GLib.SOURCE_CONTINUE;
        });
        GLib.Source.set_name_by_id(this._timer, '[a13-phone] emergency call time');
    }

    _stopTimer() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
    }

    _ended(text) {
        this._state = 'ended';
        this._stopTimer();
        this._text.text = text;
        this.clearButtons();
        this.addButton({label: T.close, action: () => this.close(), key: Clutter.KEY_Escape});
        this._focusBar();
        wakeScreen();
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ENDED_CLOSE_MS, () => {
            this._timer = 0;
            this.close();
            return GLib.SOURCE_REMOVE;
        });
    }

    // the lock screen blanks within seconds without a touch: kept on while
    // the dialer or the question is up
    _keepAwake(on) {
        if (this._awake)
            GLib.source_remove(this._awake);
        this._awake = 0;
        if (!on)
            return;
        this._awake = GLib.timeout_add(GLib.PRIORITY_DEFAULT, KEEP_AWAKE_MS, () => {
            wakeScreen();
            return GLib.SOURCE_CONTINUE;
        });
        GLib.Source.set_name_by_id(this._awake, '[a13-phone] emergency dialer awake');
    }

    get inCall() {
        return this._state === 'call';
    }
});

export function openEmergency() {
    if (dialog)
        return;
    dialog = new EmergencyDialog();
    dialog.connect('destroy', () => (dialog = null));
    if (!dialog.open()) {
        note('could not open (no modal)');
        dialog.destroy();
        return;
    }
    dialog._focusBar();
    note('open');
    wakeScreen();
}

export function emergencyOpen() {
    return !!dialog;
}

// unlocked meanwhile (no call on): the dialer is not needed any more
export function closeEmergencyUnlessCall() {
    if (dialog && !dialog.inCall)
        dialog.close();
}

// the extension's disable
export function destroyEmergency() {
    dialog?.destroy();
    dialog = null;
}
