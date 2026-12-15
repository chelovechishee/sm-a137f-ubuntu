// SPDX-License-Identifier: GPL-2.0-or-later
// Face unlock on the lock screen's PIN pad (a13-faced, the system service,
// does the camera, the faces and the rules; this file shows it).
// - When the curtain uncovers the PIN pad (pinPad.js's pinEvents 'opened'),
//   the pad's face slot asks a13-faced first (Available): a face enrolled,
//   the PIN taken since the boot and within the last hours, fewer than five
//   failed tries. If so, the camera looks (Verify, at most ~5 s): the slot
//   shows a ring with an arc running round it, and a hint under it when
//   the face is recognised but has not shown it is alive yet: a13-faced
//   sends a key ('wink', the default; 'turn' with LIVE=turn in
//   /etc/a13-face.conf; 'look', 'dark', 'closer'), worded here in the
//   person's language (HINTS).
//   Otherwise the slot says why the PIN is needed, or stays hidden (no
//   face enrolled). The pad works all the time: a PIN typed meanwhile
//   unlocks as ever and the camera stops (pinEvents 'closed': Cancel).
// - A match: the face in the slot turns into a check mark. The face's
//   smile bends into the check's two strokes and its eyes melt into them
//   while a green disc pops up under it on a loose spring, stretched along
//   its way and settling with a soft wobble, a light glow flares round it
//   and fades, and the vibrator ticks as the check closes; a third of a
//   second in, the pad slides away (pinPad.js's unlockByFace, GNOME's own
//   unlock, as for a PIN) while the check still wobbles. The frame meter
//   (frames.js) names it "face success". Nothing else starts with it: the
//   camera is already off (a13-faced lets it go before it answers), the
//   badge's disc and glow were painted once, unseen, while the camera
//   looked (St draws a rounded background and a shadow on the CPU at
//   their first paint), and the screen's light stays as it is until the
//   session is open (its fade and the backlight's ramp came on the
//   check's first frames).
// - Not recognised, or not alive: the slot shakes softly and says so; a
//   tap on the face tries again (while a13-faced allows it).
// - The screen's light (faceLight.js): in a dim room a13-faced asks for a
//   luminous band that runs along the screen's edge through stops it drew
//   at random (Status 'light'); this file has it painted, tells each
//   arrival at once (LightAt), moves it on when a13-faced saw enough of a
//   stop (Status 'light-next') and gives all the times back (LightShown).
//   In the dark it asks for the fill light (Status 'fill'): the screen's
//   edges glow white and the backlight eases up to its full range. Both end
//   with the attempt, however it ends: a result, the pad closing (a PIN,
//   «Отмена»), a cancel, an error, the screen off, the extension off; the
//   backlight eases back to the person's level at once.
// The camera starts only when the pad is up, not when the screen wakes: a
// glance at the clock or the notifications costs nothing.
// The slot is pinPad.js's (.a13-pin-face): this file puts its own face in
// it instead of the pad's static icon, and drives faceStatus(). pinPad.js
// is imported on demand: without it (an extension without the pad) this
// does nothing.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {FaceLight} from './faceLight.js';
import * as Frames from './frames.js';
import {tick} from './haptics.js';
import {getTransform} from './rotate.js';
import {Spring} from './unfold.js';
import {_} from './i18n.js';

const BUS_NAME = 'org.a13.Face';
// the face feature (a13-faced, its own package in the release): without
// it the slot stays hidden and the system bus is not asked
const FACE_DAEMON = '/usr/lib/a13-face/a13faced.py';
const BUS_PATH = '/org/a13/Face';
const IFACE = 'org.a13.Face1';

const SIZE = 52;                // points: the pad's face slot (pinPad.js FACE)
const GREEN = [0.18, 0.76, 0.49];
const RED = [1.0, 0.48, 0.39];
// the success: the glyph's morph and the disc's pop, each on its spring
const MORPH = {omega: 22, zeta: 0.62};
const POP = {omega: 17, zeta: 0.40};
const STRETCH = 0.035;          // the disc's squash per unit of the spring's speed
const STRETCH_MAX = 0.22;
const TICK_AT = 0.92;           // the morph's share at which the vibrator ticks
const UNLOCK_AFTER_MS = 330;    // the pad slides away this long after the match
const GLOW_IN_MS = 120;
const GLOW_OUT_MS = 380;
const SPIN_MS = 1100;           // the looking arc: one turn
const SHAKE = {omega: 30, zeta: 0.25};
const SHAKE_PT = 7;
const RETRY_GAP_MS = 600;
const LIGHT_AFTER_MS = 2000;    // the light ends this long after a match at the latest

// a13-faced's hints (logic.py HINT_*): what to do, in the person's language
const HINTS = {
    wink: _('Wink'),
    turn: _('Turn your head a little'),
    look: _('Look at the screen'),
    dark: _('Too dark'),
    closer: _('Hold the phone closer'),
};

const T = {
    looking: _('Looking…'),
    failed: _('Not recognised: enter the PIN'),
    notLive: _('Not recognised: enter the PIN'),
    retry: _('Touch the face to try again'),
    camera: _('The camera is busy: enter the PIN'),
    pin: _('After a restart: the PIN'),
    'pin-pad': _('The PIN first'),
    'pin-timeout': _('Once a day: the PIN'),
    'locked-out': _('Too many tries: enter the PIN'),
};

const clamp01 = x => Math.min(Math.max(x, 0), 1);
const lerp = (a, b, t) => a + (b - a) * t;
const mix = (p, q, t) => [lerp(p[0], q[0], t), lerp(p[1], q[1], t)];

// the glyph, in a square from -1 to 1: the face's ring, eyes and smile,
// and the check mark the smile becomes (three points each: the stroke's
// start, its middle or corner, its end)
const SMILE = [[-0.44, 0.16], [0, 0.42], [0.44, 0.16]];
const SMILE_TAN = [[0.20, 0.17], [0.26, 0], [0.20, -0.17]];
const CHECK = [[-0.44, 0.02], [-0.13, 0.33], [0.45, -0.30]];
const EYES = [[-0.30, -0.22], [0.30, -0.22]];

// The face of the slot: a ring with a face that becomes a check on a green
// disc. Its parts are actors moved by their transforms (the disc, the glow,
// the arc) and one small Cairo glyph repainted only while it morphs.
const FaceBadge = GObject.registerClass(
class FaceBadge extends St.Widget {
    _init() {
        super._init({
            layout_manager: new Clutter.BinLayout(),
            reactive: true,
            accessible_name: _('Face'),
        });
        this._glow = new St.Widget({
            style: 'border-radius: 999px; background-color: rgba(46,194,126,0.35);' +
                'box-shadow: 0 0 18px 8px rgba(143,240,164,0.55);',
            opacity: 0,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        this._disc = new St.Widget({
            style: 'border-radius: 999px; background-color: #2ec27e;',
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
            scale_x: 0,
            scale_y: 0,
        });
        this._arc = new St.DrawingArea({
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
            opacity: 0,
        });
        this._arc.connect('repaint', area => this._paintArc(area));
        this._glyph = new St.DrawingArea();
        this._glyph.connect('repaint', area => this._paintGlyph(area));
        // (BinLayout fills a child only when it expands)
        for (const a of [this._glow, this._disc, this._arc, this._glyph]) {
            a.x_expand = a.y_expand = true;
            this.add_child(a);
        }
        this._morph = 0;
        this._tint = null;          // the ring's colour: null (white), RED
        this._ticked = false;
        this._gone = false;
        this._warmed = false;       // the disc and the glow painted once
        this._warmId = 0;
        this._shake = new Spring(p => (this.translation_x = p * this._shakePx()));
        this._pop = new Spring(p => this._applyPop(p));
        this._morphSpring = new Spring(p => {
            this._morph = p;
            if (!this._ticked && p >= TICK_AT) {
                this._ticked = true;
                tick('confirm');
            }
            this._glyph.queue_repaint();
        });
    }

    _scale() {
        return St.ThemeContext.get_for_stage(global.stage).scale_factor;
    }

    _shakePx() {
        return SHAKE_PT * this._scale();
    }

    vfunc_get_preferred_width(_forHeight) {
        const s = SIZE * this._scale();
        return [s, s];
    }

    vfunc_get_preferred_height(_forWidth) {
        const s = SIZE * this._scale();
        return [s, s];
    }

    // the disc's pop: its size on the spring, squashed and stretched by the
    // spring's speed (wider as it shoots out, taller as it springs back)
    _applyPop(p) {
        const v = this._pop.velocity;
        const s = Math.max(p, 0);
        const k = Math.clamp(v * STRETCH, -STRETCH_MAX, STRETCH_MAX);
        this._disc.set_scale(s * (1 + k), s * (1 - k));
    }

    _paintArc(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const r = Math.min(w, h) / 2;
        const lw = Math.max(2, r * 0.09);
        cr.setLineWidth(lw);
        cr.setLineCap(1);   // round
        cr.setSourceRGBA(1, 1, 1, 0.95);
        cr.arc(w / 2, h / 2, r - lw / 2 - 0.5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 0.55);
        cr.stroke();
        cr.$dispose();
    }

    _paintGlyph(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const r = Math.min(w, h) / 2;
        const m = this._morph;                 // 0 face .. 1 check (overshoots a little)
        const t = clamp01(m);
        const lw = Math.max(2, r * 0.09);
        cr.translate(w / 2, h / 2);
        // the ring fades as the disc covers it
        const ring = this._tint ?? [1, 1, 1];
        cr.setLineWidth(lw);
        cr.setSourceRGBA(ring[0], ring[1], ring[2], (this._tint ? 0.95 : 0.55) * (1 - t));
        cr.arc(0, 0, r - lw / 2 - 0.5, 0, 2 * Math.PI);
        cr.stroke();
        const u = r * 0.62;                    // the glyph's unit
        const sw = u * lerp(0.17, 0.24, t);   // its strokes thicken into the check's
        cr.setLineWidth(sw);
        cr.setLineCap(1);
        cr.setLineJoin(1);
        cr.setSourceRGBA(1, 1, 1, 1);
        // the eyes melt into the check's first stroke
        const e = clamp01(1 - t * 1.8);
        if (e > 0) {
            for (const eye of EYES) {
                const p = mix(eye, CHECK[0], t * 0.8);
                cr.arc(p[0] * u, p[1] * u, u * 0.11 * e, 0, 2 * Math.PI);
                cr.fill();
            }
        }
        // the smile bends into the check: its points move, its tangents
        // shrink to nothing (a curve becomes two straight strokes); the
        // spring's overshoot sharpens the check a little past its shape
        const P = SMILE.map((p, i) => mix(p, CHECK[i], m));
        const k = 1 - t;
        const tan = SMILE_TAN.map(v => [v[0] * k, v[1] * k]);
        cr.moveTo(P[0][0] * u, P[0][1] * u);
        cr.curveTo((P[0][0] + tan[0][0]) * u, (P[0][1] + tan[0][1]) * u,
            (P[1][0] - tan[1][0]) * u, (P[1][1] - tan[1][1]) * u, P[1][0] * u, P[1][1] * u);
        cr.curveTo((P[1][0] + tan[1][0]) * u, (P[1][1] + tan[1][1]) * u,
            (P[2][0] - tan[2][0]) * u, (P[2][1] - tan[2][1]) * u, P[2][0] * u, P[2][1] * u);
        cr.stroke();
        cr.$dispose();
    }

    // the arc running round the ring while the camera looks
    looking(on) {
        this._tint = null;
        this._glyph.queue_repaint();
        this._arc.remove_transition('rotation-angle-z');
        if (!on) {
            this._arc.ease({opacity: 0, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            return;
        }
        this._arc.ease({opacity: 255, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._prewarm();
        const spin = new Clutter.PropertyTransition({
            property_name: 'rotation-angle-z',
            duration: SPIN_MS,
            repeat_count: -1,
            progress_mode: Clutter.AnimationMode.LINEAR,
        });
        spin.set_from(0);
        spin.set_to(360);
        this._arc.add_transition('rotation-angle-z', spin);
    }

    // the disc and the glow painted once while the camera looks, all but
    // invisible (opacity 1 of 255), so that St has drawn their rounded
    // background and the glow's blurred shadow before the match: else the
    // success's first frame would draw them on the CPU
    _prewarm() {
        if (this._warmed || this._warmId)
            return;
        this._disc.set_scale(1, 1);
        this._disc.opacity = 1;
        this._glow.opacity = 1;
        this._warmId = global.stage.connect('after-paint', () => {
            this._warmed = true;
            this._endPrewarm();
        });
    }

    _endPrewarm() {
        if (!this._warmId)
            return;
        global.stage.disconnect(this._warmId);
        this._warmId = 0;
        if (this._gone)
            return;
        this._disc.set_scale(0, 0);
        this._disc.opacity = 255;
        this._glow.opacity = 0;
    }

    // not recognised: a soft sideways shake, the ring red for a moment
    refuse() {
        this.looking(false);
        this._tint = RED;
        this._glyph.queue_repaint();
        this._shake.progress = 0;
        this._shake.settle(0, SHAKE, null, -SHAKE.omega * 0.9);
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 900, () => {
            if (!this._gone && this._tint === RED) {
                this._tint = null;
                this._glyph.queue_repaint();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // the match: the morph, the pop, the glow; done() once the check stands
    succeed(done) {
        this._endPrewarm();
        this.looking(false);
        this._tint = null;
        this._ticked = false;
        this._morphSpring.progress = 0;
        this._pop.progress = 0;
        this._morphSpring.settle(1, MORPH, null, 0);
        this._pop.settle(1, POP, done, 0);
        this._glow.remove_all_transitions();
        this._glow.set_scale(0.7, 0.7);
        this._glow.opacity = 0;
        this._glow.ease({
            opacity: 255,
            scale_x: 1.15,
            scale_y: 1.15,
            duration: GLOW_IN_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => this._glow.ease({
                opacity: 0,
                scale_x: 1.35,
                scale_y: 1.35,
                duration: GLOW_OUT_MS,
                mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
            }),
        });
    }

    // back to the face (the next lock)
    reset() {
        if (this._gone)
            return;
        this._endPrewarm();
        this._morphSpring.stop();
        this._pop.stop();
        this._shake.stop();
        this.translation_x = 0;
        this._morph = 0;
        this._tint = null;
        this._disc.set_scale(0, 0);
        this._glow.remove_all_transitions();
        this._glow.opacity = 0;
        this.looking(false);
        this._glyph.queue_repaint();
    }

    vfunc_destroy() {
        this._endPrewarm();
        this._gone = true;
        this._morphSpring.stop();
        this._pop.stop();
        this._shake.stop();
        super.vfunc_destroy();
    }
});

// (for tests: the badge on its own)
export {FaceBadge};

function findSlot() {
    const walk = actor => {
        if (actor instanceof St.Widget && actor.has_style_class_name?.('a13-pin-face'))
            return actor;
        for (const child of actor.get_children()) {
            const found = walk(child);
            if (found)
                return found;
        }
        return null;
    };
    // the pad (pinPad.js) lives in the screen shield's group
    const group = Main.layoutManager.screenShieldGroup;
    return group ? walk(group) : null;
}

export class FaceUnlock {
    constructor() {
        this._pad = null;
        this._badge = null;
        this._icon = null;
        this._attempt = 0;          // the current attempt's number (0: none)
        this._running = false;
        this._lastTry = 0;
        this._destroyed = false;
        this._lightLockId = 0;      // a match's light: its end (_lightAfterMatch)
        this._lightTimerId = 0;
        this._user = GLib.get_user_name();
        this._light = new FaceLight();
        this._statusId = Gio.DBus.system.signal_subscribe(BUS_NAME, IFACE, 'Status', BUS_PATH,
            null, Gio.DBusSignalFlags.NONE, (c, s, p, i, n, params) => this._status(...params.deepUnpack()));
        import('./pinPad.js').then(pad => {
            if (this._destroyed)
                return;
            this._pad = pad;
            this._openedId = pad.pinEvents.connect('opened', () => this._opened());
            this._closedId = pad.pinEvents.connect('closed', () => this._closed());
            if (pad.padState?.().open)
                this._opened();
        }).catch(e => console.log(`a13-phone: face unlock: no PIN pad (${e.message})`));
    }

    destroy() {
        this._destroyed = true;
        this._lightAfterClear();
        if (this._pad) {
            this._pad.pinEvents.disconnect(this._openedId);
            this._pad.pinEvents.disconnect(this._closedId);
        }
        Gio.DBus.system.signal_unsubscribe(this._statusId);
        this._cancel();
        this._light.destroy();
        this._detachBadge();
        this._pad?.faceStatus('off');
    }

    // our face into the pad's slot, in place of its static icon
    _attachBadge() {
        const slot = findSlot();
        if (!slot)
            return null;
        if (this._badge?.get_parent() === slot)
            return this._badge;
        this._detachBadge();
        this._icon = slot.get_children().find(c => c.has_style_class_name?.('a13-pin-face-icon')) ?? null;
        this._icon?.hide();
        this._badge = new FaceBadge();
        this._badge.x_align = Clutter.ActorAlign.CENTER;
        this._badge.connect('button-release-event', () => this._tapped());
        this._badge.connect('touch-event', (a, event) => {
            if (event.type() === Clutter.EventType.TOUCH_END)
                this._tapped();
            return Clutter.EVENT_PROPAGATE;
        });
        slot.insert_child_at_index(this._badge, 0);
        return this._badge;
    }

    _detachBadge() {
        this._icon?.show();
        this._icon = null;
        this._badge?.destroy();
        this._badge = null;
    }

    _call(method, args, type, timeout = 5000) {
        return new Promise((resolve, reject) => {
            Gio.DBus.system.call(BUS_NAME, BUS_PATH, IFACE, method, args,
                type ? new GLib.VariantType(type) : null, Gio.DBusCallFlags.NONE, timeout, null,
                (bus, res) => {
                    try {
                        resolve(bus.call_finish(res).deepUnpack());
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    _opened() {
        this._attachBadge()?.reset();
        this._try();
    }

    _closed() {
        this._cancel();
        this._pad?.faceStatus('off');
    }

    _tapped() {
        if (this._running || GLib.get_monotonic_time() / 1000 - this._lastTry < RETRY_GAP_MS)
            return;
        if (this._pad?.padState?.().open)
            this._try();
    }

    async _try() {
        const pad = this._pad;
        if (!pad)
            return;
        if (!GLib.file_test(FACE_DAEMON, GLib.FileTest.EXISTS)) {
            pad.faceStatus('off');
            return;
        }
        const attempt = ++this._attempt;
        this._lastTry = GLib.get_monotonic_time() / 1000;
        let state;
        try {
            [state] = await this._call('Available', new GLib.Variant('(s)', [this._user]), '(s)');
        } catch (e) {
            // no a13-faced: no face unlock
            console.log(`a13-phone: face unlock: ${e.message}`);
            pad.faceStatus('off');
            return;
        }
        if (attempt !== this._attempt)
            return;
        // the pad's own rule too (pinPad.js): no PIN in this session yet, or a
        // wrong PIN since: no camera, only the reason under the face
        if (state === 'ready' && !pad.faceUnlockAllowed())
            state = 'pin-pad';
        if (state !== 'ready') {
            pad.faceStatus(state in T ? 'hint' : 'off', T[state] ?? '');
            return;
        }
        this._running = true;
        const badge = this._attachBadge();
        badge?.reset();
        badge?.looking(true);
        pad.faceStatus('looking', T.looking);
        const t0 = GLib.get_monotonic_time();
        let result;
        try {
            [result] = await this._call('Verify', new GLib.Variant('(s)', [this._user]), '(s)', 15000);
        } catch (e) {
            console.log(`a13-phone: face unlock: ${e.message}`);
            result = 'camera';
        }
        if (attempt !== this._attempt)
            return;
        this._running = false;
        console.log(`a13-phone: face unlock: ${result} after ${((GLib.get_monotonic_time() - t0) / 1000).toFixed(0)} ms`);
        this._result(result);
    }

    _status(state, text) {
        if (!this._running || !this._pad)
            return;
        if (state === 'fill') {
            this._light.fill(this._json(text).level ?? 0.7);
            return;
        }
        if (state === 'light') {
            this._runLight(this._json(text));
            return;
        }
        if (state === 'light-next') {
            // the camera saw enough of this stop: the band moves on
            const j = this._json(text);
            this._light.next(j.id, j.k);
            return;
        }
        if (state === 'ok') {
            // a match (the method's answer follows): the light stays until
            // the session is open (_result)
            return;
        }
        if (!['looking', 'hint'].includes(state)) {
            // another result: the light ends now
            this._light.stop();
            return;
        }
        if (state === 'hint')
            this._pad.faceStatus('hint', HINTS[text] ?? text);
        else if (state === 'looking')
            this._pad.faceStatus('looking', T.looking);
    }

    _json(text) {
        try {
            return JSON.parse(text) ?? {};
        } catch {
            return {};
        }
    }

    // the band's sequence; its times go back to a13-faced (each arrival at
    // once, all of them after the last stop)
    async _runLight(plan) {
        if (!Array.isArray(plan.stops))
            return;
        const attempt = this._attempt;
        let transform = 0;
        const monitor = Main.layoutManager.primaryMonitor;
        if (monitor && monitor.width > monitor.height) {
            try {
                transform = await getTransform();
            } catch {
                transform = 0;
            }
        }
        if (attempt !== this._attempt || !this._running)
            return;
        const live = () => attempt === this._attempt && this._running;
        this._light.run(plan, (id, k, at) => {
            if (live()) {
                this._call('LightAt', new GLib.Variant('(uux)', [id, k, at]), null)
                    .catch(e => console.log(`a13-phone: face light: ${e.message}`));
            }
        }, (id, times) => {
            if (live()) {
                this._call('LightShown', new GLib.Variant('(ua(xx))', [id, times]), null)
                    .catch(e => console.log(`a13-phone: face light: ${e.message}`));
            }
        }, transform);
    }

    // the screen's light after a match: on until the session is open (the
    // pad has slid away), LIGHT_AFTER_MS at most, then it eases out
    _lightAfterMatch() {
        this._lightAfterClear();
        const shield = Main.screenShield;
        const end = () => {
            this._lightAfterClear();
            this._light.stop();
        };
        if (shield)
            this._lightLockId = shield.connect('locked-changed', () => !shield.locked && end());
        this._lightTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LIGHT_AFTER_MS, () => {
            this._lightTimerId = 0;
            end();
            return GLib.SOURCE_REMOVE;
        });
    }

    _lightAfterClear() {
        if (this._lightLockId)
            Main.screenShield?.disconnect(this._lightLockId);
        this._lightLockId = 0;
        if (this._lightTimerId)
            GLib.source_remove(this._lightTimerId);
        this._lightTimerId = 0;
    }

    _result(result) {
        const pad = this._pad;
        const badge = this._badge;
        if (result !== 'ok')
            this._light.stop();
        switch (result) {
        case 'ok': {
            if (!pad.faceUnlockAllowed() || !pad.padState?.().open) {
                this._light.stop();
                badge?.reset();
                return;
            }
            const attempt = this._attempt;
            this._lightAfterMatch();
            pad.faceStatus('ok', '');
            Frames.begin('face success');
            badge?.succeed(() => Frames.end('face success'));
            const after = UNLOCK_AFTER_MS * St.Settings.get().slow_down_factor;
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, after, () => {
                if (attempt === this._attempt && !pad.unlockByFace()) {
                    this._lightAfterClear();
                    this._light.stop();
                    if (badge === this._badge)
                        badge?.reset();
                }
                return GLib.SOURCE_REMOVE;
            });
            if (!badge)
                Frames.end('face success');
            break;
        }
        case 'failed':
            badge?.refuse();
            pad.faceStatus('failed', T.failed);
            break;
        case 'no-face':
            badge?.looking(false);
            pad.faceStatus('hint', T.retry);
            break;
        case 'cancelled':
        case 'busy':
            badge?.looking(false);
            break;
        case 'camera':
            badge?.looking(false);
            pad.faceStatus('hint', T.camera);
            break;
        default:
            badge?.looking(false);
            pad.faceStatus(result in T ? 'hint' : 'off', T[result] ?? '');
        }
    }

    _cancel() {
        this._attempt++;
        this._lightAfterClear();
        this._light.stop();
        if (this._running) {
            this._running = false;
            this._call('Cancel', null, null).catch(() => {});
        }
        this._badge?.looking(false);
    }
}
