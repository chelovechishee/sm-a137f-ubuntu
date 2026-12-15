// SPDX-License-Identifier: GPL-2.0-or-later
// The power menu: «Выключить» and «Перезагрузить», two big buttons, and
// «Отмена» (the joint session, 11-30: GNOME's quick-settings menu showed
// only «Ждущий режим» on the phone, and a long press of the power key
// opened nothing).
// - Opened by a long press of the power key (powerKey.js; from a dark
//   screen and the lock screen too, as on any phone: whoever holds the
//   phone can hold its key) and by the quick settings' power button
//   (qsPhone.js: GNOME's menu under it is replaced by this).
// - The menu is the confirmation: nothing happens until a button is
//   tapped; «Отмена», back, a tap beside the menu or a short press of the
//   power key close it. No countdown (council 2: a phone in a pocket).
// - The buttons are as wide as the dialog and 72 points tall (9 mm).
// - The tablet has a third button, «Log Out» (the owner, 12-14: GNOME's own
//   log out was gone with its menu, and a new shell needs a new session):
//   gnome-session's Logout without its confirmation (this menu is it); an
//   app that holds the session still gets GNOME's dialog naming it.
// - The session ends as GNOME's own end-session does it, without its
//   dialog: gnome-session's RequestShutdown / RequestReboot (apps are told,
//   then logind powers off). An app that holds the session (Text Editor
//   with unsaved text) makes gnome-session show GNOME's dialog naming it,
//   and the call waits for the person's answer: never cut short (on the
//   twin, 12-01, a 10 s timeout and logind after it rebooted over that
//   dialog). gnome-session 50 asks the Shell's end-session dialog also
//   when nothing holds the session («Перезапуск» with its two buttons, a
//   second confirmation): asked within a few seconds of this menu, with no
//   app named, it is answered at once without showing. Only without
//   gnome-session (not running, no such method)
//   logind is asked directly (interactive: polkit asks only when another
//   session is open, such as an ssh login).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as EndSessionDialog from 'resource:///org/gnome/shell/ui/endSessionDialog.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import {_, pgettext} from './i18n.js';
import {pick, TABLET} from './device.js';
import {mm} from './unfold.js';

const T = {
    title: _('Power'),
    off: pgettext('power menu button', 'Power Off'),
    reboot: _('Restart'),
    logout: _('Log Out'),
    cancel: _('Cancel'),
};

// big buttons: 72 points tall on the phone (9 mm), the same 9 mm on the
// tablet; the action red (GNOME's destructive #e01b24, as the power-off
// dialog's in stylesheet.css)
const BUTTON_HEIGHT = pick(72, mm(9.1));
const MENU_WIDTH = pick(300, mm(38));
const BUTTON_STYLE = `min-height: ${BUTTON_HEIGHT}px; border-radius: 16px; font-size: 1.25em; ` +
    'font-weight: bold; padding: 0 20px;';
const OFF_STYLE = `${BUTTON_STYLE} color: #ffffff; background-color: #e01b24;`;
const OFF_ACTIVE_STYLE = `${BUTTON_STYLE} color: #ffffff; background-color: #c01c28;`;

// GNOME's end-session dialog types (gnome-session's)
const SHUTDOWN = 1;
const RESTART = 2;
// gnome-session asks for its dialog this soon after the request
const ANSWER_FOR_US = 5e6;

function note(text) {
    console.log(`a13-phone: power menu: ${text}`);
}

// the request just made from the menu: {reboot, until}
let asked = null;
let injections = null;

// GNOME's dialog answered for the person when it would only ask again
function answerGnomeDialog() {
    if (injections)
        return;
    injections = new InjectionManager();
    injections.overrideMethod(EndSessionDialog.EndSessionDialog.prototype, 'OpenAsync',
        openAsync => function (parameters, invocation) {
            const [type, , , inhibitors] = parameters;
            const ours = asked && GLib.get_monotonic_time() < asked.until ? asked : null;
            asked = null;
            if (ours && !inhibitors?.length && type === (ours.reboot ? RESTART : SHUTDOWN)) {
                note('GNOME\'s confirmation answered: nothing holds the session');
                invocation.return_value(null);
                // (no offline-update choice: the box stays hidden)
                this._checkBox.visible = false;
                this._confirm(ours.reboot ? 'ConfirmedReboot' : 'ConfirmedShutdown').catch(logError);
                return undefined;
            }
            return openAsync.call(this, parameters, invocation);
        });
}

// the session's end: gnome-session first, logind if it refuses
async function endSession(reboot) {
    note(reboot ? 'restart' : 'power off');
    // (a test hook, twin only: a function in globalThis.a13PowerMenuTest
    // gets the action instead)
    if (typeof globalThis.a13PowerMenuTest === 'function') {
        globalThis.a13PowerMenuTest(reboot ? 'reboot' : 'poweroff');
        return;
    }
    answerGnomeDialog();
    asked = {reboot, until: GLib.get_monotonic_time() + ANSWER_FOR_US};
    try {
        await Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.gnome.SessionManager', reboot ? 'RequestReboot' : 'RequestShutdown',
            null, null, Gio.DBusCallFlags.NONE, GLib.MAXINT32, null);
        return;
    } catch (e) {
        const E = Gio.DBusError;
        const absent = [E.SERVICE_UNKNOWN, E.NAME_HAS_NO_OWNER, E.UNKNOWN_METHOD, E.UNKNOWN_OBJECT]
            .some(code => e.matches(E, code));
        if (!absent) {
            console.warn(`a13-phone: power menu: gnome-session: ${e.message}`);
            return;
        }
        console.warn(`a13-phone: power menu: no gnome-session (${e.message}); logind instead`);
    }
    try {
        await Gio.DBus.system.call('org.freedesktop.login1', '/org/freedesktop/login1',
            'org.freedesktop.login1.Manager', reboot ? 'Reboot' : 'PowerOff',
            new GLib.Variant('(b)', [true]), null,
            Gio.DBusCallFlags.ALLOW_INTERACTIVE_AUTHORIZATION, -1, null);
    } catch (e) {
        console.warn(`a13-phone: power menu: logind: ${e.message}`);
    }
}

// the tablet: the session only, without GNOME's confirmation (1: no
// confirmation; gnome-session still names an app that holds the session)
async function logOut() {
    note('log out');
    if (typeof globalThis.a13PowerMenuTest === 'function') {
        globalThis.a13PowerMenuTest('logout');
        return;
    }
    try {
        await Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.gnome.SessionManager', 'Logout', new GLib.Variant('(u)', [1]), null,
            Gio.DBusCallFlags.NONE, GLib.MAXINT32, null);
    } catch (e) {
        console.warn(`a13-phone: power menu: log out: ${e.message}`);
    }
}

const PowerMenuDialog = GObject.registerClass(
class PowerMenuDialog extends ModalDialog.ModalDialog {
    _init() {
        super._init({styleClass: 'a13-power-menu', destroyOnClose: true});
        const content = new Dialog.MessageDialogContent({title: T.title});
        this.contentLayout.add_child(content);
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            // (GNOME's dialog is ~250 points wide here: wider buttons)
            style: `spacing: 12px; padding-top: 6px; min-width: ${MENU_WIDTH}px;`,
        });
        this._off = this._bigButton(T.off, 'system-shutdown-symbolic', OFF_STYLE, OFF_ACTIVE_STYLE,
            () => this._act(false));
        this._reboot = this._bigButton(T.reboot, 'system-reboot-symbolic', BUTTON_STYLE, null,
            () => this._act(true));
        box.add_child(this._off);
        box.add_child(this._reboot);
        if (TABLET) {
            this._logout = this._bigButton(T.logout, 'system-log-out-symbolic', BUTTON_STYLE,
                null, () => this._act(null));
            box.add_child(this._logout);
        }
        this.contentLayout.add_child(box);
        const cancel = this.addButton({
            label: T.cancel,
            action: () => this.close(),
            key: Clutter.KEY_Escape,
        });
        // (no focus ring: opened by touch or the power key, the ring marked
        // «Отмена» as if a keyboard were in use)
        cancel.set_style('box-shadow: none;');
    }

    _bigButton(label, iconName, style, activeStyle, action) {
        const button = new St.Button({
            style_class: 'modal-dialog-button button',
            style,
            x_expand: true,
            can_focus: true,
            reactive: true,
        });
        const row = new St.BoxLayout({
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 12px;',
        });
        row.add_child(new St.Icon({icon_name: iconName, icon_size: 24}));
        row.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
        button.set_child(row);
        if (activeStyle) {
            button.connect('notify::pressed', () =>
                button.set_style(button.pressed ? activeStyle : style));
        }
        button.connect('clicked', action);
        return button;
    }

    _act(reboot) {
        if (this._acted)
            return;
        this._acted = true;
        this.close();
        (reboot === null ? logOut() : endSession(reboot)).catch(logError);
    }
});

let menu = null;

export function openPowerMenu() {
    if (menu)
        return;
    // (the quick settings, a menu: their grab would keep the dialog's out)
    Main.panel.closeQuickSettings?.();
    Main.panel.menuManager?.activeMenu?.close(BoxPointer.PopupAnimation.NONE);
    menu = new PowerMenuDialog();
    menu.connect('destroy', () => (menu = null));
    if (!menu.open()) {
        note('could not open (no modal)');
        menu.destroy();
        return;
    }
    note('open');
}

export function powerMenuOpen() {
    return !!menu &&
        (menu.state === ModalDialog.State.OPENED || menu.state === ModalDialog.State.OPENING);
}

export function closePowerMenu() {
    menu?.close();
}

// the extension's disable: no menu left behind
export function destroyPowerMenu() {
    menu?.destroy();
    menu = null;
    injections?.clear();
    injections = null;
    asked = null;
}
