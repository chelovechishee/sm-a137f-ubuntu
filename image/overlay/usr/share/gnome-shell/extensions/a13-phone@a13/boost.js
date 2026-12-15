// SPDX-License-Identifier: GPL-2.0-or-later
// A touch lifts the shell's CPU floor while the finger is down and a
// moment after it, as phones do: its cgroup's cpu.uclamp.min goes from the
// 50 % it always has (org.gnome.Shell@.service.d/50-a13-uclamp.conf) to
// 100 %, back to 50 % TOUCH_AFTER_MS after the last finger left. Half a
// big core's capacity held the shell's A75 at about 1.1 GHz (schedutil asks
// for 1.25 times the utilization): a menu's opening ran there for most of
// its 130-210 ms (the phone's trace, 12-06); the whole core is its 1.8 GHz
// at once, which is not a change of the CPUs' caps. Idle, it costs nothing
// (the minimum applies only while a shell thread is runnable); while a
// finger is down it applies to the shell only, the compositor of every
// frame, not to the apps.
//
// The cgroups above the shell's must allow the 100 % (a cgroup's minimum is
// capped by its parent's): the system's user@.service.d/50-a13-uclamp.conf
// and the shell's own drop-in set them. Every event goes through Clutter's
// event filter, so a touch held by a grab (an open menu) counts too.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const REST = '50';
const TOUCHED = '100';
const TOUCH_AFTER_MS = 1000;
// a lost release (no end event) ends the boost after this long
const TOUCH_HELD_MAX_MS = 10000;

// the shell's own cgroup's cpu.uclamp.min, if it can be written
function ownClamp() {
    try {
        const [, bytes] = GLib.file_get_contents('/proc/self/cgroup');
        const line = new TextDecoder().decode(bytes).split('\n').find(l => l.startsWith('0::'));
        if (!line)
            return null;
        const path = `/sys/fs/cgroup${line.slice(3)}/cpu.uclamp.min`;
        return GLib.access(path, 2) === 0 ? Gio.File.new_for_path(path) : null;
    } catch {
        return null;
    }
}

export class TouchBoost {
    constructor() {
        this._file = ownClamp();
        if (!this._file)
            return;
        // fingers (and buttons) down
        this._down = 0;
        this._boosted = false;
        this._timeoutId = 0;
        const T = Clutter.EventType;
        this._filterId = Clutter.Event.add_filter(global.stage, event => {
            switch (event.type()) {
            case T.TOUCH_BEGIN:
            case T.BUTTON_PRESS:
                this._down++;
                this._set(true, TOUCH_HELD_MAX_MS);
                break;
            case T.TOUCH_END:
            case T.TOUCH_CANCEL:
            case T.BUTTON_RELEASE:
                this._down = Math.max(this._down - 1, 0);
                if (this._down === 0)
                    this._set(true, TOUCH_AFTER_MS);
                break;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    // boosted (until `ms` from now) or back at rest
    _set(boost, ms) {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
        if (boost !== this._boosted && this._write(boost ? TOUCHED : REST))
            this._boosted = boost;
        if (boost) {
            this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                this._timeoutId = 0;
                this._down = 0;
                this._set(false);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _write(value) {
        try {
            const stream = this._file.append_to(Gio.FileCreateFlags.NONE, null);
            stream.write_all(new TextEncoder().encode(value), null);
            stream.close(null);
            return true;
        } catch (e) {
            console.log(`a13-phone: touch boost: ${e.message}`);
            return false;
        }
    }

    destroy() {
        if (!this._file)
            return;
        Clutter.Event.remove_filter(this._filterId);
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
        if (this._boosted)
            this._write(REST);
        this._boosted = false;
        this._file = null;
    }
}
