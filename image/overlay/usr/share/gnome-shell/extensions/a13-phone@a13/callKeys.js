// SPDX-License-Identifier: GPL-2.0-or-later
// The volume keys silence a ringing call: while a call rings in, Volume Up
// or Down stops its ringtone and its vibration (Calls' own Silence(): the
// call keeps ringing on the screen, silently, and can still be answered or
// declined), and the volume stays as it was. Otherwise the keys change the
// volume as always.
//
// The volume keys are GNOME's media keys: gsd-media-keys grabs them through
// the shell (GrabAccelerators), mutter reports a press as the display's
// "accelerator-activated", and the shell passes it on to gsd-media-keys as
// the D-Bus signal AcceleratorActivated (shellDBus.js). While a call rings,
// a volume key's press is not passed on. Which accelerator is a volume key:
// the key event mutter is handling (its keysym), else the accelerators
// gsd-media-keys grabbed while this ran.
//
// Made by calls.js's watcher, which it follows.
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const VOLUME_KEYSYMS = new Set([Clutter.KEY_AudioRaiseVolume, Clutter.KEY_AudioLowerVolume]);
const VOLUME_ACCELERATOR = /XF86Audio(Raise|Lower)Volume$/;

export class CallKeys {
    constructor(watch) {
        this._watch = watch;
        this._volumeActions = new Set();
        this._service = Main.shellDBusService ?? null;
        if (!this._service?._emitAcceleratorActivated)
            return;
        const self = this;
        const emit = this._service._emitAcceleratorActivated;
        this._service._emitAcceleratorActivated = function (action, device, timestamp) {
            if (self._silence(action))
                return;
            emit.call(this, action, device, timestamp);
        };
        const grab = this._service._grabAcceleratorForSender;
        if (grab) {
            this._service._grabAcceleratorForSender = function (accelerator, ...args) {
                const action = grab.call(this, accelerator, ...args);
                if (action && VOLUME_ACCELERATOR.test(accelerator))
                    self._volumeActions.add(action);
                return action;
            };
        }
    }

    _isVolume(action) {
        const event = Clutter.get_current_event();
        const type = event?.type();
        if (type === Clutter.EventType.KEY_PRESS || type === Clutter.EventType.KEY_RELEASE)
            return VOLUME_KEYSYMS.has(event.get_key_symbol());
        return this._volumeActions.has(action);
    }

    // a volume key's press while a call rings in: the ringing silenced
    _silence(action) {
        const call = this._watch.ringingCall;
        if (!call || !this._isVolume(action))
            return false;
        if (!this._silenced?.has(call.path)) {
            console.log('a13-phone: callKeys: a volume key: the ringing silenced');
            this._silenced = new Set([call.path]);
            this._watch.silence(call.path);
        }
        return true;
    }

    destroy() {
        // (the shell's own methods again: they are on its prototype)
        if (this._service) {
            delete this._service._emitAcceleratorActivated;
            delete this._service._grabAcceleratorForSender;
        }
        this._service = null;
        this._volumeActions.clear();
    }
}
