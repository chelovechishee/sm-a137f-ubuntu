// SPDX-License-Identifier: GPL-2.0-or-later
// The first opening of everything, done once at the start of the session
// where nobody sees it, so that the user's first opening is as quick as
// the later ones (S1). On the phone the first opening of the date menu
// took 216 ms to its first frame and the later ones 49-60 ms, the quick
// settings 365 ms against 65 ms: parked menus were warmed through a clone
// of one pixel (unfold.js), but what only a real opening does was left
// for the user's first touch (the menu's frame drawn at its size, the
// spring's and the opening's code run for the first time, the pipelines
// of a menu painted with an opacity and a scale, the submenus' first
// layout). Here each of them is really opened and closed once:
// - the date menu, then the quick settings and each of their submenus
//   (Wi-Fi, Bluetooth...), in a layer painted at 1/255 of its opacity:
//   Clutter paints them as usual, the eye sees nothing;
// - the overview with its windows (their view is kept: previews.js), then
//   the app grid (its icons loaded, its pages laid out
//   and painted, the folders warmed by unfold.js while it shows), only
//   while the lock screen covers the desktop (the phone starts locked:
//   extension.js), which hides it;
// - the on-screen keyboard, shown and hidden in its box at 1/255, with each
//   set of keys the phone uses made and kept (keyboard.js).
// One step at a time, each when touch has been still for QUIET_MS, on the
// main loop's low priority; a touch or an unlock stops what is left (the
// step under way ends as it would). Each step's time goes to the journal
// ("a13-phone: warm-up: ...").
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as OverviewControls from 'resource:///org/gnome/shell/ui/overviewControls.js';

import {usualLayouts} from './keyboard.js';

const QUIET_MS = 300;
const START_DELAY_MS = 1500;   // after the session's start, for its own work
const MENU_OPEN_MS = 600;      // the spring is still after about 330 ms
const MENU_CLOSE_MS = 400;
const SUBMENU_MS = 350;
const WINDOWS_MS = 700;        // the overview's windows shown
const OVERVIEW_MS = 1500;      // the app grid shown, the folders warmed meanwhile
const KEYBOARD_MS = 700;
const GAP_MS = 150;
const FRAME_MS = 250;          // a frame awaited at most this long (the screen off)
const FAINT = 1;               // of 255

const now = () => GLib.get_monotonic_time() / 1000;

function note(text) {
    console.log(`a13-phone: warm-up: ${text}`);
}

export class Warmup {
    constructor() {
        this._sources = new Set();
        this._undo = [];
        this._steps = [
            ['date menu', done => this._menu('dateMenu', false, done)],
            ['quick settings', done => this._menu('quickSettings', true, done)],
            ['overview', done => this._overview(done)],
            ['keyboard', done => this._keyboard(done)],
        ];
        this._monitor = global.backend.get_core_idle_monitor();
        this._lockedAtStart = Main.sessionMode.isLocked || Main.layoutManager._startingUp;
        if (Main.layoutManager._startingUp) {
            Main.layoutManager.connectObject('startup-complete',
                () => this._later(START_DELAY_MS, () => this._next()), this);
        } else {
            this._later(START_DELAY_MS, () => this._next());
        }
        // a touch, or the phone unlocked: what is left is left
        this._activeId = this._monitor.add_user_active_watch(() => {
            this._activeId = 0;
            this._stop('a touch');
        });
        Main.sessionMode.connectObject('updated', () => {
            if (!Main.sessionMode.isLocked && this._lockedAtStart)
                this._stop('unlocked');
        }, this);
    }

    destroy() {
        this._steps = [];
        Main.layoutManager.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        if (this._activeId)
            this._monitor.remove_watch(this._activeId);
        this._activeId = 0;
        for (const id of this._sources)
            GLib.source_remove(id);
        this._sources.clear();
        this._finishStep();
    }

    _later(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_LOW, ms, () => {
            this._sources.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._sources.add(id);
    }

    _stop(why) {
        if (!this._steps.length)
            return;
        note(`${why}: ${this._steps.map(([name]) => name).join(', ')} left out`);
        this._steps = [];
    }

    // the next step once touch has been still a while
    _next() {
        const step = this._steps.shift();
        if (!step) {
            if (this._activeId)
                this._monitor.remove_watch(this._activeId);
            this._activeId = 0;
            if (this._began)
                note(`done in ${(now() - this._began).toFixed(0)} ms`);
            return;
        }
        if (this._monitor.get_idletime() < QUIET_MS) {
            this._steps.unshift(step);
            this._later(QUIET_MS, () => this._next());
            return;
        }
        this._began ??= now();
        const [name, run] = step;
        const start = now();
        let ended = false;
        const done = () => {
            if (ended)
                return;
            ended = true;
            this._finishStep();
            note(`${name} in ${(now() - start).toFixed(0)} ms`);
            this._later(GAP_MS, () => this._next());
        };
        try {
            run(done);
        } catch (e) {
            console.warn(`a13-phone: warm-up: ${name}: ${e.message}`);
            done();
        }
    }

    // what a step changed, set back (also when it is cut short)
    _finishStep() {
        const undo = this._undo;
        this._undo = [];
        for (const fn of undo.reverse()) {
            try {
                fn();
            } catch (e) {
                console.warn(`a13-phone: warm-up: ${e.message}`);
            }
        }
    }

    _faint(actor) {
        const opacity = actor.opacity;
        actor.opacity = FAINT;
        this._undo.push(() => {
            actor.opacity = opacity;
        });
    }

    // a top-bar menu opened and closed at 1/255 (with its submenus)
    _menu(role, submenus, done) {
        const menu = Main.panel.statusArea[role]?.menu;
        const bp = menu?._boxPointer;
        if (!menu || !bp || menu.isOpen) {
            done();
            return;
        }
        this._faint(bp._a13Layer ?? bp);
        // (seen by qsPhone.js: the Wi-Fi list opened here searches nothing)
        menu._a13WarmUp = true;
        menu.open(true);
        // (its top-bar button shows itself pressed while it is open)
        menu.sourceActor?.remove_style_pseudo_class('checked');
        this._undo.push(() => {
            delete menu._a13WarmUp;
            if (menu.isOpen)
                menu.close(false);
        });
        this._later(MENU_OPEN_MS, () => {
            const inner = submenus ? this._submenus(menu) : [];
            const close = () => {
                menu.close(true);
                delete menu._a13WarmUp;
                this._later(MENU_CLOSE_MS, done);
            };
            const nextSubmenu = () => {
                const sub = inner.shift();
                if (!sub || !menu.isOpen) {
                    close();
                    return;
                }
                sub.open(true);
                this._later(SUBMENU_MS, () => {
                    sub.close(true);
                    this._later(SUBMENU_MS, nextSubmenu);
                });
            };
            nextSubmenu();
        });
    }

    // the quick settings' toggles with a menu of their own
    _submenus(menu) {
        const found = [];
        const walk = actor => {
            for (const child of actor.get_children()) {
                const sub = child.menu;
                if (sub && sub !== menu && typeof sub.open === 'function' &&
                    typeof sub.close === 'function' && !found.includes(sub) &&
                    child.visible && (child.menuEnabled ?? true))
                    found.push(sub);
                walk(child);
            }
        };
        walk(menu.box);
        return found;
    }

    // the overview with the app grid, under the lock screen only
    _overview(done) {
        const overview = Main.overview;
        if (!Main.sessionMode.isLocked || !overview || overview.visible || !overview._overview) {
            done();
            return;
        }
        const dummy = overview.isDummy;
        overview.isDummy = false;
        this._undo.push(() => {
            if (overview.visible || overview._shown)
                overview.hide();
            overview.isDummy = Main.sessionMode.hasOverview ? false : dummy;
        });
        // the windows first (their view is kept from now on: previews.js),
        // then the app grid
        overview.show(OverviewControls.ControlsState.WINDOW_PICKER);
        if (!overview._shown) {
            done();
            return;
        }
        this._later(WINDOWS_MS, () => {
            const apps = overview.dash?.showAppsButton;
            if (apps && overview._shown)
                apps.checked = true;
        });
        this._later(WINDOWS_MS + OVERVIEW_MS, () => {
            overview.hide();
            let id = overview.connect('hidden', () => {
                overview.disconnect(id);
                id = 0;
                done();
            });
            this._undo.push(() => {
                if (id)
                    overview.disconnect(id);
            });
        });
    }

    // fn after the next frame is painted (or FRAME_MS, the screen off)
    _afterFrame(fn) {
        let paintId = 0;
        let ran = false;
        const once = () => {
            if (ran)
                return;
            ran = true;
            if (paintId)
                global.stage.disconnect(paintId);
            paintId = 0;
            this._later(0, fn);
        };
        paintId = global.stage.connect('after-paint', once);
        this._undo.push(() => {
            ran = true;
            if (paintId)
                global.stage.disconnect(paintId);
            paintId = 0;
        });
        this._later(FRAME_MS, once);
    }

    // The on-screen keyboard shown at 1/255, with each set of keys the
    // phone uses (each language's letters, web addresses, e-mail, the
    // number pads: keyboard.js keeps them), each of their pages laid out
    // and painted once; then hidden.
    _keyboard(done) {
        const keyboard = Main.keyboard?.keyboardActor;
        if (!keyboard || Main.keyboard.visible) {
            done();
            return;
        }
        // (the keyboard eases its own opacity: its box is made faint)
        this._faint(Main.layoutManager.keyboardBox);
        Main.keyboard.open(Main.layoutManager.primaryIndex);
        const back = () => {
            // (the keys for the text as it is now)
            if (keyboard._layers)
                keyboard._updateKeys();
        };
        this._undo.push(() => {
            back();
            if (Main.keyboard.visible)
                Main.keyboard.close();
        });
        const sets = [...usualLayouts()];
        let pages = [];
        const step = () => {
            if (!pages.length) {
                const set = sets.shift();
                if (!set) {
                    back();
                    Main.keyboard.close();
                    this._later(KEYBOARD_MS, done);
                    return;
                }
                keyboard._updateLayout(...set);
                pages = Object.keys(keyboard._layers ?? {});
            }
            const page = pages.shift();
            if (page && keyboard._layers?.[page])
                keyboard._setActiveLevel(page);
            this._afterFrame(step);
        };
        this._later(KEYBOARD_MS, step);
    }
}
