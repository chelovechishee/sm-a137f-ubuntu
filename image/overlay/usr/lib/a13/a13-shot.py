# SPDX-License-Identifier: GPL-2.0-or-later
# screenshot through xdg-desktop-portal (non-interactive); prints the file URI
import sys, shutil
from urllib.parse import unquote, urlparse
from gi.repository import Gio, GLib
out = sys.argv[1]
bus = Gio.bus_get_sync(Gio.BusType.SESSION)
loop = GLib.MainLoop()
res = {}
def on_resp(conn, sender, path, iface, sig, params):
    code, results = params.unpack()
    res['code'] = code; res['uri'] = results.get('uri')
    loop.quit()
tok = 'a13shot'
me = bus.get_unique_name()[1:].replace('.', '_')
hpath = f'/org/freedesktop/portal/desktop/request/{me}/{tok}'
bus.signal_subscribe('org.freedesktop.portal.Desktop', 'org.freedesktop.portal.Request', 'Response',
    hpath, None, 0, on_resp)
bus.call_sync('org.freedesktop.portal.Desktop', '/org/freedesktop/portal/desktop',
    'org.freedesktop.portal.Screenshot', 'Screenshot',
    GLib.Variant('(sa{sv})', ('', {'handle_token': GLib.Variant('s', tok),
                                   'interactive': GLib.Variant('b', False)})), None, 0, 10000, None)
GLib.timeout_add_seconds(15, loop.quit)
loop.run()
print('code', res.get('code'))
if res.get('uri'):
    p = unquote(urlparse(res['uri']).path)
    shutil.move(p, out)
    print('ok')
