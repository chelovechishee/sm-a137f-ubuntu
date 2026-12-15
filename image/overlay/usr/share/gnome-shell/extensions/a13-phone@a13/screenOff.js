// SPDX-License-Identifier: GPL-2.0-or-later
// The screen going off, and the lit lock screen.
//
// ENABLED is off (the user's choice, 12-01): the screen goes off at once,
// as in GNOME (the power key at once, the idle timeout after GNOME's own
// slow dim); nothing waits for an animation. What follows describes the
// squeeze as it runs with ENABLED = true. (Suspected cause of the
// "artifacts" seen on the phone's lock screen: the live wallpaper and the
// lock dialog redrawn every frame under a non-uniform scale of the whole
// stage, minified without mipmaps on Mali; squeezing one captured,
// mipmapped still of the screen instead would avoid both. Not checked.)
//
// Going off (the power key, the idle timeout): the picture is squeezed
// into a bright horizontal line, a little wider than the screen for a
// moment (as if pressed flat, the "jelly" of the menus), and the line then
// shrinks to the middle and fades: an old television switched off, in
// RUN_MS (about a quarter of a second). Only then does the screen go dark:
// - the power key (powerKey.js) locks the session and sets mutter's
//   power-save mode at once; the lock screen's black curtain (GNOME's
//   short lightbox, made opaque at once) and the power-save mode both wait
//   for the end of the squeeze (at most RUN_MS + one frame later);
// - the idle timeout: GNOME darkens the screen over 10 s (the long
//   lightbox) and then blanks it; here it darkens to DIM of black over the
//   same time less the squeeze, then squeezes. A touch during the dim
//   brings the screen back, as in GNOME.
// The picture stays black (the whole stage at opacity 0) until the panel
// is really off, so no frame of the lock screen flashes in between; it
// comes back with the next wake, or after HOLD_MAX_MS.
// No squeeze with the animations off (Settings › Accessibility), or while
// another module asks for none (setSuppressed: a screen turned off at the
// ear during a call goes dark at once).
//
// The lit lock screen: a wake (the power key, a notification, a call)
// keeps the screen on at least LIT_MS without a touch (GNOME's own
// lock-screen timeout blanked the phone's lit lock screen much sooner);
// it holds gnome-session's idle inhibitor for that long (gsd-power then
// leaves the screen on), and lets go at once when the power key turns
// the screen off or the phone is unlocked.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import {PowerKey} from './powerKey.js';

// the squeeze on the power key and the idle timeout (off: GNOME's blank)
const ENABLED = false;
const RUN_MS = 260;
// the squeeze: the height is gone at SQUEEZE of the way, the width at the end
const SQUEEZE = 0.6;
const STRETCH = 0.06;          // the line's width over the screen's at most
const LINE = 0.004;            // the line's height, of the screen's
const FADE_FROM = 0.7;         // the line fades from here on
const DIM = 0.6;               // the idle timeout's dim before the squeeze
const HOLD_MAX_MS = 2000;
const LIT_MS = 10000;
const POWER_SAVE_OFF = 3;
const INHIBIT_IDLE = 8;        // gnome-session's GSM_INHIBITOR_FLAG_IDLE

let suppressed = 0;

// another module's screen-off without the squeeze (on: true), until it
// asks again with false
export function setSuppressed(on) {
    suppressed = Math.max(0, suppressed + (on ? 1 : -1));
}

const smooth = s => s * s * (3 - 2 * s);

export class ScreenOff {
    constructor() {
        this._injections = new InjectionManager();
        this._running = null;   // {timeline, then: [fn]}
        this._black = false;    // squeezed and held black
        this._powerSave = 0;
        this._cookie = 0;
        this._litId = 0;
        this._dimId = 0;
        this._holdId = 0;
        const shield = Main.screenShield;
        if (shield?._shortLightbox && shield._longLightbox) {
            this._lightOn(shield._shortLightbox, false);
            this._lightOn(shield._longLightbox, true);
        }
        // the power key's power-save mode waits for the squeeze, and
        // squeezes the picture itself when the screen was locked already
        const self = this;
        if (typeof PowerKey?.prototype?._setPowerSave === 'function') {
            this._injections.overrideMethod(PowerKey.prototype, '_setPowerSave',
                setPowerSave => function (mode) {
                    if (mode !== POWER_SAVE_OFF || (self._black && !self._running)) {
                        setPowerSave.call(this, mode);
                        return;
                    }
                    self.run(() => setPowerSave.call(this, mode));
                });
        }
        this._cancel = new Gio.Cancellable();
        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_CONNECT_SIGNALS,
            null, 'org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig', this._cancel, (o, result) => {
                try {
                    this._displayConfig = Gio.DBusProxy.new_for_bus_finish(result);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.warn(`a13-phone: screen off: no DisplayConfig: ${e.message}`);
                    return;
                }
                this._displayConfig.connectObject('g-properties-changed', () => this._sync(), this);
                this._powerSave = this._mode();
            });
        Main.sessionMode.connectObject('updated', () => {
            if (!Main.sessionMode.isLocked)
                this._letGo();
        }, this);
        Main.screenShield?.connectObject('wake-up-screen', () => this._lit(), this);
    }

    destroy() {
        this._cancel.cancel();
        this._displayConfig?.disconnectObject(this);
        this._displayConfig = null;
        Main.sessionMode.disconnectObject(this);
        Main.screenShield?.disconnectObject(this);
        this._injections.clear();
        this._stopDim();
        this._finish(false);
        this._restore();
        this._letGo();
    }

    _mode() {
        return this._displayConfig?.get_cached_property('PowerSaveMode')?.unpack() ?? 0;
    }

    _sync() {
        const mode = this._mode();
        const was = this._powerSave;
        this._powerSave = mode;
        if (mode !== 0) {
            // dark at last: the picture can come back behind the black
            this._letGo();
            if (this._holdId) {
                GLib.source_remove(this._holdId);
                this._holdId = 0;
            }
            this._restoreSoon();
        } else if (was !== 0) {
            this._restore();
            if (Main.sessionMode.isLocked)
                this._lit();
        }
    }

    // GNOME's lightOn for the lock screen's black (the short lightbox:
    // the power key, a lock; the long one: the idle timeout's slow dim)
    _lightOn(lightbox, slow) {
        const self = this;
        this._injections.overrideMethod(lightbox, 'lightOn',
            lightOn => function (fadeInTime) {
                // (lockLit: no black at all)
                if (self._noBlack)
                    return;
                if (!self._wanted()) {
                    lightOn.call(this, fadeInTime);
                    return;
                }
                const complete = () => {
                    this.remove_all_transitions();
                    this.show();
                    this.opacity = Math.round(255 * this._fadeFactor);
                    this._active = true;
                    this.notify('active');
                };
                if (self._black && !self._running) {
                    complete();
                    return;
                }
                this.remove_all_transitions();
                this.show();
                if (!slow || !fadeInTime || fadeInTime <= RUN_MS) {
                    self.run(complete);
                    return;
                }
                // the slow dim, then the squeeze
                this.ease({
                    opacity: Math.round(255 * DIM * this._fadeFactor),
                    duration: fadeInTime - RUN_MS,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
                self._stopDim();
                self._dimId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, fadeInTime - RUN_MS, () => {
                    self._dimId = 0;
                    self.run(complete);
                    return GLib.SOURCE_REMOVE;
                });
            });
        this._injections.overrideMethod(lightbox, 'lightOff',
            lightOff => function (fadeOutTime) {
                self._stopDim();
                if (self._running)
                    self._finish(false);
                self._restore();
                lightOff.call(this, fadeOutTime);
            });
    }

    _wanted() {
        return ENABLED && suppressed === 0 && St.Settings.get().enable_animations &&
            !!Main.layoutManager.primaryMonitor && this._powerSave === 0;
    }

    _stopDim() {
        if (this._dimId)
            GLib.source_remove(this._dimId);
        this._dimId = 0;
    }

    // the squeeze, then `then` (at once when it is not wanted)
    run(then) {
        if (this._running) {
            this._running.then.push(then);
            return;
        }
        if (!this._wanted()) {
            then();
            return;
        }
        const group = Main.layoutManager.uiGroup;
        this._saved ??= {
            pivot: group.pivot_point,
            scaleX: group.scale_x,
            scaleY: group.scale_y,
            opacity: group.opacity,
        };
        group.pivot_point = new Graphene.Point({x: 0.5, y: 0.5});
        const timeline = new Clutter.Timeline({actor: group, duration: RUN_MS});
        this._running = {timeline, then: [then]};
        timeline.connect('new-frame', () => this._frame(timeline.get_progress()));
        timeline.connect('completed', () => this._finish(true));
        timeline.start();
        console.log('a13-phone: screen off: squeeze');
    }

    _frame(p) {
        const group = Main.layoutManager.uiGroup;
        let sx, sy;
        if (p < SQUEEZE) {
            const s = smooth(p / SQUEEZE);
            sy = 1 - (1 - LINE) * s;
            sx = 1 + STRETCH * Math.sin(Math.PI / 2 * Math.min(1, s * 1.2));
        } else {
            const s = (p - SQUEEZE) / (1 - SQUEEZE);
            sy = LINE * (1 - 0.5 * s);
            sx = (1 + STRETCH) * (1 - s * s);
        }
        group.scale_x = Math.max(sx, 0.001);
        group.scale_y = Math.max(sy, 0.001);
        group.opacity = p < FADE_FROM ? 255
            : Math.round(255 * (1 - (p - FADE_FROM) / (1 - FADE_FROM)));
    }

    // the squeeze done (or cut short): held black, then what waited
    _finish(done) {
        const running = this._running;
        if (!running)
            return;
        this._running = null;
        running.timeline.stop();
        if (done) {
            this._black = true;
            Main.layoutManager.uiGroup.opacity = 0;
            this._restoreSoon();
        }
        for (const then of running.then) {
            try {
                then();
            } catch (e) {
                console.warn(`a13-phone: screen off: ${e.message}`);
            }
        }
    }

    // the picture back behind the black, once the panel is off (or
    // HOLD_MAX_MS later)
    _restoreSoon() {
        if (!this._black || this._holdId)
            return;
        const delay = this._powerSave !== 0 ? 100 : HOLD_MAX_MS;
        this._holdId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._holdId = 0;
            this._restore();
            return GLib.SOURCE_REMOVE;
        });
    }

    _restore() {
        if (this._holdId)
            GLib.source_remove(this._holdId);
        this._holdId = 0;
        if (this._running || !this._saved)
            return;
        const group = Main.layoutManager.uiGroup;
        group.pivot_point = this._saved.pivot;
        group.scale_x = this._saved.scaleX;
        group.scale_y = this._saved.scaleY;
        group.opacity = this._saved.opacity;
        this._saved = null;
        this._black = false;
    }

    // The session locked with the lock screen lit (the start of the
    // session, S3): GNOME's lock puts its black curtain up at once, and
    // the curtain's end tells gsd-power the screen saver is on, which
    // blanks the screen at once when touch has been still long enough
    // (at the start: always). Without the curtain the lock screen stays
    // lit until the usual idle timeout (then GNOME's dim, the squeeze).
    // (GNOME's own lock(true) has the same moment: locked, shown, and not
    // yet "on".)
    lockLit() {
        const shield = Main.screenShield;
        if (!shield || Main.sessionMode.isLocked)
            return false;
        // (and GNOME's lock says "on" itself when it shows without an
        // animation: not here, the idle timeout's dim says it later)
        const setActive = shield._setActive;
        shield._setActive = function (active) {
            if (!active)
                setActive.call(this, active);
        };
        this._noBlack = true;
        try {
            shield.lock(false);
        } finally {
            this._noBlack = false;
            delete shield._setActive;
        }
        return Main.sessionMode.isLocked;
    }

    // a wake on the lock screen: lit at least LIT_MS
    _lit() {
        if (Main.sessionMode.isLocked)
            this.holdLit();
    }

    // the screen kept lit LIT_MS from now (gsd-power blanks a lock
    // screen as soon as touch has been still for its own timeout: at once
    // when nobody touched the phone, e.g. a wake by a call); `then` once
    // gnome-session holds the inhibitor (or could not)
    holdLit(then = null) {
        if (this._litId)
            GLib.source_remove(this._litId);
        this._litId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LIT_MS, () => {
            this._litId = 0;
            this._letGo();
            return GLib.SOURCE_REMOVE;
        });
        if (then)
            (this._waiting ??= []).push(then);
        if (this._inhibiting)
            return;
        if (this._cookie) {
            this._flush();
            return;
        }
        this._inhibiting = true;
        Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.gnome.SessionManager', 'Inhibit',
            new GLib.Variant('(susu)', ['org.a13.Phone', 0, 'lock screen lit after a wake', INHIBIT_IDLE]),
            new GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, 2000, null, (c, result) => {
                this._inhibiting = false;
                try {
                    [this._cookie] = c.call_finish(result).deepUnpack();
                } catch (e) {
                    console.warn(`a13-phone: screen off: no idle inhibitor: ${e.message}`);
                }
                // let go meanwhile (the power key, an unlock)
                if (!this._litId)
                    this._letGo();
                this._flush();
            });
    }

    _flush() {
        const waiting = this._waiting ?? [];
        this._waiting = null;
        for (const then of waiting) {
            try {
                then();
            } catch (e) {
                console.warn(`a13-phone: screen off: ${e.message}`);
            }
        }
    }

    _letGo() {
        if (this._litId)
            GLib.source_remove(this._litId);
        this._litId = 0;
        if (!this._cookie)
            return;
        const cookie = this._cookie;
        this._cookie = 0;
        Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.gnome.SessionManager', 'Uninhibit', new GLib.Variant('(u)', [cookie]),
            null, Gio.DBusCallFlags.NONE, 2000, null, (c, result) => {
                try {
                    c.call_finish(result);
                } catch (e) {
                    console.warn(`a13-phone: screen off: uninhibit: ${e.message}`);
                }
            });
    }
}
