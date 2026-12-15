// SPDX-License-Identifier: GPL-2.0-or-later
// SOS: five quick presses of the power key (powerKey.js, sosPresses.js)
// open this dialog, over anything, the lock screen too (a Shell modal, as
// the power menu): a red «SOS», a countdown from COUNTDOWN_S in big
// figures with a loud beep and a buzz each second, and one big «Отмена».
// Nothing is sent until the countdown ends; «Отмена», back or Escape
// before that and nothing happens at all (a phone in a pocket, five
// presses by chance: the beeps tell, the button stops it). At the end
// a13-sos fire (tools/a13-sos) sends the SMS asking for help to the
// person's SOS numbers and calls them in turn on the loudspeaker; the
// dialog then shows how it goes, from a13-sos's JSON lines (never a
// number): the SMS sent, the call, «Завершить вызов» while a call is on,
// «Позвонить 112» when there is no network (or no SIM, or the airplane
// mode) or no one answered, and «Закрыть» (the SMS still waiting go on
// being sent after the dialog closes).
// With no SOS number set (~/.config/a13/sos.conf, a13-sos add, by the
// person) there is no countdown: the dialog says that SOS is not set up.
// While the dialog is open the power key only lights the screen.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';

import {wakeScreen} from './calls.js';
import {tick} from './haptics.js';
import {_, fmt} from './i18n.js';

export const COUNTDOWN_S = 5;
const SOS_TOOL = '/usr/bin/a13-sos';
const SOS_CONF = GLib.build_filenamev([GLib.get_home_dir(), '.config', 'a13', 'sos.conf']);
const BEEP = '/usr/share/sounds/freedesktop/stereo/dialog-warning.oga';
const RING_SINK = 'a13-ring';   // the ringtone's output: full level (a13-sound.conf)
const EMERGENCY = '112';

const T = {
    title: _('SOS'),
    counting: n => fmt(_('In %d s: an SMS asking for help and a call to your SOS numbers.'), n),
    cancel: _('Cancel'),
    close: _('Close'),
    hangup: _('End call'),
    emergency: fmt(_('Call %s'), EMERGENCY),
    unset: _('SOS is not set up: no numbers for emergencies.'),
    sending: _('Sending SMS…'),
    sms: (sent, total) => fmt(_('SMS sent: %d of %d.'), sent, total),
    retry: _('I will send the rest when there is a network.'),
    net: {
        'no-modem': _('The modem does not answer.'),
        'no-sim': _('No SIM card.'),
        'locked': _('The SIM card is locked.'),
        'airplane': _('Airplane mode is on.'),
        'no-service': _('No network.'),
    },
    dialing: i => fmt(_('Calling SOS number %d…'), i + 1),
    ringing: i => fmt(_('Ringing: SOS number %d…'), i + 1),
    active: _('Call in progress. The speaker is on.'),
    ended: _('Call ended.'),
    failed: i => fmt(_('Could not call number %d.'), i + 1),
    busy: _('Another call is going on: only the SMS were sent.'),
    nobody: _('Nobody answered.'),
    e112: {
        dialing: fmt(_('Calling %s…'), EMERGENCY),
        ringing: fmt(_('Ringing: %s…'), EMERGENCY),
        active: fmt(_('On a call with %s.'), EMERGENCY),
        ended: _('Call ended.'),
        failed: fmt(_('Could not call %s.'), EMERGENCY),
    },
};

const BUTTON_STYLE = 'min-height: 72px; border-radius: 16px; font-size: 1.25em; ' +
    'font-weight: bold; padding: 0 20px;';
const CANCEL_STYLE = `${BUTTON_STYLE} min-height: 152px; font-size: 1.6em;`;
const RED_STYLE = `${BUTTON_STYLE} color: #ffffff; background-color: #e01b24;`;

function note(text) {
    console.log(`a13-phone: sos: ${text}`);
}

// the SOS numbers the person has set, as written (the emergency dialer
// shows them: emergency.js)
export function sosNumberList() {
    try {
        const [, bytes] = GLib.file_get_contents(SOS_CONF);
        const conf = JSON.parse(new TextDecoder().decode(bytes));
        return Array.isArray(conf?.numbers) ? conf.numbers.filter(n => typeof n === 'string') : [];
    } catch {
        return [];
    }
}

// how many SOS numbers the person has set
function sosNumbers() {
    return sosNumberList().length;
}

function beep() {
    try {
        Gio.Subprocess.new(['pw-play', '--target', RING_SINK, '--media-role', 'Alarm',
            '--volume', '1.0', BEEP], Gio.SubprocessFlags.STDERR_SILENCE);
    } catch (e) {
        console.warn(`a13-phone: sos: beep: ${e.message}`);
    }
}

// a13-sos with its lines on stdout, each JSON given to onEvent (also the
// emergency dialer's call: emergency.js)
export class Tool {
    constructor(args, onEvent, onExit) {
        this._proc = Gio.Subprocess.new([SOS_TOOL, ...args],
            Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE);
        this._in = this._proc.get_stdin_pipe();
        this._out = new Gio.DataInputStream({base_stream: this._proc.get_stdout_pipe()});
        this._onEvent = onEvent;
        this._read();
        this._proc.wait_async(null, (proc, result) => {
            try {
                proc.wait_finish(result);
            } catch (e) {
                console.warn(`a13-phone: sos: a13-sos: ${e.message}`);
            }
            this._proc = null;
            onExit?.();
        });
    }

    _read() {
        this._out.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, result) => {
            let line;
            try {
                [line] = stream.read_line_finish_utf8(result);
            } catch {
                line = null;
            }
            if (line === null)
                return;
            try {
                this._onEvent(JSON.parse(line));
            } catch (e) {
                console.warn(`a13-phone: sos: a line of a13-sos: ${e.message}`);
            }
            this._read();
        });
    }

    send(command) {
        if (!this._proc)
            return;
        try {
            this._in.write_all(new TextEncoder().encode(`${command}\n`), null);
        } catch (e) {
            console.warn(`a13-phone: sos: ${command}: ${e.message}`);
        }
    }

    get running() {
        return !!this._proc;
    }
}

// What an SOS has done so far, from a13-sos's lines: kept here, not in the
// dialog, so that the dialog closed and opened again (five presses while
// an SOS still sends its SMS) shows it again and sends nothing anew.
let fireTool = null;            // a13-sos fire: outlives the dialog (its SMS retries)
let emergencyTool = null;       // a13-sos emergency
let run = null;                 // {total, sent, retry, net, call, callOn, offer112}
let dialog = null;

function newRun() {
    return {total: 0, sent: 0, retry: false, net: '', call: '', callOn: false, offer112: false};
}

function onEvent(e) {
    if (!run)
        return;
    note(`${e.ev}${e.state ? ` ${e.state}` : ''}${e.ok === false ? ' (failed)' : ''}${e.why ? ` ${e.why}` : ''}`);
    if (e.ev === 'start') {
        run.total = e.numbers;
    } else if (e.ev === 'network') {
        run.net = e.why;
        run.offer112 = true;
    } else if (e.ev === 'sms') {
        if (e.ok)
            run.sent++;
    } else if (e.ev === 'sms-retry') {
        run.retry = true;
    } else if (e.ev === 'call') {
        const i = e.i ?? 0;
        const words = {
            dialing: T.dialing(i), ringing: T.ringing(i), active: T.active, ended: T.ended,
            failed: T.failed(i), busy: T.busy, nobody: T.nobody,
        };
        run.call = (e.i === -1 ? T.e112[e.state] : words[e.state]) ?? '';
        run.callOn = ['dialing', 'ringing', 'active'].includes(e.state);
        if (e.state === 'nobody')
            run.offer112 = true;
        if (run.callOn)
            wakeScreen();
    } else if (e.ev === 'done') {
        run.retry = false;
    }
    dialog?.render();
}

function fire() {
    run = newRun();
    note('fired');
    try {
        fireTool = new Tool(['fire'], onEvent, () => {
            note('a13-sos ended');
            fireTool = null;
            if (run)
                run.callOn = !!emergencyTool;
            dialog?.render();
        });
    } catch (e) {
        console.error(`a13-phone: sos: a13-sos: ${e.message}`);
        run.net = 'no-modem';
        run.offer112 = true;
    }
}

function call112() {
    if (emergencyTool?.running || !run)
        return;
    note(`${EMERGENCY} asked`);
    fireTool?.send('hangup');
    run.offer112 = false;
    try {
        emergencyTool = new Tool(['emergency'], onEvent, () => {
            emergencyTool = null;
            if (run)
                run.callOn = false;
            dialog?.render();
        });
    } catch (e) {
        console.error(`a13-phone: sos: ${EMERGENCY}: ${e.message}`);
    }
}

function hangup() {
    note('hang up asked');
    fireTool?.send('hangup');
    emergencyTool?.send('hangup');
}

const SosDialog = GObject.registerClass(
class SosDialog extends ModalDialog.ModalDialog {
    _init() {
        super._init({styleClass: 'a13-sos', destroyOnClose: true});
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style: 'spacing: 16px; padding: 12px 6px 6px; min-width: 300px;',
        });
        box.add_child(new St.Label({
            text: T.title,
            x_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 2.2em; font-weight: 900; color: #e01b24;',
        }));
        this._count = new St.Label({
            x_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 5em; font-weight: bold;',
        });
        this._text = new St.Label({
            x_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 1.15em; text-align: center;',
        });
        this._text.clutter_text.line_wrap = true;
        // the call's own buttons (the dialog's bar has «Отмена» or «Закрыть»)
        this._actions = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style: 'spacing: 12px;',
        });
        for (const child of [this._count, this._text, this._actions])
            box.add_child(child);
        this.contentLayout.add_child(box);
        this._timer = 0;
        this._state = 'idle';
        this.connect('destroy', () => {
            if (this._timer)
                GLib.source_remove(this._timer);
            this._timer = 0;
            if (this._state === 'count')
                note('closed in the countdown: nothing sent');
            this._state = 'closed';
        });
    }

    // the bar's one button, big, with Escape (and so back) on it
    _bar(label, action, style) {
        this.clearButtons();
        const button = this.addButton({label, action, key: Clutter.KEY_Escape});
        button.set_style(`box-shadow: none; ${style}`);
    }

    unset() {
        this._state = 'unset';
        this._count.visible = false;
        this._text.text = T.unset;
        this._bar(T.close, () => this.close(), '');
    }

    countdown() {
        this._state = 'count';
        this._left = COUNTDOWN_S;
        this._bar(T.cancel, () => this._cancel(), CANCEL_STYLE);
        this._second();
        this._timer = GLib.timeout_add(GLib.PRIORITY_HIGH, 1000, () => {
            this._left--;
            if (this._left > 0) {
                this._second();
                return GLib.SOURCE_CONTINUE;
            }
            this._timer = 0;
            this._state = 'run';
            fire();
            wakeScreen();
            this.render();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._timer, '[a13-phone] SOS countdown');
    }

    _second() {
        this._count.text = `${this._left}`;
        this._text.text = T.counting(this._left);
        beep();
        tick('long-press');
        wakeScreen();
    }

    _cancel() {
        if (this._state !== 'count')
            return;
        note('cancelled in the countdown: nothing sent');
        this._state = 'cancelled';
        this.close();
    }

    // an SOS going on (fired here, or before this dialog)
    showRun() {
        this._state = 'run';
        this.render();
    }

    render() {
        if (this._state !== 'run' || !run)
            return;
        this._count.visible = false;
        const lines = [];
        if (run.net)
            lines.push(T.net[run.net] ?? T.net['no-service']);
        if (run.total) {
            lines.push(T.sms(run.sent, run.total));
            if (run.retry && run.sent < run.total)
                lines.push(T.retry);
        }
        if (run.call)
            lines.push(run.call);
        this._text.text = lines.join('\n') || T.sending;
        this._actions.destroy_all_children();
        const action = run.callOn ? [T.hangup, hangup]
            : run.offer112 && !emergencyTool ? [T.emergency, call112] : null;
        if (action) {
            const button = new St.Button({
                style_class: 'modal-dialog-button button',
                style: RED_STYLE,
                label: action[0],
                x_expand: true,
                can_focus: true,
                reactive: true,
            });
            button.connect('clicked', () => action[1]());
            this._actions.add_child(button);
        }
        if (!this._closeShown) {
            this._closeShown = true;
            this._bar(T.close, () => this.close(), '');
        }
    }
});

export function startSos() {
    if (dialog)
        return;
    Main.panel.closeQuickSettings?.();
    Main.panel.menuManager?.activeMenu?.close(BoxPointer.PopupAnimation.NONE);
    dialog = new SosDialog();
    dialog.connect('destroy', () => (dialog = null));
    if (!dialog.open()) {
        note('could not open (no modal)');
        dialog.destroy();
        return;
    }
    wakeScreen();
    if (fireTool?.running || emergencyTool?.running) {
        note('an SOS is going on: shown again, nothing sent anew');
        dialog.showRun();
        return;
    }
    const n = sosNumbers();
    note(n ? `countdown (${n} numbers)` : 'not set up');
    if (n)
        dialog.countdown();
    else
        dialog.unset();
}

export function sosOpen() {
    return !!dialog;
}

// the extension's disable: the dialog goes; an SOS already sent goes on
export function destroySos() {
    dialog?.destroy();
    dialog = null;
}
