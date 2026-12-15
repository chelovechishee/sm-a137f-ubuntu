// SPDX-License-Identifier: GPL-2.0-or-later
// org.a13.Phone on the session bus, for the phone's own apps (the
// assistant): object /org/a13/Phone, the name org.a13.Phone owned while the
// extension runs (the Shell's own name org.gnome.Shell reaches it too).
//   Rotate(s how) -> (b done)   'portrait', 'landscape' or 'toggle'; a turn
//                               by hand: Auto Rotate is switched off, as by
//                               the quick settings' toggle
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const IFACE = `
<node>
  <interface name="org.a13.Phone">
    <method name="Rotate">
      <arg type="s" name="how" direction="in"/>
      <arg type="b" name="done" direction="out"/>
    </method>
  </interface>
</node>`;

export class PhoneBus {
    constructor(rotate) {
        this._rotate = rotate;
        this._object = Gio.DBusExportedObject.wrapJSObject(IFACE, this);
        this._object.export(Gio.DBus.session, '/org/a13/Phone');
        this._nameId = Gio.bus_own_name_on_connection(Gio.DBus.session, 'org.a13.Phone',
            Gio.BusNameOwnerFlags.NONE, null, null);
    }

    destroy() {
        Gio.bus_unown_name(this._nameId);
        this._object.unexport();
        this._object = null;
        this._rotate = null;
    }

    async RotateAsync([how], invocation) {
        try {
            const done = await this._rotate?.turn(how) ?? false;
            invocation.return_value(new GLib.Variant('(b)', [done]));
        } catch (e) {
            invocation.return_error_literal(Gio.DBusError, Gio.DBusError.FAILED, e.message);
        }
    }
}
