// SPDX-License-Identifier: GPL-2.0-or-later
// The overview's own state kept whole under the home swipe (gestures.js).
//
// GNOME's overview (overview.js, overviewControls.js, GNOME 50) keeps its
// state in several fields that only its own paths change together:
// _shownState (HIDDEN, SHOWING, SHOWN, HIDING; a transition outside its
// table throws), _shown (show() and not hide()), _visible,
// _animationInProgress, and the controls' state adjustment, whose ease
// (show(): to the window picker, hide(): to HIDDEN) ends the opening or
// the closing in its onStopped (_showDone, _hideDone) and whose
// gestureInProgress marks a swipe. The swipe's private API
// (_gestureBegin/_gestureUpdate/_gestureEnd) trusts that no show() or
// hide() comes between its begin and its end. One did on 12-18 (a window
// activated during a 17 s hold): hide()'s ease stayed under the finger,
// the next update made the overview SHOWING again, and the release's
// remove_transition ran the stale _hideDone: "Invalid overview shown
// transition from SHOWING to HIDDEN". A throw in a signal handler is only
// logged (GJS), so everything went on from a broken state: _visible false
// with the overview SHOWN and modal; the handle's tap then threw "from
// SHOWN to SHOWING" and left _animationInProgress set for good (no grab
// changes any more); the overview stayed half shown for two minutes.
//
// Here: what is wrong with the state (trouble), a stale ease finished
// (finishEase), the overview taken back to HIDDEN by GNOME's own
// _hideDone where it can be (reset), and a line for the journal (describe).
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as OverviewControls from 'resource:///org/gnome/shell/ui/overviewControls.js';

const SCROLLING = 1;    // swipeTracker.js State.SCROLLING

export function stateAdjustment() {
    return Main.overview._overview?.controls?._stateAdjustment ?? null;
}

// GNOME's own swipe of the overview (three fingers) is under way
function gnomeSwiping() {
    return Main.overview._swipeTracker?._state === SCROLLING;
}

export function describe() {
    const overview = Main.overview;
    const adjustment = stateAdjustment();
    const value = adjustment ? adjustment.value.toFixed(2) : '-';
    return `${overview._shownState} shown=${overview._shown} visible=${overview._visible} ` +
        `animating=${overview._animationInProgress} gesture=${adjustment?.gestureInProgress} ` +
        `ease=${!!adjustment?.get_transition('value')} state=${value} modal=${overview._modal}`;
}

// a few callers, without paths (they name the user's home)
export function shortStack(skip = 2, count = 6) {
    return new Error().stack.split('\n').slice(skip, skip + count)
        .filter(line => line)
        .map(line => line.replace(/@.*\/([^/]+)$/, '@$1'))
        .join(' < ');
}

// what is wrong with the overview's state, or null; `swiping`: our home
// swipe holds the overview's gesture
export function trouble(swiping) {
    const overview = Main.overview;
    const adjustment = stateAdjustment();
    if (!overview._overview || !adjustment)
        return null;
    const ease = !!adjustment.get_transition('value');
    const gesture = adjustment.gestureInProgress;
    if (gesture && !swiping && !gnomeSwiping())
        return 'a gesture with no swipe';
    switch (overview._shownState) {
    case 'HIDDEN':
        if (overview._visible || overview._animationInProgress || overview._shown)
            return 'hidden, but not quite';
        return null;
    case 'SHOWN':
        if (!overview._visible || overview._animationInProgress || !overview._shown)
            return 'shown, but not quite';
        return null;
    default:    // SHOWING, HIDING
        if (!overview._visible)
            return `${overview._shownState.toLowerCase()}, but not visible`;
        if (!ease && !gesture && !swiping)
            return `${overview._shownState.toLowerCase()} with nothing to end it`;
        return null;
    }
}

// the state is still moving: an ease, a gesture, a SHOWING or a HIDING
export function moving() {
    const adjustment = stateAdjustment();
    const state = Main.overview._shownState;
    return state === 'SHOWING' || state === 'HIDING' ||
        !!adjustment?.gestureInProgress || !!adjustment?.get_transition('value');
}

function attempt(what, fn) {
    try {
        fn();
    } catch (e) {
        console.warn(`a13-phone: overview: ${what}: ${e.message}`);
    }
}

// an ease of the state that is not ours: GNOME's hide ends in _hideDone
// (from HIDING only), its show in _showDone (to SHOWN from SHOWING only),
// the apps button's and a gesture's end in nothing; its final value tells
// which, and the shown state is put where that callback may go on from
function prepareFor(transition) {
    const overview = Main.overview;
    const final = transition.get_interval().peek_final_value();
    const state = overview._shownState;
    if (final <= OverviewControls.ControlsState.HIDDEN) {
        if (state === 'SHOWING' || state === 'SHOWN')
            overview._changeShownState('HIDING');
    } else if (state === 'HIDING' || state === 'HIDDEN') {
        overview._changeShownState('SHOWING');
    }
}

// finishes the eases of the state (a finished show may start a hide at
// once), each callback from a state it may go on from when `prepare`;
// what was eased, or null
export function finishEase(prepare = false) {
    const adjustment = stateAdjustment();
    const eased = [];
    for (let i = 0; i < 3; i++) {
        const transition = adjustment?.get_transition('value');
        if (!transition)
            break;
        const final = transition.get_interval().peek_final_value();
        eased.push(final <= OverviewControls.ControlsState.HIDDEN ? 'hide' : 'show');
        if (prepare)
            attempt('prepare', () => prepareFor(transition));
        adjustment.remove_transition('value');
    }
    return eased.length ? eased.join(', then ') : null;
}

// the overview back to HIDDEN, every field with it (GNOME's _hideDone
// where it can: the layout's hideOverview, the panel's style, the grab);
// `keepGesture`: our swipe goes on (its next update shows it again)
export function reset(why, keepGesture = false) {
    const overview = Main.overview;
    const controls = overview._overview?.controls;
    const adjustment = stateAdjustment();
    if (!controls || !adjustment)
        return;
    console.log(`a13-phone: overview: reset to hidden (${why}): ${describe()}`);
    overview._shown = false;
    overview._visibleTarget = false;
    if (overview._shownState !== 'HIDDEN')
        attempt('leave', () => controls.prepareToLeaveOverview());
    finishEase(true);
    if (overview._shownState === 'SHOWING' || overview._shownState === 'SHOWN')
        attempt('hiding', () => overview._changeShownState('HIDING'));
    overview._shown = false;
    if (overview._shownState === 'HIDING') {
        attempt('hidden', () => overview._hideDone());
    } else {
        overview._visible = false;
        overview._animationInProgress = false;
        overview._coverPane?.hide();
        if (Main.layoutManager.overviewGroup.visible)
            Main.layoutManager.hideOverview();
        Main.panel.style = null;
        attempt('grab', () => overview._syncGrab());
    }
    adjustment.remove_transition('value');
    adjustment.gestureInProgress = keepGesture;
    controls._ignoreShowAppsButtonToggle = true;
    if (controls.dash?.showAppsButton)
        controls.dash.showAppsButton.checked = false;
    controls._ignoreShowAppsButtonToggle = false;
    adjustment.value = OverviewControls.ControlsState.HIDDEN;
    if (keepGesture)
        attempt('enter', () => controls.prepareToEnterOverview());
    console.log(`a13-phone: overview: now ${describe()}`);
}
