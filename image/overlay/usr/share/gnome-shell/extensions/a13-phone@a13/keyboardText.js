// SPDX-License-Identifier: GPL-2.0-or-later
// The on-screen keyboard and the text it types into (keyboard.js makes
// both; GNOME's keyboard.js and input method underneath).
//
// FieldWatch: which text field the keys go to, and what follows from it.
// - Back to the letters when the text moves to another field or window, or
//   its purpose changes (GNOME kept the symbols page from one app to the
//   next). A field that loses the focus and gets it back within 300 ms in
//   the same window, with the same purpose and text, keeps its page. The
//   keyboard coming up again after a second down (hidden by hand, the
//   screen locked) starts on the letters too.
// - Capitals by themselves (GNOME's own looked only for "." and only when
//   the app asked; Chrome asks, and GNOME then put the letters back after
//   every key: the digits page jumped to the letters, and a password field
//   got a capital): at the start of a field, after . ! ? … and a space,
//   after a new line; every word for a name. Read from the text around the
//   cursor that the app gives. Never in a password, a web address, an
//   e-mail, a number or a phone number, a terminal. Shift then is on for
//   one letter; turned off by hand it stays off until the text changes.
// - The keyboard comes up when an app puts the text focus in a field
//   itself within a second of a touch in the same window (or a dialog of
//   it): a button that opens a new note or a search, Chrome's fields (it
//   never asks for the keyboard). A field the app focuses at its start, or
//   after a touch elsewhere, does not raise it. A tap on the caret's line
//   of the field that has the focus already (the keyboard hidden by hand,
//   or the app back from another) raises it too: Chrome then sends
//   nothing at all. Opening an app from a notification counts as a touch
//   in its window (Chatty's message field from a message's banner).
// - The keyboard goes down when another window takes the focus and has no
//   text field there (Clocks opened over Weather's keyboard kept it).
// - After a turn of the screen (apps.js's turn hook, also a flip by 180°)
//   the keyboard comes back for the same field if it was up.
// - No capitals in file names (the file chooser, Files: GTK gives no hint).
// - E-mail, web address and password fields start Latin (e-mail: «@»,
//   address: «/» on the bottom row, «.» with .ru .com on a long press);
//   the language key turns the same field's keys Russian (with the same
//   bottom row) and back, without touching the input sources.
//
// EditRow: a long press on the space bar (half a second) opens a row over
// the keys: «Выделить всё», «Копировать», «Вставить», ◀ ▶. They work as a
// hardware keyboard's Ctrl+A, Ctrl+C, Ctrl+V and arrows (Ctrl+Shift in a
// terminal), so every app understands them (GTK 3 and 4, Chrome, the
// terminal). ◀ ▶ repeat while held. «Копировать» says «Скопировано» and
// the row closes; «Вставить» closes it; a typed letter, the keyboard going
// down or another field close it too. The row lives in the keyboard's top
// strip, which it shares with the word suggestions (keyboardWords.js): the
// row covers the words while it is open; the strip has no height while
// neither is there.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as OSK from 'resource:///org/gnome/shell/ui/keyboard.js';
import {getInputSourceManager} from 'resource:///org/gnome/shell/ui/status/keyboard.js';
import {getKeyboardManager} from 'resource:///org/gnome/shell/misc/keyboardManager.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import {debug} from './keyboard.js';
import {addTurnHook, removeTurnHook} from './apps.js';
import {_} from './i18n.js';

const P = Clutter.InputContentPurpose;
const H = Clutter.InputContentHintFlags;

// a field that loses the focus and gets it back within this, in the same
// window with the same purpose and text, is the same field (ms)
const KEEP = 300;
// an app's own focus in a field this soon after a touch in its window
// raises the keyboard (ms)
const SHOW_AFTER_TOUCH = 1000;
// a key counts as typing until this long after it was let go (ms)
const KEY_AFTER = 300;
// Enter typed and no new text from the app within this: a new line (ms;
// GTK sends no text after a key that is not text)
const ENTER_WAIT = 150;
// the keyboard up again after being down this long: the letters (ms)
const SHOWN_AGAIN = 1000;
// the text of a field that got the focus back, waited for this long (ms)
const TEXT_WAIT = 200;
// a tap: a touch that moved less than this (logical px)
const TAP_MOVE = 12;
// a touch on a notification, then another window within this: a touch
// in that window (ms)
const FROM_NOTE = 1500;
// another window with no text field this long after it took the focus:
// the keyboard goes down (ms)
const NO_FIELD_WAIT = 600;
// the keyboard was up this soon before a turn: up again after it (ms)
const TURN_UP = 500;
// windows whose text fields are file names
const FILE_NAMES = ['org.gnome.nautilus', 'xdg-desktop-portal-gnome', 'xdg-desktop-portal-gtk'];

// the focused text is in a window whose fields are file names (Files, the
// file chooser): no capitals, no word strip (keyboardWords.js)
export function fileNameWindow() {
    if (global.stage.key_focus instanceof Clutter.Text)
        return false;
    const window = global.display.focus_window;
    return !!window && FILE_NAMES.includes(window.get_wm_class()?.toLowerCase());
}
// a tap on the focused field: the caret looked for this long after (ms)
const RETAP_WAIT = 250;
// ... and the tap this near the caret's line, at least (logical px)
const RETAP_LINE = 24;
// capitals there: the purposes of plain text
const CAPS = [P.NORMAL, P.ALPHA, P.NAME];
const NO_CAPS_HINTS = H.LOWERCASE | H.UPPERCASE | H.HIDDEN_TEXT | H.SENSITIVE_DATA;

function now() {
    return GLib.get_monotonic_time() / 1000;
}

// fields that start Latin: e-mail, web address, password
function latinFirst(purpose) {
    return purpose === P.URL || purpose === P.EMAIL || purpose === P.PASSWORD;
}

function keyboard() {
    return Main.keyboard?._keyboard ?? null;
}

// the name of the page GNOME shows ('default', 'shift', 'opt'...)
function pageName(kb) {
    const layers = kb?._layers ?? {};
    return Object.keys(layers).find(name => layers[name] === kb._currentPage) ?? null;
}

// a capital belongs at the cursor: the text's start, a new line, a
// sentence's end and a space (title: every word's start)
export function capitalHere(text, cursor, title = false) {
    const before = [...text].slice(0, Math.max(0, cursor)).join('');
    if (/^\s*$/.test(before) || /\n[ \t ]*$/.test(before))
        return true;
    if (!/[ \t ]$/.test(before))
        return false;
    return title || /[.!?…][)"'»”’\]]*[ \t ]+$/.test(before);
}

function windowOf(actor) {
    for (let a = actor; a; a = a.get_parent()) {
        if (a instanceof Meta.WindowActor)
            return a.meta_window;
    }
    return null;
}

// a notification: a banner, the list under the clock, the lock screen's
function onNotification(actor) {
    const places = [Main.messageTray, Main.panel.statusArea.dateMenu?.menu?.actor,
        Main.screenShield?._dialog].filter(Boolean);
    for (let a = actor; a; a = a.get_parent()) {
        if (places.includes(a))
            return true;
    }
    return false;
}

export class FieldWatch {
    // has(name): a layout of ours by that name; onNewField(): another field
    constructor(has, onNewField) {
        this._has = has;
        this._onNewField = onNewField;
        this._latin = true;           // an e-mail or address field: Latin keys
        this._autoShifted = false;    // shift is on by us, not by hand
        this._settingLevel = false;
        this._held = new Set();       // keys held
        this._keyUpAt = 0;
        this._touch = null;           // {window, time}: the last touch on a window
        this._left = null;            // the field the focus left
        this._entered = 0;            // when the focus came to a field
        this._lastRebuild = null;     // {state, time}: before the last change of keys
        this._settleId = 0;
        this._waitText = false;       // _settle waits for the field's text
        this._lastText = null;        // the field's last text
        this._capsId = 0;
        this._enterId = 0;
        this._retapId = 0;
        this._noFieldId = 0;
        this._noteTouch = 0;          // when a notification was touched
        this._fieldSerial = 0;        // counts new fields
        this._turn = null;            // the field before a turn
        this._window = global.display.focus_window;

        this._injections = new InjectionManager();
        const self = this;
        const proto = OSK.Keyboard.prototype;
        // GNOME's capitals (its AUTO_CAPITALIZATION and TITLECASE hints)
        // are ours; its "a key was typed: shift off" stays, and a moved
        // cursor (not a key) is left to ours, which reads the new text
        this._injections.overrideMethod(proto, '_updateLevelFromHints',
            original => function (userInput) {
                const hint = this._contentHint ?? 0;
                this._contentHint = hint & ~(H.AUTO_CAPITALIZATION | H.TITLECASE);
                try {
                    if (userInput && !self._typing() && self._autoShifted &&
                        this._currentPage === this._layers?.shift && !this._latched) {
                        self._capsSoon();
                        return;
                    }
                    original.call(this, userInput);
                } finally {
                    this._contentHint = hint;
                }
            });
        // new keys (another purpose, language, input sources): GNOME goes
        // back to the letters; a page the same field had a moment ago comes
        // back (a purpose that flips and returns)
        this._injections.overrideMethod(proto, '_updateKeys',
            original => function () {
                const before = self._state(this);
                original.call(this);
                self._afterRebuild(this, before);
            });

        // the text focus: GNOME's input method keeps the field in
        // _currentFocus, set when the field gets the focus and cleared when
        // it loses it
        const im = Main.inputMethod;
        this._focus = im._currentFocus;
        Object.defineProperty(im, '_currentFocus', {
            configurable: true,
            get: () => this._focus,
            set: focus => {
                const was = this._focus;
                this._focus = focus;
                if (focus !== was)
                    this._onFocus(focus);
            },
        });
        im.connectObject('surrounding-text-set', () => {
            this._stopEnter();
            const text = this._text();
            if (text !== null && this._focus)
                this._lastText = text;
            if (this._waitText && text !== null) {
                GLib.source_remove(this._settleId);
                this._settleId = 0;
                this._waitText = false;
                this._settle(true);
            }
            this._capsSoon();
        }, this);
        global.display.connectObject('notify::focus-window', () => this._onWindow(), this);
        this._hiddenAt = 0;
        Main.keyboard.connectObject('visibility-changed', () => {
            if (!Main.keyboard.visible) {
                this._hiddenAt = now();
                return;
            }
            // (up again after a while, even in the same field: the letters)
            if (this._hiddenAt && now() - this._hiddenAt > SHOWN_AGAIN)
                this.newField();
            this._hiddenAt = 0;
            this._capsSoon();
        }, this);
        this._eventId = global.stage.connect('captured-event', (_actor, event) => this._onEvent(event));
        this._turnIds = [
            addTurnHook('before', () => this._beforeTurn()),
            addTurnHook('after', () => this._afterTurn()),
        ];
        // a capitals handler of GNOME's waiting for the next text
        const kb = keyboard();
        if (kb?._surroundingTextId) {
            im.disconnect(kb._surroundingTextId);
            kb._surroundingTextId = 0;
        }
    }

    destroy() {
        this._stopEnter();
        this._turnIds.forEach(removeTurnHook);
        for (const id of [this._settleId, this._capsId, this._retapId, this._noFieldId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._settleId = this._capsId = this._retapId = this._noFieldId = 0;
        global.stage.disconnect(this._eventId);
        global.display.disconnectObject(this);
        Main.keyboard.disconnectObject(this);
        const im = Main.inputMethod;
        im.disconnectObject(this);
        delete im._currentFocus;
        im._currentFocus = this._focus;
        this._injections.clear();
        this._injections = null;
        this._touch = this._left = this._lastRebuild = null;
        this._held.clear();
    }

    // keys (keyboard.js): typing, not a moved cursor. (A key can go with
    // its layout while held: the language key in an e-mail field.)
    keyPressed(key) {
        this._held.add(key);
    }

    // a key destroyed (new keys under the finger): no longer held
    keyGone(key) {
        this._held.delete(key);
    }

    keyReleased(key) {
        this._held.delete(key);
        this._keyUpAt = now();
        if (key._keyval === Clutter.KEY_Return)
            this._afterEnter();
    }

    // Enter: a new line (a capital) unless the app's text says otherwise
    _afterEnter() {
        this._stopEnter();
        this._enterId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ENTER_WAIT, () => {
            this._enterId = 0;
            const kb = keyboard();
            if (kb?._layers?.shift && !kb._latched && kb._currentPage === kb._layers.default &&
                this._capsHere(kb)) {
                this._setLevel(kb, 'shift');
                this._autoShifted = true;
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _stopEnter() {
        if (this._enterId)
            GLib.source_remove(this._enterId);
        this._enterId = 0;
    }

    _typing() {
        return this._held.size > 0 || now() - this._keyUpAt < KEY_AFTER;
    }

    // a page set by GNOME or by hand (keyboard.js's _setActiveLevel); back
    // from the symbols to the letters at a sentence's start: a capital
    levelSet(level) {
        const from = this._level;
        this._level = level;
        if (this._settingLevel)
            return;
        this._autoShifted = false;
        if (level === 'default' && from && from !== 'default' && from !== 'shift')
            this._capsSoon();
    }

    _setLevel(kb, level) {
        this._settingLevel = true;
        try {
            kb._setActiveLevel(level);
        } finally {
            this._settingLevel = false;
        }
    }

    // the field's owner: a Shell entry (the overview's search), else the
    // focused window
    _owner() {
        const focus = global.stage.key_focus;
        return focus instanceof Clutter.Text ? focus : global.display.focus_window;
    }

    _text() {
        const [text] = Main.inputMethod.getSurroundingText();
        return text ?? null;
    }

    _onFocus(focus) {
        if (this._waitText) {
            GLib.source_remove(this._settleId);
            this._settleId = 0;
            this._waitText = false;
        }
        if (!focus) {
            // (an app may clear the text just before it lets the focus go)
            this._left = {
                owner: this._owner(),
                purpose: Main.inputMethod.content_purpose,
                text: this._text() ?? this._lastText,
                time: now(),
            };
            this._lastText = null;
            return;
        }
        this._entered = now();
        // (the field's purpose and text come right after the focus)
        if (!this._settleId) {
            this._settleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._settleId = 0;
                this._settle();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    // (again: the text came, or TEXT_WAIT ms went by)
    _settle(again = false) {
        if (!Main.inputMethod.currentFocus)
            return;
        const owner = this._owner();
        const left = this._left;
        const text = this._text();
        const like = !!left && left.owner === owner && this._entered - left.time < KEEP &&
            left.purpose === Main.inputMethod.content_purpose && left.text !== null;
        // (the field's text comes a little after the focus: wait for it to
        // tell the same field from another)
        if (like && text === null && !again) {
            this._waitText = true;
            this._settleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TEXT_WAIT, () => {
                this._settleId = 0;
                this._waitText = false;
                this._settle(true);
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        const same = like && left.text === text;
        debug(`keyboard field: ${same ? 'the same field back' : 'a new field'}, purpose ${Main.inputMethod.content_purpose}, hints ${Main.inputMethod.content_hints}`);
        if (!same)
            this.newField();
        this._maybeShow(owner);
        this._capsSoon();
    }

    _onWindow() {
        const window = global.display.focus_window;
        if (!window || window === this._window)
            return;
        this._window = window;
        this.newField();
        // (opened from a notification: as if touched there)
        if (now() - this._noteTouch < FROM_NOTE)
            this._touch = {window, time: now(), x: -1, y: -1};
        this._noFieldSoon(window);
    }

    // another window took the focus with the keyboard up: down unless a
    // text field there has the focus (or gets it in a moment)
    _noFieldSoon(window) {
        if (this._noFieldId)
            GLib.source_remove(this._noFieldId);
        this._noFieldId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, NO_FIELD_WAIT, () => {
            this._noFieldId = 0;
            const kb = keyboard();
            if (!kb || global.display.focus_window !== window || Main.inputMethod.currentFocus ||
                global.stage.key_focus instanceof Clutter.Text || Main.overview.visible)
                return GLib.SOURCE_REMOVE;
            if (kb._keyboardVisible || kb._keyboardRequested) {
                debug(`keyboard field: ${window.get_wm_class()} has no text field, the keyboard goes down`);
                kb.close(true);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // a turn of the screen: the keyboard back for the same field
    _beforeTurn() {
        const kb = keyboard();
        const up = !!kb && (kb._keyboardVisible || kb._keyboardRequested ||
            (this._hiddenAt && now() - this._hiddenAt < TURN_UP));
        this._turn = up && Main.inputMethod.currentFocus ? {
            serial: this._fieldSerial,
            window: global.display.focus_window,
            purpose: Main.inputMethod.content_purpose,
        } : null;
    }

    _afterTurn() {
        const turn = this._turn;
        this._turn = null;
        const kb = keyboard();
        if (!turn || !kb || kb._keyboardVisible || kb._keyboardRequested)
            return;
        if (!Main.inputMethod.currentFocus || turn.serial !== this._fieldSerial ||
            turn.window !== global.display.focus_window || turn.purpose !== Main.inputMethod.content_purpose)
            return;
        if (Main.sessionMode.isLocked || Main.overview.visible)
            return;
        const monitor = turn.window?.get_monitor() ?? -1;
        Main.layoutManager.keyboardIndex = monitor >= 0 ? monitor : Main.layoutManager.primaryIndex;
        debug('keyboard field: up again after the turn, the same field');
        kb.open(true);
    }

    // another field: the letters, no caps lock, no emoji, e-mail Latin
    newField() {
        this._fieldSerial++;
        const wasLatin = this._latin;
        this._latin = true;
        this._autoShifted = false;
        this._onNewField?.();
        const kb = keyboard();
        if (!kb?._layers)
            return;
        if (!wasLatin && latinFirst(kb._keyboardController?.purpose)) {
            kb._updateKeys();
            return;
        }
        if (kb._emojiActive)
            kb._setEmojiActive(false);
        if (kb._latched)
            kb._setLatched(false);
        if (kb._currentPage !== kb._layers.default)
            this._setLevel(kb, 'default');
    }

    _onEvent(event) {
        const type = event.type();
        if (type !== Clutter.EventType.TOUCH_BEGIN && type !== Clutter.EventType.TOUCH_END &&
            type !== Clutter.EventType.BUTTON_PRESS)
            return Clutter.EVENT_PROPAGATE;
        if (type === Clutter.EventType.TOUCH_END) {
            // a long press on a field: the app focuses it on lifting
            if (this._touch) {
                this._touch.time = now();
                this._retapSoon(event);
            }
            return Clutter.EVENT_PROPAGATE;
        }
        const actor = global.stage.get_event_actor(event);
        const window = windowOf(actor);
        const [x, y] = event.get_coords();
        this._touch = window ? {window, time: now(), x, y} : null;
        if (!window && onNotification(actor))
            this._noteTouch = now();
        return Clutter.EVENT_PROPAGATE;
    }

    // a tap on the field that has the text focus already, the keyboard
    // down (hidden by hand, or back from another app): the app gives no
    // new focus and Chrome asks for nothing, so a tap on the caret's line
    // in that window raises the keyboard once the app has placed the caret
    // (GTK asks by itself; then it is up already)
    _retapSoon(event) {
        const touch = this._touch;
        const [x, y] = event.get_coords();
        if (Main.keyboard.visible || !Main.inputMethod.currentFocus ||
            Math.hypot(x - touch.x, y - touch.y) > TAP_MOVE)
            return;
        if (this._retapId)
            GLib.source_remove(this._retapId);
        const focus = this._focus;
        this._retapId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RETAP_WAIT, () => {
            this._retapId = 0;
            const rect = Main.inputMethod._cursorRect;
            if (this._focus !== focus || !rect || this._touch !== touch)
                return GLib.SOURCE_REMOVE;
            const line = rect.y + rect.height / 2;
            if (Math.abs(y - line) <= Math.max(rect.height, RETAP_LINE))
                this._maybeShow(this._owner(), 're-tap');
            return GLib.SOURCE_REMOVE;
        });
    }

    // the app put the focus in a field itself, just after a touch in its
    // window: the keyboard comes up (an app that asked for it has it already)
    _maybeShow(owner, why = 'own focus') {
        const kb = keyboard();
        const touch = this._touch;
        if (!kb || kb._keyboardRequested || kb._keyboardVisible || !touch ||
            !(owner instanceof Meta.Window) || now() - touch.time > SHOW_AFTER_TOUCH)
            return;
        if (touch.window !== owner && owner.get_transient_for() !== touch.window)
            return;
        if (Main.sessionMode.isLocked || Main.sessionMode.isGreeter || Main.overview.visible)
            return;
        const monitor = owner.get_monitor();
        Main.layoutManager.keyboardIndex = monitor >= 0 ? monitor : Main.layoutManager.primaryIndex;
        debug(`keyboard field: shown for ${owner.get_wm_class()}'s ${why} ${Math.round(now() - touch.time)} ms after a touch`);
        kb.open(true);
    }

    // the keys GNOME is about to make: an e-mail or address field in the
    // other language gets that language's letters over its bottom row
    layoutFor(group, purpose) {
        if (!latinFirst(purpose))
            return [group, purpose];
        if (this._latin)
            return [purpose === P.PASSWORD && this._has('us') ? 'us' : group, purpose];
        const other = this._otherLanguage();
        if (!other)
            return [group, purpose];
        if (purpose === P.PASSWORD)
            return [other, purpose];
        const kind = purpose === P.URL ? 'url' : 'email';
        return [this._has(`${kind}-${other}`) ? `${kind}-${other}` : other, P.NORMAL];
    }

    // the first input source that is not Latin and has keys of ours
    _otherLanguage() {
        const sources = Object.values(getInputSourceManager().inputSources)
            .sort((a, b) => a.index - b.index);
        for (const source of sources) {
            const base = (source.xkbId ?? '').replace(/[+(].*/, '');
            if (base && base !== 'us' && this._has(base))
                return base;
        }
        return null;
    }

    // the language key in an e-mail or address field: Latin <-> the other
    // language, this field only; false elsewhere
    toggleLatin(kb) {
        if (!latinFirst(kb._keyboardController?.purpose) || !this._otherLanguage())
            return false;
        this._latin = !this._latin;
        // (after the key's own release: GNOME touches the key after this,
        // and new keys would have destroyed it)
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            if (keyboard() === kb && kb._layers)
                kb._updateKeys();
            return GLib.SOURCE_REMOVE;
        });
        return true;
    }

    _state(kb) {
        return {
            owner: this._owner(),
            purpose: kb._keyboardController?.purpose,
            group: kb._keyboardController?.getCurrentGroup?.(),
            latin: this._latin,
            level: pageName(kb),
        };
    }

    _afterRebuild(kb, before) {
        const after = this._state(kb);
        const time = now();
        const like = s => s && s.owner === after.owner && s.purpose === after.purpose &&
            s.group === after.group && s.latin === after.latin;
        const earlier = this._lastRebuild && time - this._lastRebuild.time < KEEP
            ? this._lastRebuild.state : null;
        const back = [before, earlier].find(s => like(s) && s.level && s.level !== 'default' &&
            s.level !== 'shift' && kb._layers?.[s.level]);
        if (back) {
            debug(`keyboard field: the ${back.level} page kept through new keys`);
            this._setLevel(kb, back.level);
        }
        if (before && !like(before))
            this._lastRebuild = {state: before, time};
        this._capsSoon();
    }

    // capitals here: plain text, and the app did not ask otherwise
    _capsHere(kb) {
        const purpose = kb._keyboardController?.purpose ?? Main.inputMethod.content_purpose;
        const owner = this._owner();
        if (owner instanceof Meta.Window && FILE_NAMES.includes(owner.get_wm_class()?.toLowerCase()))
            return false;
        return CAPS.includes(purpose) && !(Main.inputMethod.content_hints & NO_CAPS_HINTS);
    }

    _capsSoon() {
        if (this._capsId)
            return;
        // (after the app's text and cursor, which come together)
        this._capsId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._capsId = 0;
            this._caps();
            return GLib.SOURCE_REMOVE;
        });
    }

    _caps() {
        const kb = keyboard();
        if (!kb?._layers?.shift || kb._latched || kb._emojiActive)
            return;
        const page = kb._currentPage;
        const shift = page === kb._layers.shift;
        if (page !== kb._layers.default && !(shift && this._autoShifted))
            return;
        let want = false;
        if (this._capsHere(kb)) {
            let [text, cursor, anchor] = Main.inputMethod.getSurroundingText();
            // (Chrome drops its text on a tap in the field: an empty field
            // stays empty)
            if (text === null && this._lastText === '')
                [text, cursor, anchor] = ['', 0, 0];
            // (a selection: typing replaces it; leave shift as it is. The
            // Shell's own fields give no anchor: their selection is asked)
            const focus = global.stage.key_focus;
            if (text === null || text === undefined || (anchor ?? cursor) !== cursor ||
                (focus instanceof Clutter.Text && focus.get_selection()))
                return;
            const title = kb._keyboardController?.purpose === P.NAME ||
                !!(Main.inputMethod.content_hints & H.TITLECASE);
            want = capitalHere(text, cursor, title);
        }
        if (want && !shift) {
            this._setLevel(kb, 'shift');
            this._autoShifted = true;
        } else if (!want && shift) {
            this._setLevel(kb, 'default');
            this._autoShifted = false;
        }
    }
}

// The edit row (see the top). Keys as a hardware keyboard's: evdev codes
// through a virtual keyboard, so the app reads them with its own layout
// (Ctrl and the key in the place of A, C, V: the shortcuts in the Russian
// layout too).
const KEY = {CTRL: 29, SHIFT: 42, A: 30, C: 46, V: 47, LEFT: 105, RIGHT: 106};
// a space held this long opens the row (ms; GNOME's long press is 250,
// too short for a slow thumb resting on the space bar)
const SPACE_HOLD = 500;
const REPEAT_DELAY = 400;
const REPEAT_EVERY = 80;
const COPIED_FOR = 700;
// a terminal's shortcut sent with a Latin layout: the layout back after (ms)
const LATIN_FOR = 250;
// the tablet turned and joined: split the keys
const SPLIT_ICON = Gio.FileIcon.new(Gio.File.new_for_uri(import.meta.url).get_parent()
    .get_child('icons').get_child('a13-keyboard-split-symbolic.svg'));

export class EditRow {
    constructor() {
        const seat = global.stage.context.get_backend().get_default_seat();
        this._device = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        this._keyboard = null;
        this._spaceId = 0;
        this._repeatId = 0;
        this._closeId = 0;
        this._open = false;
        this._words = null;         // the words' row (keyboardWords.js)
        this._wordsOn = false;
        this._voice = null;         // the microphone key (keyboardVoice.js)
        this._voiceOn = false;
        this._halves = null;        // the tablet turned: 'split' or 'joined' (keyboard.js)
        this._floating = false;     // the strip in the halves' gap

        // the strip over the keys: the edit row, or the word suggestions
        this._strip = new St.BoxLayout({
            style_class: 'a13-keyboard-strip',
            x_expand: true,
            visible: false,
        });
        this._row = new St.BoxLayout({style_class: 'a13-edit-row', x_expand: true, visible: false});
        this._strip.add_child(this._row);
        this._copy = this._button({label: _('Copy')}, () => this._copied());
        this._row.add_child(this._button({label: _('Select All')},
            () => this._shortcut(KEY.A)));
        this._row.add_child(this._copy);
        this._row.add_child(this._button({label: _('Paste')}, () => {
            this._shortcut(KEY.V);
            this.close();
        }));
        // (the arrows keep their width: a longer «Скопировано» takes from
        // the room the text buttons share)
        this._arrows = [
            this._button({icon: 'go-previous-symbolic', repeat: true, arrow: true},
                () => this._send([KEY.LEFT])),
            this._button({icon: 'go-next-symbolic', repeat: true, arrow: true},
                () => this._send([KEY.RIGHT])),
        ];
        this._arrows.forEach(arrow => this._row.add_child(arrow));
        // (in the halves' gap: the two arrows side by side under the rest)
        this._arrowBox = new St.BoxLayout({x_expand: true, style: 'spacing: 6px;'});

        // the tablet turned and joined: a square key at the strip's start
        // splits the keys again (split, the key that joins them is one of
        // the keys, in the halves' gap: keyboard.js); keyboard.js keeps
        // the choice (setHalves)
        this._halvesKey = this._button({gicon: SPLIT_ICON}, () => this._onHalves?.());
        this._halvesKey.x_expand = false;
        this._halvesKey.accessible_name = _('Split');
        this._halvesKey.add_style_class_name('a13-halves-key');
        this._halvesKey.visible = false;
        this._strip.insert_child_at_index(this._halvesKey, 0);

        Main.keyboard.connectObject('visibility-changed', () => {
            if (!Main.keyboard.visible)
                this.close();
        }, this);
    }

    destroy() {
        Main.keyboard.disconnectObject(this);
        this._stopRepeat();
        for (const id of [this._spaceId, this._closeId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._spaceId = this._closeId = 0;
        const kb = this._keyboard;
        this._detach();
        if (!this._arrowBox.get_parent())
            this._arrowBox.destroy();
        this._strip.destroy();
        this._strip = null;
        kb?._relayout();
        this._device.run_dispose();
        this._device = null;
    }

    // GNOME's keyboard (made anew when the touchscreen comes and goes):
    // the strip at its top
    attach(kb) {
        if (this._keyboard === kb)
            return;
        this._detach();
        this._keyboard = kb;
        kb.insert_child_at_index(this._strip, 0);
        kb.connectObject('destroy', () => this._detach(), this);
    }

    _detach() {
        const kb = this._keyboard;
        if (!kb)
            return;
        kb.disconnectObject(this);
        this._strip.get_parent()?.remove_child(this._strip);
        this._floating = false;
        this._keyboard = null;
        this._open = false;
        this._syncStrip();
    }

    get isOpen() {
        return this._open && !!this._strip;
    }

    // the words' row (keyboardWords.js), under the edit row in the strip
    addWordRow(row) {
        this._words = row;
        this._strip.add_child(row);
        this._syncStrip();
    }

    // the words shown (plain text, the engine there) or not; the keyboard
    // relayouts when the strip's height changes
    setWords(on, relayout = true) {
        if (this._wordsOn === on)
            return;
        this._wordsOn = on;
        const height = this.height();
        this._syncStrip();
        if (relayout && height !== this.height())
            this._keyboard?._relayout();
    }

    get wordsOn() {
        return this._wordsOn && !!this._strip;
    }

    // the microphone key (keyboardVoice.js), at the strip's right end
    addVoiceKey(key) {
        this._voice = key;
        this._strip.add_child(key);
        this._syncStrip();
    }

    // the key shown (a field for voice typing) or not; as setWords
    setVoice(on, relayout = true) {
        if (this._voiceOn === on)
            return;
        this._voiceOn = on;
        const height = this.height();
        this._syncStrip();
        if (relayout && height !== this.height())
            this._keyboard?._relayout();
    }

    // the strip is there while typing (words or the key), not only for
    // the edit row (and on the tablet turned and joined, for the key that
    // splits the keys)
    get barOn() {
        return (this._wordsOn || this._voiceOn || this._halves === 'joined') && !!this._strip;
    }

    // the tablet turned: 'split' (the halves' gap holds the strip),
    // 'joined' (the key at the strip's start splits them), null (upright,
    // the phone); onToggle when the key is tapped
    setHalves(state, onToggle) {
        this._onHalves = onToggle;
        if (this._halves === state)
            return;
        this._halves = state;
        this._syncStrip();
    }

    // the strip in the halves' gap (width > 0), a column there from the
    // gap's top down to `bottom` above the keys' foot (the bottom row: the
    // key that joins the halves); or back at the keyboard's top (0)
    float(width, bottom = 0) {
        const kb = this._keyboard;
        const into = width > 0 ? kb?._aspectContainer : kb;
        if (!into || !this._strip)
            return;
        const vertical = Clutter.Orientation.VERTICAL, horizontal = Clutter.Orientation.HORIZONTAL;
        if (this._strip.get_parent() !== into) {
            this._strip.get_parent()?.remove_child(this._strip);
            if (width > 0)
                into.add_child(this._strip);
            else
                into.insert_child_at_index(this._strip, 0);
        }
        this._floating = width > 0;
        if (this._floating)
            this._strip.add_style_class_name('a13-strip-gap');
        else
            this._strip.remove_style_class_name('a13-strip-gap');
        this._strip.orientation = this._floating ? vertical : horizontal;
        this._row.orientation = this._floating ? vertical : horizontal;
        this._strip.x_expand = !this._floating;
        this._strip.x_align = this._floating ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.FILL;
        this._strip.y_align = this._floating ? Clutter.ActorAlign.START : Clutter.ActorAlign.FILL;
        this._strip.width = this._floating ? Math.round(width) : -1;
        // (in its style: St sets an actor's margins from its style at
        // every restyle)
        this._strip.set_style(this._floating ? `margin-bottom: ${Math.round(bottom)}px;` : null);
        const arrowsIn = this._floating ? this._arrowBox : this._row;
        if (this._arrows[0].get_parent() !== arrowsIn) {
            for (const arrow of this._arrows) {
                arrow.get_parent()?.remove_child(arrow);
                arrow.x_expand = this._floating;
                arrowsIn.add_child(arrow);
            }
            if (this._floating)
                this._row.add_child(this._arrowBox);
            else
                this._row.remove_child(this._arrowBox);
        }
        this._syncStrip();
    }

    _syncStrip() {
        if (!this._strip)
            return;
        this._row.visible = this._open;
        if (this._words)
            this._words.visible = !this._open && this._wordsOn;
        if (this._voice) {
            this._voice.visible = !this._open && this._voiceOn;
            // (alone in the strip, it keeps to the right end)
            this._voice.x_expand = !this._words?.visible;
        }
        const joined = this._halves === 'joined';
        if (this._halvesKey)
            this._halvesKey.visible = joined;
        this._strip.visible = this._open || this._wordsOn || this._voiceOn || joined;
    }

    // the strip's height, part of the keyboard's (keyboard.js); in the
    // halves' gap it takes none
    height() {
        if (!this._strip?.visible || this._floating)
            return 0;
        const [, natural] = this._strip.get_preferred_height(-1);
        return natural;
    }

    // the space key: held SPACE_HOLD ms, it opens the row and types no space
    watchSpace(key) {
        key.connect('long-press', () => {
            this._cancelSpace();
            this._spaceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SPACE_HOLD - 250, () => {
                this._spaceId = 0;
                if (!key._pressed)
                    return GLib.SOURCE_REMOVE;
                key._pressed = false;
                key.keyButton.remove_style_pseudo_class('active');
                this.toggle();
                return GLib.SOURCE_REMOVE;
            });
        });
        key.connect('released', () => this._cancelSpace());
        key.connect('destroy', () => this._cancelSpace());
    }

    _cancelSpace() {
        if (this._spaceId)
            GLib.source_remove(this._spaceId);
        this._spaceId = 0;
    }

    // a key of the keyboard pressed: typing (not the space bar, not
    // delete) closes the row
    keyPressed(isSpace, isDelete) {
        if (this.isOpen && !isSpace && !isDelete)
            this.close();
    }

    toggle() {
        if (this.isOpen)
            this.close();
        else
            this.open();
    }

    open() {
        const kb = this._keyboard;
        if (!kb || this.isOpen || Main.sessionMode.isLocked || Main.sessionMode.isGreeter)
            return;
        this._copy.label = _('Copy');
        const height = this.height();
        this._open = true;
        this._syncStrip();
        if (height !== this.height())
            kb._relayout();
        debug('keyboard: the edit row open');
    }

    close() {
        this._stopRepeat();
        if (this._closeId)
            GLib.source_remove(this._closeId);
        this._closeId = 0;
        if (!this.isOpen)
            return;
        const height = this.height();
        this._open = false;
        this._syncStrip();
        if (height !== this.height())
            this._keyboard?._relayout();
        debug('keyboard: the edit row closed');
    }

    _copied() {
        this._shortcut(KEY.C);
        this._copy.label = _('Copied');
        if (this._closeId)
            GLib.source_remove(this._closeId);
        this._closeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, COPIED_FOR, () => {
            this._closeId = 0;
            this.close();
            return GLib.SOURCE_REMOVE;
        });
    }

    _terminal() {
        return keyboard()?._keyboardController?.purpose === P.TERMINAL;
    }

    _send(codes) {
        const time = GLib.get_monotonic_time();
        for (const code of codes)
            this._device.notify_key(time, code, Clutter.KeyState.PRESSED);
        for (const code of [...codes].reverse())
            this._device.notify_key(time, code, Clutter.KeyState.RELEASED);
    }

    // Ctrl+key (Ctrl+Shift+key in a terminal, where Ctrl+C stops a program)
    _shortcut(code) {
        const text = global.stage.key_focus;
        if (text instanceof Clutter.Text) {
            this._shellText(text, code);
            return;
        }
        if (this._terminal())
            this._latin([KEY.CTRL, KEY.SHIFT, code]).catch(logError);
        else
            this._send([KEY.CTRL, code]);
    }

    // the Shell's own fields (the overview's search): St.Entry reads
    // Ctrl+A, C, V by the letter, not the key, so a Russian layout misses
    // them; done here instead
    _shellText(text, code) {
        const clipboard = St.Clipboard.get_default();
        if (code === KEY.A) {
            text.set_selection(0, -1);
        } else if (code === KEY.C) {
            const selection = text.get_selection();
            if (selection)
                clipboard.set_text(St.ClipboardType.CLIPBOARD, selection);
        } else if (code === KEY.V && text.editable) {
            clipboard.get_text(St.ClipboardType.CLIPBOARD, (_clipboard, pasted) => {
                if (!pasted || global.stage.key_focus !== text)
                    return;
                text.delete_selection();
                text.insert_text(pasted, text.get_cursor_position());
            });
        }
    }

    // keys sent with a Latin layout of the user's for the moment: GTK 4
    // finds Ctrl+Shift+C in a Russian layout as Ctrl+Shift+С (Cyrillic)
    // and misses the terminal's shortcut, which goes to the program as
    // Ctrl+C. (The layout only: the input source and the keys stay.)
    async _latin(codes) {
        const manager = getKeyboardManager();
        const current = manager.currentLayout;
        const latin = current?.group?.find(info => info && /^(us|gb)$/.test(info.layout));
        const description = global.backend.get_keymap_description();
        if (!latin || latin === current || !description) {
            this._send(codes);
            return;
        }
        await global.backend.set_keymap_async(description, latin.groupIndex, null);
        this._send(codes);
        // (the keys reach the app a moment later; the layout goes back
        // after them: the keyboard's letters are text, not keys, meanwhile)
        await new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, LATIN_FOR, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        }));
        if (manager.currentLayout === current)
            await global.backend.set_keymap_async(description, current.groupIndex, null);
    }

    _stopRepeat() {
        if (this._repeatId)
            GLib.source_remove(this._repeatId);
        this._repeatId = 0;
        if (this._repeatFilter)
            Clutter.Event.remove_filter(this._repeatFilter);
        this._repeatFilter = 0;
    }

    // an arrow's repeat ends with its finger, also when the arrow never
    // gets the touch's end (as the keys' holds, keyboard.js): the end or
    // cancel of that touch anywhere, or a second touch
    _watchRepeat(slot) {
        if (this._repeatFilter)
            Clutter.Event.remove_filter(this._repeatFilter);
        this._repeatFilter = Clutter.Event.add_filter(global.stage, event => {
            const T = Clutter.EventType;
            const type = event.type();
            const s = event.get_event_sequence?.()?.get_slot() ?? 'p';
            if ((type === T.TOUCH_BEGIN && s !== slot) ||
                ((type === T.TOUCH_END || type === T.TOUCH_CANCEL || type === T.BUTTON_RELEASE) && s === slot)) {
                // (after Clutter has delivered it: the arrow's own end
                // still finds the repeat to stop)
                GLib.idle_add(GLib.PRIORITY_HIGH, () => {
                    if (this._repeatFilter && this._repeatSlot === slot)
                        this._stopRepeat();
                    return GLib.SOURCE_REMOVE;
                });
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._repeatSlot = slot;
    }

    // a button of the row: acts at the touch's start (an arrow then repeats
    // while held), as the keys do; the row's buttons never take the focus
    _button({label, icon, gicon, repeat = false, arrow = false}, action) {
        const button = new St.Button({
            style_class: `keyboard-key default-key a13-edit-key${arrow ? ' a13-edit-arrow' : ''}`,
            x_expand: !arrow,
            can_focus: false,
        });
        if (gicon)
            button.set_child(new St.Icon({gicon}));
        else if (icon)
            button.set_child(new St.Icon({icon_name: icon}));
        else
            button.set_label(label);
        let slot = null;
        const press = () => {
            button.add_style_pseudo_class('active');
            action();
            if (!repeat)
                return;
            this._stopRepeat();
            this._watchRepeat(slot ?? 'p');
            this._repeatId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REPEAT_DELAY, () => {
                action();
                this._repeatId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REPEAT_EVERY, () => {
                    action();
                    return GLib.SOURCE_CONTINUE;
                });
                return GLib.SOURCE_REMOVE;
            });
        };
        const release = () => {
            button.remove_style_pseudo_class('active');
            if (repeat)
                this._stopRepeat();
        };
        button.connect('button-press-event', () => {
            press();
            return Clutter.EVENT_STOP;
        });
        button.connect('button-release-event', () => {
            release();
            return Clutter.EVENT_STOP;
        });
        button.connect('touch-event', (_actor, event) => {
            const type = event.type();
            const s = event.get_event_sequence()?.get_slot();
            if (type === Clutter.EventType.TOUCH_BEGIN && slot === null) {
                slot = s;
                press();
            } else if ((type === Clutter.EventType.TOUCH_END || type === Clutter.EventType.TOUCH_CANCEL) &&
                       (slot === null || slot === s)) {
                slot = null;
                release();
            }
            return Clutter.EVENT_STOP;
        });
        // (a button that closes the row at the touch's start never sees
        // the touch end: hidden, it lets the touch go)
        button.connect('notify::mapped', () => {
            if (button.mapped)
                return;
            slot = null;
            release();
        });
        // (unmapped, it has let the touch go and stopped the repeat: no
        // 'destroy' handler, which the GC's sweep would call at exit)
        return button;
    }
}
