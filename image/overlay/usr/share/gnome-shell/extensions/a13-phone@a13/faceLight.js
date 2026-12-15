// SPDX-License-Identifier: GPL-2.0-or-later
// The screen's light for face unlock (faceUnlock.js drives it; a13-faced
// decides, light.py there has the reasons):
// - the fill light: in a dark room the screen lights the face. A soft white
//   glow comes up along all four edges of the lock screen (the middle,
//   where the PIN pad's keys are, stays clear) and the backlight eases up
//   to FILL_LEVEL of its range (the full range: a dark room), never a flash;
// - the light test: a luminous band lies along the screen's edge, a thin
//   bright line at the very edge with a soft glow inward and rounded ends,
//   and runs along the edge from stop to stop (the top, the bottom, the
//   sides, the corners: a corner's band bends round it) in the order
//   a13-faced drew at random. Its two ends are springs chasing a point that
//   glides the shorter way round the edge: the head runs ahead, the tail
//   follows softer, so the band stretches while it travels and gathers
//   itself again when it arrives (jelly, never rigid). At the first stop it
//   grows out of its middle; after the last it draws itself in and fades.
//   It rests at a stop until a13-faced says the camera saw enough of it
//   (Status 'light-next'), or hold_max at most. While it runs the fill's
//   frame steps back (the band is the light then) and the backlight is at
//   LIGHT_LEVEL. For each stop it notes when the band was first painted at
//   rest there (LightAt, at once) and when it was first painted moving on
//   (the stage's after-paint, CLOCK_MONOTONIC microseconds: the picture
//   reaches the panel at its next refresh, which a13-faced allows for), and
//   gives all of them back after the last (LightShown).
// - stop(): everything eases out and the backlight goes back to where it
//   was at once (a soft ramp, no jump). faceUnlock.js calls it on every end
//   of an attempt (a result, the pad closed, a cancel, the PIN typed, an
//   error, the extension off); the screen going off and a timer of its own
//   end it too, should all of those miss (MAX_ON_MS).
// The band is drawn by the GPU: one actor the size of the screen with a
// small GLSL program (Shell.GLSLEffect, as the Shell's own lightbox) that
// gives each pixel the band's light by its distance from the band's spine:
// up to five pieces of the edge (lines and the corners' arcs), set as
// uniforms each frame. light.py's band_profile and edge_path are the same
// numbers; the plan brings them (mm), scaled here to the screen's pixels.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {pick} from './device.js';


const FILL_PEAK = 1.0;          // the fill's light at the edges
const FILL_DEPTH = 0.50;        // the fill reaches this share of the short side in
const FADE_MS = 220;            // the band in and out, the fill in
const BACKLIGHT_MS = 260;       // the backlight's ease, up and back
const MAX_ON_MS = 16000;        // whatever happens, off after this long
// the band's ends: springs (rad/s, damping) chasing the gliding point
const HEAD_W = 60, HEAD_Z = 0.55;
const TAIL_W = 45, TAIL_Z = 1.0;
const REST_MM = 1.5;            // at rest: both ends this near their place
const REST_SPEED_MM = 40;       // and slower than this (mm/s)
const GLIDE_MIN = 0.55;         // a glide's time: (GLIDE_MIN + the rest x its share
                                // of half the way round) x plan.glide
// the band's numbers when the plan has none (light.py's)
const BAND = {len: 115, core: 1.2, soft: 2.0, taper: 12, depth: 30, halo: 0.65, round: 24, ends: 18, corner: 6.0,
    screen: pick([68.6, 152.9], [136, 217])};

const STOPS = {
    T: [0.5, 0.0], B: [0.5, 1.0], L: [0.0, 0.5], R: [1.0, 0.5],
    TL: [0.0, 0.0], TR: [1.0, 0.0], BL: [0.0, 1.0], BR: [1.0, 1.0],
};

const clamp01 = x => Math.min(Math.max(x, 0), 1);
const easeInOut = t => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const nowUs = () => GLib.get_monotonic_time();

// -- the screen's edge: a rounded rectangle w x h (corners rc), walked
// clockwise from the top left corner's end, as light.py's edge_path ----------
function edgePath(w, h, rc) {
    const a = w - 2 * rc, b = h - 2 * rc, q = Math.PI * rc / 2;
    const lines = [[rc, 0, w - rc, 0], [w, rc, w, h - rc], [w - rc, h, rc, h], [0, h - rc, 0, rc]];
    const arcs = [[w - rc, rc], [w - rc, h - rc], [rc, h - rc], [rc, rc]];
    const path = [];
    let s = 0;
    for (let k = 0; k < 4; k++) {
        const n = k % 2 ? b : a;
        path.push({line: true, s0: s, s1: s + n, d: lines[k]});
        s += n;
        path.push({line: false, s0: s, s1: s + q, d: [...arcs[k], -Math.PI / 2 + k * Math.PI / 2]});
        s += q;
    }
    return {path, per: s, rc};
}

// the place on the edge nearest to (x, y)
function sOfPoint(edge, x, y) {
    let best = [1e9, 0];
    for (const p of edge.path) {
        let c;
        if (p.line) {
            const [ax, ay, bx, by] = p.d, n = p.s1 - p.s0;
            const dx = (bx - ax) / n, dy = (by - ay) / n;
            const t = Math.min(Math.max((x - ax) * dx + (y - ay) * dy, 0), n);
            c = [Math.hypot(x - ax - dx * t, y - ay - dy * t), p.s0 + t];
        } else {
            const [cx, cy, th0] = p.d;
            let phi = Math.atan2(y - cy, x - cx);
            while (phi < th0 - Math.PI / 4 - 1e-9)
                phi += 2 * Math.PI;
            while (phi > th0 + 2 * Math.PI - Math.PI / 4)
                phi -= 2 * Math.PI;
            const t = Math.min(Math.max(phi - th0, 0), Math.PI / 2) * edge.rc;
            const ang = th0 + t / edge.rc;
            c = [Math.hypot(x - cx - edge.rc * Math.cos(ang), y - cy - edge.rc * Math.sin(ang)), p.s0 + t];
        }
        if (c[0] < best[0])
            best = c;
    }
    return best[1];
}

// the point at place v on the edge
function pointOn(edge, v) {
    v = ((v % edge.per) + edge.per) % edge.per;
    for (const p of edge.path) {
        if (v >= p.s0 && v <= p.s1) {
            if (p.line) {
                const [ax, ay, bx, by] = p.d, t = (v - p.s0) / (p.s1 - p.s0);
                return [ax + (bx - ax) * t, ay + (by - ay) * t];
            }
            const [cx, cy, th0] = p.d, ang = th0 + (v - p.s0) / edge.rc;
            return [cx + edge.rc * Math.cos(ang), cy + edge.rc * Math.sin(ang)];
        }
    }
    return [edge.path[0].d[0], edge.path[0].d[1]];
}

// the spine from s = tail to s = head as up to five pieces for the shader:
// [kind (1 line, 2 arc), a: (ax, ay, bx, by) or (cx, cy, r, 0), t0, t1]
function spinePieces(edge, tail, head) {
    const out = [];
    for (const shift of [-edge.per, 0, edge.per]) {
        for (const p of edge.path) {
            const u0 = Math.max(p.s0, tail + shift), u1 = Math.min(p.s1, head + shift);
            if (u0 > u1 || out.length >= 5)
                continue;
            if (p.line) {
                const [ax, ay, bx, by] = p.d, n = p.s1 - p.s0;
                const dx = (bx - ax) / n, dy = (by - ay) / n;
                const t0 = u0 - p.s0, t1 = u1 - p.s0;
                out.push([1, [ax + dx * t0, ay + dy * t0, ax + dx * t1, ay + dy * t1], 0, 0]);
            } else {
                const [cx, cy, th0] = p.d;
                out.push([2, [cx, cy, edge.rc, 0], th0 + (u0 - p.s0) / edge.rc, th0 + (u1 - p.s0) / edge.rc]);
            }
        }
    }
    return out;
}

// -- the band's shader ------------------------------------------------------
// its core: the distance from the spine (up to five pieces of the edge);
// its glow: the depth from the edge with rounder corners (glow.x) and the
// place along that edge, against the band's ends there (ends.xy, its
// perimeter ends.z): light.py's band_light
const BAND_DECL = `
uniform vec2 size;
uniform vec4 prof;
uniform vec4 glow;
uniform vec4 ends;
uniform float peak;
uniform vec4 a0; uniform vec4 b0; uniform vec4 a1; uniform vec4 b1;
uniform vec4 a2; uniform vec4 b2; uniform vec4 a3; uniform vec4 b3;
uniform vec4 a4; uniform vec4 b4;
float band_piece(vec2 p, vec4 a, vec4 b) {
  if (b.x > 1.5) {
    vec2 v = p - a.xy;
    float mid = 0.5 * (b.y + b.z);
    float phi = mid + mod(atan(v.y, v.x) - mid + 3.14159265, 6.28318531) - 3.14159265;
    if (phi >= b.y && phi <= b.z)
      return abs(length(v) - a.z);
    return min(length(v - a.z * vec2(cos(b.y), sin(b.y))), length(v - a.z * vec2(cos(b.z), sin(b.z))));
  }
  if (b.x > 0.5) {
    vec2 ab = a.zw - a.xy;
    float t = clamp(dot(p - a.xy, ab) / max(dot(ab, ab), 0.0001), 0.0, 1.0);
    return length(p - a.xy - ab * t);
  }
  return 100000.0;
}
vec2 glow_place(vec2 p) {
  float R = glow.x;
  vec2 hs = 0.5 * size;
  vec2 c = p - hs;
  vec2 q = abs(c) - (hs - R);
  float a = size.x - 2.0 * R, b = size.y - 2.0 * R, qa = 1.57079633 * R;
  if (q.x > 0.0 && q.y > 0.0) {
    float k = c.x > 0.0 ? (c.y < 0.0 ? 0.0 : 1.0) : (c.y > 0.0 ? 2.0 : 3.0);
    vec2 o = vec2(c.x > 0.0 ? size.x - R : R, c.y > 0.0 ? size.y - R : R);
    float th0 = -1.57079633 + k * 1.57079633;
    float t = mod(atan(p.y - o.y, p.x - o.x) - th0 + 3.14159265, 6.28318531) - 3.14159265;
    float s0 = k < 0.5 ? a : (k < 1.5 ? a + qa + b : (k < 2.5 ? 2.0 * a + 2.0 * qa + b : 2.0 * a + 3.0 * qa + 2.0 * b));
    return vec2(R - length(q), s0 + clamp(t, 0.0, 1.57079633) * R);
  }
  if (q.x > q.y) {
    if (c.x > 0.0)
      return vec2(R - q.x, a + qa + clamp(p.y - R, 0.0, b));
    return vec2(R - q.x, 2.0 * a + 3.0 * qa + b + clamp(size.y - R - p.y, 0.0, b));
  }
  if (c.y < 0.0)
    return vec2(R - q.y, clamp(p.x - R, 0.0, a));
  return vec2(R - q.y, a + 2.0 * qa + b + clamp(size.x - R - p.x, 0.0, a));
}
`;
const BAND_CODE = `
vec2 p = cogl_tex_coord_in[0].xy * size;
// (the core only near the edge: the spine lies on it, at most 0.3 of the
// corner's radius in at the corners; the rest of the screen skips it)
float ed = min(min(p.x, p.y), min(size.x - p.x, size.y - p.y));
float d = 100000.0;
if (ed < prof.x + prof.y + 0.3 * glow.w + 1.0)
  d = min(min(band_piece(p, a0, b0), band_piece(p, a1, b1)),
          min(min(band_piece(p, a2, b2), band_piece(p, a3, b3)), band_piece(p, a4, b4)));
float core = 1.0 - smoothstep(prof.x, prof.x + prof.y, d);
vec2 g = glow_place(p);
float h = clamp(1.0 - max(g.x, 0.0) / prof.z, 0.0, 1.0);
float u = mod(g.y - ends.x, ends.z);
float n = ends.y - ends.x;
float e = u <= n ? min(u, n - u) : -min(u - n, ends.z - u);
core *= smoothstep(-glow.z, glow.z, e);
float halo = prof.w * h * h * h * (1.0 - smoothstep(0.0, glow.y, max(-e, 0.0)));
float a = peak * (core + (1.0 - core) * halo) * cogl_color_in.a;
cogl_color_out = vec4(a, a, a, a);
`;

const BandEffect = GObject.registerClass(
class BandEffect extends Shell.GLSLEffect {
    _init(params) {
        super._init(params);
        this._loc = {};
        for (const name of ['size', 'prof', 'glow', 'ends', 'peak', 'a0', 'b0', 'a1', 'b1', 'a2', 'b2', 'a3', 'b3', 'a4', 'b4'])
            this._loc[name] = this.get_uniform_location(name);
    }

    vfunc_build_pipeline() {
        this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, BAND_DECL, BAND_CODE, true);
    }

    // size: [w, h] px; prof: [core, soft, depth (px), halo]; glow: [round,
    // ends, taper, the edge's corner (px)]; ends: the band's ends on the glow's edge [tail, head, its
    // perimeter]; pieces: spinePieces()
    set(size, prof, glow, ends, peak, pieces) {
        this.set_uniform_float(this._loc.size, 2, size);
        this.set_uniform_float(this._loc.prof, 4, prof);
        this.set_uniform_float(this._loc.glow, 4, glow);
        this.set_uniform_float(this._loc.ends, 4, [...ends, 0]);
        this.set_uniform_float(this._loc.peak, 1, [peak]);
        for (let i = 0; i < 5; i++) {
            const p = pieces[i];
            this.set_uniform_float(this._loc[`a${i}`], 4, p ? p[1] : [0, 0, 0, 0]);
            this.set_uniform_float(this._loc[`b${i}`], 4, p ? [p[0], p[2], p[3], 0] : [0, 0, 0, 0]);
        }
        this.queue_repaint();
    }
});

// a spring's step (x chases target; returns [x, v])
function spring(x, v, target, w, z, dt) {
    const a = w * w * (target - x) - 2 * z * w * v;
    v += a * dt;
    return [x + v * dt, v];
}

export class FaceLight {
    constructor() {
        this._root = null;
        this._band = null;
        this._effect = null;
        this._fill = null;
        this._ticker = null;
        this._paintId = 0;
        this._fillOn = false;
        this._fillLevel = 0;
        this._run = null;
        this._backlights = null;    // [[backlight, level before]]
        this._rampId = 0;
        this._guardId = 0;
        this._powerId = 0;
        this._transform = 0;
    }

    get active() {
        return !!(this._root && (this._fillOn || this._run));
    }

    // -- the actors ---------------------------------------------------------------
    _ensure() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return false;
        const group = Main.layoutManager.screenShieldGroup;
        if (!this._root) {
            this._root = new St.Widget({reactive: false, clip_to_allocation: true, opacity: 255});
            this._root.connect('destroy', () => {
                this._root = this._band = this._fill = this._effect = null;
            });
            this._fill = new St.DrawingArea({opacity: 0, reactive: false});
            this._fill.connect('repaint', area => this._paintFill(area));
            // (white, its light given by the shader)
            this._band = new St.Widget({opacity: 0, reactive: false, style: 'background-color: white;'});
            this._effect = new BandEffect();
            this._band.add_effect(this._effect);
            this._root.add_child(this._fill);
            this._root.add_child(this._band);
        }
        // above the PIN pad (the light lies over its edges, not its keys)
        const pad = this._padScreen(group);
        if (this._root.get_parent() !== group) {
            this._root.get_parent()?.remove_child(this._root);
            if (pad)
                group.insert_child_above(this._root, pad);
            else
                group.add_child(this._root);
        }
        this._root.set_position(0, 0);
        this._root.set_size(monitor.width, monitor.height);
        this._fill.set_size(monitor.width, monitor.height);
        this._band.set_size(monitor.width, monitor.height);
        // the screen going off ends it all (the backlight back first)
        if (!this._powerId) {
            const mm = global.backend.get_monitor_manager();
            this._powerId = mm.connect('power-save-mode-changed', () => {
                if (mm.power_save_mode !== 0 && this.active)
                    this.stop();
            });
        }
        return true;
    }

    _padScreen(group) {
        // the pad's own actor: the one holding its face slot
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
        let a = group ? walk(group) : null;
        while (a && a.get_parent() !== group)
            a = a.get_parent();
        return a;
    }

    _paintFill(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const d = FILL_DEPTH * Math.min(w, h);
        const edge = (x0, y0, x1, y1, rect) => {
            const g = new Cairo.LinearGradient(x0, y0, x1, y1);
            for (let i = 0; i <= 8; i++) {
                const q = i / 8;
                g.addColorStopRGBA(q, 1, 1, 1, FILL_PEAK * (1 - q));
            }
            cr.setSource(g);
            cr.rectangle(...rect);
            cr.fill();
        };
        edge(0, 0, 0, d, [0, 0, w, d]);
        edge(0, h, 0, h - d, [0, h - d, w, d]);
        edge(0, 0, d, 0, [0, 0, d, h]);
        edge(w, 0, w - d, 0, [w - d, 0, d, h]);
        cr.$dispose();
    }

    // a stop (portrait shares) on the stage, the lock screen turned or not
    _toStage([bx, by]) {
        const [w, h] = [this._root.width, this._root.height];
        switch (this._transform) {
        case 1: return [(1 - by) * w, bx * h];      // the camera on the right
        case 2: return [(1 - bx) * w, (1 - by) * h];
        case 3: return [by * w, (1 - bx) * h];      // the camera on the left
        default: return [bx * w, by * h];
        }
    }

    _portraitSize() {
        const [w, h] = [this._root.width, this._root.height];
        return this._transform % 2 ? [h, w] : [w, h];
    }

    _backlight(level) {
        const manager = Main.brightnessManager;
        if (level === null) {
            if (!this._backlights)
                return;
            const back = this._backlights;
            this._backlights = null;
            this._ramp(back.map(([b, l]) => [b, l]), () => {
                if (manager && !this._backlights)
                    manager._inhibitUpdates = false;
            });
            return;
        }
        if (!this._backlights) {
            this._backlights = global.backend.get_monitor_manager().get_monitors()
                .filter(m => m.is_active() && m.get_backlight())
                .map(m => [m.get_backlight(), m.get_backlight().brightness]);
            if (manager && this._backlights.length)
                manager._inhibitUpdates = true;
        }
        // never darker than the person had it
        this._ramp(this._backlights.map(([b, l]) => {
            const lo = b.brightnessMin, hi = b.brightnessMax;
            return [b, Math.max(l, Math.round(lo + clamp01(level) * (hi - lo)))];
        }));
    }

    _ramp(targets, done = null) {
        if (this._rampId)
            GLib.source_remove(this._rampId);
        const from = targets.map(([b]) => b.brightness);
        const t0 = nowUs();
        this._rampEnd = {targets, done};
        const step = () => {
            const t = clamp01((nowUs() - t0) / 1000 / BACKLIGHT_MS);
            const e = easeInOut(t);
            targets.forEach(([b, to], i) => {
                const v = Math.round(from[i] + (to - from[i]) * e);
                if (b.brightness !== v)
                    b.brightness = v;
            });
            if (t < 1)
                return GLib.SOURCE_CONTINUE;
            this._rampId = 0;
            this._rampEnd = null;
            done?.();
            return GLib.SOURCE_REMOVE;
        };
        this._rampId = GLib.timeout_add(GLib.PRIORITY_HIGH, 16, step);
        step();
    }

    // the running ramp's end at once (its levels set, its last step done)
    _rampNow() {
        if (this._rampId) {
            GLib.source_remove(this._rampId);
            this._rampId = 0;
        }
        const end = this._rampEnd;
        this._rampEnd = null;
        if (!end)
            return;
        for (const [b, to] of end.targets) {
            if (b.brightness !== to)
                b.brightness = to;
        }
        end.done?.();
    }

    _guard() {
        if (this._guardId)
            GLib.source_remove(this._guardId);
        this._guardId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, MAX_ON_MS, () => {
            this._guardId = 0;
            console.log('a13-phone: face light: still on after the longest time, off');
            this.stop();
            return GLib.SOURCE_REMOVE;
        });
    }

    // -- the fill light -----------------------------------------------------------
    fill(level) {
        if (!this._ensure())
            return;
        this._fillOn = true;
        this._fillLevel = level;
        this._guard();
        if (!this._run) {
            this._fill.ease({opacity: 255, duration: FADE_MS * 2, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            this._backlight(level);
        }
    }

    // -- the band -------------------------------------------------------------------
    // the band's geometry on the stage (logical px), from the plan's mm
    _bandGeometry(band) {
        const [w, h] = [this._root.width, this._root.height];
        const [pw] = this._portraitSize();
        const k = pw / band.screen[0];            // px per mm
        return {
            k, size: [w, h],
            edge: edgePath(w, h, band.corner * k),
            glowEdge: edgePath(w, h, band.round * k),
            len: band.len * k,
            prof: [band.core * k, band.soft * k, band.depth * k, band.halo],
            glow: [band.round * k, band.ends * k, band.taper * k, band.corner * k],
        };
    }

    // a stop's place on the stage's edge (px along it)
    _stopPlace(geo, name) {
        const [x, y] = this._toStage(STOPS[name]);
        return sOfPoint(geo.edge, x, y);
    }

    _drawBand(run) {
        const g = run.geo;
        // (at rest nothing moves: no new frame for the GPU)
        if (run.drawn && Math.abs(run.drawn[0] - run.tail) < 0.05 && Math.abs(run.drawn[1] - run.head) < 0.05)
            return;
        run.drawn = [run.tail, run.head];
        // the band's ends on the glow's rounder edge
        const ge = g.glowEdge;
        const gt = sOfPoint(ge, ...pointOn(g.edge, run.tail));
        let gh = sOfPoint(ge, ...pointOn(g.edge, run.head));
        if (run.head - run.tail < 1)
            gh = gt;
        else if (gh <= gt)
            gh += ge.per;
        this._effect?.set(g.size, g.prof, g.glow, [gt, gh, ge.per], 1.0, spinePieces(g.edge, run.tail, run.head));
    }

    // one frame of the band's motion: dt (s); sets run.phase on arrival
    _step(run, dt) {
        const g = run.geo;
        const half = run.half;
        let target;
        if (run.phase === 'glide') {
            run.gt += dt;
            const u = clamp01(run.gt / run.gdur);
            target = run.from + run.delta * easeInOut(u);
        } else {
            target = run.c;
        }
        [run.head, run.vh] = spring(run.head, run.vh, target + half, HEAD_W, HEAD_Z, dt);
        [run.tail, run.vt] = spring(run.tail, run.vt, target - half, TAIL_W, TAIL_Z, dt);
        // keep the numbers round the edge's start
        const per = g.edge.per;
        const shift = run.c >= per ? -per : run.c < 0 ? per : 0;
        if (shift) {
            for (const key of ['c', 'from', 'head', 'tail'])
                run[key] += shift;
            target += shift;
        }
        const tol = REST_MM * g.k, slow = REST_SPEED_MM * g.k;
        const settled = Math.abs(run.head - target - half) < tol && Math.abs(run.tail - target + half) < tol &&
            Math.abs(run.vh) < slow && Math.abs(run.vt) < slow;
        if (run.phase === 'in') {
            // grown out of its middle, faded in, the backlight up
            run.gt += dt;
            this._band.opacity = Math.round(255 * easeInOut(clamp01(run.gt / (FADE_MS / 1000))));
            if (settled && run.gt >= Math.max(FADE_MS, BACKLIGHT_MS) / 1000)
                this._arrive(run);
        } else if (run.phase === 'glide' && run.gt >= run.gdur && settled) {
            this._arrive(run);
        }
        if (run.phase === 'rest') {
            // on to the next stop: a13-faced saw enough of this one, or the
            // longest rest is over (the shortest one first)
            const held = (nowUs() - run.restAt) / 1000;
            if (held >= run.hold && (run.go.has(run.k) || held >= run.holdMax))
                this._moveOn(run);
        }
        if (run.phase === 'out') {
            run.gt += dt;
            this._band.opacity = Math.round(255 * (1 - easeInOut(clamp01(run.gt / (FADE_MS / 1000)))));
            if (run.gt >= FADE_MS / 1000 + 0.05)
                this._endRun(run);
        }
    }

    // at rest at a stop: drawn once more, so its first paint at rest is noted
    _arrive(run) {
        run.phase = 'rest';
        run.restAt = nowUs();
        run.drawn = null;
    }

    _moveOn(run) {
        const k = run.k;
        if (k + 1 >= run.stops.length) {
            // the last: the band draws itself in and fades
            run.phase = 'out';
            run.gt = 0;
            run.half = 0;
            return;
        }
        const g = run.geo;
        const per = g.edge.per;
        const to = run.places[k + 1];
        let d = to - run.c;
        d -= per * Math.round(d / per);       // the shorter way round
        run.from = run.c;
        run.delta = d;
        run.c = run.c + d;
        run.gt = 0;
        run.gdur = run.glide / 1000 * (GLIDE_MIN + (1 - GLIDE_MIN) * Math.abs(d) / (per / 2));
        run.k = k + 1;
        run.phase = 'glide';
        run.left = k;                          // its leave goes to the next paint
    }

    // a13-faced: the camera saw enough of stop k
    next(id, k) {
        if (this._run && this._run.id === id)
            this._run.go.add(k);
    }

    // -- the light test ----------------------------------------------------------
    // plan: {id, stops, hold, hold_max, glide, level, band}; arrived(id, k, us)
    // at once when stop k was first painted at rest; done(id, [[arrive,
    // leave]...]) after the last stop (not when stopped)
    run(plan, arrived, done, transform = 0) {
        if (!this._ensure())
            return;
        this._stopRun();
        this._transform = transform;
        const stops = (plan.stops ?? []).filter(s => s in STOPS);
        if (!stops.length)
            return;
        const geo = this._bandGeometry({...BAND, ...plan.band ?? {}});
        const places = stops.map(s => this._stopPlace(geo, s));
        const c = places[0];
        const run = {
            id: plan.id, stops, places, geo, arrived, done,
            hold: plan.hold ?? 100, holdMax: plan.hold_max ?? 700, glide: plan.glide ?? 220,
            times: stops.map(() => [0, 0]), go: new Set(),
            // grows out of its middle
            c, from: c, delta: 0, head: c, tail: c, vh: 0, vt: 0, half: geo.len / 2,
            phase: 'in', gt: 0, gdur: 0, k: 0, restAt: 0, left: -1, last: nowUs(),
        };
        this._run = run;
        this._guard();
        this._fill.ease({opacity: 0, duration: FADE_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._backlight(Math.max(plan.level ?? 1.0, this._fillOn ? this._fillLevel : 0));
        this._band.remove_all_transitions();
        this._band.opacity = 0;
        this._drawBand(run);
        this._paintId = global.stage.connect('after-paint', () => {
            if (run !== this._run)
                return;
            const now = nowUs();
            // moving on from a rest: that rest is over
            if (run.left >= 0 && !run.times[run.left][1]) {
                run.times[run.left][1] = now;
                run.left = -1;
            }
            if (run.phase === 'rest' && !run.times[run.k][0]) {
                run.times[run.k][0] = now;
                run.arrived?.(run.id, run.k, now);
            }
            if (run.phase === 'out' && !run.sent) {
                // the last rest is over: its times go now, the fade needs none
                if (!run.times[run.k][1])
                    run.times[run.k][1] = now;
                run.sent = true;
                run.done?.(run.id, run.times);
            }
        });
        // the motion: a frame clock tick (a timeline that never ends)
        this._ticker = new Clutter.Timeline({actor: this._root, duration: 1000, repeat_count: -1});
        this._ticker.connect('new-frame', () => {
            if (run !== this._run)
                return;
            const now = nowUs();
            // (small steps: the springs are stiff)
            let dt = Math.min((now - run.last) / 1e6, 0.05);
            run.last = now;
            while (dt > 1e-6 && run === this._run) {
                const h = Math.min(dt, 1 / 240);
                this._step(run, h);
                dt -= h;
            }
            if (run === this._run)
                this._drawBand(run);
        });
        this._ticker.start();
    }

    // the sequence over: the fill again, if it is on
    _endRun(run) {
        if (run !== this._run)
            return;
        this._stopRun();
        this._band.opacity = 0;
        if (this._fillOn) {
            this._fill.ease({opacity: 255, duration: FADE_MS * 2, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            this._backlight(this._fillLevel);
        }
    }

    _stopRun() {
        if (this._paintId) {
            global.stage.disconnect(this._paintId);
            this._paintId = 0;
        }
        if (this._ticker) {
            const tl = this._ticker;
            this._ticker = null;
            tl.stop();
        }
        this._run = null;
    }

    // everything off: the band, the fill, the backlight back (at once, softly)
    stop() {
        const wasRun = !!this._run;
        this._stopRun();
        this._fillOn = false;
        if (this._guardId) {
            GLib.source_remove(this._guardId);
            this._guardId = 0;
        }
        this._backlight(null);
        if (!this._root)
            return;
        const root = this._root;
        if (wasRun || this._band.opacity)
            this._band.ease({opacity: 0, duration: FADE_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._fill.ease({opacity: 0, duration: FADE_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        // (gone from the stage once faded)
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, FADE_MS + 40, () => {
            if (root === this._root && !this.active)
                root.get_parent()?.remove_child(root);
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        this.stop();
        // the backlight goes back at once, and the brightness manager may
        // follow the light sensor and the person's slider again
        this._rampNow();
        if (this._powerId) {
            global.backend.get_monitor_manager().disconnect(this._powerId);
            this._powerId = 0;
        }
        this._root?.destroy();
        this._root = null;
    }
}
