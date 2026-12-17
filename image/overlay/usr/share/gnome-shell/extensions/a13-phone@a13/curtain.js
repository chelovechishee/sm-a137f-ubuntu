// SPDX-License-Identifier: GPL-2.0-or-later
// The lock screen's curtain.
// - Every unlock slides the curtain up and away. GNOME drops it at once
//   when the unlock comes from logind (Session.Unlock, which GDM sends
//   after the verification): ScreenShield.deactivate(false) runs here
//   after the slide.
// - For a user who unlocks without a password (a member of the
//   nopasswdlogin group, which /etc/pam.d/gdm-password lets through with
//   pam_succeed_if), the curtain itself follows the finger up; let go
//   high enough, it flies off at the finger's speed and the Shell unlocks
//   once it is gone; let go too low, it falls back. The Shell unlocks by
//   itself, as it does for a screen that is not locked: asking GDM would
//   only run the same group check, and it took long here (the
//   verifier, the auth prompt's widgets and a GDM worker with PAM for
//   every unlock, made on the release: the curtain stood still where
//   the finger left it until the unlock was through). GNOME's swipe
//   cross-fades the clock into the password prompt instead, and it
//   starts the verification as the finger touches: the prompt flashed,
//   and the slightest drag in a pocket would unlock the phone. The
//   curtain lifts off the desktop: the session's windows and background
//   show behind it while it moves (GNOME hides them while the screen is
//   locked). A tap lifts the curtain a little and lets it fall back, a
//   hint to swipe.
// - For a user who unlocks with a password (a PIN: pinPad.js), the curtain
//   follows the finger the same way, but what it uncovers is the PIN pad,
//   never the session; let go high enough, it goes up and the pad takes
//   the PIN (GNOME's own verification behind it); «Отмена», a wrong PIN
//   GNOME gives up on, the idle time or the screen going off bring the
//   curtain back down over the pad. The right PIN: GNOME unlocks, and the
//   pad slides up and away like the curtain, the session behind it. A
//   key typed on the curtain (a keyboard) lifts it to the pad at once.
// - A lock while an unlock is still under way (the power key right after
//   the right PIN, the pad still sliding away or GNOME's deactivate not
//   through): the unlock ends at once, without the rest of its motion,
//   and a whole new lock follows it (unlockNow() below).
// - The swipe needs the dialog's own input mode (UNLOCK_SCREEN, which its
//   modal sets: the swipe tracker begins in no other; a tap has no such
//   check). An unlock whose last step never ran (completeLater() below)
//   kept its dialog, and the next lock screen (GNOME's dim on idleness)
//   took that dialog again without its modal: it stayed in LOCK_SCREEN
//   mode, taps lifted the curtain, swipes never moved it (the tablet,
//   woken after an idle lock). So an unlock always ends, a lock screen
//   reusing a dialog makes it modal again, and a touch on the lock screen
//   in another mode mends it (mendModal(), with a warning that says what
//   was wrong).
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as ScreenShield from 'resource:///org/gnome/shell/ui/screenShield.js';
import * as UnlockDialog from 'resource:///org/gnome/shell/ui/unlockDialog.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import * as Frames from './frames.js';
import {PinPad} from './pinPad.js';
import * as Timings from './timings.js';

const GROUP = 'nopasswdlogin';
const HINT_LIFT = 0.12;        // of the screen's height
const MIN_LIFT = 0.2;          // the least lift that unlocks, with a flick
const UNLOCK_LIFT = 0.35;      // the lift that unlocks without a flick
const SLIDE_MS = 300;          // GNOME's CURTAIN_SLIDE_TIME, a whole screen
const FLY_MIN_MS = 120;        // the flight off the screen, at least,
const FLY_MAX_MS = 300;        // and at most (a slow release)
const HINT_MS = 250;

let pad = null;     // the PIN pad (pinPad.js), outside the greeter

function inGroup(group) {
    try {
        const [ok, bytes] = GLib.file_get_contents('/etc/group');
        if (!ok)
            return false;
        const user = GLib.get_user_name();
        for (const line of new TextDecoder().decode(bytes).split('\n')) {
            const [name, , , members] = line.split(':');
            if (name === group)
                return (members ?? '').split(',').includes(user);
        }
    } catch {
    }
    return false;
}

function curtain() {
    return Main.screenShield?._lockDialogGroup ?? null;
}

// (A13_PHONE_PASSWORDLESS=1: the headless tests' user)
export function passwordless() {
    return inGroup(GROUP) || GLib.getenv('A13_PHONE_PASSWORDLESS') === '1';
}

const UNLOCK_WAIT_S = 60;

// The curtain lifted (the lock screen's Answer, a tapped note), then
// `then()` once the session is unlocked: a passwordless user's curtain
// slides up (the deactivate() below); one with a password gets the PIN
// pad (GNOME's prompt without it), and `then()` waits for the unlock (a
// minute at most).
export function unlockThen(then) {
    const shield = Main.screenShield;
    if (!shield?.locked) {
        then();
        return;
    }
    let timeout = 0;
    const done = () => {
        shield.disconnect(id);
        if (timeout)
            GLib.source_remove(timeout);
        timeout = 0;
    };
    const id = shield.connect('locked-changed', () => {
        if (shield.locked)
            return;
        done();
        try {
            then();
        } catch (e) {
            console.error(`a13-phone: curtain: after the unlock: ${e.message}`);
        }
    });
    timeout = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, UNLOCK_WAIT_S, () => {
        timeout = 0;
        done();
        return GLib.SOURCE_REMOVE;
    });
    if (passwordless()) {
        shield.deactivate(false);
    } else if (pad && curtain()) {
        raise(curtain(), SLIDE_MS);
    } else {
        const dialog = shield._dialog;
        if (dialog)
            dialog._a13Password = true;
        dialog?._showPrompt?.();
    }
}

function height() {
    return global.stage.height;
}

// the session behind the curtain: its windows and background (the window
// group), hidden by GNOME while the screen is locked; back to GNOME's
// choice once the curtain is down again
function reveal(shown) {
    if (shown) {
        global.window_group.show();
        global.top_window_group.show();
    } else {
        Main.layoutManager._updateVisibility();
    }
}

// what the moving curtain uncovers: the session for a passwordless user,
// else the PIN pad (never the session)
function uncover() {
    if (passwordless() || !pad)
        reveal(true);
    else
        pad.peek();
}

// the curtain or the pad on its way off (their transitions under way)
function sliding() {
    return !!(curtain()?.get_transition('translation-y') ||
        (pad?.shown && pad.screen.get_transition('translation-y')));
}

// an unlock under way: the curtain's or the pad's slide, or GNOME's
// deactivate (its dialog's finish(), then its own 250 ms ease) not through
export function unlocking(shield = Main.screenShield) {
    return !!(shield?._a13Sliding || shield?._a13Unlock);
}

// GNOME's deactivate(), one unlock at a time: the dialog's finish() (it
// waits for the verifier's last messages), then _continueDeactivate();
// the unlock is shield._a13Unlock until _completeDeactivate() (see the
// lock() below)
function unlock(shield, deactivate, animate) {
    if (shield._isGreeter)
        return deactivate.call(shield, animate);
    if (shield._a13Unlock)
        shield._a13Unlock.continued = true;   // (the newer one goes on)
    const run = {continued: false};
    run.go = () => {
        if (run.continued)
            return;
        run.continued = true;
        shield._continueDeactivate(animate);
        if (shield._a13LockAfter && shield._a13Unlock === run)
            completeNow(shield);
    };
    shield._a13Unlock = run;
    if (shield._dialog)
        shield._dialog.finish(() => run.go());
    else
        run.go();
    return undefined;
}

// GNOME's deactivate through at once: its ease of the curtain (and the
// lock screen's hide, if it was animated) stopped, their ends done here
function completeNow(shield) {
    const group = shield._lockDialogGroup;
    group.remove_all_transitions();
    group.translation_y = -height();
    if (shield._lockScreenState !== MessageTray.State.HIDDEN)
        shield._hideLockScreenComplete();
    shield._completeDeactivate();
}

// an unlock under way ended at once: the slide stopped (its end goes on
// with GNOME's deactivate), the verifier's last messages not waited for
function unlockNow(shield) {
    if (shield._a13Sliding) {
        curtain()?.remove_transition('translation-y');
        if (pad?.shown)
            pad.screen.remove_transition('translation-y');
    }
    const run = shield._a13Unlock;
    if (!run)
        return;
    if (!run.continued)
        run.go();
    else
        completeNow(shield);
}

// the curtain back down, the session (or the pad) hidden again behind it
function lower(group, duration, mode = Clutter.AnimationMode.EASE_OUT_QUAD) {
    group.ease({
        translation_y: 0,
        duration,
        mode,
        onComplete: () => {
            reveal(false);
            pad?.hide();
        },
    });
}

// a password user's curtain up and away, the PIN pad under it taking the
// PIN once it is gone
function raise(group, duration) {
    uncover();
    pad?.lift(-group.translation_y / height());
    group.remove_all_transitions();
    group.ease({
        translation_y: -height(),
        duration: Math.max(1, Math.round(duration)),
        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        onComplete: () => pad?.open(),
    });
    pad?.liftTo(1, duration);
}

// the curtain off the screen at the finger's speed, then the unlock (the
// Shell's own: the session mode, the panel and the dialog's end come after
// the flight, so they cannot hold it up)
function flyOff(group, duration, lifted) {
    const shield = Main.screenShield;
    shield._a13Sliding = true;
    reveal(true);
    const start = Timings.now();
    Timings.measure('curtain flight', Math.round(duration) + 100,
        () => `released at ${Math.round(lifted * 100)} %, ${Math.round(duration)} ms planned`);
    group.ease({
        translation_y: -height(),
        duration,
        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        onStopped: () => {
            shield._a13Sliding = false;
            if (!shield.locked)
                return;
            console.log(`a13-phone: timing: curtain off after ${(Timings.now() - start).toFixed(0)} ms`);
            Timings.timed('unlock (session mode, panel)', () => shield.deactivate(false));
        },
    });
}

// GNOME's _continueDeactivate() ends with an ease of the curtain whose
// onComplete is _completeDeactivate() (the dialog destroyed, the shield
// inactive and unlocked). An ease of the curtain or a stop of its
// transitions before that end (it runs 250 ms) drops the onComplete: the
// session was back, but the shield stayed locked and active with the old
// dialog, without its modal. So, the ease stopped short, the end follows
// (once the event that stopped it is through; not if the unlock ended
// another way meanwhile, or a lock took it over).
function completeLater(shield) {
    const transition = shield._lockDialogGroup?.get_transition('translation-y');
    if (!transition || !shield._dialog)
        return;   // (no ease: its end came at once)
    const dialog = shield._dialog;
    shield._a13Completing = dialog;
    const id = transition.connect('stopped', (t, finished) => {
        transition.disconnect(id);
        if (finished)
            return;
        const laters = global.compositor.get_laters();
        laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            if (shield._a13Completing === dialog && shield._dialog === dialog && !shield._a13LockAfter) {
                console.warn('a13-phone: curtain: the unlock\'s last ease was stopped, its end follows');
                shield._completeDeactivate();
            }
            return GLib.SOURCE_REMOVE;
        });
    });
}

function modeName(mode) {
    const names = Object.entries(Shell.ActionMode)
        .filter(([name, bit]) => typeof bit === 'number' && bit && name !== 'ALL' && (mode & bit) === bit)
        .map(([name]) => name);
    return names.join('|') || 'NONE';
}

// the modal stack, top last: whose each grab is, and the mode under it
function describeModals(shield, dialog) {
    return Main.modalActorFocusStack.map(r => {
        const who = r.grab === dialog?._grab ? 'the dialog'
            : r.grab === shield._grab ? 'the shield'
                : `${r.actor?.constructor?.name ?? '?'}${r.actor?.name ? ` ${r.actor.name}` : ''}${r.actor?.mapped ? '' : ' (unmapped)'}`;
        return `${who} over ${modeName(r.actionMode)}`;
    }).join(', ') || 'none';
}

// The lock screen's dialog modal and on top, in UNLOCK_SCREEN mode (see the
// head of this file); a menu or a dialog of its own over the lock screen
// (the top bar's, the power menu) is left alone. True if it was mended.
function mendModal(shield, why) {
    const dialog = shield?._dialog;
    if (!dialog || shield._isGreeter)
        return false;
    const stack = Main.modalActorFocusStack;
    const top = stack[stack.length - 1];
    const ownIndex = dialog._isModal ? stack.findIndex(r => r.grab === dialog._grab) : -1;
    if (ownIndex >= 0 && top === stack[ownIndex] &&
        (Main.actionMode & Shell.ActionMode.UNLOCK_SCREEN))
        return false;
    if (top && top.grab !== dialog._grab && top.grab !== shield._grab && top.actor?.mapped)
        return false;
    console.warn(`a13-phone: curtain: ${why}: the lock screen in ${modeName(Main.actionMode)} mode ` +
        `(the swipe needs UNLOCK_SCREEN), the dialog ${!dialog._isModal ? 'not modal'
            : ownIndex < 0 ? 'with a grab Main does not know' : 'modal'}; ` +
        `modals: ${describeModals(shield, dialog)}; the dialog's modal again, on top`);
    try {
        if (ownIndex >= 0) {
            dialog.popModal();
        } else {
            dialog._grab = null;
            dialog._isModal = false;
        }
        dialog.open();
    } catch (e) {
        console.error(`a13-phone: curtain: the dialog's modal: ${e.message}`);
    }
    return true;
}

export class Curtain {
    constructor() {
        this._injections = new InjectionManager();
        if (Main.screenShield) {
            // (an unlock begun before this extension: its own end goes on)
            Main.screenShield._a13Unlock = null;
            Main.screenShield._a13LockAfter = null;
            Main.screenShield._a13Completing = null;
        }
        if (!Main.sessionMode.isGreeter) {
            pad = new PinPad();
            pad.lowerCurtain = () => {
                const group = curtain();
                if (group)
                    lower(group, SLIDE_MS, Clutter.AnimationMode.EASE_OUT_CUBIC);
                else
                    pad?.hide();
            };
        }
        // a turn with the pad open: the curtain stays a whole screen up
        // (it was up by the old height: turned to upright, the tablet's
        // curtain hung 432 points into the screen over the pad)
        Main.layoutManager.connectObject('monitors-changed', () => this._keepUp(), this);
        // a finger (or a button) on the lock screen in the wrong mode: mended
        // before the swipe can begin (the tracker asks the mode once the
        // finger has moved)
        Main.screenShield?._lockDialogGroup?.connectObject('captured-event', (actor, event) => {
            const type = event.type();
            if ((type === Clutter.EventType.TOUCH_BEGIN || type === Clutter.EventType.BUTTON_PRESS) &&
                !unlocking())
                mendModal(Main.screenShield, 'a touch');
            return Clutter.EVENT_PROPAGATE;
        }, this);

        // the slide first, then GNOME's deactivate(false) as it was (its
        // own animate=true path leaves the next lock screen out of view
        // when the curtain is down: two eases of one property, the first
        // one's onComplete never runs); while the curtain flies off after
        // a swipe, the unlock follows the flight; with the curtain gone
        // and the PIN pad up, the pad slides away the same way
        this._injections.overrideMethod(ScreenShield.ScreenShield.prototype, 'deactivate',
            deactivate => function (animate) {
                const group = this._lockDialogGroup;
                if (this._a13Sliding)
                    return undefined;
                if (animate || !this._isLocked || this._isGreeter || !group?.visible ||
                    this._a13LockAfter)
                    return unlock(this, deactivate, animate);
                let slide = group;
                if (group.translation_y <= -height() + 1) {
                    if (!pad?.shown)
                        return unlock(this, deactivate, animate);
                    slide = pad.screen;
                    console.log('a13-phone: pin pad: unlocked, the pad slides away');
                } else {
                    pad?.hide();
                }
                this._a13Sliding = true;
                reveal(true);
                const left = (height() + slide.translation_y) / height();
                slide.ease({
                    translation_y: -height(),
                    duration: Math.round(SLIDE_MS * left),
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onStopped: () => {
                        this._a13Sliding = false;
                        unlock(this, deactivate, false);
                    },
                });
                return undefined;
            });

        // A lock while an unlock is under way (the power key right after
        // the right PIN; logind's Lock): GNOME's lock() in the middle of
        // its own deactivate keeps the unlock dialog it was about to
        // destroy, but without the dialog's modal (_continueDeactivate
        // popped it): the lock screen is back in LOCK_SCREEN mode, where
        // the dialog's swipe tracker (UNLOCK_SCREEN only) never begins, so
        // the swipe was dead; and 'locked-changed' never fired (the shield
        // was locked all along), so nothing of the last lock was reset (the
        // pad, the face light). So the unlock ends at once and the lock
        // follows it, a whole new one; the screen is going off, the rest of
        // the unlock's motion would not be seen.
        const shieldProto = ScreenShield.ScreenShield.prototype;
        this._injections.overrideMethod(shieldProto, 'lock', lock => function (animate) {
            if (this._a13Sliding && !sliding())
                this._a13Sliding = false;
            if (!unlocking(this))
                return lock.call(this, animate);
            console.log('a13-phone: curtain: a lock during the unlock: the unlock ends at once, the lock follows');
            this._a13LockAfter = {animate};
            unlockNow(this);
            if (this._a13LockAfter) {
                // (should not be: GNOME's deactivate did not end)
                console.warn('a13-phone: curtain: the unlock did not end, locking over it');
                this._a13LockAfter = null;
                return lock.call(this, animate);
            }
            return undefined;
        });
        this._injections.overrideMethod(shieldProto, '_continueDeactivate',
            continueDeactivate => function (...args) {
                const ret = continueDeactivate.apply(this, args);
                if (!this._isGreeter)
                    completeLater(this);
                return ret;
            });
        this._injections.overrideMethod(shieldProto, '_ensureUnlockDialog',
            ensureUnlockDialog => function (...args) {
                const ret = ensureUnlockDialog.apply(this, args);
                if (ret)
                    mendModal(this, 'the lock screen with its dialog of before');
                return ret;
            });
        this._injections.overrideMethod(shieldProto, '_completeDeactivate',
            completeDeactivate => function (...args) {
                this._a13Unlock = null;
                this._a13Completing = null;
                const ret = completeDeactivate.apply(this, args);
                const after = this._a13LockAfter;
                this._a13LockAfter = null;
                if (after)
                    this.lock(after.animate);
                return ret;
            });

        if (!passwordless() && !pad)
            return;

        const proto = UnlockDialog.UnlockDialog.prototype;
        this._injections.overrideMethod(proto, '_swipeBegin',
            swipeBegin => function (tracker, monitor) {
                Frames.begin('lock screen swipe');
                if (this._a13Password)
                    return swipeBegin.call(this, tracker, monitor);
                // (not confirmed: the tracker drops the swipe) a second
                // screen, or the curtain already on its way off
                if (Main.screenShield._a13Sliding && !sliding()) {
                    // (a flight or a slide whose end never came would
                    // leave the curtain without its swipe for good)
                    console.warn('a13-phone: curtain: no slide under way, the swipe works again');
                    Main.screenShield._a13Sliding = false;
                }
                if (monitor !== Main.layoutManager.primaryIndex || Main.screenShield._a13Sliding)
                    return undefined;
                const group = curtain();
                group?.remove_all_transitions();
                uncover();
                const progress = group ? -group.translation_y / height() : 0;
                pad?.lift(progress);
                tracker.confirmSwipe(height(), [0, 1], progress, Math.round(progress));
                return undefined;
            });
        this._injections.overrideMethod(proto, '_swipeUpdate',
            swipeUpdate => function (tracker, progress) {
                if (this._a13Password)
                    return swipeUpdate.call(this, tracker, progress);
                const group = curtain();
                if (group)
                    group.translation_y = -progress * height();
                pad?.lift(progress);
                return undefined;
            });
        this._injections.overrideMethod(proto, '_swipeEnd',
            swipeEnd => function (tracker, duration, endProgress) {
                Frames.end('lock screen swipe');
                if (this._a13Password)
                    return swipeEnd.call(this, tracker, duration, endProgress);
                // a flick counts only past a fifth of the screen; a slow
                // swipe past a third unlocks too (GNOME's tracker wants half)
                const group = curtain();
                if (!group)
                    return undefined;
                const lifted = -group.translation_y / height();
                if (lifted < MIN_LIFT)
                    endProgress = 0;
                else if (lifted >= UNLOCK_LIFT && !endProgress)
                    [endProgress, duration] = [1, SLIDE_MS * (1 - lifted)];
                if (!endProgress) {
                    lower(group, duration, Clutter.AnimationMode.EASE_OUT_CUBIC);
                    return undefined;
                }
                if (!passwordless()) {
                    if (pad) {
                        // the PIN pad
                        raise(group, Math.clamp(duration, FLY_MIN_MS, FLY_MAX_MS));
                    } else {
                        // a password after all: GNOME's prompt
                        this._a13Password = true;
                        lower(group, HINT_MS);
                        showPromptOf(this);
                    }
                    return undefined;
                }
                flyOff(group, Math.clamp(duration, FLY_MIN_MS, FLY_MAX_MS), lifted);
                return undefined;
            });
        // a tap, the screen shield's activate(): no unlock, the curtain
        // lifts a little; a key with a password: the pad at once (GNOME
        // then types the key's character into its prompt, now the pad's)
        this._injections.overrideMethod(proto, '_showPrompt',
            showPrompt => function () {
                if (this._a13Password)
                    return showPrompt.call(this);
                const group = curtain();
                const event = Clutter.get_current_event();
                if (group && pad && event?.type() === Clutter.EventType.KEY_PRESS &&
                    !passwordless() && !Main.screenShield._a13Sliding) {
                    raise(group, SLIDE_MS * (1 + group.translation_y / height()));
                    pad.open();
                    return undefined;
                }
                if (!group || group.get_transition('translation-y') || group.translation_y)
                    return undefined;
                uncover();
                pad?.lift(0);
                Frames.pulse('lock screen tap', HINT_MS * 2);
                group.ease({
                    translation_y: -HINT_LIFT * height(),
                    duration: HINT_MS,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => lower(group, HINT_MS, Clutter.AnimationMode.EASE_IN_QUAD),
                });
                return undefined;
            });
        // a verification failed for good or was cancelled («Отмена», the
        // idle time, the screen off): the curtain back down (over the pad)
        this._injections.overrideMethod(proto, '_fail',
            fail => function () {
                pad?.detach();
                const group = curtain();
                if (group)
                    lower(group, HINT_MS);
                return fail.call(this);
            });
        // a cancel while the pad is up (the screen off, suspend, the idle
        // time): the pad's own (the curtain down)
        this._injections.overrideMethod(proto, 'cancel',
            cancel => function () {
                if (pad?.isOpen)
                    return pad.cancel();
                return cancel.call(this);
            });
        this._injections.overrideMethod(proto, '_escape',
            escape => function () {
                if (pad?.isOpen && this.allowCancel)
                    return pad.cancel();
                return escape.call(this);
            });
        const showPromptOf = dialog => proto._showPrompt.call(dialog);
    }

    _keepUp() {
        const group = curtain();
        if (!group || !pad?.isOpen || !Main.screenShield?.locked ||
            group.get_transition('translation-y') || group.translation_y >= 0)
            return;
        if (group.translation_y !== -height())
            group.translation_y = -height();
    }

    destroy() {
        Main.layoutManager.disconnectObject(this);
        Main.screenShield?._lockDialogGroup?.disconnectObject(this);
        this._injections.clear();
        if (Main.screenShield) {
            Main.screenShield._a13LockAfter = null;
            Main.screenShield._a13Completing = null;
        }
        pad?.destroy();
        pad = null;
        const group = curtain();
        if (group && Main.screenShield.locked && !group.get_transition('translation-y')) {
            group.translation_y = 0;
            reveal(false);
        }
    }
}
