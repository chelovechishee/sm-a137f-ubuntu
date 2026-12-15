// SPDX-License-Identifier: GPL-2.0-or-later
// The lock screen's PIN pad, for a user who unlocks with a password (not
// in the nopasswdlogin group): the account's password is a PIN, digits
// only, and the pad stands in for GNOME's text prompt and on-screen
// keyboard.
// - It lies under the curtain (curtain.js): the curtain follows the
//   finger up and uncovers it; the session stays hidden under it. On the
//   pad: the time, small, at the top; a slot for face unlock (hidden
//   until faceUnlock.js uses it, below); what PAM asks («Введите
//   ПИН-код» for the password); a dot per digit typed (none shown, no
//   fixed length); GNOME's messages; a 3x4 pad of round keys 16.5 mm
//   apart (1-9, delete, 0, OK); under it «Экстренный вызов» on the left
//   (the dialer for 112 and the SOS numbers, emergency.js: the phone stays
//   locked), «АБВ» in the middle and «Отмена» on the right, which lets
//   the curtain back down. Turned, the pad is on the right and the rest
//   on the left.
// - «АБВ» (ABC): for a password that is not a PIN. The pad goes; a
//   password entry in GNOME's own kind (St.PasswordEntry) takes its
//   place under the question, with the key focus, so GNOME's on-screen
//   keyboard comes up for it; what is typed there goes into GNOME's
//   prompt as the digits do, its Enter is OK. Everything sits above the
//   keyboard; «123» in the row brings the pad back. The way the last
//   unlock was typed is the user's own (~/.local/state/a13-phone/
//   unlock-input: pad or abc) and the next lock opens with it; without
//   it, the pad. (No guess at the password itself.)
// - Every key answers on the touch: it sinks in on a soft spring and
//   springs back with a little wobble (the two axes on springs of their
//   own: it squashes a little), with the key tick of the vibrator
//   (haptics.js). A long press on delete clears every digit. A physical
//   keyboard types too (digits, delete, Enter, Escape for «Отмена»).
// - The check is GNOME's own: the pad drives the lock screen's AuthPrompt
//   (the same gdm-password conversation, pam_gnome_keyring included, so
//   the login keyring opens with the first unlock). The digits go into the
//   prompt's own password entry (hidden with the rest of GNOME's prompt
//   inside the lifted curtain) and OK is its Enter; GNOME's retries and
//   PAM's delay after a wrong PIN stay as they are. The entry never takes
//   the key focus while the pad has it, so GNOME's keyboard stays down.
// - A wrong PIN: the dots shake sideways on a loose spring and go, the
//   message under them says «Неверный ПИН-код» where GDM/PAM said their
//   generic "that didn't work"; every other message (a locked account,
//   a fingerprint prompt) shows as GNOME words it. Another question than
//   the password one (an expired password's «Текущий пароль») shows as
//   PAM asks it; a question whose answer is not secret shows the digits.
// - A right PIN: GNOME unlocks (logind's Unlock); the pad slides up and
//   away with the session behind it (curtain.js).
//
// For face unlock (faceUnlock.js, another file): see the exports at the
// end (pinEvents, faceStatus, faceUnlockAllowed, unlockByFace).
import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Gettext from 'gettext';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GnomeDesktop from 'gi://GnomeDesktop';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Layout from 'resource:///org/gnome/shell/ui/layout.js';
import * as AuthPrompt from 'resource:///org/gnome/shell/gdm/authPrompt.js';
import * as GdmUtil from 'resource:///org/gnome/shell/gdm/util.js';
import * as UnlockDialog from 'resource:///org/gnome/shell/ui/unlockDialog.js';
import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import * as Frames from './frames.js';
import {tick} from './haptics.js';
import {openEmergency, closeEmergencyUnlessCall, destroyEmergency} from './emergency.js';
import {Spring, mm} from './unfold.js';
import {TABLET, has, pick} from './device.js';
import {_} from './i18n.js';

const T = {
    enter: _('Enter PIN'), wrong: _('Wrong PIN'), cancel: _('Cancel'), ok: _('OK'),
    del: _('Delete'), face: _('Face'), emergency: _('Emergency call'),
    password: _('Enter password'), wrongPassword: _('Wrong password'),
    // the key to the letters (GNOME's entry and keyboard) and the one back
    abc: _('ABC'), abcName: _('Type the password with letters'),
    pad: '123', padName: _('Back to the number pad'),
};

// the way the last unlock was typed (the pad or the letters), the user's
// own: the next lock opens with it
const INPUT_FILE = GLib.build_filenamev([GLib.get_user_state_dir(), 'a13-phone', 'unlock-input']);

function readInput() {
    try {
        const [, bytes] = GLib.file_get_contents(INPUT_FILE);
        return new TextDecoder().decode(bytes).trim() === 'abc' ? 'abc' : 'pad';
    } catch {
        return 'pad';
    }
}

function writeInput(mode) {
    try {
        GLib.mkdir_with_parents(GLib.path_get_dirname(INPUT_FILE), 0o700);
        GLib.file_set_contents(INPUT_FILE, `${mode}\n`);
    } catch (e) {
        console.warn(`a13-phone: pin pad: remembering the input: ${e.message}`);
    }
}

// sizes in points (the stage's pixels divided by the scale)
const PITCH = mm(16.5);         // key centre to key centre
const KEY = mm(pick(12.6, 13)); // a key's diameter
const TOP = 52;                 // under the top bar
const BOTTOM = 44;              // over the home handle's strip
const SIDE = 24;
const GAP = 14;
const FACE = 52;                // the face slot's round icon
const LEFT_SHARE = pick(0.46, 0.40); // turned: the left column
// the tablet (council 1, #6): upright the pad's middle at this share of
// the height (the thumbs of two hands round its lower half); turned its
// right column's keys this far from the right edge (a right thumb)
const TABLET_MIDDLE = 0.62;
const TABLET_RIGHT_MM = 25;
const MAX_DIGITS = 64;
const DELETE_ALL_MS = 450;      // a long press on delete clears
const SHAKE_PT = 18;
const LIFT_PT = 60;             // the pad rises this much as the curtain goes
const UNLOCK_WAIT_MS = 5000;    // after the right PIN, the unlock comes within this

// a key: in on a firm, quick spring, out on a looser one that wobbles a
// little; y a bit softer than x
const PRESS = 0.86;
const IN_X = {omega: 40, zeta: 0.62};
const IN_Y = {omega: 31, zeta: 0.55};
const OUT_X = {omega: 23, zeta: 0.42};
const OUT_Y = {omega: 18, zeta: 0.36};
const SHAKE = {omega: 44, zeta: 0.2};

const dgettext = (domain, text) => Gettext.domain(domain).gettext(text);
const trimQuestion = q => (q ?? '').replace(/[:：] *$/, '').trim();

// GDM's and PAM's words for a wrong password, English and translated
const GENERIC_FAILURES = new Set([
    ['gdm', 'Sorry, that didn’t work. Please try again.'],
    ['gdm', 'Sorry, password authentication didn’t work. Please try again.'],
    ['Linux-PAM', 'Authentication failure'],
].flatMap(([domain, text]) => [text, dgettext(domain, text)]));

// PAM's password question (pam_unix asks "Password: ", translated)
const PASSWORD_QUESTIONS = new Set(['Password', dgettext('gnome-shell', 'Password'),
    trimQuestion(dgettext('Linux-PAM', 'Password: '))]);

// GDM's conversation behind a verifier's proxy ends (its worker exits);
// asynchronous, the verifier is cleared right after (no signals from it)
function endConversation(proxy) {
    if (!proxy)
        return;
    console.log('a13-phone: pin pad: the GDM conversation ends with the unlock');
    proxy.call_cancel(null, (source, result) => {
        try {
            source.call_cancel_finish(result);
        } catch (e) {
            console.warn(`a13-phone: pin pad: ending the GDM conversation: ${e.message}`);
        }
    });
}

let current = null;   // the PinPad while the extension is on
let binding = null;   // the PinPad whose AuthPrompt is being made

// One round key: a digit, or an icon or a word.
const PinKey = GObject.registerClass({
    Signals: {
        'pressed': {},
        'released': {param_types: [GObject.TYPE_BOOLEAN]},
    },
}, class A13PinKey extends St.Widget {
    _init(params, child) {
        super._init({
            style_class: 'a13-pin-key',
            reactive: true,
            can_focus: false,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
            layout_manager: new Clutter.BinLayout(),
            ...params,
        });
        child.x_align = child.y_align = Clutter.ActorAlign.CENTER;
        child.x_expand = child.y_expand = true;
        this.add_child(child);
        this._sx = new Spring(p => (this.scale_x = p));
        this._sy = new Spring(p => (this.scale_y = p));
        this._sx.progress = 1;
        this._sy.progress = 1;
        this._down = null;
        this.connect('destroy', () => {
            this._sx.stop();
            this._sy.stop();
        });
    }

    // (one finger per key: a sequence's JS wrapper differs from event to
    // event, so the first finger down is the one that lets go)
    vfunc_touch_event(event) {
        const type = event.type();
        if (type === Clutter.EventType.TOUCH_BEGIN && this._down === null)
            this._press('touch');
        else if ((type === Clutter.EventType.TOUCH_END || type === Clutter.EventType.TOUCH_CANCEL) &&
                 this._down === 'touch')
            this._release(type === Clutter.EventType.TOUCH_CANCEL);
        return Clutter.EVENT_STOP;
    }

    vfunc_button_press_event(event) {
        if (event.get_button() === Clutter.BUTTON_PRIMARY && this._down === null)
            this._press('pointer');
        return Clutter.EVENT_STOP;
    }

    vfunc_button_release_event() {
        if (this._down === 'pointer')
            this._release(false);
        return Clutter.EVENT_STOP;
    }

    vfunc_leave_event(event) {
        if (this._down === 'pointer')
            this._release(true);
        return super.vfunc_leave_event(event);
    }

    _press(sequence) {
        this._down = sequence;
        Frames.pulse('pin key', 250);
        this.add_style_pseudo_class('active');
        this._sx.settle(PRESS, IN_X);
        this._sy.settle(PRESS, IN_Y);
        this.emit('pressed');
    }

    _release(cancelled) {
        this._down = null;
        this.remove_style_pseudo_class('active');
        this._sx.settle(1, OUT_X);
        this._sy.settle(1, OUT_Y);
        this.emit('released', cancelled);
    }
});

// The 3x4 keys, placed by the screen's pitch and size.
const PinGrid = GObject.registerClass(
class A13PinGrid extends St.Widget {
    _init() {
        super._init();
        this.pitch = 1;
        this.key = 1;
    }

    vfunc_allocate(box) {
        this.set_allocation(box);
        const x0 = Math.round((box.get_width() - (2 * this.pitch + this.key)) / 2);
        this.get_children().forEach((key, i) => {
            const x = x0 + (i % 3) * this.pitch;
            const y = Math.floor(i / 3) * this.pitch;
            key.allocate(new Clutter.ActorBox({x1: x, y1: y, x2: x + this.key, y2: y + this.key}));
        });
    }
});

// The whole screen under the curtain.
const PinScreen = GObject.registerClass(
class A13PinScreen extends St.Widget {
    _init(pad) {
        super._init({
            style_class: 'a13-pin-screen',
            reactive: true,
            can_focus: true,
            visible: false,
            accessible_role: Atk.Role.WINDOW,
        });
        this._pad = pad;
        this.add_constraint(new Layout.MonitorConstraint({primary: true}));

        this._backdrop = new Clutter.Clone();
        this.add_child(this._backdrop);
        this._scrim = new St.Widget({style_class: 'a13-pin-scrim'});
        this.add_child(this._scrim);

        this._clock = new St.Label({style_class: 'a13-pin-clock'});
        this.add_child(this._clock);
        this._wallClock = new GnomeDesktop.WallClock({time_only: true});
        this._wallClock.connectObject('notify::clock', () => this._syncClock(), this);
        this._syncClock();

        // face unlock's slot (faceStatus below): a round icon, a word under it
        this._face = new St.BoxLayout({
            style_class: 'a13-pin-face',
            orientation: Clutter.Orientation.VERTICAL,
            opacity: 0,
        });
        this._faceIcon = new St.Icon({
            style_class: 'a13-pin-face-icon',
            gicon: Gio.ThemedIcon.new_from_names(['face-smile-symbolic', 'avatar-default-symbolic']),
            accessible_name: T.face,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._faceText = new St.Label({style_class: 'a13-pin-face-text', x_align: Clutter.ActorAlign.CENTER});
        this._face.add_child(this._faceIcon);
        this._face.add_child(this._faceText);
        this.add_child(this._face);

        this._abc = false;          // the letters instead of the pad
        this._asked = null;         // PAM's question, null for the password
        this._faceShown = false;
        this._question = new St.Label({style_class: 'a13-pin-question', text: T.enter});
        this._question.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this.add_child(this._question);

        this._dots = new St.BoxLayout({style_class: 'a13-pin-dots'});
        this._plain = new St.Label({style_class: 'a13-pin-plain', visible: false});
        this._dots.add_child(this._plain);
        this.add_child(this._dots);

        // the letters: GNOME's own kind of password entry (its lock
        // screen's look), its text mirrored into GNOME's prompt; it takes
        // the key focus, so GNOME's on-screen keyboard comes up for it
        this._entry = new St.PasswordEntry({
            style_class: 'login-dialog-prompt-entry a13-pin-entry',
            can_focus: true,
            visible: false,
            accessible_name: T.password,
        });
        this._entry.clutter_text.connect('text-changed', () => pad.typeText(this._entry.text ?? ''));
        this._entry.clutter_text.connect('activate', () => pad.submit(false));
        this.add_child(this._entry);

        this._message = new St.Label({style_class: 'a13-pin-message', opacity: 0});
        this._message.clutter_text.line_wrap = true;
        this._message.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._message.clutter_text.line_alignment = Pango.Alignment.CENTER;
        this.add_child(this._message);

        this._grid = new PinGrid();
        for (const d of ['1', '2', '3', '4', '5', '6', '7', '8', '9'])
            this._grid.add_child(this._digitKey(d));
        const del = new PinKey({style_class: 'a13-pin-key a13-pin-fn', accessible_name: T.del},
            new St.Icon({style_class: 'a13-pin-fn-icon', icon_name: 'edit-clear-symbolic'}));
        del.connect('pressed', () => pad.deleteDown());
        del.connect('released', () => pad.deleteUp());
        this._grid.add_child(del);
        this._grid.add_child(this._digitKey('0'));
        const ok = new PinKey({style_class: 'a13-pin-key a13-pin-fn a13-pin-ok', accessible_name: T.ok},
            new St.Label({style_class: 'a13-pin-ok-label', text: T.ok}));
        ok.connect('pressed', () => pad.submit());
        this._grid.add_child(ok);
        this.add_child(this._grid);

        this._cancel = new St.Button({
            style_class: 'a13-pin-cancel',
            label: T.cancel,
            can_focus: true,
        });
        this._cancel.connect('clicked', () => pad.cancel());
        this.add_child(this._cancel);

        this._emergency = new St.Button({
            style_class: 'a13-pin-cancel a13-pin-emergency',
            label: T.emergency,
            can_focus: true,
        });
        this._emergency.connect('clicked', () => {
            tick('key');
            openEmergency();
        });
        this.add_child(this._emergency);
        // (no calls on the tablet: no button)
        this._emergency.visible = has('emergency');
        // (a long «Экстренный вызов» takes two lines beside the switch; the
        // button's label is a Clutter.Text, or an St.Label around one)
        const child = this._emergency.get_child();
        const emergencyText = child instanceof St.Label ? child.clutter_text : child;
        if (emergencyText instanceof Clutter.Text) {
            emergencyText.line_wrap = true;
            emergencyText.ellipsize = Pango.EllipsizeMode.NONE;
            emergencyText.line_alignment = Pango.Alignment.CENTER;
        }

        // «ABC»: the letters (a password that is not a PIN); «123» back
        this._switch = new St.Button({
            style_class: 'a13-pin-cancel a13-pin-switch',
            label: T.abc,
            accessible_name: T.abcName,
            can_focus: true,
        });
        this._switch.connect('clicked', () => pad.toggleInput());
        this.add_child(this._switch);

        // (the letters stay above GNOME's keyboard)
        Main.keyboard.connectObject('visibility-changed', () => this.queue_relayout(), this);
        Main.layoutManager.keyboardBox.connectObject('notify::height', () => this.queue_relayout(), this);

        this._shake = new Spring(p => {
            const x = Math.round(p * SHAKE_PT * this._scale());
            this._dots.translation_x = x;
            this._entry.translation_x = x;
        });
        this._count = 0;

        St.Settings.get().connectObject('notify::color-scheme', () => this._syncScheme(), this);
        this._syncScheme();
        this.connect('destroy', () => {
            this._shake.stop();
            this._wallClock.disconnectObject(this);
            this._wallClock = null;
            St.Settings.get().disconnectObject(this);
            Main.keyboard.disconnectObject(this);
            Main.layoutManager.keyboardBox.disconnectObject(this);
        });
    }

    _digitKey(digit) {
        const key = new PinKey({accessible_name: digit},
            new St.Label({style_class: 'a13-pin-digit', text: digit}));
        key.connect('pressed', () => this._pad.type(digit));
        return key;
    }

    _scale() {
        return St.ThemeContext.get_for_stage(global.stage).scale_factor;
    }

    _syncClock() {
        this._clock.text = this._wallClock?.clock.trim() ?? '';
    }

    _syncScheme() {
        if (St.Settings.get().color_scheme === St.SystemColorScheme.PREFER_DARK)
            this.remove_style_class_name('a13-pin-light');
        else
            this.add_style_class_name('a13-pin-light');
    }

    // the curtain's own background (the live wallpaper's view, else GNOME's
    // blurred one): one source painted twice, no second blur
    setBackdrop(dialog) {
        let source = null;
        if (dialog) {
            const children = dialog.get_children();
            const at = children.indexOf(dialog._backgroundGroup);
            const above = at >= 0 ? children[at + 1] : null;
            source = above && above !== children[children.length - 1] && above.visible
                ? above : dialog._backgroundGroup ?? null;
        }
        if (this._backdrop.source !== source)
            this._backdrop.source = source;
    }

    setDots(count, plain = null) {
        this._count = count;
        this._plain.visible = plain !== null;
        this._plain.text = plain ?? '';
        const dots = this._dots.get_children().filter(c => c !== this._plain);
        const shown = plain === null ? count : 0;
        for (let i = dots.length; i < shown; i++)
            this._dots.add_child(new St.Widget({style_class: 'a13-pin-dot', y_align: Clutter.ActorAlign.CENTER}));
        for (let i = shown; i < dots.length; i++)
            dots[i].destroy();
    }

    setBusy(busy) {
        this._dots.opacity = busy ? 110 : 255;
    }

    // (null: the password, in the pad's or the letters' words)
    setQuestion(text) {
        this._asked = text;
        this._question.text = text ?? (this._abc ? T.password : T.enter);
    }

    setAbc(abc) {
        this._abc = abc;
        this._grid.visible = !abc;
        this._dots.visible = !abc;
        this._entry.visible = abc;
        this._switch.label = abc ? T.pad : T.abc;
        this._switch.accessible_name = abc ? T.padName : T.abcName;
        this.setQuestion(this._asked);
        this.queue_relayout();
    }

    get abc() {
        return this._abc;
    }

    // GNOME's text into the letters' entry
    mirror(text, plain) {
        const entry = this._entry;
        if ((entry.text ?? '') !== text)
            entry.text = text;
        if (entry.password_visible !== plain)
            entry.password_visible = plain;
    }

    // the letters dimmed while GNOME checks (still editable: a ClutterText
    // made read-only leaves the input method, and GNOME's keyboard goes
    // down for good; what is typed meanwhile is not taken, see typeText)
    setChecking(checking) {
        this._entry.opacity = checking ? 160 : 255;
    }

    focusEntry() {
        if (!this._entry.clutter_text.has_key_focus())
            this._entry.grab_key_focus();
    }

    // the key focus on the screen or in it (the letters' entry)
    get focused() {
        const focus = global.stage.get_key_focus();
        return !!focus && this.contains(focus);
    }

    setMessage(text) {
        this._message.remove_all_transitions();
        if (text) {
            this._message.text = text;
            this._message.opacity = 255;
        } else {
            this._message.opacity = 0;
        }
    }

    fadeMessage() {
        if (this._message.opacity === 0)
            return;
        this._message.ease({opacity: 0, duration: 300, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
    }

    get messageShown() {
        return this._message.opacity > 0 && !!this._message.text;
    }

    shake(done) {
        this._shake.progress = 0;
        this._shake.settle(0, SHAKE, done, SHAKE.omega);
    }

    stopShake() {
        this._shake.progress = 0;
    }

    setFace(state, text) {
        const shown = state !== 'off';
        this._face.remove_all_transitions();
        this._face.ease({opacity: shown ? 255 : 0, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        for (const s of ['looking', 'hint', 'ok', 'failed']) {
            if (s === state)
                this._face.add_style_pseudo_class(s);
            else
                this._face.remove_style_pseudo_class(s);
        }
        this._faceText.text = text ?? '';
        if (this._faceShown !== shown) {
            this._faceShown = shown;
            this.queue_relayout();
        }
    }

    // the pad rises into place as the curtain goes (0 down, 1 up)
    lift(progress) {
        const p = Math.clamp(progress, 0, 1);
        this._grid.translation_y = Math.round((1 - p) * LIFT_PT * this._scale());
    }

    vfunc_key_press_event(event) {
        const key = event.get_key_symbol();
        const unichar = event.get_key_unicode();
        if (key === Clutter.KEY_BackSpace)
            this._pad.deleteOne();
        else if (key === Clutter.KEY_Return || key === Clutter.KEY_KP_Enter || key === Clutter.KEY_ISO_Enter)
            this._pad.submit(false);
        else if (key === Clutter.KEY_Escape)
            this._pad.cancel();
        else if (unichar && GLib.unichar_isgraph(unichar))
            this._pad.type(unichar, false);
        else
            return Clutter.EVENT_PROPAGATE;
        return Clutter.EVENT_STOP;
    }

    vfunc_allocate(box) {
        this.set_allocation(box);
        const w = box.get_width(), h = box.get_height();
        const s = this._scale();
        const u = v => Math.round(v * s);
        const full = new Clutter.ActorBox({x1: 0, y1: 0, x2: w, y2: h});
        this._backdrop.allocate(full);
        this._scrim.allocate(full);

        const place = (actor, x1, y1, width, height) =>
            actor.allocate(new Clutter.ActorBox({
                x1: Math.round(x1), y1: Math.round(y1),
                x2: Math.round(x1 + width), y2: Math.round(y1 + height),
            }));
        const natW = actor => actor.get_preferred_width(-1)[1];
        const natH = (actor, width) => actor.get_preferred_height(width)[1];
        // centred in [x1, x1 + width], at its natural size (at most width)
        const centred = (actor, x1, width, y1, height = null) => {
            const aw = Math.min(natW(actor), width);
            place(actor, x1 + (width - aw) / 2, y1, aw, height ?? natH(actor, aw));
        };

        const turned = w > h;
        const leftW = turned && !this._abc ? Math.round(w * LEFT_SHARE) : w;

        // «Экстренный вызов», the switch («ABC», «123») and «Отмена» in a
        // row, the switch in the middle at its own width, the other two
        // centred in what is left on either side
        // (the tablet upright: under the pad's own columns, the switch under
        // «0», the other two under «⌫» and «OK», or as near as their width
        // lets them; the thirds of 720 points put «Отмена» 20 mm right of
        // the pad)
        const columns = TABLET && !turned;
        const switchW = Math.min(natW(this._switch), Math.floor(leftW / 3));
        const sideW = columns
            ? Math.floor(leftW / 2 - switchW / 2 - u(8) - u(SIDE))
            : Math.floor((leftW - switchW) / 2);
        const emergencyW = this._emergency.visible ? Math.min(natW(this._emergency), sideW) : 0;
        const cancelW = Math.min(natW(this._cancel), sideW);
        const rowH = Math.max(natH(this._cancel, cancelW), emergencyW ? natH(this._emergency, emergencyW) : 0,
            natH(this._switch, switchW));
        const placeRow = rowY => {
            if (columns) {
                const mid = leftW / 2, pitch = u(PITCH), clear = switchW / 2 + u(8);
                place(this._emergency, Math.min(mid - clear - emergencyW, mid - pitch - emergencyW / 2),
                    rowY, emergencyW, rowH);
                place(this._switch, mid - switchW / 2, rowY, switchW, rowH);
                place(this._cancel, Math.max(mid + clear, mid + pitch - cancelW / 2), rowY, cancelW, rowH);
                return;
            }
            place(this._emergency, (sideW - emergencyW) / 2, rowY, emergencyW, rowH);
            place(this._switch, sideW, rowY, switchW, rowH);
            place(this._cancel, sideW + switchW + (leftW - sideW - switchW - cancelW) / 2, rowY, cancelW, rowH);
        };

        const textX = u(SIDE);
        const textW = leftW - 2 * textX;
        if (this._abc) {
            this._allocateLetters({w, h, u, place, centred, natH, placeRow, rowH, textX, textW, turned});
            return;
        }

        let pitch = u(PITCH), key = u(KEY);
        const gridW = () => 2 * pitch + key;
        const gridH = () => 3 * pitch + key;
        const colX = turned ? leftW : 0;
        const colW = w - colX;
        let cancelY = h - u(turned ? 16 : BOTTOM) - rowH;
        let gridX = null;

        let gridY;
        if (TABLET && !turned) {
            // its middle at TABLET_MIDDLE, the row under it (not at the
            // screen's foot, 20 cm down a tablet)
            gridY = Math.round(h * TABLET_MIDDLE - gridH() / 2);
            cancelY = Math.min(cancelY, gridY + gridH() + u(24));
        } else if (turned) {
            const room = h - u(TOP) - u(16);
            const k = Math.min(1, room / gridH());
            pitch = Math.floor(pitch * k);
            key = Math.floor(key * k);
            gridY = u(TOP) + (room - gridH()) / 2;
        } else {
            gridY = cancelY - u(10) - gridH();
        }
        if (TABLET && turned) {
            // the right column's keys TABLET_RIGHT_MM from the right edge
            gridX = w - u(mm(TABLET_RIGHT_MM)) - (2 * pitch + key / 2);
            gridX = Math.max(colX, gridX);
        }
        this._grid.pitch = pitch;
        this._grid.key = key;
        place(this._grid, gridX ?? colX + (colW - gridW()) / 2, gridY, gridW(), gridH());
        placeRow(cancelY);

        const clockY = turned ? u(16) : u(TOP);
        centred(this._clock, 0, leftW, clockY);
        const clockBottom = clockY + natH(this._clock, leftW);

        // the face slot, the question, the dots, the message: above the pad
        // (turned: between the clock and «Отмена»)
        const faceH = Math.max(natH(this._face, textW), u(FACE));
        const questionH = natH(this._question, textW);
        const dotsH = Math.max(natH(this._dots, textW), u(16));
        const messageH = Math.max(natH(this._message, textW), u(44));
        const blockH = faceH + questionH + dotsH + messageH + 3 * u(GAP);
        let y = turned
            ? clockBottom + (cancelY - clockBottom - blockH) / 2
            : gridY - u(24) - blockH;
        y = Math.max(y, clockBottom + u(8));
        centred(this._face, textX, textW, y, faceH);
        y += faceH + u(GAP);
        centred(this._question, textX, textW, y, questionH);
        y += questionH + u(GAP);
        centred(this._dots, textX, textW, y, dotsH);
        y += dotsH + u(GAP);
        place(this._message, textX, y, textW, messageH);
    }

    // The letters: one column from the top, all of it above GNOME's
    // keyboard (the clock, then the face slot, left out when there is no
    // room): the clock, the face slot (while face unlock uses it), the
    // question, the entry, the message, the row of three.
    _allocateLetters({w, h, u, place, centred, natH, placeRow, rowH, textX, textW, turned}) {
        const keyboard = Main.keyboard.visible ? Main.layoutManager.keyboardBox.height : 0;
        const room = h - keyboard;
        const gap = u(turned ? GAP / 2 : GAP);
        const entryW = Math.min(textW, u(360));
        const items = [
            {actor: this._clock, height: natH(this._clock, w), drop: 2},
            {actor: this._face, height: this._faceShown ? Math.max(natH(this._face, textW), u(FACE)) : 0, drop: 1},
            {actor: this._question, height: natH(this._question, textW)},
            {actor: this._entry, height: natH(this._entry, entryW), width: entryW},
            {actor: this._message, height: Math.max(natH(this._message, textW), u(24)), wide: true},
            {row: true, height: rowH},
        ];
        const total = () => items.reduce((sum, it) => sum + (it.height ? it.height + gap : 0), 0);
        const top = u(turned ? 8 : TOP);
        for (const level of [1, 2]) {
            if (top + total() <= room - u(8))
                break;
            for (const it of items) {
                if (it.drop === level)
                    it.height = 0;
            }
        }
        let y = Math.max(u(8), Math.min(top, room - u(8) - total()));
        for (const it of items) {
            if (it.row) {
                placeRow(y);
            } else if (!it.height) {
                // (no room: above the screen's top, out of sight)
                place(it.actor, 0, -h, w, natH(it.actor, w));
                continue;
            } else if (it.wide) {
                place(it.actor, textX, y, textW, it.height);
            } else if (it.width) {
                place(it.actor, (w - it.width) / 2, y, it.width, it.height);
            } else {
                centred(it.actor, textX, textW, y, it.height);
            }
            y += it.height + gap;
        }
    }
});

// The pad's work: the screen, GNOME's prompt behind it, the exports' state.
export class PinPad {
    constructor() {
        this._screen = null;
        this._prompt = null;
        this._open = false;
        this._frozen = false;
        this._submitWanted = false;
        this._deleteId = 0;
        this._mirrorId = 0;
        this._face = {state: 'off', text: ''};
        // 'pad' or 'abc' (the letters): the last unlock's, else the pad
        this._remembered = readInput();
        this._input = this._remembered;
        this._resumes = new Map();   // prompts waiting for the unlock after the right PIN
        this._injections = new InjectionManager();
        this._hookPrompt();
        Main.screenShield?.connectObject('locked-changed', () => {
            if (!Main.screenShield.locked) {
                this.reset();
                closeEmergencyUnlessCall();
            }
        }, this);
        current = this;
    }

    destroy() {
        if (current === this)
            current = null;
        Main.screenShield?.disconnectObject(this);
        destroyEmergency();
        // (the extension off with the pad up: GNOME's prompt goes too, the
        // curtain is put back by curtain.js)
        if (this._open) {
            this.lowerCurtain = null;
            this.cancel();
        }
        this._unbind();
        this._clearDelete();
        if (this._mirrorId)
            GLib.source_remove(this._mirrorId);
        this._mirrorId = 0;
        this._injections.clear();
        // (a prompt still waiting for the unlock begins verifying now, as
        // GNOME's own would have)
        for (const resume of [...this._resumes.values()])
            resume();
        this._screen?.destroy();
        this._screen = null;
    }

    // GNOME's AuthPrompt tells a prompt bound to the pad what it does
    _hookPrompt() {
        const proto = AuthPrompt.AuthPrompt.prototype;
        const hook = (name, after, before = null) =>
            this._injections.overrideMethod(proto, name, original => function (...args) {
                const pad = this._a13Pad;
                const state = pad && before ? before(this, pad, ...args) : null;
                const result = original.apply(this, args);
                if (pad && this._a13Pad === pad)
                    after(this, pad, state, ...args);
                return result;
            });
        // the entries hand the key focus to the pad while it is bound
        this._injections.overrideMethod(proto, '_initInputRow', original => function (...args) {
            const result = original.apply(this, args);
            if (binding)
                this._a13Pad = binding;
            const prompt = this;
            for (const entry of [this._passwordEntry, this._textEntry]) {
                entry.grab_key_focus = function () {
                    if (prompt._a13Pad)
                        prompt._a13Pad.focus();
                    else
                        Clutter.Actor.prototype.grab_key_focus.call(this);
                };
            }
            return result;
        });
        hook('setMessage', (prompt, pad, state, message, type) => pad._onMessage(message, type));
        hook('_fadeOutMessage', (prompt, pad) => pad._screen?.fadeMessage());
        hook('_onAskQuestion', (prompt, pad, state, verifier, service, question, secret) =>
            pad._onQuestion(service, question, secret));
        // (GNOME's prompt takes the key focus while it checks; the letters'
        // entry keeps it, so GNOME's keyboard stays up through a wrong one)
        hook('updateSensitivity', (prompt, pad, state, sensitive) => {
            pad.sync();
            if (!sensitive && pad._open && pad._input === 'abc')
                pad.focus();
        });
        hook('_onVerificationFailed',
            (prompt, pad, was, verifier, service, canRetry) => pad._onFailed(was, canRetry),
            (prompt, pad, verifier, service) => {
                pad._frozen = true;
                return prompt._queryingService === service;
            });
        hook('_onVerificationComplete', (prompt, pad) => pad._onComplete());
        this._hookConversationEnd();
    }

    // Every unlock ends the lock screen's GDM conversation, so that its
    // gdm-session-worker exits. Each conversation is a worker process in
    // the session's own scope; GNOME's finish() (the unlock) only drops
    // its D-Bus proxy, and GDM keeps a conversation still under way for
    // the session's life:
    // - the one the pad was asking with when the unlock came from
    //   elsewhere (face unlock, logind's Unlock);
    // - the one GNOME begins anew right after the right PIN: GDM resets
    //   the verifier after its success, and GNOME's prompt then begins
    //   again at once; GNOME's unlock follows in the same moment and
    //   drops it before it is open, but here the unlock waits for the
    //   pad's slide (curtain.js), long enough for GDM to start a worker.
    // So, on the lock screen only (never the greeter's login, whose
    // conversation becomes the session): after the right PIN no new
    // conversation begins while the unlock is on its way, and the
    // unlock's finish() cancels at GDM whatever conversation is still on
    // before the proxy goes (as GNOME's own cancel does).
    _hookConversationEnd() {
        const unlocking = prompt => prompt._mode === AuthPrompt.AuthPromptMode.UNLOCK_ONLY;
        const proto = AuthPrompt.AuthPrompt.prototype;
        this._injections.overrideMethod(proto, '_onVerificationComplete', original => function (...args) {
            if (unlocking(this))
                this._a13Succeeded = true;
            return original.apply(this, args);
        });
        this._injections.overrideMethod(proto, 'finish', original => function (...args) {
            if (unlocking(this) && this._userVerifier)
                this._userVerifier._a13EndOnClear = true;
            return original.apply(this, args);
        });
        const verifier = GdmUtil.ShellUserVerifier.prototype;
        this._injections.overrideMethod(verifier, 'clear', original => function (...args) {
            if (this._a13EndOnClear) {
                this._a13EndOnClear = false;
                endConversation(this._userVerifier);
            }
            return original.apply(this, args);
        });
        // (GNOME's cancel tells GDM itself)
        this._injections.overrideMethod(verifier, 'cancel', original => function (...args) {
            this._a13EndOnClear = false;
            return original.apply(this, args);
        });

        // GDM's reset after the right PIN: the prompt is back to "not
        // verifying" and asks the dialog to begin again; the unlock is
        // coming, so it waits. Should the unlock not come (GDM said yes but
        // logind's Unlock never arrived), the verification begins after
        // all and the PIN can be typed again.
        const pad = this;
        this._injections.overrideMethod(UnlockDialog.UnlockDialog.prototype, '_onReset',
            original => function (authPrompt, ...args) {
                if (!authPrompt?._a13Succeeded || !Main.screenShield?.locked)
                    return original.call(this, authPrompt, ...args);
                authPrompt._a13Succeeded = false;
                let id = 0, destroyId = 0;
                const forget = () => {
                    if (id)
                        GLib.source_remove(id);
                    id = 0;
                    if (destroyId)
                        authPrompt.disconnect(destroyId);
                    destroyId = 0;
                    pad._resumes.delete(authPrompt);
                };
                const resume = () => {
                    forget();
                    if (this._authPrompt === authPrompt && Main.screenShield?.locked &&
                        authPrompt.verificationStatus === AuthPrompt.AuthPromptStatus.NOT_VERIFYING) {
                        console.warn('a13-phone: pin pad: no unlock after the right PIN, verifying again');
                        original.call(this, authPrompt, ...args);
                    }
                };
                id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, UNLOCK_WAIT_MS, () => {
                    id = 0;
                    resume();
                    return GLib.SOURCE_REMOVE;
                });
                destroyId = authPrompt.connect('destroy', () => {
                    destroyId = 0;
                    forget();
                });
                pad._resumes.set(authPrompt, resume);
                return undefined;
            });
    }

    get screen() {
        if (!this._screen) {
            this._screen = new PinScreen(this);
            this._screen.connect('destroy', () => (this._screen = null));
            this._screen.setFace(this._face.state, this._face.text);
            this._screen.setAbc(this._input === 'abc');
        }
        const group = Main.screenShield?._lockDialogGroup;
        const parent = Main.layoutManager.screenShieldGroup;
        if (group && this._screen.get_parent() !== parent)
            parent.insert_child_below(this._screen, group);
        return this._screen;
    }

    get shown() {
        return !!this._screen?.visible;
    }

    get isOpen() {
        return this._open;
    }

    // the pad under the curtain while it moves (no prompt yet)
    peek() {
        const screen = this.screen;
        screen.setBackdrop(Main.screenShield?._dialog);
        screen.translation_y = 0;
        screen.opacity = 255;
        if (!this._open) {
            this._input = this._remembered;
            screen.setAbc(this._input === 'abc');
            screen.setMessage(null);
            screen.setQuestion(null);
            screen.setDots(0);
            screen.setBusy(false);
            screen.stopShake();
        }
        screen.show();
    }

    lift(progress) {
        this._screen?._grid.remove_all_transitions();
        this._screen?.lift(progress);
    }

    // the pad's rise eased along with the curtain's
    liftTo(progress, duration) {
        const grid = this._screen?._grid;
        if (!grid)
            return;
        const from = grid.translation_y;
        this._screen.lift(progress);
        const to = grid.translation_y;
        grid.translation_y = from;
        grid.ease({
            translation_y: to,
            duration: Math.max(1, Math.round(duration)),
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    // the curtain is up: GNOME's prompt behind the pad, the verification on
    open() {
        const dialog = Main.screenShield?._dialog;
        if (!dialog || this._open)
            return;
        this.peek();
        this._screen.lift(1);
        // a prompt GNOME is about to drop (cancelled, its page fading out)
        dialog._adjustment?.remove_transition('value');
        const status = dialog._authPrompt?.verificationStatus;
        if (status === AuthPrompt.AuthPromptStatus.VERIFICATION_CANCELLED ||
            status === AuthPrompt.AuthPromptStatus.VERIFICATION_FAILED)
            dialog._maybeDestroyAuthPrompt();
        if (dialog._authPrompt)
            dialog._authPrompt._a13Pad = this;
        binding = this;
        try {
            dialog._ensureAuthPrompt();
        } finally {
            binding = null;
        }
        const prompt = dialog._authPrompt;
        if (!prompt) {
            console.warn('a13-phone: pin pad: no prompt');
            return;
        }
        dialog._activePage = dialog._promptBox;
        prompt._a13Pad = this;
        this._prompt = prompt;
        this._open = true;
        this._submitWanted = false;
        for (const entry of [prompt._passwordEntry, prompt._textEntry])
            entry.clutter_text.connectObject('text-changed', () => this.sync(), this);
        prompt.connectObject('destroy', () => this._unbind(true), this);
        this.focus();
        this.sync();
        console.log('a13-phone: pin pad: open');
        pinEvents.emit('opened');
    }

    // (destroyed: GNOME has disposed of its entries already)
    _unbind(destroyed = false) {
        const prompt = this._prompt;
        this._prompt = null;
        if (prompt) {
            prompt._a13Pad = null;
            prompt.disconnectObject(this);
            if (!destroyed) {
                for (const entry of [prompt._passwordEntry, prompt._textEntry])
                    entry.clutter_text.disconnectObject(this);
            }
        }
        this._submitWanted = false;
        if (this._open) {
            this._open = false;
            this._frozen = false;
            pinEvents.emit('closed');
        }
    }

    // no more input into GNOME's prompt (it is being cancelled)
    detach() {
        this._unbind();
        this._clearDelete();
    }

    // the pad gone (the curtain is down over it, or the session is open)
    hide() {
        this._unbind();
        this._clearDelete();
        if (this._screen?.focused)
            Main.screenShield?._dialog?.grab_key_focus();
        this._screen?.hide();
    }

    // the lock is over: back to the start for the next one
    reset() {
        this.hide();
        if (this._screen) {
            this._screen.translation_y = 0;
            this._screen.opacity = 255;
            this._screen.setBackdrop(null);
        }
    }

    // «Отмена», Escape, the idle time, the screen off: GNOME's prompt goes
    // as GNOME drops it when its page fades back to the clock (its
    // verifier is cancelled with it), and the curtain comes down over the
    // pad (curtain.js sets lowerCurtain). (GNOME's own cancel would start
    // the verification again after a wrong PIN, its status still "in
    // progress", and leave the curtain up.)
    cancel() {
        const dialog = Main.screenShield?._dialog;
        this.detach();
        if (dialog) {
            dialog._adjustment?.remove_transition('value');
            dialog._activePage = dialog._clock;
            dialog._maybeDestroyAuthPrompt();
        }
        if (this._screen?.focused)
            dialog?.grab_key_focus();
        this.lowerCurtain?.();
    }

    // the pad takes the keys itself (GNOME's keyboard goes down); the
    // letters' entry takes them (GNOME's keyboard comes up for it)
    focus() {
        const screen = this._screen;
        if (!screen?.get_stage())
            return;
        if (this._input === 'abc')
            screen.focusEntry();
        else if (!screen.has_key_focus())
            Clutter.Actor.prototype.grab_key_focus.call(screen);
    }

    get input() {
        return this._input;
    }

    // «ABC» and «123»: the letters or the pad, what was typed cleared
    toggleInput() {
        tick('key');
        this.setInput(this._input === 'abc' ? 'pad' : 'abc');
    }

    setInput(mode) {
        if (mode !== 'abc' && mode !== 'pad')
            throw new Error(`setInput: unknown mode ${mode}`);
        this._input = mode;
        const entry = this._entry;
        if (entry && !this._busy && !this._frozen)
            entry.text = '';
        this._typed();   // («Неверный ПИН-код» / «Неверный пароль» goes)
        this._screen?.setAbc(mode === 'abc');
        if (this._open) {
            this.focus();
            this.sync();
        }
        console.log(`a13-phone: pin pad: input ${mode}`);
    }

    get _entry() {
        return this._prompt?._entry ?? null;
    }

    // a PIN is being checked (GNOME keeps the status "in progress" after a
    // wrong one; its entry takes keys again then)
    get _busy() {
        return this._prompt?.verificationStatus === AuthPrompt.AuthPromptStatus.VERIFICATION_IN_PROGRESS &&
            !this._entry?.reactive;
    }

    sync() {
        const screen = this._screen;
        const entry = this._entry;
        if (!screen || !entry)
            return;
        screen.setBusy(this._busy);
        screen.setChecking(this._busy || this._frozen);
        if (!this._frozen) {
            const text = entry.text ?? '';
            const plain = entry === this._prompt._textEntry;
            screen.setDots(text.length, plain ? text : null);
            screen.mirror(text, plain);
        }
        if (this._submitWanted && entry.reactive && !this._busy) {
            this._submitWanted = false;
            this.submit(false);
        }
    }

    type(digit, haptic = true) {
        if (haptic)
            tick('key');
        const entry = this._entry;
        if (!entry || this._busy || this._frozen)
            return;
        const text = entry.text ?? '';
        this._typed();
        if (text.length < MAX_DIGITS)
            entry.text = text + digit;
    }

    // the letters' entry typed into: GNOME's entry the same (not while
    // a password is being checked or the wrong one shakes)
    typeText(text) {
        const entry = this._entry;
        if (!entry || (entry.text ?? '') === text)
            return;
        // (while GNOME checks: not taken, GNOME's text back when it is done)
        if (this._busy || this._frozen) {
            if (!this._mirrorId) {
                this._mirrorId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    this._mirrorId = 0;
                    this.sync();
                    return GLib.SOURCE_REMOVE;
                });
            }
            return;
        }
        this._typed();
        entry.text = text.slice(0, MAX_DIGITS);
    }

    deleteOne() {
        const entry = this._entry;
        if (entry && !this._busy && !this._frozen) {
            this._typed();
            entry.text = (entry.text ?? '').slice(0, -1);
        }
    }

    deleteDown() {
        tick('key');
        this._clearDelete();
        this.deleteOne();
        this._deleteId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DELETE_ALL_MS, () => {
            this._deleteId = 0;
            const entry = this._entry;
            if (entry && !this._busy && !this._frozen && entry.text) {
                tick('long-press');
                entry.text = '';
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    deleteUp() {
        this._clearDelete();
    }

    _clearDelete() {
        if (this._deleteId)
            GLib.source_remove(this._deleteId);
        this._deleteId = 0;
    }

    // OK, Enter: GNOME's Enter in its entry (held until GNOME has asked)
    submit(haptic = true) {
        if (haptic)
            tick('key');
        const entry = this._entry;
        if (!entry || this._busy || this._frozen || !entry.text)
            return;
        if (!entry.reactive) {
            this._submitWanted = true;
            return;
        }
        entry.clutter_text.emit('activate');
    }

    _onQuestion(service, question, secret) {
        const asked = trimQuestion(question);
        const plain = secret && (!asked || PASSWORD_QUESTIONS.has(asked));
        this._screen?.setQuestion(plain ? null : asked);
        this.focus();
        this.sync();
    }

    // (a wrong PIN's words stay until a key is typed: GNOME's queue clears
    // them after a second or two)
    _onMessage(message, type) {
        let text = message;
        if (text && type === GdmUtil.MessageType.ERROR && GENERIC_FAILURES.has(text.trim()))
            text = this._wrong;
        if (!text && this._wrongShown)
            return;
        this._wrongShown = text === this._wrong;
        this._screen?.setMessage(text);
    }

    get _wrong() {
        return this._input === 'abc' ? T.wrongPassword : T.wrong;
    }

    _typed() {
        if (this._wrongShown) {
            this._wrongShown = false;
            this._screen?.fadeMessage();
        }
    }

    _onFailed(wasAsking, canRetry) {
        failedSincePin = true;
        const screen = this._screen;
        if (!screen || !wasAsking) {
            this._frozen = false;
            this.sync();
            return;
        }
        tick('long-press');
        if (!screen.messageShown) {
            screen.setMessage(this._wrong);
            this._wrongShown = true;
        }
        console.log(`a13-phone: pin pad: wrong${canRetry ? '' : ', no more tries (GNOME)'}`);
        screen.shake(() => {
            this._frozen = false;
            this.sync();
        });
    }

    _onComplete() {
        pinThisSession = true;
        failedSincePin = false;
        if (this._input !== this._remembered) {
            this._remembered = this._input;
            writeInput(this._input);
        }
        this._screen?.setBusy(true);
        console.log('a13-phone: pin pad: accepted');
    }

    setFace(state, text) {
        this._face = {state, text};
        this._screen?.setFace(state, text);
    }
}

// == For face unlock (faceUnlock.js) ==
//
// pinEvents: 'opened' when the pad is up with GNOME's prompt behind it
// (the curtain lifted by a password user), 'closed' when it goes (the
// curtain back down, «Отмена», the unlock). connect(name, cb) gives an id
// for disconnect(id).
//
// faceStatus(state, text): the slot above the dots. state: 'off' (hidden,
// the default), 'looking' (the camera is on), 'hint' (text: what to do,
// e.g. «Моргните»), 'ok', 'failed'; text shows under the icon in any
// state but 'off'. CSS: .a13-pin-face with the pseudo classes :looking
// :hint :ok :failed (stylesheet.css). It holds across pad openings until
// set again.
//
// faceUnlockAllowed(): true when the PIN was taken in this session (since
// the Shell started: after a reboot the PIN comes first) and no wrong PIN
// came after it.
//
// unlockByFace(): the unlock, GNOME's own path (ScreenShield.deactivate,
// as on logind's Unlock): the pad (or the curtain) slides away as for a
// PIN. Returns false, doing nothing, if not allowed or not locked.
export const pinEvents = new EventEmitter();

let pinThisSession = false;
let failedSincePin = false;

export function faceStatus(state, text = '') {
    if (!['off', 'looking', 'hint', 'ok', 'failed'].includes(state))
        throw new Error(`faceStatus: unknown state ${state}`);
    current?.setFace(state, state === 'off' ? '' : text);
}

export function faceUnlockAllowed() {
    return pinThisSession && !failedSincePin;
}

export function unlockByFace() {
    const shield = Main.screenShield;
    if (!faceUnlockAllowed() || !shield?.locked)
        return false;
    console.log('a13-phone: pin pad: unlock by face');
    shield.deactivate(false);
    return true;
}

// (for tests)
export function padState() {
    const pad = current;
    const screen = pad?._screen;
    return {
        shown: pad?.shown ?? false,
        open: pad?.isOpen ?? false,
        dots: screen?._count ?? 0,
        question: screen?._question.text ?? null,
        message: screen?.messageShown ? screen._message.text : null,
        busy: pad?._busy ?? false,
        focus: !!screen?.focused,
        input: pad?.input ?? null,
        entryFocus: !!screen?._entry.clutter_text.has_key_focus(),
        keyboard: !!Main.keyboard.visible,
        pinThisSession,
        failedSincePin,
    };
}
