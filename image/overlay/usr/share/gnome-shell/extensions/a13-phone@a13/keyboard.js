// SPDX-License-Identifier: GPL-2.0-or-later
// GNOME's on-screen keyboard for a phone held in one hand.
// - Layouts of our own (osk-layouts/, made by gen-layouts.py): Russian with
//   11 keys a row instead of 12.5 (ё and ъ on long presses of е and ь),
//   English with 10, the same bottom row in both, the symbols shared. GNOME
//   reads its layouts from its resources while it builds the keys: in that
//   moment only, a layout we have is read from our folder instead.
// - The terminal: for a terminal's text GNOME asks for "<layout>-extended"
//   and, having no "ru-extended", fell back to its English one: the
//   language key switched the source and the keys stayed Latin. Ours have
//   both, and a layout without an extended one falls back to itself.
// - The language key switches to the next language at a tap (GNOME opens a
//   menu); a long press opens GNOME's menu when the finger lifts.
// - A pressed letter shows above the finger. A long press opens the key's
//   variants; sliding along them and lifting the finger types the one
//   under it (a single variant, ё or ъ, is typed at once on lifting).
// - The gaps between the keys belong to the keys (keyboard.css: the gap is
//   a transparent border of the key, GNOME's was padding around it, where
//   a touch did nothing).
// - The keyboard's height follows its rows (a terminal has five): 30 % of a
//   portrait screen for four rows. Turned, the keys are wider than tall and
//   the rows as wide as the screen (GNOME's were square: half the screen's
//   height, keys 9 mm square, the rows in the middle).
// - Every row fills the keyboard's width, as Gboard's do (GNOME's own
//   layouts for web addresses, e-mail and numbers, which Chrome's address
//   bar gets, left a row short: empty space after Enter): what a row lacks
//   goes to its last function key (Enter, delete...), else to all its keys.
//   A row set in by half a key (English a-l) keeps its letters where they
//   were, and its end keys take the margins: a touch there types a or l.
// - Web addresses and e-mails (Chrome's address bar): Latin keys of ours
//   with «@» or «/» and «.» on the bottom row; the language key turns that
//   field's keys Russian and back (GNOME's were Latin only, and its
//   language key switched the source while the keys stayed Latin). Phone
//   numbers, numbers and PINs: pads in the phone's order, 1 2 3 on top
//   (GNOME's were a calculator's), the phone's with «+».
// - The text field (keyboardText.js): back to the letters in another field
//   or window, capitals by themselves at a sentence's start, the keyboard
//   up when an app focuses a field right after a touch in its window (also
//   Chrome's fields), and a long press on the space bar for the edit row
//   (select all, copy, paste, cursor left and right) in the keyboard's top
//   strip, which also holds the word suggestions (keyboardWords.js: three
//   slots, the best in the middle, a slip corrected on the space) and, at
//   its right end, the microphone key (keyboardVoice.js: voice typing,
//   offline, through the assistant's speech recognition).
// - The keyboard never covers an app (KeyboardRoom): while it is up for an
//   app's text, the space it takes is a strut of the screen's bottom, so
//   mutter makes every maximized window (every app, apps.js) end exactly
//   at the keyboard's top, as Android's apps are resized; GNOME's slide of
//   the focused window up by the keyboard's height is left out for those
//   (it still slides a window that is not maximized: a dialog, a
//   fullscreen video). Not for the Shell's own fields (the overview's
//   search, the unlock prompt): those keep the screen as it is.
// - Above the bottom bar (gestures.js): in the session the keyboard ends
//   at the bar's top, not at the screen's bottom, so the bar and its
//   keyboard button stay under it (the room is the keyboard and the bar);
//   it slides down behind the bar's top edge. Its bottom padding (kept for
//   the screen's rounded corners) is the bar's job then: 3 points, and the
//   keys keep their height. The lock and login screens keep GNOME's place.
// - The bar's keyboard button (bottomBar.js) shows and hides it for any
//   app, also one that never asks for it (Chrome on touch): shown that
//   way, it stays up through the app's own "panel off" (Chrome's field
//   loses and regains its text focus at every tap: GNOME then turns the
//   panel off 50 ms later) until the button, the keyboard's hide key, back,
//   another window or the overview closes it.
// - Android apps (Waydroid's windows, android.js) draw their own keyboard,
//   LatinIME, inside the window: ours never opens while an Android window
//   has the focus (whoever asks: the app's text input, our touch rules, the
//   bar's button, GNOME's swipe), and goes down when one takes the focus,
//   so its room never shrinks the work area under Android (each resize made
//   Android lay the app out again). The Shell's own fields (the overview's
//   search, a menu, a dialog) still get it over an Android app. The room up
//   for another app's text leaves the screens that hold an Android window
//   alone (its strut is left out of their struts): an Android window keeps
//   its size whatever the keyboard does (the coordinator's decision 12-01).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as OSK from 'resource:///org/gnome/shell/ui/keyboard.js';
import {getInputSourceManager} from 'resource:///org/gnome/shell/ui/status/keyboard.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import {androidInFront, isAndroid} from './android.js';
import {BAR_HEIGHT} from './gestures.js';
import * as Frames from './frames.js';
import {FieldWatch, EditRow} from './keyboardText.js';
import {WordStrip} from './keyboardWords.js';
import {VoiceInput} from './keyboardVoice.js';
import {TABLET, has, pick} from './device.js';
import {onShellModal, offShellModal} from './back.js';
import {tick} from './haptics.js';
import {_} from './i18n.js';

const LAYOUTS_URI = 'resource:///org/gnome/shell/osk-layouts/';
const LAYOUTS_PATH = '/org/gnome/shell/osk-layouts/';
// the keyboard's share of a portrait screen's height, four rows and five
// (the tablet: 21.5 %, council 1, #12)
const PORTRAIT_SHARE = pick({4: 0.3, 5: 0.34}, {4: 0.215, 5: 0.25});
// The tablet turned (council 1, #12; the owner, 12-14): the letters in
// two halves at the screen's sides for two thumbs, mirror images of each
// other: as wide, flush with the screen's sides, keys of one size, rows cut
// as a split keyboard's (English t|y, g|h, v|b), a space bar on each half
// (splitRows). The rows are SPLIT_COLUMNS keys wide (the halves and the
// gap: the key size is the same for every language), the gap at least
// SPLIT_MIN_GAP. In the gap: the strip (words, edit row) as a column, and
// on the bottom row, in the gap's middle, a square key that joins the
// halves (org.a13.phone keyboard-split, remembered); joined, a square key
// at the strip's start splits them again. Not the number pads.
const SPLIT_COLUMNS = 16;
const SPLIT_MIN_GAP = 3;
// a space bar of a half: at least this wide (keys)
const SPLIT_MIN_SPACE = 2;
// keyboard.css: #keyboard's bottom padding (the screen's rounded corners;
// the tablet's are square: its sides' 3)
const CORNER_PADDING = pick(14, 3);
// turned: a row's height (6.8 mm), the largest share of the screen's
// height
const LANDSCAPE_ROW = 54;
const LANDSCAPE_MAX = 0.5;
// the letter above the finger: its size against the key's, its gap
const PREVIEW_SCALE = 1.35;
const PREVIEW_GAP = 6;
// a finger that leaves the variants farther than this many key heights
// (below the key, or above the variants) types nothing
const VARIANTS_SLACK = 1.2;

const here = Gio.File.new_for_uri(import.meta.url).get_parent();
// the halves' key (the tablet turned, split): join them
const JOIN_ICON = Gio.FileIcon.new(here.get_child('icons').get_child('a13-keyboard-join-symbolic.svg'));

// journal lines on the keyboard (who opened or closed it, the focus, the
// focused window's place, the room it takes): only while the file
// $XDG_RUNTIME_DIR/a13-phone-debug exists (touch it, no restart needed)
const DEBUG_FILE = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'a13-phone-debug']);
let debugUntil = 0, debugOn = false;
export function debugging() {
    const now = GLib.get_monotonic_time();
    if (now > debugUntil) {
        debugOn = GLib.file_test(DEBUG_FILE, GLib.FileTest.EXISTS);
        debugUntil = now + 2e6;
    }
    return debugOn;
}
export function debug(text) {
    if (debugging())
        console.log(`a13-phone: debug: ${text}`);
}
function focusText() {
    const w = global.display.focus_window;
    const r = w?.get_frame_rect();
    const name = w ? w.get_gtk_application_id?.() ?? w.get_wm_class?.() ?? '?' : 'none';
    const f = global.stage.key_focus;
    return `focus ${name}${r ? ` ${r.x},${r.y} ${r.width}x${r.height}` : ''}, stage focus ${f ? f.constructor.name : 'a window'}`;
}
// the callers that asked the keyboard to open or close
function callers() {
    return (new Error().stack ?? '').split('\n').slice(2, 6)
        .map(l => l.replace(/@.*\//, '@').trim()).filter(Boolean).join(' < ');
}

// the Shell is exiting (global 'shutdown'): its actors are being disposed
// (the keyboard's box, a dialog still open when the session ends), nothing
// of ours touches them any more
let exiting = false;
global.connect('shutdown', () => (exiting = true));
export function shellExiting() {
    return exiting;
}

function resourceExists(name) {
    try {
        Gio.resources_get_info(`${LAYOUTS_PATH}${name}.json`, Gio.ResourceLookupFlags.NONE);
        return true;
    } catch {
        return false;
    }
}

function portrait() {
    const monitor = Main.layoutManager.keyboardMonitor;
    return !monitor || monitor.width <= monitor.height;
}

// A layout's rows as wide as its widest, in its keys' widths; the insets
// of a row's end keys (a share of a key, left and right) go into `insets`,
// by level and letter.
const rowWidth = row => row.reduce((w, k) => w + (k.leftOffset ?? 0) + (k.width ?? 1), 0);
const isCharacter = k => !k.action && !k.keyval && k.strings?.[0] && k.strings[0] !== ' ';
const isSpace = k => !k.action && !k.keyval && k.strings?.[0] === ' ';

function fillRows(model, insets) {
    for (const level of model?.levels ?? [])
        fillLevel(level, insets);
    return model;
}

function fillLevel(level, insets) {
    const width = rowWidth;
    const character = isCharacter;
    {
        const rows = level.rows ?? [];
        const full = Math.max(0, ...rows.map(width));
        // keys taller than a row (a number pad's Enter) at the end of the
        // rows under them
        let below = [];
        for (const row of rows) {
            const spanned = below.reduce((w, k) => w + (k.width ?? 1), 0);
            below = [...below.filter(k => --k.a13Rows > 0),
                ...row.filter(k => (k.height ?? 1) > 1).map(k => ({width: k.width, a13Rows: k.height - 1}))];
            if (!row.length)
                continue;
            const first = row[0];
            const last = row[row.length - 1];
            let inset = 0;
            if (first.leftOffset > 0 && character(first)) {
                inset = first.leftOffset;
                first.width = (first.width ?? 1) + inset;
                delete first.leftOffset;
                insets.set(`${level.level}:${first.strings[0]}`, [inset, 0]);
            }
            const missing = full - width(row) - spanned;
            if (missing < 0.01)
                continue;
            const fn = [...row].reverse().find(k => !character(k) && k.strings?.[0] !== ' ');
            const above = rows[rows.indexOf(row) - 1];
            const tall = above?.[above.length - 1];
            if (inset && character(last)) {
                last.width = (last.width ?? 1) + missing;
                insets.set(`${level.level}:${last.strings[0]}`, [0, missing]);
            } else if (tall && !character(tall) && Math.abs(width(above) - full) < 0.01 &&
                       Math.abs((tall.width ?? 1) - missing) < 0.01 && (tall.height ?? 1) === 1) {
                // (a number pad: Enter two rows tall)
                tall.height = 2;
            } else if (fn) {
                fn.width = (fn.width ?? 1) + missing;
            } else {
                // in half keys (GNOME's grid), from the row's end
                for (let left = Math.round(missing * 2), i = row.length - 1; left > 0; left--) {
                    row[i].width = (row[i].width ?? 1) + 0.5;
                    i = i > 0 ? i - 1 : row.length - 1;
                }
            }
        }
    }
}

// The halves (SPLIT_COLUMNS). Each row of letters is cut where a split
// keyboard cuts it: before the first key whose centre is past the row's
// middle (a key on the middle stays left: g and v). The row with the space
// bar is cut at the space bar, which becomes one on each half; a key next
// to it moves across while one side is more than a key heavier (the
// language key goes right), and a half's widest key gives up half keys
// while its space bar is under SPLIT_MIN_SPACE, or half a key to make the
// two space bars alike. Both halves are as wide as
// the widest part (`half`) and flush with the screen's sides: a row set
// in by half a key keeps that margin at its outer end, mirrored on the
// right half (a and l, as fillRows does), the rest of a row a part lacks
// goes to its outer function key (shift, delete), else to the gap. The
// gap is a key of its own, GAP_KEY, made invisible and deaf
// (finishSplit): GNOME's grid gives the columns no child stands in no
// width at all. The bottom row's gap holds the halves' key (HALVES_KEY)
// in its middle.
const GAP_KEY = '⁠';
const HALVES_KEY = '⁡';

const copyKey = key => ({...key, strings: key.strings ? [...key.strings] : key.strings});

// a row's two parts, before they are made as wide as a half
function cutRow(row, full) {
    const s = row.findIndex(isSpace);
    if (s >= 0) {
        const left = row.slice(0, s), right = row.slice(s + 1);
        let wl = rowWidth(left), wr = rowWidth(right);
        for (;;) {
            if (wl - wr > 1 && left.length > 1) {
                const key = left.pop();
                delete key.leftOffset;
                right.unshift(key);
            } else if (wr - wl > 1 && right.length > 1) {
                const key = right.shift();
                delete key.leftOffset;
                left.push(key);
            } else {
                break;
            }
            wl = rowWidth(left);
            wr = rowWidth(right);
        }
        return {left, right, spaceL: copyKey(row[s]), spaceR: copyKey(row[s])};
    }
    let x = 0, cut = row.length;
    for (let i = 0; i < row.length; i++) {
        const left = x + (row[i].leftOffset ?? 0);
        const w = row[i].width ?? 1;
        x = left + w;
        if (left + w / 2 > full / 2 + 0.01) {
            cut = i;
            break;
        }
    }
    // (a row set in by half a key: the same margin at the right end)
    const first = row[0], last = row[row.length - 1];
    const inset = first?.leftOffset > 0 && isCharacter(first) ? first.leftOffset : 0;
    const end = inset && isCharacter(last) && cut < row.length ? full - rowWidth(row) : 0;
    return {left: row.slice(0, cut), right: row.slice(cut), inset, end};
}

// the key widest of those wider than one, or null
function widest(keys) {
    let best = null;
    for (const k of keys) {
        if ((k.width ?? 1) > 1 && (!best || (k.width ?? 1) > (best.width ?? 1)))
            best = k;
    }
    return best;
}

function splitLevel(level, insets) {
    const rows = level.rows ?? [];
    const full = Math.max(0, ...rows.map(rowWidth));
    const parts = rows.map(row => cutRow(row, full));
    // the end margins as the end keys' widths (and their insets)
    for (const part of parts) {
        if (part.inset) {
            const first = part.left[0];
            first.width = (first.width ?? 1) + part.inset;
            delete first.leftOffset;
            insets.set(`${level.level}:${first.strings[0]}`, [part.inset, 0]);
        }
        if (part.end) {
            const last = part.right[part.right.length - 1];
            last.width = (last.width ?? 1) + part.end;
            insets.set(`${level.level}:${last.strings[0]}`, [0, part.end]);
        }
    }
    const half = Math.max(0, ...parts.filter(p => !p.spaceL)
        .flatMap(p => [rowWidth(p.left), rowWidth(p.right)]));
    if (half <= 0)
        return false;
    // the space bars' halves: the rest of their half, at least SPLIT_MIN_SPACE
    for (const part of parts.filter(p => p.spaceL)) {
        const sides = [[part.left, part.spaceL], [part.right, part.spaceR]];
        for (const [keys] of sides) {
            let key;
            while (half - rowWidth(keys) < SPLIT_MIN_SPACE && (key = widest(keys)))
                key.width = (key.width ?? 1) - 0.5;
        }
        // (half a key apart: the shorter one's widest key gives it up, if
        // it stays wider than one and a half)
        const [l, r] = sides.map(([keys]) => half - rowWidth(keys));
        const [shorter] = l < r ? sides[0] : sides[1];
        const give = widest(shorter);
        if (Math.abs(l - r) === 0.5 && (give?.width ?? 1) > 1.5)
            give.width -= 0.5;
        for (const [keys, space] of sides)
            space.width = Math.max(1, half - rowWidth(keys));
        part.left.push(part.spaceL);
        part.right.unshift(part.spaceR);
    }
    const columns = Math.max(SPLIT_COLUMNS, 2 * Math.max(half, ...parts.flatMap(p =>
        [rowWidth(p.left), rowWidth(p.right)])) + SPLIT_MIN_GAP);
    const gap = columns - 2 * half;
    // the halves' key: the space bar's row, else the last
    const spaceRow = parts.findIndex(p => p.spaceL);
    const keyRow = spaceRow >= 0 ? spaceRow : parts.length - 1;
    level.rows = parts.map((part, i) => {
        // what a part lacks: its outer function key, else the gap
        const outer = [part.left[0], part.right[part.right.length - 1]];
        [part.left, part.right].forEach((keys, side) => {
            const missing = half - rowWidth(keys);
            const key = outer[side];
            if (missing > 0.01 && key && !isCharacter(key) && !isSpace(key))
                key.width = (key.width ?? 1) + missing;
        });
        const between = columns - rowWidth(part.left) - rowWidth(part.right);
        const spacer = width => ({strings: [GAP_KEY], label: GAP_KEY, width});
        let middle = [spacer(between)];
        if (i === keyRow && between >= 1) {
            const side = Math.floor(between - 1) / 2;
            middle = [spacer(side), {action: 'a13-halves', label: HALVES_KEY},
                spacer(between - 1 - side)].filter(k => k.width !== 0);
        }
        return [...part.left, ...middle, ...part.right];
    });
    level.a13Gap = gap;
    return true;
}

// a layout's levels in halves (not a pad's: a key over two rows); the gap
// of each level, by its name, into `gaps`
function splitRows(model, insets, gaps) {
    for (const level of model?.levels ?? []) {
        const rows = level.rows ?? [];
        if (rows.some(row => row.some(k => (k.height ?? 1) > 1)) || !splitLevel(level, insets))
            fillLevel(level, insets);
        else
            gaps.set(level.level, level.a13Gap);
    }
    return model;
}

// The keys GNOME makes for each language and kind of text (its
// _updateLayout made every key anew at each change of the text's purpose
// or the language, and destroyed the old ones: on the phone the first
// show after such a change laid out 64 ms of new keys in one frame). Each
// set made is kept in the keyboard, hidden, and shown again as it was
// left; the warm-up (warmup.js) makes the usual ones while the phone is
// locked. Kept per keyboard: a new keyboard (GNOME makes one when the
// touch screen comes back) starts empty.
function keptLayouts(kb) {
    kb._a13Kept ??= new Map();
    return kb._a13Kept;
}

// what GNOME's _updateLayout makes its keys from: the layout it reads
// (by the purpose, else the language; the terminal's extended one), and
// whether the emoji key is there
function layoutName(group, purpose) {
    const P = Clutter.InputContentPurpose;
    const own = {
        [P.DIGITS]: 'digits', [P.NUMBER]: 'number', [P.PHONE]: 'phone',
        [P.EMAIL]: 'email', [P.URL]: 'url',
    }[purpose];
    if (own)
        return own;
    const emoji = [P.NORMAL, P.ALPHA, P.PASSWORD, P.TERMINAL].includes(purpose);
    return `${group}${purpose === P.TERMINAL ? ' terminal' : ''}${emoji ? '' : ' no emoji'}`;
}

// the sets the warm-up makes: each language's letters, and the kinds of
// text with keys of their own (web addresses, e-mail, numbers)
export function usualLayouts() {
    const P = Clutter.InputContentPurpose;
    const groups = Object.values(getInputSourceManager().inputSources ?? {})
        .sort((a, b) => a.index - b.index)
        .map(source => source.xkbId).filter(Boolean);
    return [
        ...groups.map(group => [group, P.NORMAL]),
        ...[P.URL, P.EMAIL, P.PHONE, P.NUMBER, P.DIGITS].map(purpose => [groups[0] ?? 'us', purpose]),
    ];
}

// the key's one character (a letter, a digit, a sign), else null
function keyChar(key) {
    if (key.keyButton.has_style_class_name('default-key'))
        return null;
    const label = key.keyButton.get_label?.();
    return label && [...label].length === 1 && label !== ' ' ? label : null;
}

// A held key ends with its finger, whatever becomes of the touch's events
// (the sticky delete of the joint session, 11-30). GNOME's key acts at its
// release and drops a touch's cancel; delete held deletes for as long as
// GNOME's toggleDelete(true) lasts, which only the key's release ends. So a
// key held is let go here at any of: its touch's end or cancel as the stage
// sees it (also when the key itself never gets it: made anew, hidden or
// unmapped under the finger, a gesture that took the touch), the key
// destroyed or unmapped, the keyboard hidden, another window or text field.
// Delete's repeat also stops when the finger slides off delete, at a second
// touch, and when nothing is left before the cursor (a late end then cannot
// eat what is typed next). A key let go while its finger is still down
// ignores that finger's later release (no character, no delete).
class KeyHolds {
    constructor(onLetGo) {
        this._onLetGo = onLetGo;
        this._holds = new Map();   // key -> {slot, del, controller}
        this._checkId = 0;
        // (a filter sees a touch's events before any grab or actor does; it
        // comes before PopupGrabs', which stops the keyboard's events)
        this._filterId = Clutter.Event.add_filter(global.stage, event => this._onEvent(event));
        Main.keyboard.connectObject('visibility-changed', () => {
            if (!Main.keyboard.visible)
                this.letGoAll('the keyboard hidden');
        }, this);
        global.display.connectObject('notify::focus-window',
            () => this.letGoAll('another window'), this);
        Main.inputMethod.connectObject('surrounding-text-set', () => this._checkEmpty(), this);
    }

    destroy() {
        this.letGoAll('the keyboard reset');
        Clutter.Event.remove_filter(this._filterId);
        if (this._checkId)
            GLib.source_remove(this._checkId);
        this._checkId = 0;
        Main.keyboard.disconnectObject(this);
        global.display.disconnectObject(this);
        Main.inputMethod.disconnectObject(this);
    }

    // a key's press (GNOME's 'pressed'): the touch or the button doing it
    press(key, del) {
        const event = Clutter.get_current_event();
        const sequence = event?.get_event_sequence?.();
        const slot = sequence ? sequence.get_slot() : 'p';
        this._holds.set(key, {
            slot,
            del,
            controller: Main.keyboard?._keyboard?._keyboardController ?? null,
        });
    }

    // GNOME's own release
    released(key) {
        this._holds.delete(key);
    }

    // the key destroyed: GNOME's cancel() has run, its delete has not
    gone(key) {
        const hold = this._holds.get(key);
        if (hold)
            this._letGo(key, hold, 'the key destroyed', false, true);
    }

    letGo(key, why) {
        const hold = this._holds.get(key);
        if (hold)
            this._letGo(key, hold, why, true);
    }

    letGoAll(why) {
        for (const [key, hold] of [...this._holds])
            this._letGo(key, hold, why, true);
    }

    _repeating(hold) {
        const c = hold.controller;
        return !!hold.del && !!(c?._deleteEnabled || c?._backspacePressed);
    }

    // fingerDown: its later release is the key's no more
    _letGo(key, hold, why, fingerDown, gone = false) {
        this._holds.delete(key);
        if (hold.del)
            hold.controller?.toggleDelete(false);
        if (!gone) {
            try {
                if (fingerDown)
                    key._a13LetGo = true;
                key.cancel();
                key.keyButton.remove_style_pseudo_class('active');
                key._pressed = false;
            } catch (e) {
                debug(`keyboard: letting a key go: ${e.message}`);
            }
        }
        this._onLetGo(key, gone);
        debug(`keyboard: a ${hold.del ? 'delete' : 'key'} let go: ${why}`);
    }

    _onEvent(event) {
        if (!this._holds.size)
            return Clutter.EVENT_PROPAGATE;
        const T = Clutter.EventType;
        const type = event.type();
        let slot;
        if (type === T.TOUCH_BEGIN || type === T.TOUCH_UPDATE || type === T.TOUCH_END || type === T.TOUCH_CANCEL)
            slot = event.get_event_sequence()?.get_slot();
        else if (type === T.BUTTON_RELEASE)
            slot = 'p';
        else
            return Clutter.EVENT_PROPAGATE;
        for (const [key, hold] of [...this._holds]) {
            if (type === T.TOUCH_BEGIN) {
                if (hold.slot === slot) {
                    // its slot again: that touch ended unseen
                    this._letGo(key, hold, 'its touch ended unseen', false);
                } else if (hold.del && this._repeating(hold)) {
                    this._letGo(key, hold, 'a second touch', true);
                } else if (hold.del && key._pressTimeoutId) {
                    // (delete still types one at its release, but no
                    // longer starts repeating)
                    GLib.source_remove(key._pressTimeoutId);
                    key._pressTimeoutId = 0;
                }
            } else if (hold.slot !== slot) {
                continue;
            } else if (type === T.TOUCH_UPDATE) {
                if (this._repeating(hold) && this._off(key, event))
                    this._letGo(key, hold, 'the finger left delete', true);
            } else {
                // the end or the cancel: the key's own release comes with
                // it (Clutter delivers it after the filters); if it does not
                hold.ended = type === T.TOUCH_CANCEL ? 'its touch cancelled' : 'its release lost';
                this._checkSoon();
            }
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _checkSoon() {
        if (this._checkId)
            return;
        this._checkId = GLib.idle_add(GLib.PRIORITY_HIGH, () => {
            this._checkId = 0;
            for (const [key, hold] of [...this._holds]) {
                if (hold.ended)
                    this._letGo(key, hold, hold.ended, false);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // the finger off the key by more than half a key
    _off(key, event) {
        const [x, y] = event.get_coords();
        const [kx, ky] = key.keyButton.get_transformed_position();
        const [kw, kh] = key.keyButton.get_transformed_size();
        const slack = kh / 2;
        return x < kx - slack || x > kx + kw + slack || y < ky - slack || y > ky + kh + slack;
    }

    // nothing left before the cursor: delete's repeat ends (the finger may
    // stay; it has nothing more to do)
    _checkEmpty() {
        for (const hold of this._holds.values()) {
            if (!hold.del || !hold.controller?._deleteEnabled)
                continue;
            const [text, cursor, anchor] = Main.inputMethod.getSurroundingText();
            if (text !== null && cursor === 0 && anchor === 0) {
                hold.controller.toggleDelete(false);
                debug('keyboard: delete stopped: nothing left before the cursor');
            }
        }
    }
}

export class PhoneKeyboard {
    constructor() {
        this._layouts = here.get_child('osk-layouts');
        this._insets = new Map();
        this._css = here.get_child('keyboard.css');
        St.ThemeContext.get_for_stage(global.stage).get_theme().load_stylesheet(this._css);

        this._preview = new St.Bin({
            style_class: 'a13-key-preview',
            visible: false,
            reactive: false,
            child: new St.Label({
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                x_expand: true,
            }),
        });
        Main.layoutManager.uiGroup.add_child(this._preview);
        this._slide = null;
        // GNOME's language menu and a key's variants ask, for every event
        // while they are open, whether it happened inside them: an event
        // without an actor (a touch's end) made them throw ("Argument
        // descendant may not be null", keyboard.js). Connected first, this
        // handler sees it first.
        this._guardId = global.stage.connect('captured-event', (_actor, event) => {
            if (global.stage.get_event_actor(event))
                return Clutter.EVENT_PROPAGATE;
            const open = this._slide || Main.keyboard?._keyboard?._languagePopup?.isOpen;
            return open ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        });

        this._holds = new KeyHolds((key, gone) => {
            this._hidePreview(key);
            this._fields?.keyGone(key);
            if (this._slide?.key === key) {
                this._endSlide();
                if (!gone)
                    key._hideSubkeys?.();
            }
        });
        this._fields = new FieldWatch(name => this._layouts.get_child(`${name}.json`).query_exists(null),
            () => {
                this._holds?.letGoAll('another text field');
                this._edit?.close();
                this._words?.newField();
                this._voice?.newField();
            });
        this._edit = new EditRow();
        this._words = new WordStrip(this._edit);
        // (no microphone key until the device has voice typing: device.js)
        this._voice = has('voice') ? new VoiceInput(this._edit, this._words) : null;
        // the tablet's halves (SPLIT_COLUMNS): the choice, and the keys made
        // again at a turn or a change of it
        this._splitSettings = null;
        if (TABLET) {
            const schema = Gio.SettingsSchemaSource.get_default()?.lookup('org.a13.phone', true);
            if (schema?.has_key('keyboard-split')) {
                this._splitSettings = new Gio.Settings({schema_id: 'org.a13.phone'});
                this._splitSettings.connectObject('changed::keyboard-split', () => this._rebuild(), this);
            }
            Main.layoutManager.connectObject('monitors-changed', () => {
                const kb = Main.keyboard?._keyboard;
                if (kb && !!kb._currentLayout?._a13Split !== this._splitWanted(kb._keyboardController?.purpose))
                    this._rebuild();
            }, this);
        }
        this._injections = new InjectionManager();
        const self = this;
        const proto = OSK.Keyboard.prototype;
        this._injections.overrideMethod(proto, '_updateLayout',
            updateLayout => function (groupName, purpose) {
                [groupName, purpose] = self._fields.layoutFor(groupName, purpose);
                const P = Clutter.InputContentPurpose;
                // (a number pad: larger digits, keyboard.css)
                if ([P.PHONE, P.NUMBER, P.DIGITS].includes(purpose))
                    this.add_style_class_name('a13-pad');
                else
                    this.remove_style_class_name('a13-pad');
                // a set of keys made before: shown again as it was left
                const kept = keptLayouts(this);
                const split = self._splitWanted(purpose);
                const name = layoutName(groupName, purpose) + (split ? ' split' : '');
                const old = this._currentLayout;
                // (the one shown before: kept hidden, or gone if it is not
                // one of the kept)
                const putAway = () => {
                    if (!old || old === this._currentLayout)
                        return;
                    if ([...kept.values()].some(entry => entry.layout === old))
                        old.hide();
                    else
                        old.destroy();
                };
                const entry = kept.get(name);
                if (entry && entry.layout.get_parent() === this._aspectContainer) {
                    this._currentLayout = entry.layout;
                    this._layers = entry.layers;
                    putAway();
                    entry.layout.show();
                    self._edit.attach(this);
                    self._words.attach(this);
                    self._voice?.attach(this);
                    return;
                }
                kept.delete(name);
                // (GNOME destroys the one it finds there)
                this._currentLayout = null;
                const newForUri = Gio.File.new_for_uri;
                const parse = JSON.parse;
                Gio.File.new_for_uri = uri => self._layoutFile(uri, newForUri);
                // (GNOME's KeyboardModel parses the layout it has read)
                self._insets.clear();
                const gaps = new Map();
                JSON.parse = (...args) => split
                    ? splitRows(parse(...args), self._insets, gaps)
                    : fillRows(parse(...args), self._insets);
                try {
                    updateLayout.call(this, groupName, purpose);
                } finally {
                    Gio.File.new_for_uri = newForUri;
                    JSON.parse = parse;
                }
                if (!this._currentLayout) {
                    // (no layout for it: GNOME keeps the keys it had)
                    this._currentLayout = old;
                } else {
                    const layout = this._currentLayout;
                    layout._a13Split = split;
                    if (split)
                        self._finishSplit(this, gaps);
                    kept.set(name, {layout, layers: this._layers});
                    layout.connect('destroy', () => {
                        if (kept.get(name)?.layout === layout)
                            kept.delete(name);
                    });
                    putAway();
                }
                self._decorate(this);
                self._edit.attach(this);
                self._words.attach(this);
                self._voice?.attach(this);
            });
        this._injections.overrideMethod(proto, '_setActiveLevel',
            setActiveLevel => function (level) {
                setActiveLevel.call(this, level);
                self._fields.levelSet(level);
                self._fitPage(this);
            });
        this._injections.overrideMethod(proto, '_relayout',
            relayout => function () {
                relayout.call(this);
                self._fitHeight(this);
                self._fitPage(this);
            });
        this._injections.overrideMethod(proto, '_popupLanguageMenu',
            popupLanguageMenu => function (keyActor) {
                // a tap: the next language; after a long press, the menu
                // (opened at the long press, it closed as the finger lifted)
                const menu = keyActor._a13LongPressed;
                keyActor._a13LongPressed = false;
                // (an e-mail or address field: Latin <-> Russian, that field only)
                if (!menu && self._fields.toggleLatin(this))
                    return;
                if (menu || !self._nextSource())
                    popupLanguageMenu.call(this, keyActor);
            });
        this._rebuild();
    }

    // the halves wanted: the tablet turned, the choice on, letters
    _splitWanted(purpose) {
        if (!TABLET || portrait() || !(this._splitSettings?.get_boolean('keyboard-split') ?? true))
            return false;
        const P = Clutter.InputContentPurpose;
        return ![P.PHONE, P.NUMBER, P.DIGITS].includes(purpose);
    }

    destroy() {
        Main.layoutManager.disconnectObject(this);
        this._splitSettings?.disconnectObject(this);
        this._splitSettings = null;
        this._endSlide();
        this._holds.destroy();
        this._holds = null;
        global.stage.disconnect(this._guardId);
        this._voice?.destroy();
        this._voice = null;
        this._words.destroy();
        this._words = null;
        this._edit.destroy();
        this._edit = null;
        this._fields.destroy();
        this._fields = null;
        Main.keyboard?._keyboard?.remove_style_class_name('a13-pad');
        this._injections.clear();
        this._injections = null;
        this._previewKey = null;
        this._preview.destroy();
        this._preview = null;
        St.ThemeContext.get_for_stage(global.stage).get_theme().unload_stylesheet(this._css);
        // (GNOME's own keys made anew; the kept ones go)
        const kb = Main.keyboard?._keyboard;
        if (kb) {
            for (const {layout} of keptLayouts(kb).values()) {
                if (layout !== kb._currentLayout)
                    layout.destroy();
            }
            delete kb._a13Kept;
        }
        this._rebuild();
    }

    _rebuild() {
        const keyboard = Main.keyboard?._keyboard;
        if (!keyboard)
            return;
        keyboard._updateKeys();
        keyboard._relayout();
    }

    // GNOME's KeyboardModel reads resource:///org/gnome/shell/osk-layouts/
    // NAME.json; ours when we have it, and a missing NAME-extended (the
    // terminal's) is NAME itself
    _layoutFile(uri, newForUri) {
        if (!uri.startsWith(LAYOUTS_URI) || !uri.endsWith('.json'))
            return newForUri(uri);
        const name = uri.slice(LAYOUTS_URI.length, -'.json'.length);
        const ours = this._layouts.get_child(`${name}.json`);
        if (ours.query_exists(null))
            return ours;
        const base = name.replace(/-extended$/, '');
        if (base !== name && !resourceExists(name)) {
            const baseOurs = this._layouts.get_child(`${base}.json`);
            if (baseOurs.query_exists(null))
                return baseOurs;
            if (resourceExists(base))
                return newForUri(`${LAYOUTS_URI}${base}.json`);
        }
        return newForUri(uri);
    }

    // GNOME's key (one class for all keys, not exported): a second press
    // before the release (a second finger on a key whose first touch is
    // slot 0: GNOME tests `!this._touchPressSlot`) left the first long
    // press's timer running, and delete then started repeating after the
    // finger was up; a key let go (KeyHolds) ignores its finger's release
    _patchKey(key) {
        const proto = Object.getPrototypeOf(key);
        if (this._keyProto === proto || typeof proto._press !== 'function')
            return;
        this._keyProto = proto;
        this._injections.overrideMethod(proto, '_press', press => function (button, ...args) {
            if (button === this.keyButton && this._pressTimeoutId) {
                GLib.source_remove(this._pressTimeoutId);
                this._pressTimeoutId = 0;
            }
            delete this._a13LetGo;
            return press.call(this, button, ...args);
        });
        this._injections.overrideMethod(proto, '_release', release => function (button, ...args) {
            if (this._a13LetGo) {
                delete this._a13LetGo;
                button?.remove_style_pseudo_class?.('active');
                this._pressed = false;
                return undefined;
            }
            return release.call(this, button, ...args);
        });
    }

    // the keys GNOME has just made, all levels
    _decorate(keyboard) {
        for (const [levelName, page] of Object.entries(keyboard._layers ?? {})) {
            for (const key of page.get_children()) {
                if (!key.keyButton)
                    continue;
                this._patchKey(key);
                const inset = this._insets.get(`${levelName}:${keyChar(key)}`);
                if (inset)
                    this._inset(key, ...inset);
                // shift on (its page; latched too: keyboard.css): a light key
                const icon = key.keyButton.get_child();
                if (levelName.includes('shift') && !levelName.includes('opt') &&
                    icon instanceof St.Icon && icon.icon_name === 'osk-shift-symbolic')
                    key.keyButton.add_style_class_name('a13-shift-on');
                // the space bar, labelled with the language's name
                const label = key.keyButton.get_label?.();
                if (label && [...label].length > 1 && !key.keyButton.has_style_class_name('default-key'))
                    key.keyButton.add_style_class_name('a13-space-key');
                if (keyChar(key)) {
                    key.connect('pressed', () => this._showPreview(key));
                    key.connect('released', () => this._hidePreview(key));
                }
                // typing (keyboardText.js): not a moved cursor; it closes
                // the edit row; the space bar held opens it
                const space = key.keyButton.has_style_class_name('a13-space-key');
                const del = icon instanceof St.Icon && icon.icon_name === 'osk-delete-symbolic';
                key.connect('pressed', () => {
                    this._holds?.press(key, del);
                    tick('key');
                    this._fields?.keyPressed(key);
                    this._edit?.keyPressed(space, del);
                    if (key._keyval === Clutter.KEY_Return)
                        this._words?.wordEnded();
                });
                key.connect('released', () => {
                    this._holds?.released(key);
                    this._fields?.keyReleased(key);
                });
                key.keyButton.connect('notify::mapped', () => {
                    if (!key.keyButton.mapped)
                        this._holds?.letGo(key, 'the key unmapped');
                });
                if (space)
                    this._edit.watchSpace(key);
                // (GNOME makes the keys anew when the text's purpose or the
                // language changes, maybe under the finger)
                key.connect('destroy', () => {
                    this._holds?.gone(key);
                    this._fields?.keyGone(key);
                    this._hidePreview(key);
                    if (this._slide?.key === key)
                        this._endSlide();
                });
                if (key._extendedKeys?.length) {
                    key.connect('long-press', () => this._startSlide(key));
                    key.connect('long-press', () => tick('long-press'));
                } else if (keyChar(key))
                    key.connect('long-press', () => this._hidePreview(key));
                if (key.keyButton.get_child() instanceof St.Icon &&
                    key.keyButton.get_child().icon_name === 'osk-layout-symbolic') {
                    key.connect('long-press', () => (key._a13LongPressed = true));
                    key.connect('long-press', () => tick('long-press'));
                }
            }
        }
    }

    // a key wider than it looks (English a and l): drawn as wide as the
    // others, with a margin (in `left` and `right` keys) that still takes
    // its touches. (A border in the keyboard's colour did that before, but
    // St draws a border's inner corners square.) The key's container takes
    // the touches in the margin and hands them to the key's button, whose
    // handlers (GNOME's) read only the event's type and touch slot; a
    // touch's later events stay with the actor it began on.
    _inset(key, left, right) {
        const button = key.keyButton;
        key.reactive = true;
        for (const signal of ['touch-event', 'button-press-event', 'button-release-event'])
            key.connect(signal, (actor, event) => button.emit(signal, event));
        let id = 0, gone = false;
        // (the keyboard destroyed meanwhile, at the Shell's exit: the key
        // is disposed, the later must not touch it)
        key.connect('destroy', () => {
            gone = true;
            if (id)
                global.compositor.get_laters().remove(id);
            id = 0;
        });
        key.connectObject('notify::width', () => {
            if (id || gone || !key.width)
                return;
            id = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
                id = 0;
                if (gone)
                    return GLib.SOURCE_REMOVE;
                const unit = key.width / (1 + left + right);
                // (in its style: St sets an actor's margins from its
                // style at every restyle, a press's :active too)
                button.set_style(`margin-left: ${Math.round(left * unit)}px; ` +
                    `margin-right: ${Math.round(right * unit)}px;`);
                return GLib.SOURCE_REMOVE;
            });
        }, key);
    }

    _nextSource() {
        const manager = getInputSourceManager();
        const sources = Object.values(manager.inputSources).sort((a, b) => a.index - b.index);
        const current = manager.currentSource;
        if (sources.length < 2 || !current)
            return false;
        // (after the key's own release: the new language's keys would
        // destroy the key GNOME still touches)
        const next = sources[(sources.indexOf(current) + 1) % sources.length];
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            if (manager.currentSource === current)
                next.activate(true);
            return GLib.SOURCE_REMOVE;
        });
        return true;
    }

    _showPreview(key) {
        const char = keyChar(key);
        // a variant's press in the open popup is the key's too
        if (!char || key._boxPointer?.visible)
            return;
        const button = key.keyButton;
        const [x, y] = button.get_transformed_position();
        const [width, height] = button.get_transformed_size();
        const w = Math.round(width * PREVIEW_SCALE);
        const h = Math.round(Math.min(height, width * 1.6) * 1.1);
        const stage = global.stage;
        this._preview.child.text = char;
        this._preview.set_size(w, h);
        this._preview.set_position(
            Math.round(Math.clamp(x + (width - w) / 2, 0, stage.width - w)),
            Math.round(Math.max(0, y - h - PREVIEW_GAP)));
        Main.layoutManager.uiGroup.set_child_above_sibling(this._preview, null);
        this._preview.show();
        this._previewKey = key;
    }

    _hidePreview(key) {
        if (this._previewKey !== key)
            return;
        this._previewKey = null;
        this._preview?.hide();
    }

    // GNOME opens the variants after this (the signal comes first) and
    // waits for a tap on one; here the finger that held the key picks one
    // by sliding and lifting
    _startSlide(key) {
        this._hidePreview(key);
        this._endSlide();
        // the variants at once, without GNOME's (or unfold.js's) animation
        key._ensureExtendedKeysPopup();
        const box = key._boxPointer;
        if (box && !box._a13Instant) {
            box._a13Instant = true;
            const proto = BoxPointer.BoxPointer.prototype;
            box.open = (_animate, onComplete) =>
                proto.open.call(box, BoxPointer.PopupAnimation.NONE, onComplete);
            box.close = (_animate, onComplete) =>
                proto.close.call(box, BoxPointer.PopupAnimation.NONE, onComplete);
        }
        this._slide = {
            key,
            slot: key._touchPressSlot ?? null,
            pick: null,
            id: global.stage.connect('captured-event', (_actor, event) => this._onSlideEvent(event)),
        };
        // the variant above the finger as soon as the variants are laid out
        const [x, y] = key.keyButton.get_transformed_position();
        const [w, h] = key.keyButton.get_transformed_size();
        this._slide.x = x + w / 2;
        this._slide.y = y + h / 2;
        let tries = 10;
        this._slide.timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            if (!this._slide || this._slide.key !== key)
                return GLib.SOURCE_REMOVE;
            if (!this._laidOut() && --tries > 0)
                return GLib.SOURCE_CONTINUE;
            this._slide.timeoutId = 0;
            this._pickAt(this._slide.x, this._slide.y);
            return GLib.SOURCE_REMOVE;
        });
    }

    _laidOut() {
        return this._variants().every(v => Number.isFinite(v.get_transformed_position()[0]));
    }

    _endSlide() {
        if (!this._slide)
            return;
        global.stage.disconnect(this._slide.id);
        if (this._slide.timeoutId)
            GLib.source_remove(this._slide.timeoutId);
        this._setPick(null);
        this._slide = null;
    }

    _variants() {
        const box = this._slide?.key.keyButton._extendedKeys;
        return box ? box.get_children() : [];
    }

    _setPick(button) {
        const slide = this._slide;
        if (!slide || slide.pick === button)
            return;
        slide.pick?.remove_style_class_name('a13-picked');
        slide.pick = button;
        button?.add_style_class_name('a13-picked');
    }

    // the variant nearest to x, while the finger stays near the key and the
    // variants
    _pickAt(x, y) {
        const variants = this._variants();
        const keyButton = this._slide.key.keyButton;
        const [, keyY] = keyButton.get_transformed_position();
        const [, keyH] = keyButton.get_transformed_size();
        const top = Math.min(keyY, ...variants.map(v => v.get_transformed_position()[1]));
        const slack = keyH * VARIANTS_SLACK;
        if (!variants.length || y > keyY + keyH + slack || y < top - slack) {
            this._setPick(null);
            return;
        }
        let best = null, bestDistance = Infinity;
        for (const variant of variants) {
            const [vx] = variant.get_transformed_position();
            const [vw] = variant.get_transformed_size();
            const distance = Math.abs(vx + vw / 2 - x);
            if (distance < bestDistance) {
                best = variant;
                bestDistance = distance;
            }
        }
        this._setPick(best);
    }

    _onSlideEvent(event) {
        const slide = this._slide;
        const type = event.type();
        const touch = type === Clutter.EventType.TOUCH_UPDATE || type === Clutter.EventType.TOUCH_END ||
            type === Clutter.EventType.TOUCH_CANCEL;
        const pointer = type === Clutter.EventType.MOTION || type === Clutter.EventType.BUTTON_RELEASE;
        if (!touch && !pointer)
            return Clutter.EVENT_PROPAGATE;
        if (touch && slide.slot !== null &&
            event.get_event_sequence()?.get_slot() !== slide.slot)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        slide.x = x;
        slide.y = y;
        if (this._laidOut())
            this._pickAt(x, y);
        if (type === Clutter.EventType.TOUCH_UPDATE || type === Clutter.EventType.MOTION)
            return Clutter.EVENT_STOP;
        // lifted: the picked variant, or none (the variants close)
        const {key, pick} = slide;
        this._endSlide();
        if (pick && type !== Clutter.EventType.TOUCH_CANCEL)
            key._release(pick, pick.extendedKey);
        else
            key._hideSubkeys();
        key._pressed = false;
        return Clutter.EVENT_STOP;
    }

    // the halves just made (splitRows): each level's gap on its page, the
    // gap's keys invisible and deaf, the halves' key a square key with an
    // icon that joins them
    _finishSplit(keyboard, gaps) {
        for (const [levelName, page] of Object.entries(keyboard._layers ?? {}))
            page._a13Gap = gaps.get(levelName) ?? 0;
        for (const page of Object.values(keyboard._layers ?? {})) {
            for (const key of page.get_children()) {
                const label = key.keyButton?.get_label?.();
                if (label === GAP_KEY) {
                    key.opacity = 0;
                    key.reactive = false;
                    key.keyButton.reactive = false;
                } else if (label === HALVES_KEY) {
                    key.keyButton.set_child(new St.Icon({gicon: JOIN_ICON}));
                    key.keyButton.accessible_name = _('Join');
                    key.keyButton.add_style_class_name('a13-halves-key');
                    // (the keys are made anew: after the release is over)
                    key.connect('released', () => GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                        this._splitSettings?.set_boolean('keyboard-split', false);
                        return GLib.SOURCE_REMOVE;
                    }));
                    this._square(key);
                }
            }
        }
    }

    // a key's visible part square, in the middle of its place (the rest
    // of its place is the gap's: no touch there)
    _square(key) {
        const button = key.keyButton;
        let id = 0, gone = false;
        key.connect('destroy', () => {
            gone = true;
            if (id)
                global.compositor.get_laters().remove(id);
            id = 0;
        });
        const fit = () => {
            if (id || gone || !key.width || !key.height)
                return;
            id = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
                id = 0;
                if (gone)
                    return GLib.SOURCE_REMOVE;
                // (keyboard.css: the key's border, 3 at the sides, 4 above and under)
                const side = Math.max(0, Math.round((key.width - key.height + 2) / 2));
                button.set_style(`margin-left: ${side}px; margin-right: ${side}px;`);
                return GLib.SOURCE_REMOVE;
            });
        };
        key.connectObject('notify::width', fit, 'notify::height', fit, key);
    }

    // the tablet turned: the halves' key in the strip (join or split);
    // whether the keys shown are the halves
    _halves(keyboard) {
        if (!TABLET)
            return false;
        const split = !portrait() && !!keyboard._currentLayout?._a13Split;
        this._edit?.setHalves(portrait() ? null : split ? 'split' : 'joined',
            () => this._splitSettings?.set_boolean('keyboard-split', !split));
        return split;
    }

    // the keyboard's height for its rows
    _fitHeight(keyboard) {
        this._halves(keyboard);
        const monitor = Main.layoutManager.keyboardMonitor;
        const rows = keyboard._currentPage?.getRatio()[1] ?? 4;
        if (!monitor)
            return;
        const node = keyboard.get_theme_node();
        // (a height set is the actor's minimum too: GNOME's own clamp kept
        // the last one, the turned screen's keyboard was the portrait one's
        // height, cut to half the screen)
        keyboard.height = -1;
        const [minHeight] = keyboard.get_preferred_height(-1);
        // the strip over the keys (the edit row): upright it comes on top
        // and the keys keep their height; turned, the keys give it room
        // (the apps keep theirs: a window made shorter than it can be
        // lost its text focus, and with it the keyboard)
        let height;
        if (portrait()) {
            height = monitor.height * (PORTRAIT_SHARE[rows] ?? PORTRAIT_SHARE[4]);
            // over the bar: the corners' padding is not needed, the keys
            // keep their height
            height -= CORNER_PADDING - node.get_padding(St.Side.BOTTOM);
            height += this._edit?.height() ?? 0;
        } else {
            height = rows * LANDSCAPE_ROW + node.get_vertical_padding();
            // (the words' strip or the microphone key stays while typing:
            // added, up to the cap; the edit row alone still takes its
            // room from the keys; split, the strip is in the gap)
            if (this._edit?.barOn && !keyboard._currentLayout?._a13Split)
                height += this._edit.height();
            height = Math.min(height, monitor.height * LANDSCAPE_MAX);
        }
        keyboard.height = Math.round(Math.clamp(height, Math.min(minHeight, monitor.height / 2),
            monitor.height / 2));
        keyboard._a13Rows = rows;
    }

    // turned, the keys wider than tall; a new number of rows, a new height
    _fitPage(keyboard) {
        const page = keyboard._currentPage;
        if (!page)
            return;
        const [cols, rows] = page.getRatio();
        if (keyboard._a13Rows !== undefined && keyboard._a13Rows !== rows) {
            keyboard._a13Rows = rows;
            keyboard._relayout();
            return;
        }
        // the rows as wide as the screen (GNOME keeps the keys' aspect and
        // centres the rows: turned, or a number pad): turned, the keys are
        // wider than tall
        let [width, height] = [cols, rows];
        const monitor = Main.layoutManager.keyboardMonitor;
        // the tablet turned: the strip in the halves' gap
        const split = this._halves(keyboard);
        if (TABLET && monitor) {
            // (the gap less half a key at each side; above the bottom row,
            // where the halves' key is)
            const node = keyboard.get_theme_node();
            const gap = split ? page._a13Gap ?? 0 : 0;
            const unit = (monitor.width - node.get_horizontal_padding()) / cols;
            const row = (keyboard.height - node.get_vertical_padding()) / rows;
            this._edit?.float(gap > 1 ? unit * (gap - 1) : 0, Math.max(0, row));
        }
        if (monitor && keyboard.height > 0) {
            const node = keyboard.get_theme_node();
            width = monitor.width - node.get_horizontal_padding();
            height = Math.max(1, keyboard.height - node.get_vertical_padding() - (this._edit?.height() ?? 0));
            // (a hair over the space it gets: never narrower than it)
            width *= 1.002;
        }
        keyboard._aspectContainer.setRatio(width, height);
        keyboard._emojiSelection.setRatio(width, height);
    }
}

// the keyboard's room: a strut as tall as the keyboard at the screen's
// bottom while the keyboard is up for an app's text (see the top). The
// seam is kept in step with the apps: the keyboard shows in the frame the
// maximized windows of the screen come back shortened (no gap under them
// while it slides, no app hidden under it), and when it goes, those
// windows get their full height back first and the keyboard slides down
// over them.
const SHOW_WAIT = 300;  // ms at most for the windows to shorten
const HIDE_WAIT = 300;  // ms at most for them to grow back
const SETTLE = 700;     // ms for a window that would not shorten to settle back, or one moved into the work area
const REFIT = 500;      // ms after the room goes: a maximized window still short is made full
const REFIT_LATE = 1600; // ... and again (a window that mapped late: Chrome)
const BORN_FOR = 10000;  // ms: a window made while the room was up is watched this long after it goes

// what a lifted modal dialog drops, in this order, when the room above
// the keys is too small for it (polkit: the user's picture and name; any
// dialog: its description)
const COMPACT = ['polkit-dialog-user-layout', 'message-dialog-description', 'prompt-dialog-null-label'];

// the actors under `actor` with that style class
function styled(actor, name, found = []) {
    if (!actor)
        return found;
    if (actor.has_style_class_name?.(name))
        found.push(actor);
    for (const child of actor.get_children())
        styled(child, name, found);
    return found;
}

function bottomOf(window) {
    const r = window.get_frame_rect();
    return r.y + r.height;
}

// fn() with actor.ease() done at once (GNOME's keyboard slide made a jump)
function instantly(actor, fn) {
    actor.ease = function (params) {
        const {onComplete, onStopped, duration: _d, mode: _m, delay: _l, ...props} = params;
        for (const name of Object.keys(props))
            this.remove_transition(name.replaceAll('_', '-'));
        Object.assign(this, props);
        onComplete?.();
        onStopped?.(true);
    };
    try {
        fn();
    } finally {
        delete actor.ease;
    }
}

export class KeyboardRoom {
    constructor() {
        this._strut = new St.Widget({name: 'a13KeyboardRoom', reactive: false});
        this._tracked = false;
        this._tall = null;
        this._failed = new WeakMap();
        this._settleUntil = 0;
        this._trackers = new Set();
        this._top = 0;
        this._showing = false;  // the strut is up, the keyboard waits for the windows
        this._hiding = false;   // the strut is gone, the keyboard waits for the windows
        this._wait = null;
        this._lift = 0;         // the bar's height under the keyboard
        this._pinned = null;    // the window the bar's button showed it for
        this._refitId = 0;
        this._lateId = 0;
        this._born = new Map();    // window made while the room was up -> when the room went (or 0)
        this._modals = new Set();  // the Shell's modal dialogs open (back.js)
        this._injections = new InjectionManager();
        const room = this;
        // GNOME's slide of the focused window: not for a maximized one,
        // which the room resizes
        this._injections.overrideMethod(OSK.Keyboard.prototype, '_setFocusWindow',
            setFocusWindow => function (window) {
                setFocusWindow.call(this, window && room._resizes(window) ? null : window);
            });
        this._injections.overrideMethod(OSK.Keyboard.prototype, '_animateShow',
            animateShow => function () {
                room._show(this, animateShow);
            });
        this._injections.overrideMethod(OSK.Keyboard.prototype, '_animateHide',
            animateHide => function () {
                room._hide(this, animateHide);
            });
        for (const name of ['open', 'close', '_onKeyboardStateChanged']) {
            this._injections.overrideMethod(OSK.Keyboard.prototype, name,
                original => function (...args) {
                    if (debugging()) {
                        debug(`keyboard.${name}(${args.filter(a => typeof a !== 'object').join(',')}) ` +
                            `visible ${this._keyboardVisible} requested ${this._keyboardRequested}, ${focusText()}, from ${callers()}`);
                    }
                    // an Android window: its own keyboard (see the top)
                    if (name === 'open' && room._android()) {
                        debug(`keyboard room: not for an Android window (${focusText()}, from ${callers()})`);
                        return undefined;
                    }
                    // shown by the bar's button: the app's "panel off" does
                    // not hide it (see the top)
                    if (name === '_onKeyboardStateChanged' && args[1] === Clutter.InputPanelState.OFF &&
                        room._isPinned()) {
                        debug('keyboard room: shown by the button, the app\'s panel off ignored');
                        return undefined;
                    }
                    return original.apply(this, args);
                });
        }
        const sync = () => this._sync();
        Main.keyboard.connectObject('visibility-changed', () => {
            if (!Main.keyboard.visible && !Main.keyboard._keyboard?._keyboardRequested)
                this._pinned = null;
            this._sync();
        }, this);
        // another window: no longer pinned; the overview, the lock screen:
        // closed (the app keeps the focus under them: nothing else would)
        global.display.connectObject('notify::focus-window', () => {
            if (this._pinned && global.display.focus_window !== this._pinned)
                this._pinned = null;
            // an Android window: its own keyboard, ours down at once
            const keyboard = Main.keyboard._keyboard;
            if (keyboard && (keyboard._keyboardRequested || keyboard._keyboardVisible) && this._android()) {
                debug(`keyboard room: an Android window took the focus, the keyboard goes down (${focusText()})`);
                keyboard.close(true);
            }
        }, this);
        const unpin = () => {
            if (!this._pinned)
                return;
            this._pinned = null;
            Main.keyboard._keyboard?.close(true);
        };
        Main.overview.connectObject('showing', unpin, this);
        Main.sessionMode.connectObject('updated', () => Main.sessionMode.isLocked && unpin(), this);
        global.stage.connectObject('notify::key-focus', sync, this);
        Main.overview.connectObject('showing', sync, 'hidden', sync, this);
        Main.layoutManager.connectObject('monitors-changed', sync, this);
        Main.layoutManager.keyboardBox.connectObject('notify::height', sync, this);
        Main.sessionMode.connectObject('updated', sync, this);
        // a window made while the room is up was sized to it (see _refitSoon)
        global.display.connectObject('window-created', (_display, window) => this._onCreated(window), this);
        // the screens with an Android window: no room in their work area
        this._injections.overrideMethod(Main.layoutManager, '_updateRegions',
            updateRegions => function (...args) {
                const spared = room._spareAndroid();
                try {
                    return updateRegions.call(this, ...args);
                } finally {
                    for (const workspace of spared)
                        delete workspace.set_builtin_struts;
                }
            });
        // the Shell's modal dialogs (polkit): lifted above the keys
        this._modalHook = onShellModal((dialog, what) => {
            if (what === 'open') {
                this._modals.add(dialog);
                dialog.connectObject('destroy', () => this._modals.delete(dialog), this);
            } else {
                this._modals.delete(dialog);
                dialog.disconnectObject(this);
                this._unlift(dialog);
            }
            this._liftSoon();
        });
        this._sync();
    }

    destroy() {
        this._endWait(false);
        offShellModal(this._modalHook);
        for (const dialog of this._modals) {
            dialog.disconnectObject(this);
            this._unlift(dialog);
        }
        this._modals.clear();
        for (const id of [this._refitId, this._lateId, this._liftId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._refitId = this._lateId = this._liftId = 0;
        for (const window of this._born.keys())
            window.disconnectObject(this);
        this._born.clear();
        for (const tracker of this._trackers)
            delete tracker.emit;
        this._trackers.clear();
        Main.keyboard.disconnectObject(this);
        global.stage.disconnectObject(this);
        global.display.disconnectObject(this);
        Main.overview.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        Main.layoutManager.keyboardBox.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        this._injections.clear();
        this._pinned = null;
        this._setLift(0);
        if (this._tracked)
            Main.layoutManager.removeChrome(this._strut);
        this._strut.destroy();
        this._strut = null;
    }

    // the room's top edge if the keyboard were up now
    _roomTop() {
        const monitor = Main.layoutManager.keyboardMonitor;
        const height = Math.round(Main.layoutManager.keyboardBox.height);
        return monitor && height > 0 ? monitor.y + monitor.height - height - this._lift : null;
    }

    // the keyboard over the bar in the session (the bar is shown there)
    _setLift(lift) {
        if (exiting)
            return;
        const box = Main.layoutManager.keyboardBox;
        if (lift === this._lift && box.translation_y === -lift)
            return;
        this._lift = lift;
        box.translation_y = -lift;
        if (lift) {
            box.add_style_class_name('a13-over-bar');
            // what slides down goes behind the bar's top edge
            box.set_clip(0, -10000, 10000, 10000);
        } else {
            box.remove_style_class_name('a13-over-bar');
            box.remove_clip();
        }
    }

    // GNOME's struts are about to be set on every screen: those with an
    // Android window get them without the room's (the strut at the bottom
    // where the room is); returns those screens
    _spareAndroid() {
        if (!this._tracked || exiting)
            return [];
        const [, y] = this._strut.get_transformed_position();
        const top = Math.round(y);
        const isRoom = strut => strut.side === Meta.Side.BOTTOM && strut.rect.y === top;
        const spared = [];
        const manager = global.workspace_manager;
        for (let i = 0; i < manager.n_workspaces; i++) {
            const workspace = manager.get_workspace_by_index(i);
            if (!workspace.list_windows().some(w => isAndroid(w) && !w.minimized))
                continue;
            const set = Meta.Workspace.prototype.set_builtin_struts;
            workspace.set_builtin_struts = struts => set.call(workspace, struts.filter(st => !isRoom(st)));
            spared.push(workspace);
        }
        if (spared.length)
            debug(`keyboard room: not in the work area of ${spared.length} screen(s) with an Android window`);
        return spared;
    }

    // an Android window has the focus and no Shell field is in front
    _android() {
        return androidInFront() && !(global.stage.key_focus instanceof Clutter.Text);
    }

    _isPinned() {
        const keyboard = Main.keyboard._keyboard;
        return !!this._pinned && global.display.focus_window === this._pinned &&
            !!keyboard && (keyboard._keyboardRequested || keyboard._keyboardVisible);
    }

    // the bar's keyboard button: shown now when hidden (for any app, also
    // one that never asks), else hidden; 'show', 'hide' or why neither
    toggle() {
        const keyboard = Main.keyboard._keyboard;
        if (!keyboard)
            return 'no keyboard (no touchscreen used yet)';
        if (keyboard._keyboardRequested || keyboard._keyboardVisible) {
            this._pinned = null;
            // (at once: GNOME's close waits 300 ms first)
            keyboard.close(true);
            return 'hide';
        }
        if (this._android())
            return 'not for an Android window (its own keyboard)';
        const window = global.display.focus_window;
        Main.layoutManager.keyboardIndex = window && window.get_monitor() >= 0
            ? window.get_monitor() : Main.layoutManager.primaryIndex;
        this._pinned = window;
        // (at once: GNOME's open waits 300 ms first, and a close meanwhile
        // drops it: that lost new7's short swipe its keyboard)
        keyboard.open(true);
        return 'show';
    }

    // a window that would not take the room's height: when it was asked
    // to, the app kept a taller size of its own and mutter moved it (seen
    // with a window whose smallest height is more than the room; GTK's own
    // apps take any height once maximized, so this is told by trying, not
    // by the smallest size the app gives). Such a window keeps GNOME's way
    // (the keyboard over it, the window slid up when the text is under it)
    // for that room and any smaller one.
    _fits(window, top) {
        const failed = this._failed.get(window);
        return failed === undefined || top > failed;
    }

    // the room resizes this window (and GNOME's slide leaves it alone)
    _resizes(window) {
        const top = this._roomTop();
        return window.is_maximized?.() && !window.is_fullscreen() && top !== null &&
            window.get_monitor() === Main.layoutManager.keyboardIndex &&
            this._windows().every(w => this._fits(w, top));
    }

    // the maximized windows the room resizes: on the keyboard's screen
    _windows() {
        const index = Main.layoutManager.keyboardIndex;
        return global.workspace_manager.get_active_workspace().list_windows()
            .filter(w => w.get_monitor() === index && !w.minimized &&
                w.is_maximized?.() && !w.is_fullscreen() && w.get_compositor_private());
    }

    // GNOME's keyboard is about to slide up
    _show(keyboard, animateShow) {
        if (this._showing)
            return;
        this._endWait(false);
        this._hiding = false;
        this._showing = true;
        Frames.begin('keyboard show');
        this._sync();
        const top = this._top;
        const late = this._tracked ? this._windows().filter(w => bottomOf(w) > top) : [];
        if (!late.length) {
            this._showing = false;
            animateShow.call(keyboard);
            Frames.end('keyboard show');
            this._sync();
            this._afterShown(keyboard);
            return;
        }
        this._guard(keyboard);
        const before = new Map(late.map(w => [w, w.get_frame_rect()]));
        const done = w => {
            const r = w.get_frame_rect(), b = before.get(w);
            if (r.y === b.y && r.y + r.height <= top)
                return true;
            if (r.y === b.y && r.height === b.height && r.width === b.width)
                return false;  // not yet
            this._failed.set(w, top);
            return true;
        };
        this._waitFor(late, done, SHOW_WAIT, (ms, ready) => {
            this._showing = false;
            Frames.end('keyboard show');
            const failed = late.filter(w => !this._fits(w, top));
            if (failed.length) {
                // back to their full size; the moves that come of it are ours
                this._settleUntil = GLib.get_monotonic_time() + SETTLE * 1000;
                this._sync();
                if (keyboard._keyboardRequested && !keyboard._keyboardVisible) {
                    animateShow.call(keyboard);
                    const tracker = keyboard._focusTracker;
                    if (tracker?.currentWindow && tracker.getCurrentRect?.())
                        keyboard._onFocusPositionChanged?.(tracker);
                }
                debug(`keyboard room: none, ${failed.map(w => w.get_wm_class()).join(', ')} would not be ${top - before.get(failed[0]).y} pt tall`);
                return;
            }
            if (keyboard._keyboardRequested && !keyboard._keyboardVisible) {
                instantly(keyboard, () => animateShow.call(keyboard));
                debug(`keyboard room: shown ${ms} ms after the strut (${ready ? 'windows ready' : 'timed out'})`);
            }
            this._sync();
            this._afterShown(keyboard);
        });
    }

    // Up, for a field that had the focus before (no new focus, no new
    // caret place: GNOME's slide never looked): a focused window the room
    // does not shorten (not maximized, or too tall for it: Chatty turned)
    // is slid up by GNOME's rule now, if its caret is under the keys
    _afterShown(keyboard) {
        this._liftSoon();
        // a maximized window mutter left under the keys although the room
        // is up (seen: Chatty turned, 459 pt tall over a 189 pt work area,
        // no resize at all): given the work area now
        if (this._tracked && keyboard._keyboardVisible) {
            const area = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.keyboardIndex);
            for (const w of this._windows()) {
                if (bottomOf(w) <= this._top || !this._fits(w, this._top))
                    continue;
                const r = w.get_frame_rect();
                debug(`keyboard room: ${w.get_wm_class()} #${w.get_id()} left ${r.height} pt tall under the keys, given ${area.height}`);
                this._strutMoved();
                w.move_resize_frame(false, area.x, area.y, area.width, area.height);
            }
        }
        const window = global.display.focus_window;
        if (!window || !keyboard._keyboardVisible)
            return;
        const resized = this._tracked && this._resizes(window);
        const r = window.get_frame_rect();
        debug(`keyboard room: up for ${window.get_wm_class()} #${window.get_id()} ${r.x},${r.y} ${r.width}x${r.height}, ` +
            `${resized ? 'resized by the room' : `not by the room (maximized ${window.is_maximized?.()}, room ${this._tracked}, fits ${this._fits(window, this._top)})`}`);
        if (resized)
            return;
        const tracker = keyboard._focusTracker;
        if (tracker?.currentWindow === window && tracker.getCurrentRect?.())
            keyboard._onFocusPositionChanged?.(tracker);
    }

    // GNOME's keyboard closes when the focused window moves: not for the
    // moves the room makes (a window that would not take its height)
    _guard(keyboard) {
        const tracker = keyboard._focusTracker;
        if (!tracker || this._trackers.has(tracker))
            return;
        const room = this;
        const emit = tracker.emit;
        tracker.emit = function (name, ...args) {
            if (name === 'window-moved' &&
                (room._showing || GLib.get_monotonic_time() < room._settleUntil)) {
                debug('keyboard room: a move of ours, the keyboard stays');
                return undefined;
            }
            return emit.call(this, name, ...args);
        };
        this._trackers.add(tracker);
    }

    // GNOME's keyboard is about to slide down
    _hide(keyboard, animateHide) {
        if (this._hiding)
            return;
        if (this._showing) {
            // closed before it showed (GNOME does not call this then)
            this._endWait(false);
            this._showing = false;
            Frames.end('keyboard show');
        }
        const top = this._top;
        const short = this._tracked && keyboard._keyboardVisible
            ? this._windows().filter(w => bottomOf(w) <= top) : [];
        Frames.begin('keyboard hide');
        this._liftSoon();
        if (!short.length) {
            animateHide.call(keyboard);
            Frames.end('keyboard hide');
            this._sync();
            return;
        }
        this._hiding = true;
        this._sync();
        this._waitFor(short, w => bottomOf(w) > top, HIDE_WAIT, (ms, ready) => {
            this._hiding = false;
            Frames.end('keyboard hide');
            if (keyboard._keyboardRequested && keyboard._keyboardVisible) {
                // asked for again meanwhile: it stays, so does its room
                this._sync();
                return;
            }
            animateHide.call(keyboard);
            debug(`keyboard room: hidden ${ms} ms after the strut went (${ready ? 'windows ready' : 'timed out'})`);
            this._sync();
        });
    }

    // the room changes the work area: mutter moves a window that is not
    // maximized (a dialog, the portal's file chooser) into it, up over the
    // keyboard and back down after. GNOME's keyboard would close on such a
    // move of the focused window (seen: the save dialog's name field got
    // the keyboard for a third of a second): the moves of the next moment
    // are ours
    _strutMoved() {
        this._settleUntil = Math.max(this._settleUntil, GLib.get_monotonic_time() + SETTLE * 1000);
        const keyboard = Main.keyboard._keyboard;
        if (keyboard)
            this._guard(keyboard);
    }

    // An app opened while the room was up (from a link, a notification,
    // the dash over an app with the keyboard) was maximized into the
    // shorter work area; when the room went, mutter left it short (seen:
    // Settings 773 of 1123 points until it was closed). Made full here.
    // Windows made while the room was up (Chrome started from Chatty with
    // the keyboard up kept the room's height; Clocks opened over Weather's
    // keyboard) are watched for a while after the room goes: made full
    // when they map or settle short. Also every maximized window, on any
    // workspace, that stayed short.
    _refitSoon() {
        const went = GLib.get_monotonic_time() / 1000;
        for (const [window, when] of this._born) {
            if (!when)
                this._born.set(window, went);
        }
        for (const id of [this._refitId, this._lateId]) {
            if (id)
                GLib.source_remove(id);
        }
        const refit = () => {
            if (!this._tracked)
                this._refit();
            return GLib.SOURCE_REMOVE;
        };
        this._refitId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REFIT, () => {
            this._refitId = 0;
            return refit();
        });
        this._lateId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REFIT_LATE, () => {
            this._lateId = 0;
            return refit();
        });
    }

    _onCreated(window) {
        // (an Android window on a screen while the room is up: that
        // screen's struts again, without the room)
        if (this._tracked) {
            const id = window.connect('shown', () => {
                window.disconnect(id);
                if (this._tracked && isAndroid(window))
                    Main.layoutManager._queueUpdateRegions();
            });
        }
        if (!this._tracked && GLib.get_monotonic_time() >= this._settleUntil)
            return;
        this._born.set(window, 0);
        const late = () => {
            const went = this._born.get(window);
            if (went && !this._tracked && GLib.get_monotonic_time() / 1000 - went < BORN_FOR)
                this._refitSoon();
        };
        window.connectObject('unmanaged', () => {
            window.disconnectObject(this);
            this._born.delete(window);
        }, 'shown', late, 'notify::maximized-vertically', late, this);
    }

    _refit() {
        const nowMs = GLib.get_monotonic_time() / 1000;
        for (const [window, went] of this._born) {
            if (went && nowMs - went > BORN_FOR) {
                window.disconnectObject(this);
                this._born.delete(window);
            }
        }
        for (const w of global.display.list_all_windows()) {
            if (w.minimized || w.is_fullscreen() || !w.get_compositor_private() || w.get_monitor() < 0)
                continue;
            const born = this._born.has(w);
            const maximized = w.is_maximized?.();
            if (!maximized && !(born && w.get_window_type() === Meta.WindowType.NORMAL &&
                !w.get_transient_for() && w.can_maximize()))
                continue;
            const area = Main.layoutManager.getWorkAreaForMonitor(w.get_monitor());
            const r = w.get_frame_rect();
            const bottom = area.y + area.height;
            if (r.width === 0 || r.height === 0 || r.y + r.height >= bottom - 1 || r.y >= bottom)
                continue;
            debug(`keyboard room: ${w.get_wm_class()} #${w.get_id()} stayed ${r.height} pt tall` +
                `${born ? ' (made while the room was up)' : ''}, made full`);
            if (maximized)
                w.move_resize_frame(false, area.x, area.y, area.width, area.height);
            else
                w.maximize();
        }
    }

    // --- the Shell's modal dialogs (polkit) above the keys: the dialog's
    // place ends at the keyboard's top; with too little room, the user's
    // picture and name go (the field and the buttons stay)
    _liftSoon() {
        if (exiting || this._liftId || !this._modals.size)
            return;
        this._liftId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._liftId = 0;
            for (const dialog of this._modals)
                this._liftModal(dialog);
            return GLib.SOURCE_REMOVE;
        });
    }

    _liftModal(dialog) {
        if (exiting)
            return;
        const bin = dialog._backgroundBin;
        const monitor = Main.layoutManager.keyboardMonitor;
        if (!bin || !monitor)
            return;
        const keyboard = Main.keyboard._keyboard;
        const up = !!keyboard && (keyboard._keyboardVisible || keyboard._keyboardRequested) &&
            Main.layoutManager.keyboardBox.height > 0;
        const top = monitor.y + monitor.height - Main.layoutManager.keyboardBox.height - this._lift;
        const [, y] = bin.get_transformed_position();
        const [, height] = bin.get_transformed_size();
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const under = up ? Math.max(0, Math.round(y + height - top)) : 0;
        if (under === (dialog._a13Under ?? 0))
            return;
        dialog._a13Under = under;
        bin.set_style(under ? `padding-bottom: ${(under / scale).toFixed(1)}px;` : null);
        // too little room: no picture and name, then no description (the
        // title, the field and the buttons stay)
        const room = height - under;
        const layout = dialog.dialogLayout;
        let dropped = 0;
        this._uncompact(dialog);
        const fits = () => !under || !layout || layout.get_preferred_height(bin.width)[1] <= room;
        if (!fits()) {
            // (keyboard.css: smaller paddings, 48-point buttons)
            layout._dialog?.add_style_class_name('a13-compact');
            dropped++;
        }
        for (const name of COMPACT) {
            if (fits())
                break;
            for (const actor of styled(layout, name)) {
                if (!actor.visible)
                    continue;
                actor._a13Dropped = true;
                actor.visible = false;
            }
            dropped++;
        }
        debug(`keyboard room: modal ${dialog.constructor.name} lifted ${under} pt${dropped ? `, compact ${dropped}` : ''}`);
    }

    _unlift(dialog) {
        if (!dialog._a13Under)
            return;
        dialog._a13Under = 0;
        dialog._backgroundBin?.set_style(null);
        this._uncompact(dialog);
    }

    _uncompact(dialog) {
        dialog.dialogLayout?._dialog?.remove_style_class_name('a13-compact');
        for (const name of COMPACT) {
            for (const actor of styled(dialog.dialogLayout, name)) {
                if (!actor._a13Dropped)
                    continue;
                delete actor._a13Dropped;
                actor.visible = true;
            }
        }
    }

    _waitFor(windows, ready, timeout, then) {
        const start = GLib.get_monotonic_time();
        const wait = {windows, ids: [], timer: 0, then: null};
        const check = () => {
            if (windows.every(w => !w.get_compositor_private() || ready(w)))
                this._endWait(true);
        };
        wait.then = done => then(Math.round((GLib.get_monotonic_time() - start) / 1000), done);
        for (const w of windows)
            wait.ids.push(w.connect('size-changed', check), w.connect('unmanaged', check));
        wait.timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeout, () => {
            wait.timer = 0;
            this._endWait(false, true);
            return GLib.SOURCE_REMOVE;
        });
        this._wait = wait;
        check();
    }

    // ready: the windows did it; timedOut: carry on anyway; else dropped
    _endWait(ready, timedOut = false) {
        const wait = this._wait;
        if (!wait)
            return;
        this._wait = null;
        wait.windows.forEach((w, i) => {
            w.disconnect(wait.ids[2 * i]);
            w.disconnect(wait.ids[2 * i + 1]);
        });
        if (wait.timer)
            GLib.source_remove(wait.timer);
        if (ready || timedOut)
            wait.then(ready);
    }

    _sync() {
        if (exiting)
            return;
        const visible = Main.keyboard.visible;
        if (!visible || Main.sessionMode.isLocked)
            this._setLift(Main.sessionMode.isLocked || Main.sessionMode.isGreeter ? 0 : BAR_HEIGHT);
        const monitor = Main.layoutManager.keyboardMonitor;
        const box = Math.round(Main.layoutManager.keyboardBox.height);
        const height = box + this._lift;
        const focus = global.stage.key_focus;
        const forApp = !focus || focus === global.stage;
        const up = this._showing || (!!visible && !this._hiding);
        let want = up && forApp && !Main.overview.visible &&
            !Main.sessionMode.isLocked && !!monitor && box > 0;
        if (want) {
            const top = monitor.y + monitor.height - height;
            const tall = this._windows().find(w => !this._fits(w, top));
            if (tall) {
                if (this._tall !== tall)
                    debug(`keyboard room: none, ${tall.get_wm_class()} would not be ${top - tall.get_frame_rect().y} pt tall`);
                this._tall = tall;
                want = false;
            }
        }
        if (!up)
            this._tall = null;
        if (want) {
            const top = monitor.y + monitor.height - height;
            if (!this._tracked || top !== this._top || this._strut.width !== monitor.width)
                this._strutMoved();
            this._top = top;
            this._strut.set_position(monitor.x, this._top);
            this._strut.set_size(monitor.width, height);
            if (!this._tracked)
                Main.layoutManager.addChrome(this._strut, {affectsStruts: true});
        } else if (this._tracked) {
            this._strutMoved();
            Main.layoutManager.removeChrome(this._strut);
            this._refitSoon();
        }
        if (want !== this._tracked)
            debug(`keyboard room ${want ? `${height} pt` : 'none'} (keyboard ${Main.keyboard.visible ? 'up' : 'down'}), ${focusText()}`);
        this._tracked = want;
        this._liftSoon();
    }
}

// An app's popup that grabs the input (a GTK popover: GNOME Weather's
// "search by city") and the keyboard. While such a popup is open, mutter
// holds an input-only grab of the stage for the app: every event goes to
// it, and a touch that ends outside the app's surfaces (on the keyboard,
// the bar, the top panel) ends that grab in mutter, which then dismisses
// the popups it grabbed (meta_wayland_popup_grab_finish). So GNOME's
// keyboard was no use under a popover (its first key closed it), and an
// app could be killed: a touch on the popover's entry gives GTK's text
// handle, a popup of the popover that does not grab; mutter unmapped the
// popover under it and, for its own dismissal, posted "destroyed popup not
// top most popup" to the app (on_parent_surface_unmapped): Weather's Error
// 71 at the first key. While mutter's grab is the stage's top grab:
// - a touch that begins on the keyboard (its keys, a key's variants) is
//   the keyboard's alone: mutter's grab never sees it, the keyboard's
//   actors get it as Clutter delivers it (captured from the stage down,
//   then bubbling up from the actor it began on). The popup, its grab and
//   the app's keyboard focus stay as they are: the keys type into it;
// - a touch that begins elsewhere on the Shell (the bar, the top panel,
//   the back strip, the keyboard's language menu) gets a grab of the
//   Shell's own for as long as it lasts: mutter's grab is set aside, not
//   ended (the app's keyboard focus leaves the popup meanwhile), the
//   Shell's buttons and gestures see the touch, and when it ends mutter's
//   grab is back, with the popups;
// - a touch that begins on a window goes to the app as before (a touch
//   outside the popover in its own window: the app closes its popups
//   itself, in their order).
const INPUT_ONLY_GRAB = 'input only grab actor';   // mutter's (clutter_stage_grab_input_only_inactive)

export class PopupGrabs {
    constructor() {
        this._routes = new Map();   // sequence -> {target} (the keyboard's) or {own: true}
        this._grab = null;
        this._release = 0;
        this._filterId = Clutter.Event.add_filter(global.stage, (event, actor) => this._filter(event, actor));
    }

    destroy() {
        Clutter.Event.remove_filter(this._filterId);
        if (this._release)
            GLib.source_remove(this._release);
        this._release = 0;
        this._grab?.dismiss();
        this._grab = null;
        this._routes.clear();
    }

    _filter(event, actor) {
        const T = Clutter.EventType;
        const type = event.type();
        let key, begins = false, ends = false;
        switch (type) {
        case T.TOUCH_BEGIN:
            begins = true;
        // fall through
        case T.TOUCH_UPDATE:
            key = `t${event.get_event_sequence()?.get_slot()}`;
            break;
        case T.TOUCH_END:
        case T.TOUCH_CANCEL:
            key = `t${event.get_event_sequence()?.get_slot()}`;
            ends = true;
            break;
        case T.BUTTON_PRESS:
            key = 'p';
            begins = !this._routes.has(key);
            break;
        case T.MOTION:
            key = 'p';
            break;
        case T.BUTTON_RELEASE:
            key = 'p';
            ends = !(event.get_state() & BUTTONS & ~buttonMask(event.get_button()));
            break;
        default:
            return Clutter.EVENT_PROPAGATE;
        }
        if (type === T.TOUCH_BEGIN && this._routes.delete(key))
            this._endOwnSoon(false);   // a touch whose end never came
        let route = this._routes.get(key);
        if (begins && !route) {
            route = this._newRoute(actor);
            if (!route)
                return Clutter.EVENT_PROPAGATE;
            this._routes.set(key, route);
            debug(`popup grab: ${route.own ? 'a grab of the Shell' : 'the keyboard'} for ${key} on ${actor?.constructor.name}`);
        }
        if (!route)
            return Clutter.EVENT_PROPAGATE;
        if (ends)
            this._routes.delete(key);
        if (route.own) {
            if (ends)
                this._endOwnSoon(type === T.BUTTON_RELEASE);
            return Clutter.EVENT_PROPAGATE;   // Clutter delivers it under the Shell's grab
        }
        deliver(event, route.target);
        return Clutter.EVENT_STOP;
    }

    _newRoute(actor) {
        const top = global.stage.get_grab_actor();
        if (!top || top.get_name() !== INPUT_ONLY_GRAB || !actor)
            return null;
        if (onWindow(actor))
            return null;
        if (onKeyboard(actor))
            return {target: actor};
        if (this._release) {
            GLib.source_remove(this._release);
            this._release = 0;
        }
        this._grab ??= global.stage.grab(global.stage);
        return {own: true};
    }

    // the Shell's grab ends once the last touch's end has been delivered
    // under it (a touch's end is delivered before the filter returns, a
    // button's release later, with the frame)
    _endOwnSoon(button) {
        if ([...this._routes.values()].some(r => r.own))
            return;
        if (this._release)
            GLib.source_remove(this._release);
        const end = () => {
            this._release = 0;
            if ([...this._routes.values()].some(r => r.own))
                return GLib.SOURCE_REMOVE;
            this._grab?.dismiss();
            this._grab = null;
            debug('popup grab: the Shell\'s grab ended');
            return GLib.SOURCE_REMOVE;
        };
        this._release = button
            ? GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, end)
            : GLib.idle_add(GLib.PRIORITY_DEFAULT, end);
    }
}

const BUTTONS = Clutter.ModifierType.BUTTON1_MASK | Clutter.ModifierType.BUTTON2_MASK |
    Clutter.ModifierType.BUTTON3_MASK | Clutter.ModifierType.BUTTON4_MASK |
    Clutter.ModifierType.BUTTON5_MASK;
function buttonMask(button) {
    return button >= 1 && button <= 5 ? Clutter.ModifierType.BUTTON1_MASK << (button - 1) : 0;
}

function onWindow(actor) {
    for (let a = actor; a; a = a.get_parent()) {
        if (a instanceof Meta.WindowActor)
            return true;
    }
    return false;
}

// the keyboard's keys and a key's variants (GNOME's BoxPointer in the top
// chrome); not its language menu (a PopupMenu: its items are gestures,
// which only Clutter's own delivery drives)
function onKeyboard(actor) {
    const box = Main.layoutManager.keyboardBox;
    for (let a = actor; a; a = a.get_parent()) {
        if (a === box)
            return true;
        if (a instanceof BoxPointer.BoxPointer && a.has_style_class_name?.('keyboard-subkeys-boxpointer'))
            return true;
    }
    return false;
}

// as Clutter delivers an event without a grab: 'captured-event' from the
// stage down to the target, then the event's signals from the target up,
// until a handler stops it
function deliver(event, target) {
    const chain = [];
    try {
        for (let a = target; a; a = a.get_parent())
            chain.push(a);
        if (chain[chain.length - 1] !== global.stage)
            chain.splice(0, chain.length, global.stage);   // the key is gone (a new layout)
        for (let i = chain.length - 1; i >= 0; i--) {
            if (chain[i].event(event, true))
                return;
        }
        for (const a of chain) {
            if (a.event(event, false))
                return;
        }
    } catch (e) {
        debug(`popup grab: delivery failed: ${e.message}`);
    }
}
