// SPDX-License-Identifier: GPL-2.0-or-later
// The live wallpaper of the lock screen: a short looping video, shown by
// the GPU alone. The home screen and the overview keep GNOME's still
// wallpaper.
// - What it shows, chosen in Settings (GSettings org.a13.phone.lock-screen,
//   see its schema): nothing (black), a still picture or a moving loop;
//   both are .a13f files, a still is one frame. Ours are in
//   /usr/share/a13-wallpaper/ (made by tools/a13-wallpaper-loops: Mist,
//   Ripples and the still); the person's own video, decoded once by
//   a13-wallpaper-import (or tools/a13-make-frames.sh on a PC), is
//   ~/.local/share/a13-wallpaper/frames.a13f, an own still picture
//   still.a13f next to it. "auto" (the schema's default) plays frames.a13f
//   when it is there, as before Settings had the choice, else the still.
// - The tone (grey, warm, cool or GNOME's accent colour) is a colour the
//   grey is multiplied by in the paint step: the same one byte a pixel.
// - In Power Saver, and below still-below % of battery off the charger,
//   the frames are not read and nothing plays: the first frame (or the one
//   it stood on) stays.
// - The phone decodes nothing while showing. Here a frame becomes a GPU
//   texture (R8: the file's bytes are the texture's, so the upload is a
//   plain copy, none of the per-byte RGBA<->BGRA swizzle that makes the
//   Shell's other uploads slow); playing only switches which two textures
//   a small shader blends: the frame and the next one, cross-faded by the
//   time between them, so 15 frames a second move smoothly. While it
//   plays the screen is redrawn TICK_HZ times a second, not at the
//   display's rate.
// - Memory: only the first frame stays (width x height bytes, 384 x 856 =
//   0.3 MB), read at the start: the lock screen shows it at once. The
//   other frames (39 MB for the 8 s loop at 15 fps) are read when the lock
//   screen shows on a lit screen, one texture made per idle turn, and
//   freed FREE_AFTER_S after the unlock (a lock in between keeps them).
//   The first frame stands until all are in; then the video plays from it.
//   Compressed textures (EAC R11, ASTC) would take a half to a quarter,
//   but Cogl has no compressed formats (no CoglPixelFormat for them, no
//   glCompressedTexImage2D).
// - It plays only while the lock screen is seen: lit (mutter's power save
//   off, no fade to black of the shield) and the curtain at rest. While
//   the curtain moves (a finger on it, its flight on the unlock) or GNOME's
//   password prompt slides in, it stands on the nearest whole frame: the
//   moving curtain repaints the screen anyway, and the timer's redraws
//   would only add work then.
// - The view replaces the lock screen's blurred background (hidden: no
//   blur pass per frame) and dims the video as the clock and the notes
//   above it need (LOOK). With the screen turned the video is turned with
//   the glass, whole, on its side (QUARTER below).
// - A file monitor (no timer) on both folders reads the chosen file again
//   when it appears or changes and puts GNOME's lock background back when
//   the choice has no file (none of ours installed, the own video deleted).
// With the debug flag ($XDG_RUNTIME_DIR/a13-phone-debug) the reads, the
// frees and the play/still changes are in the journal ("a13-phone: debug:
// wallpaper:").
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import System from 'system';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {shellExiting} from './keyboard.js';
import {getTransform} from './rotate.js';

const DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'a13-wallpaper']);
const NAME = 'frames.a13f';
const FILE = GLib.build_filenamev([DIR, NAME]);
const OWN_STILL = 'still.a13f';
const SHARED_DIR = '/usr/share/a13-wallpaper';
const SCHEMA = 'org.a13.phone.lock-screen';
// the schema's defaults, for a phone without it (as before it came)
const DEFAULTS = {background: 'auto', moving: 'mist', still: 'still', tone: 'grey', dimming: 0.4,
    'still-below': 15};
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
// the tones: the brightest grey becomes this colour (each channel 0..1)
const TONES = {grey: [1, 1, 1], warm: [1.0, 0.84, 0.66], cool: [0.70, 0.84, 1.0]};
// GNOME's accent colours (org.gnome.desktop.interface accent-color), lifted
// a third of the way to white and then scaled to full brightness: the
// video keeps its light, tinted
const ACCENTS = {
    blue: [0x35, 0x84, 0xe4], teal: [0x21, 0x90, 0xa4], green: [0x3a, 0x94, 0x4a],
    yellow: [0xc8, 0x88, 0x00], orange: [0xed, 0x5b, 0x00], red: [0xe6, 0x2d, 0x42],
    pink: [0xd5, 0x61, 0x99], purple: [0x91, 0x41, 0xac], slate: [0x6f, 0x83, 0x96],
};
const ACCENT_LIFT = 0.35;
const UP_CHARGING = [1, 4, 5];  // UPower: charging, fully charged, pending charge
const BLACK = new Cogl.Color({red: 0, green: 0, blue: 0, alpha: 255});
const DEBUG_FLAG = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'a13-phone-debug']);
const MAGIC = 0x46333141;     // 'A13F' read little endian
const HEADER = 32;
const MAX_BYTES = 96 << 20;   // more texture than this: the file is refused
const TICK_HZ = 30;           // redraws a second while playing
const GC_EVERY = 30;          // loading: the GC after this many frames (their read buffers)
const FREE_AFTER_S = 30;      // unlocked this long: the frames but the first are freed

// how much darker the video gets towards the top (the status bar and the
// clock: the top quarter) and the bottom (the bottom bar's marks: the last
// seventh); its brightness overall is 1 - the dimming setting (0.4: 0.6)
const LOOK = {top: 0.5, bottom: 0.3};

// The screen turned (rotate.js), the portrait video is turned with the
// glass, not with the picture: its top stays at the camera's edge, as if
// the wallpaper were printed on the glass. So the whole picture fills the
// turned screen (it is the portrait one on its side: 856 x 384 in a screen
// of 1204 x 540, the same shape), nothing is cut or blown up, and turning
// the phone moves only the clock and the notes, not the black hole. The
// picture cannot be upright in both: either it is upright and cut to a
// strip (what was shown before), or whole and on its side; the person
// asked for the second. On the glass is also the one way that is the
// same for both turns (camera left or right) and needs no choice of
// side; the subject is round, so on its side it reads as well.
// Mutter's transforms turn the picture counter-clockwise by 90° each
// (rotate.js): 1 has the camera's edge on the right of the turned screen,
// 3 on the left, 2 at the bottom. The frame is turned back by the same
// quarter turns: a texture coordinate is the view's point turned about
// the middle, (s, t) = 0.5 + R (p - 0.5), R = [[c, s], [-s, c]] with
// (c, s) = (1, 0), (0, 1), (-1, 0), (0, -1) for 0, 1, 2, 3. A couple of
// multiply-adds per pixel; the same single draw as before.
const QUARTER = [[1, 0], [0, 1], [-1, 0], [0, -1]];

const FRAGMENT_DECL = `
uniform float a13_mix;
uniform float a13_dim;
uniform float a13_top;
uniform float a13_bottom;
uniform float a13_s0;
uniform float a13_t0;
uniform float a13_fx;
uniform float a13_fy;
uniform float a13_c;
uniform float a13_s;
uniform float a13_alpha;
uniform float a13_r;
uniform float a13_g;
uniform float a13_b;
`;
// p runs 0..1 over the view (right, down); q is the point in the frame
// turned as the view (cover: its middle kept); st the frame's own point.
// The dimming follows the view (v = p.y): the clock and the status bar are
// at the screen's top in either orientation.
const FRAGMENT = `
vec2 p = cogl_tex_coord0_in.st;
vec2 d = vec2(a13_s0, a13_t0) + p * vec2(a13_fx, a13_fy) - 0.5;
vec2 st = 0.5 + vec2(a13_c * d.x + a13_s * d.y, a13_c * d.y - a13_s * d.x);
float y = mix(texture2D(cogl_sampler0, st).r, texture2D(cogl_sampler1, st).r, a13_mix);
float v = p.y;
y *= a13_dim * (1.0 - a13_top * (1.0 - smoothstep(0.0, 0.25, v)))
    * (1.0 - a13_bottom * smoothstep(0.86, 1.0, v));
cogl_color_out = vec4(y * vec3(a13_r, a13_g, a13_b) * a13_alpha, a13_alpha);
`;
const BLEND_OPAQUE = 'RGBA = ADD (SRC_COLOR, 0)';
const BLEND_OVER = 'RGBA = ADD (SRC_COLOR, DST_COLOR * (1 - SRC_COLOR[A]))';

const nowUs = () => GLib.get_monotonic_time();
const ms = us => (us / 1000).toFixed(0);

function debug(msg) {
    if (GLib.file_test(DEBUG_FLAG, GLib.FileTest.EXISTS))
        console.log(`a13-phone: debug: wallpaper: ${msg}`);
}

function coglContext() {
    return global.stage.context.get_backend().get_cogl_context();
}

function isCancel(e) {
    return e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

// the lock screen's settings, or null on a phone without the schema
function lockSettings() {
    const schema = Gio.SettingsSchemaSource.get_default()?.lookup(SCHEMA, true);
    return schema ? new Gio.Settings({settings_schema: schema}) : null;
}

const exists = f => !!f && GLib.file_test(f, GLib.FileTest.EXISTS);

// the frames of one .a13f: the first one read at the start and kept (the
// still; a still picture is that alone); the rest read on demand (the whole file in one buffer, freed as a whole once
// the textures are made: no garbage in the heap), one texture made per
// idle turn of the main loop, and freed again on demand
class FrameStore {
    constructor(file, onStill, onFull, onFail) {
        this.file = file;
        this._onStill = onStill;
        this._onFull = onFull;
        this._onFail = onFail;
        this.textures = [];          // [0]: the still, then the rest once full
        this.width = 0;
        this.height = 0;
        this.count = 0;
        this.fps = 0;
        this.full = false;
        this._idleId = 0;
        this._cancel = new Gio.Cancellable();
        this._loadCancel = null;
        this._closeLoad = null;
        this._readStill();
    }

    get still() {
        return this.textures[0] ?? null;
    }

    get loading() {
        return !!this._loadCancel;
    }

    destroy() {
        this._cancel.cancel();
        this._stopLoad();
        this.textures = [];
        this.full = false;
    }

    _fail(e) {
        if (this._cancel.is_cancelled() || isCancel(e))
            return;
        console.warn(`a13-phone: wallpaper: ${this.file}: ${e.message ?? e}`);
        this._onFail();
    }

    // the header's numbers; false (and the failure reported) if it is not
    // one of ours or too big
    _header(bytes, total) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const u16 = o => view.getUint16(o, true);
        if (bytes.length < HEADER || view.getUint32(0, true) !== MAGIC || u16(4) !== 1) {
            this._fail(new Error('not an A13F v1 file'));
            return false;
        }
        const [width, height, count] = [u16(8), u16(10), u16(12)];
        const fps = u16(14) / Math.max(1, u16(16));
        const size = width * height;
        if (!size || !count || !fps || size * count > MAX_BYTES ||
            (total !== undefined && total < HEADER + size * count)) {
            this._fail(new Error(`bad size ${width}x${height}x${count} at ${fps} fps` +
                `${total !== undefined ? `, ${total} bytes` : ''}`));
            return false;
        }
        if (this.textures.length && (width !== this.width || height !== this.height ||
            count !== this.count)) {
            this._fail(new Error('changed while in use'));
            return false;
        }
        Object.assign(this, {width, height, count, fps});
        return true;
    }

    _texture(data, i) {
        const size = this.width * this.height;
        return Cogl.Texture2D.new_from_data(coglContext(), this.width, this.height,
            Cogl.PixelFormat.R_8, this.width, data.subarray(i * size, (i + 1) * size));
    }

    // exactly n bytes of the stream (a local file gives them in one read,
    // but a short read is allowed); FAIL instead of _fail when given
    _readN(stream, n, done, cancel = this._cancel, fail = e => this._fail(e)) {
        const parts = [];
        let got = 0;
        const more = () => {
            stream.read_bytes_async(n - got, GLib.PRIORITY_DEFAULT, cancel, (s, res) => {
                let part;
                try {
                    part = s.read_bytes_finish(res).toArray();
                } catch (e) {
                    fail(e);
                    return;
                }
                if (!part.length) {
                    fail(new Error('the file is too short'));
                    return;
                }
                parts.push(part);
                got += part.length;
                if (got < n) {
                    more();
                    return;
                }
                if (parts.length === 1) {
                    done(parts[0]);
                    return;
                }
                const all = new Uint8Array(n);
                let at = 0;
                for (const p of parts) {
                    all.set(p, at);
                    at += p.length;
                }
                done(all);
            });
        };
        more();
    }

    // the header and the first frame (0.3 MB), nothing more
    _readStill() {
        const t0 = nowUs();
        Gio.File.new_for_path(this.file).read_async(GLib.PRIORITY_DEFAULT, this._cancel, (f, res) => {
            let stream;
            try {
                stream = f.read_finish(res);
            } catch (e) {
                this._fail(e);
                return;
            }
            this._readN(stream, HEADER, header => {
                if (!this._header(header)) {
                    stream.close_async(GLib.PRIORITY_DEFAULT, null, null);
                    return;
                }
                this._readN(stream, this.width * this.height, frame => {
                    stream.close_async(GLib.PRIORITY_DEFAULT, null, null);
                    try {
                        this.textures = [this._texture(frame, 0)];
                    } catch (e) {
                        this._fail(e);
                        return;
                    }
                    // a still picture: complete as it is
                    this.full = this.count === 1;
                    debug(`still ${this.width}x${this.height} in ${ms(nowUs() - t0)} ms`);
                    this._onStill();
                });
            });
        });
    }

    // the other frames; _onFull when they are all textures. Read from the
    // file a frame at a time and made a texture at once (at a low priority
    // between the reads): only one frame's bytes are in the shell's memory
    // at a time, not the whole file's (39 MB on the phone) next to the
    // textures while they are made.
    load() {
        if (this.full || this.loading || !this.still)
            return;
        const cancel = this._loadCancel = new Gio.Cancellable();
        const t0 = nowUs();
        let readUs = 0, uploadUs = 0, gcUs = 0;
        debug('loading the frames');
        let stream = null;
        const close = () => {
            stream?.close_async(GLib.PRIORITY_DEFAULT, null, null);
            stream = null;
        };
        const fail = e => {
            if (this._loadCancel === cancel)
                this._stopLoad();
            close();
            this._fail(e);
        };
        Gio.File.new_for_path(this.file).read_async(GLib.PRIORITY_DEFAULT, cancel, (f, res) => {
            try {
                stream = f.read_finish(res);
            } catch (e) {
                fail(e);
                return;
            }
            if (cancel.is_cancelled()) {
                close();
                return;
            }
            // stopped between two reads (freed, or another file): closed
            // here; stopped during a read: by its failure (cancelled)
            this._closeLoad = close;
            const size = () => this.width * this.height;
            // the header again (the same file as the still's?), then past
            // the first frame: it is the still's texture
            this._readN(stream, HEADER, header => {
                if (cancel.is_cancelled())
                    return;
                if (!this._header(header)) {
                    this._stopLoad();
                    close();
                    return;
                }
                this._readN(stream, size(), () => next(nowUs()), cancel, fail);
            }, cancel, fail);
            const next = r0 => {
                if (this.textures.length >= this.count) {
                    this._loadCancel = null;
                    this._closeLoad = null;
                    close();
                    this.full = true;
                    const g0 = nowUs();
                    // the last frames' buffers (the GC frees them)
                    System.gc();
                    gcUs += nowUs() - g0;
                    debug(`${this.count} frames ${this.width}x${this.height} at ${this.fps} fps, ` +
                        `${(size() * this.count / 1e6).toFixed(1)} MB, reads ${ms(readUs)} ms, ` +
                        `uploads ${(uploadUs / 1000).toFixed(1)} ms, gc ${ms(gcUs)} ms, ` +
                        `all in ${ms(nowUs() - t0)} ms`);
                    this._onFull();
                    return;
                }
                this._readN(stream, size(), frame => {
                    readUs += nowUs() - r0;
                    if (cancel.is_cancelled())
                        return;
                    this._idleId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
                        this._idleId = 0;
                        const u0 = nowUs();
                        try {
                            this.textures.push(this._texture(frame, 0));
                        } catch (e) {
                            fail(e);
                            return GLib.SOURCE_REMOVE;
                        }
                        uploadUs += nowUs() - u0;
                        frame = null;
                        // now and then the frames read so far: their buffers
                        // are the GC's, and it may not run while the screen
                        // is still
                        if (this.textures.length % GC_EVERY === 0) {
                            const g0 = nowUs();
                            System.gc();
                            gcUs += nowUs() - g0;
                        }
                        next(nowUs());
                        return GLib.SOURCE_REMOVE;
                    });
                }, cancel, fail);
            };
        });
    }

    _stopLoad() {
        this._loadCancel?.cancel();
        this._loadCancel = null;
        if (this._idleId) {
            // between two reads: no read of the stream is pending
            GLib.source_remove(this._idleId);
            this._closeLoad?.();
        }
        this._idleId = 0;
        this._closeLoad = null;
    }

    // back to the still alone
    free() {
        if ((!this.full && !this.loading) || this.count <= 1)
            return;
        this._stopLoad();
        this.textures.length = Math.min(this.textures.length, 1);
        this.full = false;
        System.gc();
        debug('frames freed, the still kept');
    }
}

// the lock screen's view: paints the player's two frames
const WallpaperView = GObject.registerClass(
class WallpaperView extends Clutter.Actor {
    _init(player) {
        super._init({name: 'a13-wallpaper-lock', reactive: false});
        this._player = player;
        // the screen's turn (mutter's transform, rotate.js: 0..3)
        this.turn = 0;
        this._pipeline = null;
        this._blend = null;
        this.connect('destroy', () => {
            this._pipeline = null;
            this._player = null;
        });
    }

    _ensurePipeline() {
        if (this._pipeline)
            return this._pipeline;
        const p = Cogl.Pipeline.new(coglContext());
        const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, FRAGMENT_DECL, null);
        snippet.set_replace(FRAGMENT);
        p.add_snippet(snippet);
        for (const layer of [0, 1]) {
            p.set_layer_filters(layer, Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
            p.set_layer_wrap_mode(layer, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
        }
        this._loc = {};
        for (const u of ['mix', 'dim', 'top', 'bottom', 's0', 't0', 'fx', 'fy', 'c', 's', 'alpha',
            'r', 'g', 'b'])
            this._loc[u] = p.get_uniform_location(`a13_${u}`);
        p.set_uniform_1f(this._loc.top, LOOK.top);
        p.set_uniform_1f(this._loc.bottom, LOOK.bottom);
        this._pipeline = p;
        return p;
    }

    vfunc_paint_node(root, _paintContext) {
        const frame = this._player?.frame();
        if (!frame)
            return;
        const [w, h] = this.get_size();
        if (w <= 0 || h <= 0)
            return;
        const p = this._ensurePipeline();
        p.set_layer_texture(0, frame.a);
        p.set_layer_texture(1, frame.b);
        p.set_uniform_1f(this._loc.mix, frame.mix);
        // the dimming and the tone (Settings; a change only redraws)
        const look = this._player.look;
        p.set_uniform_1f(this._loc.dim, look.dim);
        p.set_uniform_1f(this._loc.r, look.tone[0]);
        p.set_uniform_1f(this._loc.g, look.tone[1]);
        p.set_uniform_1f(this._loc.b, look.tone[2]);
        const alpha = this.get_paint_opacity() / 255;
        p.set_uniform_1f(this._loc.alpha, alpha);
        const blend = alpha >= 1 ? BLEND_OPAQUE : BLEND_OVER;
        if (blend !== this._blend) {
            p.set_blend(blend);
            this._blend = blend;
        }
        // cover: the frame (turned as the glass) fills the view, its middle
        // kept
        const turn = this.turn & 3;
        const [c, s] = QUARTER[turn];
        const tw = turn % 2 ? this._player.height : this._player.width;
        const th = turn % 2 ? this._player.width : this._player.height;
        const scale = Math.max(w / tw, h / th);
        const fx = w / scale / tw, fy = h / scale / th;
        p.set_uniform_1f(this._loc.s0, (1 - fx) / 2);
        p.set_uniform_1f(this._loc.t0, (1 - fy) / 2);
        p.set_uniform_1f(this._loc.fx, fx);
        p.set_uniform_1f(this._loc.fy, fy);
        p.set_uniform_1f(this._loc.c, c);
        p.set_uniform_1f(this._loc.s, s);
        const node = Clutter.PipelineNode.new(p);
        node.add_texture_rectangle(new Clutter.ActorBox({x1: 0, y1: 0, x2: w, y2: h}),
            0, 0, 1, 1);
        root.add_child(node);
    }
});

export class Wallpaper {
    constructor() {
        this._store = null;
        this._view = null;
        this._lockDialog = null;
        this._pos = 0;               // the frame shown while still
        this._t0 = 0;                // when frame 0 was (would have been) shown, while playing
        this._playing = false;
        this._moving = false;
        this._tickId = 0;
        this._syncId = 0;
        this._freeId = 0;
        this._reloadId = 0;
        this._powerSave = 0;
        this._profile = '';          // power-profiles-daemon's active profile
        this._battery = null;        // percent, null without a battery
        this._charging = false;
        this._choiceNow = null;      // what _reload chose: {file} or {black: true}

        // the choice (Settings) and the accent colour for the accent tone
        this._settings = lockSettings();
        this._settings?.connectObject('changed', (o, key) => this._settingChanged(key), this);
        this._iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        if (this._iface.settings_schema.has_key('accent-color'))
            this._iface.connectObject('changed::accent-color', () => this._readLook(), this);
        this._readLook();

        // the person's folder and ours: a chosen file appearing, changing
        // or going (a13-wallpaper-import writes a .part and renames it)
        GLib.mkdir_with_parents(DIR, 0o755);
        this._monitors = [];
        for (const dir of [DIR, SHARED_DIR]) {
            if (!exists(dir))
                continue;
            const monitor = Gio.File.new_for_path(dir).monitor_directory(
                Gio.FileMonitorFlags.WATCH_MOVES, null);
            monitor.connect('changed', (m, f, other, event) => {
                if (event === Gio.FileMonitorEvent.CHANGES_DONE_HINT ||
                    event === Gio.FileMonitorEvent.MOVED_IN ||
                    event === Gio.FileMonitorEvent.RENAMED ||
                    event === Gio.FileMonitorEvent.DELETED ||
                    event === Gio.FileMonitorEvent.MOVED_OUT)
                    this._fileEvent([f, other].filter(x => x).map(x => x.get_path()));
            });
            this._monitors.push(monitor);
        }

        this._cancel = new Gio.Cancellable();
        this._proxies = [];
        // the screen's power save (0 on, 3 off), as gsd-power and the power
        // key set it
        this._watch(Gio.BusType.SESSION, 'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig', 'org.gnome.Mutter.DisplayConfig', proxy => {
                const mode = proxy.get_cached_property('PowerSaveMode')?.unpack();
                this._powerSave = typeof mode === 'number' ? mode : 0;
            });
        // Power Saver and the battery: the still instead of the video
        this._watch(Gio.BusType.SYSTEM, 'org.freedesktop.UPower.PowerProfiles',
            '/org/freedesktop/UPower/PowerProfiles', 'org.freedesktop.UPower.PowerProfiles', proxy => {
                this._profile = proxy.get_cached_property('ActiveProfile')?.unpack() ?? '';
            });
        this._watch(Gio.BusType.SYSTEM, 'org.freedesktop.UPower',
            '/org/freedesktop/UPower/devices/DisplayDevice', 'org.freedesktop.UPower.Device', proxy => {
                const present = proxy.get_cached_property('IsPresent')?.unpack();
                const percent = proxy.get_cached_property('Percentage')?.unpack();
                const state = proxy.get_cached_property('State')?.unpack();
                this._battery = present && typeof percent === 'number' ? percent : null;
                this._charging = UP_CHARGING.includes(state);
            });

        const shield = Main.screenShield;
        shield?.connectObject('locked-changed', () => this._queueSync(), this);
        // (GNOME adds its lock dialog to the group before the dialog has
        // made its background: the view goes in on the next idle, _sync)
        shield?._lockDialogGroup?.connectObject(
            'child-added', () => this._queueSync(),
            'notify::translation-y', () => this._checkMoving(), this);
        for (const box of [shield?._longLightbox, shield?._shortLightbox])
            box?.connectObject('notify::active', () => this._queueSync(), this);

        // the Shell's end: the timers stop (they would still run in its
        // last main loop, on a view GNOME has destroyed by then), and the
        // textures go now, while Cogl is still there: left to the last
        // garbage collection they would be freed after it, and the Shell
        // crashed on its way out (twin, llvmpipe: std::length_error); no
        // actor is touched
        global.connectObject('shutdown', () => {
            this._down = true;
            for (const id of [this._tickId, this._syncId, this._freeId, this._reloadId]) {
                if (id)
                    GLib.source_remove(id);
            }
            this._tickId = this._syncId = this._freeId = this._reloadId = 0;
            this._playing = false;
            if (this._view)
                this._view._pipeline = null;
            this._view = null;
            this._store?.destroy();
            this._store = null;
            System.gc();
        }, this);

        if (Main.layoutManager._startingUp)
            Main.layoutManager.connectObject('startup-complete', () => this._reload(), this);
        else
            this._reload();
    }

    destroy() {
        this._cancel.cancel();
        for (const proxy of this._proxies)
            proxy.disconnectObject(this);
        this._proxies = [];
        for (const monitor of this._monitors)
            monitor.cancel();
        this._monitors = [];
        this._settings?.disconnectObject(this);
        this._iface.disconnectObject(this);
        if (this._reloadId)
            GLib.source_remove(this._reloadId);
        this._reloadId = 0;
        global.disconnectObject(this);
        Main.screenShield?.disconnectObject(this);
        Main.screenShield?._lockDialogGroup?.disconnectObject(this);
        Main.screenShield?._longLightbox?.disconnectObject(this);
        Main.screenShield?._shortLightbox?.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        this._unload();
    }

    // the two frames to show now and how far between them
    frame() {
        const store = this._store;
        const still = store?.still;
        if (!still)
            return null;
        if (!store.full)
            return {a: still, b: still, mix: 0};
        let pos = this._playing ? (nowUs() - this._t0) * store.fps / 1e6 : this._pos;
        pos = ((pos % store.count) + store.count) % store.count;
        const i = Math.floor(pos);
        return {
            a: store.textures[i],
            b: store.textures[(i + 1) % store.count],
            mix: pos - i,
        };
    }

    get width() {
        return this._store.width;
    }

    get height() {
        return this._store.height;
    }

    _get(key) {
        if (!this._settings)
            return DEFAULTS[key];
        return typeof DEFAULTS[key] === 'number'
            ? this._settings.get_value(key).unpack() : this._settings.get_string(key);
    }

    // what the lock screen shows now: {file} (a loop or a still picture),
    // {black: true}, or null for GNOME's own background (no file there)
    _choice() {
        const named = (name, own) => (name === 'own' ? GLib.build_filenamev([DIR, own])
            : NAME_RE.test(name) ? GLib.build_filenamev([SHARED_DIR, `${name}.a13f`]) : null);
        const still = () => {
            const file = named(this._get('still'), OWN_STILL);
            return exists(file) ? {file} : null;
        };
        switch (this._get('background')) {
        case 'none':
            return {black: true};
        case 'still':
            return still();
        case 'moving': {
            const file = named(this._get('moving'), NAME);
            return exists(file) ? {file} : still();
        }
        default:    // auto: the person's own video if there is one
            return exists(FILE) ? {file: FILE} : still();
        }
    }

    // the dimming and the tone's colour
    _readLook() {
        const dimming = Math.min(Math.max(this._get('dimming'), 0), 0.9);
        let tone = TONES[this._get('tone')];
        if (!tone) {
            const accent = this._iface.settings_schema.has_key('accent-color')
                ? ACCENTS[this._iface.get_string('accent-color')] : null;
            const lifted = (accent ?? ACCENTS.blue).map(v => v / 255 + (1 - v / 255) * ACCENT_LIFT);
            const top = Math.max(...lifted);
            tone = lifted.map(v => v / top);
        }
        this.look = {dim: 1 - dimming, tone};
        this._view?.queue_redraw();
    }

    _settingChanged(key) {
        if (key === 'tone' || key === 'dimming')
            this._readLook();
        else if (key === 'still-below')
            this._queueSync();
        else
            this._queueReload();
    }

    // a file in one of the folders came, changed or went: read again if it
    // is the one shown or the choice now falls on another
    _fileEvent(paths) {
        if (paths.every(f => f.endsWith('.part')))
            return;
        const now = this._choice();
        if (paths.includes(this._choiceNow?.file) || now?.file !== this._choiceNow?.file ||
            !!now?.black !== !!this._choiceNow?.black)
            this._queueReload();
    }

    _queueReload() {
        if (this._reloadId || this._down)
            return;
        this._reloadId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._reloadId = 0;
            this._reload();
            return GLib.SOURCE_REMOVE;
        });
    }

    _reload() {
        Main.layoutManager.disconnectObject(this);
        if (Main.sessionMode.isGreeter)
            return;
        const choice = this._choice();
        this._unload();
        this._choiceNow = choice;
        debug(`showing ${choice?.file ?? (choice ? 'black' : "GNOME's background")}`);
        if (choice?.file) {
            this._store = new FrameStore(choice.file, () => this._queueSync(),
                () => this._queueSync(), () => this._unload());
        } else if (choice) {
            this._queueSync();
        }
    }

    // Power Saver on, or the battery low off the charger
    _saving() {
        return this._profile === 'power-saver' || (this._battery !== null &&
            this._battery < this._get('still-below') && !this._charging);
    }

    _watch(bus, name, path, iface, read) {
        Gio.DBusProxy.new_for_bus(bus, Gio.DBusProxyFlags.DO_NOT_CONNECT_SIGNALS, null,
            name, path, iface, this._cancel, (o, res) => {
                let proxy;
                try {
                    proxy = Gio.DBusProxy.new_for_bus_finish(res);
                } catch (e) {
                    if (!isCancel(e))
                        console.warn(`a13-phone: wallpaper: ${name}: ${e.message}`);
                    return;
                }
                this._proxies.push(proxy);
                const changed = () => {
                    read(proxy);
                    this._queueSync();
                };
                proxy.connectObject('g-properties-changed', changed, this);
                changed();
            });
    }

    _unload() {
        this._choiceNow = null;
        this._setPlaying(false);
        this._pos = 0;
        if (this._freeId)
            GLib.source_remove(this._freeId);
        this._freeId = 0;
        this._detachLock();
        this._store?.destroy();
        this._store = null;
        if (this._syncId)
            GLib.source_remove(this._syncId);
        this._syncId = 0;
        System.gc();
    }

    // the lock screen's dialog: made on a lock, destroyed on the unlock
    // (with the view in it)
    _attachLock() {
        const group = Main.screenShield?._lockDialogGroup;
        const dialog = group?.get_children().find(c => c._backgroundGroup);
        if (!dialog || dialog === this._lockDialog || !(this._store?.still || this._choiceNow?.black))
            return;
        debug('on the lock screen');
        this._detachLock();
        const view = new WallpaperView(this);
        // none: black (painted under the frames, which there are none of)
        if (this._choiceNow?.black)
            view.background_color = BLACK;
        view.connect('notify::mapped', () => this._queueSync());
        view.connect('destroy', () => {
            if (this._view === view)
                this._view = null;
            this._queueSync();
        });
        dialog.insert_child_above(view, dialog._backgroundGroup);
        dialog._backgroundGroup.hide();
        dialog.connectObject('destroy', () => {
            if (this._lockDialog === dialog)
                this._lockDialog = null;
        }, this);
        // GNOME's password prompt sliding over the clock
        dialog._adjustment?.connectObject('notify::value', () => this._checkMoving(), this);
        this._view = view;
        this._lockDialog = dialog;
        this._place();
        Main.layoutManager.connectObject('monitors-changed', () => this._place(), this);
    }

    _detachLock() {
        Main.layoutManager.disconnectObject(this);
        const dialog = this._lockDialog;
        this._lockDialog = null;
        if (dialog) {
            dialog.disconnectObject(this);
            dialog._adjustment?.disconnectObject(this);
            dialog._backgroundGroup?.show();
        }
        this._view?.destroy();
        this._view = null;
    }

    // the view covers the primary monitor (the phone has one); the dialog
    // is at the stage's 0,0. The screen's turn is asked of mutter (D-Bus,
    // only here: on the lock and on a turn); until it answers the view
    // keeps the last one known.
    _place() {
        const m = Main.layoutManager.primaryMonitor;
        const view = this._view;
        if (!m || !view)
            return;
        view.set_position(m.x, m.y);
        view.set_size(m.width, m.height);
        view.turn = this._turn ?? 0;
        getTransform().then(turn => {
            this._turn = turn;
            if (this._view !== view || view.turn === turn)
                return;
            debug(`turned ${turn}`);
            view.turn = turn;
            view.queue_redraw();
        }).catch(e => console.warn(`a13-phone: wallpaper: ${e.message}`));
    }

    // the curtain off its rest (a finger on it, its flight) or the password
    // prompt between the clock and its place
    _checkMoving() {
        const group = Main.screenShield?._lockDialogGroup;
        const value = this._lockDialog?._adjustment?.value ?? 0;
        const moving = (!!group && group.translation_y !== 0) || (value > 0 && value < 1);
        if (moving === this._moving)
            return;
        this._moving = moving;
        this._queueSync();
    }

    _queueSync() {
        if (this._syncId || this._down || shellExiting())
            return;
        this._syncId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._syncId = 0;
            // the Shell exiting: the lock dialog's actors are being disposed
            if (!shellExiting())
                this._sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    _sync() {
        const store = this._store;
        if (!store && !this._choiceNow?.black) {
            this._setPlaying(false);
            return;
        }
        if (!this._view)
            this._attachLock();
        if (!store)
            return;
        const saving = this._saving();
        const shield = Main.screenShield;
        const locked = !!shield?.locked;
        const lit = this._powerSave === 0 &&
            !shield?._longLightbox?.active && !shield?._shortLightbox?.active;
        const seen = !!this._view?.mapped && lit;
        const state = `locked ${locked}, lit ${lit}, view ${this._view ? 'mapped ' +
            this._view.mapped : 'none'}, moving ${this._moving}, still ${!!store.still}, ` +
            `full ${store.full}, saving ${saving}`;
        if (state !== this._state) {
            this._state = state;
            debug(state);
        }

        // the frames: read on a lit lock screen, freed a while after the
        // unlock
        if (locked) {
            if (this._freeId)
                GLib.source_remove(this._freeId);
            this._freeId = 0;
            if (seen && !saving)
                store.load();
        } else if ((store.full || store.loading) && !this._freeId) {
            this._freeId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, FREE_AFTER_S, () => {
                this._freeId = 0;
                if (!Main.screenShield?.locked) {
                    this._setPlaying(false);
                    this._pos = 0;
                    this._store?.free();
                }
                return GLib.SOURCE_REMOVE;
            });
        }
        this._setPlaying(store.full && store.count > 1 && seen && !this._moving && !saving);
    }

    _setPlaying(playing) {
        if (playing === this._playing)
            return;
        const store = this._store;
        if (playing) {
            this._t0 = nowUs() - this._pos * 1e6 / store.fps;
            this._playing = true;
            this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round(1000 / TICK_HZ), () => {
                if (this._view?.mapped)
                    this._view.queue_redraw();
                return GLib.SOURCE_CONTINUE;
            });
        } else {
            // still: on the nearest whole frame
            this._pos = store?.full
                ? Math.round((nowUs() - this._t0) * store.fps / 1e6) % store.count : 0;
            this._playing = false;
            GLib.source_remove(this._tickId);
            this._tickId = 0;
            this._view?.queue_redraw();
        }
        debug(playing ? 'play' : `still at frame ${this._pos}`);
    }
}
