// SPDX-License-Identifier: GPL-2.0-or-later
// Word suggestions over the keys (council 2, A2k).
//
// WordStrip: three equal slots in the keyboard's top strip (EditRow's,
// keyboardText.js), the best word in the middle, the other two beside it.
// A word is never cut short: a long one is set in a smaller size. A tap
// puts the word in place of the one being typed, with a space; a long press
// offers «Не предлагать «слово»». When the engine says the typed word is a
// slip (autocorrect), the middle word is marked and goes in on the space or
// a punctuation key; delete right after that puts the typed word back (and
// the engine learns it).
// - Only plain text: no strip, and no call to the engine at all, for a
//   password, a PIN, hidden or sensitive text, numbers, phone numbers,
//   dates, e-mail, web addresses and the terminal. The lock screen has none.
// - The keyboard never waits for the engine: a call goes out, the words
//   come back in a signal, and a late answer (an older serial) is dropped.
//   Without the engine (not installed, not answering) there is no strip.
// - A layout with no words in the word list (only Russian and English
//   have them) has no strip and no calls either.
//
// WordsEngine (keyboardWordsEngine.js): the engine behind one small
// interface (suggest, learn, forgetWord, wake, ready, onReady): the
// a13-words service, which a package brings, maybe while the session runs.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {debug} from './keyboard.js';
import {fileNameWindow} from './keyboardText.js';
import {_, fmt} from './i18n.js';
import {WordsEngine, langOf} from './keyboardWordsEngine.js';

const P = Clutter.InputContentPurpose;
const H = Clutter.InputContentHintFlags;

// the engine's flags
const NO_CORRECT = 4;
const NO_AUTOCAP = 8;

// purposes with no strip (and no call): not words, or not to be learned
const NO_WORDS = [P.PASSWORD, P.PIN, P.DIGITS, P.NUMBER, P.PHONE, P.DATE, P.TIME, P.DATETIME,
    P.TERMINAL, P.EMAIL, P.URL].filter(p => p !== undefined);
const SECRET = H.HIDDEN_TEXT | H.SENSITIVE_DATA;

const BEFORE_CHARS = 200;     // the text before the cursor sent to the engine
const LONG_PRESS = 500;       // ms on a word: «Не предлагать»
const UNDO_FOR = 5000;        // ms: delete after a correction puts the typed word back
const ENDS_WORD = /^[\s.,!?;:…)»"”'’\]]$/u;
const WORD_AT_END = /[\p{L}\p{M}\-'’]+$/u;
const PICK_PUNCT = /^[.,!?;:…]$/u;   // after a picked word: before its space

function now() {
    return GLib.get_monotonic_time() / 1000;
}

function keyboard() {
    return Main.keyboard?._keyboard ?? null;
}

function length(text) {
    return [...text].length;
}

export class WordStrip {
    // edit: the EditRow, whose strip holds the words' row
    constructor(edit) {
        this._edit = edit;
        this._kb = null;
        this._controller = null;
        this._serial = 0;
        this._asked = null;        // {before, lang, flags} of the last call
        this._shown = null;        // {words, autocorrect, typed}
        this._undo = null;         // {typed, word, end, time, flags}
        this._own = '';            // typed text, for an app that gives none
        this._soonId = 0;
        this._forgetting = null;

        this._row = new St.BoxLayout({style_class: 'a13-word-row', x_expand: true, visible: false});
        this._row.layout_manager.homogeneous = true;
        // left, middle (the best), right: words[1], words[0], words[2]
        this._slots = [1, 0, 2].map(index => this._slot(index));
        for (const slot of this._slots)
            this._row.add_child(slot.button);
        edit.addWordRow(this._row);

        this._engine = new WordsEngine((...args) => this._onWords(...args),
            {off: Main.sessionMode.isGreeter, debug});
        this._engine.onReady = () => this._sync();

        Main.inputMethod.connectObject('surrounding-text-set', () => this._soon(), this);
        Main.keyboard.connectObject('visibility-changed', () => {
            if (Main.keyboard.visible) {
                this._engine.wake();
                this._sync();
                this._soon();
            } else {
                this._clear();
            }
        }, this);
    }

    destroy() {
        if (this._soonId)
            GLib.source_remove(this._soonId);
        this._soonId = 0;
        Main.inputMethod.disconnectObject(this);
        Main.keyboard.disconnectObject(this);
        this._unpatch();
        this._engine.destroy();
        this._engine = null;
        for (const slot of this._slots)
            slot.stop();
        this._row.destroy();
        this._row = null;
    }

    // round trips seen (ms): for the twin and the phone's tests
    stats() {
        const s = this._engine?.stats;
        if (!s)
            return null;
        const t = [...s.times].sort((a, b) => a - b);
        const q = f => t.length ? Math.round(t[Math.min(t.length - 1, Math.floor(f * t.length))] * 100) / 100 : null;
        return {asked: s.asked, answered: s.answered, p50: q(0.5), p90: q(0.9), max: q(1)};
    }

    // GNOME's keyboard (made anew when the touchscreen comes and goes): its
    // text goes through here (a correction on the space, delete's undo)
    attach(kb) {
        if (this._kb !== kb) {
            this._unpatch();
            this._kb = kb;
        }
        if (this._controller !== kb._keyboardController) {
            this._unpatch();
            this._patch(kb._keyboardController);
        }
        this._sync(false);
    }

    _patch(controller) {
        if (!controller || controller._a13Words)
            return;
        const self = this;
        const commit = controller.commit;
        const toggleDelete = controller.toggleDelete;
        controller._a13Words = {commit, toggleDelete};
        controller.commit = function (str, modifiers) {
            if (!modifiers?.size && self._beforeCommit(str, s => commit.call(this, s)))
                return Promise.resolve();
            if (!modifiers?.size)
                self._own = [...`${self._own}${str}`].slice(-BEFORE_CHARS).join('');
            return commit.call(this, str, modifiers);
        };
        // GNOME's delete: true at a long press and again at the release,
        // then false; a tap: true, false. The press that undid a correction
        // deletes nothing more, held or not; and false always reaches
        // GNOME's (a no-op when it is off). Before, a held delete that undid
        // a correction skipped the release's false: GNOME's delete went on
        // by itself, the field emptied and ate what was typed next (the
        // joint session's sticky delete, 11-30).
        controller.toggleDelete = function (enabled) {
            if (enabled && this._a13Undone)
                return;
            if (enabled && self._undoNow(s => commit.call(this, s))) {
                this._a13Undone = true;
                return;
            }
            if (!enabled)
                delete this._a13Undone;
            if (enabled) {
                self._undo = null;
                self._picked = null;
                if (Main.inputMethod.getSurroundingText()[0] === null)
                    self._own = [...self._own].slice(0, -1).join('');
            }
            toggleDelete.call(this, enabled);
        };
        this._controller = controller;
    }

    _unpatch() {
        const controller = this._controller;
        this._controller = null;
        if (!controller?._a13Words)
            return;
        // (the prototype's methods were the ones there)
        delete controller.commit;
        delete controller.toggleDelete;
        delete controller._a13Words;
        delete controller._a13Undone;
    }

    // another field (keyboardText.js): nothing typed there yet
    newField() {
        this._own = '';
        this._undo = null;
        this._picked = null;
        this._asked = null;
        this._clear();
        this._sync();
    }

    // Enter (keyboard.js): the word before it is finished
    wordEnded() {
        const flags = this._mode();
        if (flags !== null)
            this._engine.learn(this._wordBefore(this._before()), flags);
        this._undo = null;
    }

    // the field's flags for the engine, or null: no strip, no calls
    _mode() {
        if (!this._engine?.ready || !Main.inputMethod.currentFocus)
            return null;
        if (Main.sessionMode.isLocked || Main.sessionMode.isGreeter)
            return null;
        const purpose = keyboard()?._keyboardController?.purpose ?? Main.inputMethod.content_purpose;
        const hints = Main.inputMethod.content_hints ?? 0;
        if (NO_WORDS.includes(purpose) || (hints & SECRET) || fileNameWindow())
            return null;
        if (!this._lang())
            return null;
        let flags = 0;
        if (purpose === P.NAME)
            flags |= NO_CORRECT;
        if (hints & H.LOWERCASE)
            flags |= NO_AUTOCAP;
        return flags;
    }

    // the engine's language of the layout, or null (no words for it)
    _lang() {
        return langOf(keyboard()?._keyboardController?.getCurrentGroup?.());
    }

    // the strip shown for plain text with the engine there; keyboard.js
    // relayouts only when that changes
    _sync(relayout = true) {
        if (!this._row)
            return;
        const want = this._mode() !== null;
        if (!want)
            this._clear();
        this._edit.setWords(want, relayout);
    }

    // the text before the cursor (voice typing, keyboardVoice.js)
    textBefore() {
        return this._before();
    }

    // text put in another way (voice typing): it is what was typed here
    // now, and the words are asked again
    typedElsewhere(text) {
        this._own = [...`${this._own}${text}`].slice(-BEFORE_CHARS).join('');
        this._undo = null;
        this._picked = null;
        this._asked = null;
        this._soon();
    }

    // the text before the cursor: the field's, else what was typed here
    _before() {
        const [text, cursor] = Main.inputMethod.getSurroundingText();
        if (text === null || text === undefined)
            return this._own;
        const before = [...text].slice(0, Math.max(0, cursor)).slice(-BEFORE_CHARS).join('');
        this._own = before;
        return before;
    }

    _wordBefore(before) {
        return before.match(WORD_AT_END)?.[0] ?? '';
    }

    // (after the app's text and cursor, which come together)
    _soon() {
        if (this._soonId || !this._row)
            return;
        this._soonId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._soonId = 0;
            this._ask();
            return GLib.SOURCE_REMOVE;
        });
    }

    _ask() {
        if (!Main.keyboard.visible)
            return;
        const flags = this._mode();
        this._edit.setWords(flags !== null, true);
        if (flags === null) {
            this._clear();
            return;
        }
        const before = this._before();
        const lang = this._lang();
        const asked = this._asked;
        if (asked && asked.before === before && asked.lang === lang && asked.flags === flags)
            return;
        this._asked = {before, lang, flags};
        this._serial = (this._serial + 1) >>> 0;
        this._engine.suggest(before, lang, flags, this._serial);
    }

    _onWords(serial, words, autocorrect, typed) {
        if (serial !== this._serial || !this._row || !Main.keyboard.visible)
            return;
        this._forgetting = null;
        this._shown = {words, autocorrect, typed};
        for (const slot of this._slots)
            slot.set(words[slot.index] ?? '', slot.index === 0 && autocorrect === 0);
    }

    _clear() {
        this._shown = null;
        this._forgetting = null;
        for (const slot of this._slots ?? [])
            slot.set('', false);
    }

    // a word in place of the one being typed, and a space
    _pick(word) {
        const shown = this._shown;
        const flags = this._mode();
        const commit = this._controller?._a13Words?.commit;
        if (!shown || flags === null || !word || !commit)
            return;
        const typed = this._wordBefore(this._before()) === shown.typed ? shown.typed : '';
        this._replace(typed, `${word} `, s => commit.call(this._controller, s));
        this._engine.learn(word, flags);
        this._undo = null;
        this._picked = word;
        debug('keyboard words: a word picked');
        this._clear();
    }

    // delete `typed` before the cursor, then type `text`
    _replace(typed, text, commit) {
        const n = length(typed);
        if (n)
            Main.inputMethod.delete_surrounding(-n, n);
        commit(text)?.catch?.(logError);
        this._own = [...`${[...this._own].slice(0, Math.max(0, length(this._own) - n)).join('')}${text}`]
            .slice(-BEFORE_CHARS).join('');
        this._asked = null;
        this._soon();
    }

    // a key's text: a space or punctuation after a slip puts the engine's
    // word in; true when done here
    _beforeCommit(str, commit) {
        if (this._afterPick(str, commit))
            return true;
        if (!ENDS_WORD.test(str))
            return false;
        const flags = this._mode();
        this._undo = null;
        if (flags === null)
            return false;
        const word = this._wordBefore(this._before());
        const shown = this._shown;
        const best = shown?.words[0];
        if (shown && shown.autocorrect === 0 && !(flags & NO_CORRECT) && word &&
            word === shown.typed && best && best !== word) {
            this._replace(word, `${best}${str}`, commit);
            this._engine.learn(best, flags);
            this._undo = {typed: word, word: best, end: str, time: now(), flags};
            debug('keyboard words: corrected at a word end');
            return true;
        }
        this._engine.learn(word, flags);
        return false;
    }

    // the next key after a picked word (which came with its space): a space
    // is not doubled, a punctuation mark goes before that space ("слово, ");
    // true when done here
    _afterPick(str, commit) {
        const picked = this._picked;
        this._picked = null;
        if (!picked)
            return false;
        const before = this._before();
        // (the field may not have told its new text yet)
        const spaced = before.endsWith(`${picked} `);
        if (!spaced && !before.endsWith(picked))
            return false;
        if (str === ' ')
            return true;
        if (spaced && PICK_PUNCT.test(str)) {
            this._replace(' ', `${str} `, commit);
            return true;
        }
        return false;
    }

    // delete right after a correction: the typed word back
    _undoNow(commit) {
        const undo = this._undo;
        this._undo = null;
        if (!undo || now() - undo.time > UNDO_FOR)
            return false;
        if (!this._before().endsWith(`${undo.word}${undo.end}`))
            return false;
        this._replace(`${undo.word}${undo.end}`, undo.typed, commit);
        this._engine.learn(undo.typed, undo.flags);
        debug('keyboard words: correction undone');
        return true;
    }

    // a long press on a word: «Не предлагать «слово»» in the middle, the
    // other slots empty; a tap on it forgets the word
    _offerForget(word) {
        this._forgetting = word;
        for (const slot of this._slots) {
            if (slot.index === 0)
                slot.set(fmt(_('Don’t suggest “%s”'), word), false, true);
            else
                slot.set('', false);
        }
    }

    _forget(word) {
        this._engine.forgetWord(word);
        this._forgetting = null;
        this._asked = null;
        this._clear();
        this._soon();
    }

    // a slot: acts when the finger lifts (a long press offers to forget)
    _slot(index) {
        const label = new St.Label({x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
        label.clutter_text.ellipsize = 0;   // Pango.EllipsizeMode.NONE: never «…»
        const button = new St.Button({
            style_class: `keyboard-key default-key a13-word${index === 0 ? ' a13-word-best' : ''}`,
            child: label,
            can_focus: false,
            x_expand: true,
            reactive: false,
        });
        const slot = {index, button, word: '', forget: false, pressId: 0, touch: null, long: false};
        let fitId = 0;
        slot.stop = () => {
            if (slot.pressId)
                GLib.source_remove(slot.pressId);
            slot.pressId = 0;
            if (fitId)
                global.compositor.get_laters().remove(fitId);
            fitId = 0;
        };
        // a long word in a smaller size, never cut
        const fit = () => {
            if (fitId || !button.get_stage())
                return;
            fitId = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
                fitId = 0;
                if (!this._row || !button.get_stage())
                    return GLib.SOURCE_REMOVE;
                label.set_style(null);
                const node = button.get_theme_node();
                const room = button.width - node.get_horizontal_padding() -
                    node.get_border_width(St.Side.LEFT) - node.get_border_width(St.Side.RIGHT) - 4;
                const [, natural] = label.get_preferred_width(-1);
                if (room > 0 && natural > room)
                    label.set_style(`font-size: ${Math.max(0.5, room / natural).toFixed(3)}em;`);
                return GLib.SOURCE_REMOVE;
            });
        };
        button.connect('notify::width', fit);
        slot.set = (word, auto, forget = false) => {
            slot.word = word;
            slot.forget = forget;
            label.text = word;
            button.reactive = !!word;
            if (auto)
                button.add_style_class_name('a13-word-auto');
            else
                button.remove_style_class_name('a13-word-auto');
            if (forget)
                button.add_style_class_name('a13-word-forget');
            else
                button.remove_style_class_name('a13-word-forget');
            fit();
        };
        const press = () => {
            button.add_style_pseudo_class('active');
            slot.long = false;
            if (slot.pressId)
                GLib.source_remove(slot.pressId);
            slot.pressId = 0;
            if (slot.forget)
                return;
            slot.pressId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LONG_PRESS, () => {
                slot.pressId = 0;
                slot.long = true;
                button.remove_style_pseudo_class('active');
                if (slot.word)
                    this._offerForget(slot.word);
                return GLib.SOURCE_REMOVE;
            });
        };
        const release = cancelled => {
            button.remove_style_pseudo_class('active');
            if (slot.pressId)
                GLib.source_remove(slot.pressId);
            slot.pressId = 0;
            if (cancelled || slot.long || !slot.word)
                return;
            if (slot.forget)
                this._forget(this._forgetting);
            else
                this._pick(slot.word);
        };
        button.connect('button-press-event', () => {
            press();
            return Clutter.EVENT_STOP;
        });
        button.connect('button-release-event', () => {
            release(false);
            return Clutter.EVENT_STOP;
        });
        button.connect('touch-event', (_actor, event) => {
            const type = event.type();
            const s = event.get_event_sequence()?.get_slot();
            if (type === Clutter.EventType.TOUCH_BEGIN && slot.touch === null) {
                slot.touch = s;
                press();
            } else if ((type === Clutter.EventType.TOUCH_END || type === Clutter.EventType.TOUCH_CANCEL) &&
                       (slot.touch === null || slot.touch === s)) {
                slot.touch = null;
                release(type === Clutter.EventType.TOUCH_CANCEL);
            }
            return Clutter.EVENT_STOP;
        });
        button.connect('notify::mapped', () => {
            if (button.mapped)
                return;
            slot.touch = null;
            slot.stop();
            button.remove_style_pseudo_class('active');
        });
        // (no 'destroy' handler: a button GNOME's keyboard drops without
        // destroying it is finalized by the GC at the Shell's exit, and a
        // handler then calls into JS during the sweep; it is unmapped first)
        return slot;
    }
}
