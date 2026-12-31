// SPDX-License-Identifier: GPL-2.0-or-later
// The power key as on a phone. gsd-media-keys leaves the key alone
// (power-static=[''] in 90-a13.gschema.override) and logind ignores it
// (HandlePowerKey=ignore); the Shell takes it here:
//   screen off, a press         the screen comes on
//   screen on, a short press    the session locks and the screen goes off
//                               (the phone stays awake: a press never
//                               suspends it)
//   held for 0.8 s              the power menu, «Выключить» and
//                               «Перезагрузить» (powerMenu.js; from a dark
//                               screen and the lock screen too: the press
//                               lights it first)
//   a short press with the power menu (or GNOME's power-off dialog) open
//                               closes it
//   five quick presses          SOS (sos.js, sosPresses.js): a countdown
//                               with «Отмена», then SMS and calls to the
//                               person's SOS numbers; the presses before
//                               the fifth do what a press does, the fifth
//                               only the SOS; while the SOS dialog is open a
//                               press only lights the screen
// The press that wakes the phone from sleep reaches the Shell after the
// resume, while the panel is still coming on (0.35-0.46 s after logind's
// resume), and people press again when nothing shows: a press from the
// start of a sleep until 300 ms after the panel is on again does nothing.
// GNOME's power-off dialog (no longer opened by the key or the quick
// settings, but by anything that asks gnome-session for it) has
// no countdown on the phone (GNOME powers off by itself after 60 s: a
// mis-tap and the phone in a pocket was a phone switched off; council 2):
// it stays until a button is pressed, and says nothing about seconds. It is
// a Shell modal, kept within the work area like every other (back.js).
// The screen's state is mutter's power-save mode (PowerSaveMode of
// org.gnome.Mutter.DisplayConfig: 0 on, 3 off), the one gsd-power sets
// when it blanks the screen for idleness.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as EndSessionDialog from 'resource:///org/gnome/shell/ui/endSessionDialog.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as LoginManager from 'resource:///org/gnome/shell/misc/loginManager.js';

import {openPowerMenu, powerMenuOpen, closePowerMenu, destroyPowerMenu} from './powerMenu.js';
import {startSos, sosOpen, destroySos} from './sos.js';
import {PressCounter} from './sosPresses.js';
import {shellExiting} from './keyboard.js';
import {has} from './device.js';
import {unlocking} from './curtain.js';

const KEY = 'XF86PowerOff';
const LONG_PRESS_MS = 800;
// after a resume: presses count again this long after the panel is on, or
// this long after the resume when the panel never went off
const AFTER_PANEL_ON_MS = 300;
const AFTER_RESUME_MAX_MS = 1500;

// the journal: each press that reaches the Shell, at most this many lines
// a minute (12-18: logind saw 9 presses that did nothing here; whether
// mutter handed them on is the question)
const ARRIVALS_A_MINUTE = 12;

const POWER_SAVE_ON = 0;
const POWER_SAVE_OFF = 3;

const DisplayConfigIface = `<node>
  <interface name="org.gnome.Mutter.DisplayConfig">
    <property name="PowerSaveMode" type="i" access="readwrite"/>
  </interface>
</node>`;
const DisplayConfigProxy = Gio.DBusProxy.makeProxyWrapper(DisplayConfigIface);

function now() {
    return GLib.get_monotonic_time() / 1000;
}

function note(text) {
    console.log(`a13-phone: power key: ${text}`);
}

export class PowerKey {
    constructor() {
        // the power-off dialog: no countdown
        this._injections = new InjectionManager();
        const proto = EndSessionDialog.EndSessionDialog.prototype;
        this._injections.overrideMethod(proto, '_startTimer', () => function () {
            this._secondsLeft = 0;
        });
        this._injections.overrideMethod(proto, '_sync', sync => function (...args) {
            // (the session ending with the dialog open: its actors go)
            if (shellExiting())
                return undefined;
            const result = sync.call(this, ...args);
            const content = this._messageDialogContent;
            if (!this._timerId && content) {
                content.description = '';
                // (no empty line, and no gap, where the seconds were)
                if (content._description)
                    content._description.visible = false;
            }
            return result;
        });
        this._down = false;
        this._longId = 0;
        this._sleeping = false;
        this._resumedAt = 0;
        this._panelOnAt = 0;
        this._powerSave = POWER_SAVE_ON;
        this.turned = null;
        // (no SOS on a device without calls: the tablet)
        this._sosPresses = has('sos') ? new PressCounter() : null;

        this._displayConfig = new DisplayConfigProxy(Gio.DBus.session,
            'org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
            (proxy, error) => {
                if (error) {
                    console.warn(`a13-phone: power key: no DisplayConfig: ${error.message}`);
                    return;
                }
                this._syncPowerSave();
                this._propertiesId = proxy.connect('g-properties-changed',
                    () => this._syncPowerSave());
            });

        LoginManager.getLoginManager().connectObject('prepare-for-sleep',
            (_manager, aboutToSuspend) => this._prepareForSleep(aboutToSuspend), this);

        global.display.connectObject(
            'accelerator-activated', (_display, action) => {
                if (action !== this._action)
                    return;
                this._noteArrival('press');
                this._press();
            },
            'accelerator-deactivated', (_display, action) => {
                if (action !== this._action)
                    return;
                if (!this._down)
                    this._noteArrival('release without a press');
                this._release();
            }, this);

        // mutter emits accelerator-deactivated on the release only with
        // TRIGGER_RELEASE; without IGNORE_AUTOREPEAT a held key repeats
        // accelerator-activated every 30 ms
        this._action = global.display.grab_accelerator(KEY,
            Meta.KeyBindingFlags.TRIGGER_RELEASE | Meta.KeyBindingFlags.IGNORE_AUTOREPEAT);
        if (this._action === Meta.KeyBindingAction.NONE) {
            console.warn(`a13-phone: power key: ${KEY} is taken by someone else`);
            return;
        }
        Main.wm.allowKeybinding(Meta.external_binding_name_for_action(this._action),
            Shell.ActionMode.ALL);
    }

    destroy() {
        this._injections.clear();
        const label = Main.endSessionDialog?._messageDialogContent?._description;
        if (label)
            label.visible = true;
        this._cancelLongPress();
        destroyPowerMenu();
        destroySos();
        if (this._action && this._action !== Meta.KeyBindingAction.NONE) {
            Main.wm.allowKeybinding(Meta.external_binding_name_for_action(this._action),
                Shell.ActionMode.NONE);
            global.display.ungrab_accelerator(this._action);
        }
        this._action = Meta.KeyBindingAction.NONE;
        global.display.disconnectObject(this);
        LoginManager.getLoginManager().disconnectObject(this);
        if (this._propertiesId)
            this._displayConfig.disconnect(this._propertiesId);
        this._displayConfig = null;
    }

    // one line a press that arrived, with what the Shell was doing (its
    // action mode, modal grabs, the overview's state)
    _noteArrival(what) {
        const t = now();
        if (!this._arrivals || t - this._arrivals.since > 60000)
            this._arrivals = {since: t, lines: 0};
        if (this._arrivals.lines++ >= ARRIVALS_A_MINUTE)
            return;
        const overview = Main.overview;
        note(`${what} arrived (action mode ${Main.actionMode}, modals ${Main.modalCount}, ` +
            `overview ${overview._shownState ?? '-'}${overview.visible ? ' visible' : ''})`);
    }

    _syncPowerSave() {
        const mode = this._displayConfig?.PowerSaveMode;
        if (typeof mode !== 'number' || mode === this._powerSave)
            return;
        this._powerSave = mode;
        if (this._screenOn && this._resumedAt && !this._panelOnAt)
            this._panelOnAt = now();
    }

    _setPowerSave(mode) {
        if (!this._displayConfig)
            return;
        // asynchronous: mutter answers in this process, on the main loop;
        // the proxy's cache has the new mode at once
        this._displayConfig.PowerSaveMode = mode;
        this._syncPowerSave();
    }

    // standby (1), suspend (2) and off (3) are dark; on (0) and unknown
    // or unsupported (-1) are lit
    get _screenOn() {
        return !(this._powerSave >= 1 && this._powerSave <= POWER_SAVE_OFF);
    }

    _prepareForSleep(aboutToSuspend) {
        this._cancelLongPress();
        this._down = false;
        this._sleeping = aboutToSuspend;
        if (aboutToSuspend) {
            this._resumedAt = 0;
            this._panelOnAt = 0;
        } else {
            this._resumedAt = now();
            this._panelOnAt = this._screenOn ? this._resumedAt : 0;
        }
    }

    // the press that woke the phone, or one while the panel comes on
    _afterResume() {
        if (this._sleeping)
            return true;
        if (!this._resumedAt)
            return false;
        const t = now();
        if (this._panelOnAt
            ? t - this._panelOnAt < AFTER_PANEL_ON_MS
            : t - this._resumedAt < AFTER_RESUME_MAX_MS)
            return true;
        this._resumedAt = 0;
        return false;
    }

    // a press while the key is down: its release was lost (a repeat never
    // comes, IGNORE_AUTOREPEAT)
    _press() {
        this._cancelLongPress();
        this._down = true;
        // the SOS: the fifth quick press does only that (every press
        // counts, the one that woke the phone too); with its dialog open a
        // press only lights the screen
        const sos = this._sosPresses?.press(now()) ?? false;
        if (sos || sosOpen()) {
            this._ignore = true;
            if (!this._screenOn)
                this._wake();
            if (sos) {
                note('five quick presses: SOS');
                closePowerMenu();
                startSos();
            }
            return;
        }
        this._ignore = this._afterResume();
        if (this._ignore) {
            note('ignored after the resume');
            return;
        }
        this._dialogOpen = this._powerOffDialogOpen();
        this._woke = !this._screenOn;
        if (this._woke)
            this._wake();
        this._longId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LONG_PRESS_MS, () => {
            this._longId = 0;
            this._longPress();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._longId, '[a13-phone] power key long press');
    }

    _release() {
        if (!this._down)
            return;
        this._down = false;
        if (this._ignore || !this._longId)
            return; // ignored, or the long press is done
        this._cancelLongPress();
        if (this._dialogOpen)
            this._closePowerOffDialog();
        else if (!this._woke)
            this._sleep();
    }

    _cancelLongPress() {
        if (this._longId)
            GLib.source_remove(this._longId);
        this._longId = 0;
    }

    // for lift.js: the screen on (or off) as the key does it, and who did
    // it (turned: {by, at}, read when mutter's power-save mode changes)
    wake(by) {
        this._wake(by);
    }

    sleep(by) {
        this._sleep(by);
    }

    _wake(by = 'key') {
        note(by === 'key' ? 'screen on' : `screen on (${by})`);
        this.turned = {by, at: now()};
        this._setPowerSave(POWER_SAVE_ON);
        // the lock screen's curtain away, and gsd-power's blank timer anew
        // (WakeUpScreen on org.gnome.ScreenSaver)
        const shield = Main.screenShield;
        if (shield?._wakeUpScreen)
            shield._wakeUpScreen();
        else
            shield?.emit('wake-up-screen');
    }

    _sleep(by = 'key') {
        this.turned = {by, at: now()};
        const shield = Main.screenShield;
        if (Main.sessionMode.isGreeter || !shield) {
            note('screen off');
        } else if (!Main.sessionMode.isLocked || unlocking(shield)) {
            // (an unlock under way, the pad sliding away: it ends and the
            // lock follows, curtain.js)
            note('lock, screen off');
            // at once: the lock screen and its black curtain without
            // animations (the panel goes off anyway)
            shield.lock(false);
        } else {
            note('screen off');
            // locked already: from the password prompt back to the clock
            shield._maybeCancelDialog?.();
        }
        this._setPowerSave(POWER_SAVE_OFF);
    }

    _longPress() {
        note('power menu');
        openPowerMenu();
    }

    _powerOffDialogOpen() {
        if (powerMenuOpen())
            return true;
        const dialog = Main.endSessionDialog;
        return !!dialog &&
            (dialog.state === ModalDialog.State.OPENED ||
             dialog.state === ModalDialog.State.OPENING);
    }

    _closePowerOffDialog() {
        if (powerMenuOpen()) {
            note('power menu closed');
            closePowerMenu();
            return;
        }
        note('power-off dialog closed');
        Main.endSessionDialog.cancel();
    }
}
