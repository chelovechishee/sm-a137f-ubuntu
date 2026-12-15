#!/usr/bin/python3 -I
# SPDX-License-Identifier: GPL-2.0-or-later
# a13-first-run: the second half of the release image's first run, at the
# first login (a13-first-run.service, once per account). The first half is
# GDM's gnome-initial-setup: language, Wi-Fi, time zone, name and PIN
# (etc/gnome-initial-setup/vendor.conf), so the account and its PIN exist
# before anything here installs. This is the login's only welcome: Ubuntu's
# own ("Welcome to Ubuntu") is marked done before it can open
# (gis-done, run by the service first). Here, one page each, swiped or
# with Next:
#   - Text size: 100, 120, 140 or 160 %; a tap sets GNOME's text size at
#     once, so the whole phone, this window too, is the preview;
#   - the language package, when the language is not English: installed by
#     a13-lang-pack once the phone is online (this page shows where it is);
#   - Mobile network: a fresh modem can take up to 15 minutes to find the
#     network the first time; a SIM card locked with a PIN is named;
#   - Get more apps: the optional features of our apt repository
#     (a13-feature-*, with their sizes); the chosen ones are installed by
#     PackageKit once the phone is online (the Shell asks the PIN), and go
#     on when this window is closed. The ones that need a source or terms of their own (Android
#     apps, Chrome) and the language packages are left to Settings > Extras;
#   - Done: what Settings has for later.
# The keyboard gets the language's layout first, then English (Russian:
# ru, us), unless the person chose layouts already.
# Done (or closing the window on the last page) writes
# ~/.config/a13-first-run-done, and the service starts no more.
#
# For the PC: A13_FIRST_RUN_DRY=1 (no GNOME setting is written, no file;
# the text size changes this window only), A13_FIRST_RUN_SHOT=DIR (each
# page into DIR/page-N.png, then quit), A13_FIRST_RUN_TEXT=1.6 (the text
# size to start with), A13_FIRST_RUN_SIM=locked, A13_FIRST_RUN_PACK=
# pending|installed (stand-ins for the modem and a13-lang-pack),
# A13_FIRST_RUN_PACKAGES=FILE (an apt Packages file for the feature list),
# A13_FIRST_RUN_ONLINE=0|1 (instead of NetworkManager). With DRY nothing is
# installed: the page says what would be.
# Own code: GTK 4 and libadwaita.
import gettext
import locale
import os
import sys

import gi
gi.require_version('Gtk', '4.0')
gi.require_version('Gdk', '4.0')
gi.require_version('Adw', '1')
from gi.repository import Adw, Gdk, Gio, GLib, Gtk  # noqa: E402

DOMAIN = 'a13-first-run'
try:
    locale.setlocale(locale.LC_ALL, '')
except locale.Error:
    pass
gettext.bindtextdomain(DOMAIN, '/usr/share/locale')
gettext.textdomain(DOMAIN)
_ = gettext.gettext

APP_ID = 'org.a13.FirstRun'
DRY = os.environ.get('A13_FIRST_RUN_DRY') == '1'
SHOT = os.environ.get('A13_FIRST_RUN_SHOT')
DONE = os.path.join(GLib.get_user_config_dir(), 'a13-first-run-done')
PENDING = '/run/a13-lang-pack/pending'
SIZES = [1.0, 1.2, 1.4, 1.6]
IFACE = 'org.gnome.desktop.interface'

# the languages an a13-lang-LL package exists for, by their own name
LANGUAGES = {'ru': 'Русский'}

LISTS = '/var/lib/apt/lists'
LIST_MAX = 4 * 1024 * 1024      # our repository's lists are small; Ubuntu's are not read
# the features' names, translated here (the repository's descriptions are
# English); one not named here shows its description
def N_(text):
    return text


TITLES = {'office': N_('Office'), 'maps': N_('Maps'), 'weather': N_('Weather'),
          'recorder': N_('Voice recorder'), 'media': N_('Music and video'),
          'assistant': N_('Assistant'), 'voice': N_('Voice input'), 'face': N_('Face unlock'),
          'accessibility': N_('Screen reader'), 'cjk': N_('Chinese, Japanese and Korean fonts')}
PK = 'org.freedesktop.PackageKit'
PK_PATH = '/org/freedesktop/PackageKit'
PK_TX = 'org.freedesktop.PackageKit.Transaction'
# PkFilterEnum bits, PkTransactionFlagEnum bits, PkExitEnum
PK_FILTER_NOT_INSTALLED = 1 << 3
PK_FILTER_NEWEST = 1 << 16
PK_FILTER_ARCH = 1 << 18
PK_FLAG_ONLY_TRUSTED = 1 << 1
PK_EXIT_SUCCESS = 1
# PkErrorEnum: polkit said no (no PIN given), the package database busy
PK_ERROR_NOT_AUTHORIZED = 48
PK_ERROR_CANNOT_GET_LOCK = 26


def pk_hints():
    """A transaction's hints: interactive, so that polkit may ask the PIN
    (the Shell's dialog; without it PackageKit asks polkit not to, and the
    install fails at once: "failed to obtain authentication"), and the
    language of its messages."""
    lang = locale.setlocale(locale.LC_MESSAGES) or 'C'
    return GLib.Variant('(as)', (['interactive=true', f'locale={lang}'],))

CSS = b'''
.a13-size { padding: 10px 0; min-height: 88px; border-radius: 16px; }
.a13-size .a13-glyph { font-weight: 600; }
.a13-size-0 .a13-glyph { font-size: 16pt; }
.a13-size-1 .a13-glyph { font-size: 19pt; }
.a13-size-2 .a13-glyph { font-size: 22pt; }
.a13-size-3 .a13-glyph { font-size: 25pt; }
.a13-sample { padding: 16px; border-radius: 16px; }
.a13-bottom { padding: 10px 16px 14px 16px; }
.a13-bottom button { min-height: 44px; min-width: 96px; padding: 0 20px; border-radius: 22px; }
'''


def language():
    """The session's language code (ru, en...), from the locale."""
    for name in GLib.get_language_names():
        code = name.split('_')[0].split('.')[0].split('@')[0]
        if code and code != 'C':
            return code
    return 'en'


def text_settings():
    if DRY:
        return None
    try:
        return Gio.Settings.new(IFACE)
    except GLib.Error:
        return None


def set_layouts(lang):
    """The language's keyboard layout first, then English, unless chosen."""
    if lang not in LANGUAGES or DRY:
        return
    try:
        s = Gio.Settings.new('org.gnome.desktop.input-sources')
        if s.get_user_value('sources') is None:
            s.set_value('sources', GLib.Variant('a(ss)', [('xkb', lang), ('xkb', 'us')]))
    except GLib.Error as e:
        print(f'a13-first-run: layouts: {e.message}', file=sys.stderr)


def sim_locked():
    """True if the modem says the SIM card waits for its PIN (a13-mm)."""
    if os.environ.get('A13_FIRST_RUN_SIM'):
        return os.environ['A13_FIRST_RUN_SIM'] == 'locked'
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SYSTEM)
        v = bus.call_sync('org.freedesktop.ModemManager1', '/org/freedesktop/ModemManager1/Modem/0',
                          'org.freedesktop.DBus.Properties', 'Get',
                          GLib.Variant('(ss)', ('org.freedesktop.ModemManager1.Modem', 'UnlockRequired')),
                          GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, 2000, None)
        return v.unpack()[0] == 2    # MM_MODEM_LOCK_SIM_PIN
    except GLib.Error:
        return False


def pack_state(lang):
    """'installed' or 'pending' (a13-lang-pack's view)."""
    if os.environ.get('A13_FIRST_RUN_PACK'):
        return os.environ['A13_FIRST_RUN_PACK']
    if os.path.exists(f'/var/lib/dpkg/info/a13-lang-{lang}.list'):
        return 'installed'
    return 'pending'


def online():
    """NetworkManager's global state is connected (no mobile data here)."""
    if os.environ.get('A13_FIRST_RUN_ONLINE'):
        return os.environ['A13_FIRST_RUN_ONLINE'] == '1'
    try:
        nm = Gio.DBusProxy.new_for_bus_sync(
            Gio.BusType.SYSTEM, Gio.DBusProxyFlags.DO_NOT_CONNECT_SIGNALS, None,
            'org.freedesktop.NetworkManager', '/org/freedesktop/NetworkManager',
            'org.freedesktop.NetworkManager', None)
        state = nm.get_cached_property('State')
        return state is not None and state.unpack() >= 70    # NM_STATE_CONNECTED_GLOBAL
    except GLib.Error:
        return False


def installed_packages():
    """The names dpkg has installed."""
    names = set()
    try:
        with open('/var/lib/dpkg/status', encoding='utf-8', errors='replace') as f:
            for stanza in f.read().split('\n\n'):
                if stanza.startswith('Package: ') and '\nStatus: install ok installed' in stanza:
                    names.add(stanza[9:].split('\n', 1)[0])
    except OSError:
        pass
    return names


def stanzas(path):
    try:
        with open(path, encoding='utf-8', errors='replace') as f:
            text = f.read()
    except OSError:
        return
    for stanza in text.split('\n\n'):
        fields = {}
        for line in stanza.split('\n'):
            if line and not line[0].isspace() and ':' in line:
                k, v = line.split(':', 1)
                fields[k.lower()] = v.strip()      # apt writes some names in its own case
        if fields.get('package'):
            yield fields


def mb(fields, name):
    try:
        return int(float(fields.get(name, '')))
    except ValueError:
        return None


def features():
    """The features of our repository this page offers, newest stanza of each:
    [{package, name, download, disk, extra}], in the repository's order."""
    if os.environ.get('A13_FIRST_RUN_PACKAGES'):
        paths = [os.environ['A13_FIRST_RUN_PACKAGES']]
    else:
        try:
            paths = [os.path.join(LISTS, n) for n in sorted(os.listdir(LISTS))
                     if n.endswith('_Packages') and os.path.getsize(os.path.join(LISTS, n)) < LIST_MAX]
        except OSError:
            paths = []
    found = {}
    for path in paths:
        for f in stanzas(path):
            name = f.get('x-a13-feature')
            if not name or not f['package'].startswith('a13-feature-'):
                continue
            # a source of its own, terms to accept, a language: Settings > Extras
            if f.get('x-a13-source') or f.get('x-a13-note') or name.startswith('lang-'):
                continue
            found[f['package']] = {
                'package': f['package'], 'name': name,
                'summary': f.get('description', name).replace(' (optional feature)', ''),
                'download': mb(f, 'x-a13-download'), 'disk': mb(f, 'x-a13-disk'),
                'extra': mb(f, 'x-a13-extra-download')}
    return list(found.values())


def size_text(n):
    if n is None:
        return '?'
    if n >= 1024:
        return _('%.1f GB') % (n / 1024)
    return _('%d MB') % max(n, 1)


class PackageKit:
    """Install packages by name: Resolve, then InstallPackages (only trusted
    ones), each a transaction of PackageKit's D-Bus API. done(ok, error)."""

    def __init__(self, names, progress, done):
        self.names, self.progress, self.done = names, progress, done
        self.ids, self.error, self.code, self.sig = [], None, None, 0
        try:
            self.bus = Gio.bus_get_sync(Gio.BusType.SYSTEM)
        except GLib.Error as e:
            self.bus = None
            GLib.idle_add(self._end, False, e.message)
            return
        self._start('Resolve', GLib.Variant('(tas)', (
            PK_FILTER_NOT_INSTALLED | PK_FILTER_NEWEST | PK_FILTER_ARCH, names)))

    def _start(self, method, args):
        try:
            path = self.bus.call_sync(PK, PK_PATH, PK, 'CreateTransaction', None,
                                      GLib.VariantType('(o)'), Gio.DBusCallFlags.NONE,
                                      10000, None).unpack()[0]
        except GLib.Error as e:
            self._end(False, e.message)
            return
        self.method = method
        self.sig = self.bus.signal_subscribe(PK, None, None, path, None,
                                             Gio.DBusSignalFlags.NONE, self._signal)
        try:
            self.bus.call_sync(PK, path, PK_TX, 'SetHints', pk_hints(), None,
                               Gio.DBusCallFlags.NONE, 10000, None)
        except GLib.Error as e:
            print(f'a13-first-run: PackageKit hints: {e.message}', file=sys.stderr)
        self.bus.call(PK, path, PK_TX, method, args, None, Gio.DBusCallFlags.NONE, -1, None,
                      self._called)

    def _called(self, bus, result):
        try:
            bus.call_finish(result)
        except GLib.Error as e:
            self._end(False, e.message)

    def _signal(self, bus, sender, path, iface, signal, params):
        if signal == 'Package' and self.method == 'Resolve':
            self.ids.append(params.unpack()[1])
        elif signal == 'ErrorCode':
            self.code, self.error = params.unpack()
            print(f'a13-first-run: {self.method}: PackageKit error {self.code}: {self.error}',
                  file=sys.stderr)
            if self.code == PK_ERROR_NOT_AUTHORIZED:
                self.error = _('the PIN was not given. Press Install again and enter it.')
            elif self.code == PK_ERROR_CANNOT_GET_LOCK:
                self.error = _('another install is running. Try again in a few minutes.')
        elif signal == 'PropertiesChanged' and self.method == 'InstallPackages':
            pct = params.unpack()[1].get('Percentage')
            if pct is not None and pct <= 100:
                self.progress(pct)
        elif signal == 'Finished':
            self.bus.signal_unsubscribe(self.sig)
            self.sig = 0
            ok = params.unpack()[0] == PK_EXIT_SUCCESS
            if not ok:
                self._end(False, self.error)
            elif self.method == 'Resolve':
                if self.ids:
                    self._start('InstallPackages', GLib.Variant('(tas)', (PK_FLAG_ONLY_TRUSTED, self.ids)))
                else:
                    self._end(False, _('The packages were not found. Try again later in Settings > Extras.'))
            else:
                self._end(True, None)

    def _end(self, ok, error):
        if self.sig:
            self.bus.signal_unsubscribe(self.sig)
            self.sig = 0
        self.done(ok, error)
        return GLib.SOURCE_REMOVE


def refresh_lists(done):
    """PackageKit's RefreshCache (apt update); done() at the end, whatever it gave."""
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SYSTEM)
        path = bus.call_sync(PK, PK_PATH, PK, 'CreateTransaction', None, GLib.VariantType('(o)'),
                             Gio.DBusCallFlags.NONE, 10000, None).unpack()[0]
    except GLib.Error:
        done()
        return
    sig = [0]

    def finished(*_a):
        bus.signal_unsubscribe(sig[0])
        done()
    sig[0] = bus.signal_subscribe(PK, PK_TX, 'Finished', path, None, Gio.DBusSignalFlags.NONE, finished)
    try:
        bus.call_sync(PK, path, PK_TX, 'SetHints', pk_hints(), None, Gio.DBusCallFlags.NONE, 10000, None)
    except GLib.Error as e:
        print(f'a13-first-run: PackageKit hints: {e.message}', file=sys.stderr)
    bus.call(PK, path, PK_TX, 'RefreshCache', GLib.Variant('(b)', (False,)), None,
             Gio.DBusCallFlags.NONE, -1, None, None)


def label(text, *classes, wrap=True, xalign=0.0):
    w = Gtk.Label(label=text, wrap=wrap, xalign=xalign)
    if xalign == 0.5:
        w.set_justify(Gtk.Justification.CENTER)
    for c in classes:
        w.add_css_class(c)
    return w


def page(icon, title, body):
    """A page: an icon, a title and a text; the caller adds the rest."""
    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=14,
                  margin_top=24, margin_bottom=24, margin_start=20, margin_end=20)
    img = Gtk.Image(icon_name=icon, pixel_size=64, margin_bottom=4)
    img.add_css_class('dim-label')
    box.append(img)
    box.append(label(title, 'title-1', xalign=0.5))
    if body:
        box.append(label(body, 'body', xalign=0.5))
    clamp = Adw.Clamp(maximum_size=520, child=box, valign=Gtk.Align.START)
    scroll = Gtk.ScrolledWindow(child=clamp, hscrollbar_policy=Gtk.PolicyType.NEVER,
                                vexpand=True, hexpand=True)
    return scroll, box


class FirstRun(Adw.ApplicationWindow):
    def __init__(self, app):
        super().__init__(application=app, title=_('Welcome'), default_width=540, default_height=1204)
        self.lang = language()
        self.settings = text_settings()
        self._pack_timer = 0
        self.pack_row = None
        self._apps_timer = 0
        self._apps_refreshed = False
        self._installing = False
        self.app_checks = {}

        self.carousel = Adw.Carousel(allow_scroll_wheel=False, vexpand=True)
        self.pages = [self._text_page()]
        if self.lang in LANGUAGES:
            self.pages.append(self._language_page())
        self.pages += [self._network_page(), self._apps_page(), self._done_page()]
        for p in self.pages:
            self.carousel.append(p)
        self.carousel.connect('page-changed', self._page_changed)

        self.back = Gtk.Button(label=_('Back'))
        self.back.add_css_class('flat')
        self.back.connect('clicked', lambda *_a: self._go(-1))
        self.next = Gtk.Button(label=_('Next'))
        self.next.add_css_class('suggested-action')
        self.next.connect('clicked', lambda *_a: self._go(1))
        dots = Adw.CarouselIndicatorDots(carousel=self.carousel, hexpand=True)
        bottom = Gtk.Box(spacing=8)
        bottom.add_css_class('a13-bottom')
        bottom.append(self.back)
        bottom.append(dots)
        bottom.append(self.next)

        header = Adw.HeaderBar(show_end_title_buttons=False, show_start_title_buttons=False)
        header.set_title_widget(Adw.WindowTitle(title=_('Welcome')))
        view = Adw.ToolbarView(content=self.carousel)
        view.add_top_bar(header)
        view.add_bottom_bar(bottom)
        self.set_content(view)
        self.connect('close-request', self._close)
        self._page_changed(self.carousel, 0)

    # --- the pages ---
    def _text_page(self):
        scroll, box = page('preferences-desktop-font-symbolic', _('Text size'),
                           _('Pick the size that is easy to read. The whole phone changes with it; '
                             'the quick settings change it later.'))
        row = Gtk.Box(spacing=8, homogeneous=True, margin_top=8)
        if self.settings:
            now = self.settings.get_double('text-scaling-factor')
        else:
            now = float(os.environ.get('A13_FIRST_RUN_TEXT', '1.0'))
        nearest = min(range(len(SIZES)), key=lambda i: abs(SIZES[i] - now))
        first = None
        for i, size in enumerate(SIZES):
            b = Gtk.ToggleButton()
            b.add_css_class('a13-size')
            b.add_css_class(f'a13-size-{i}')
            inner = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2, valign=Gtk.Align.CENTER)
            inner.append(label('Aa', 'a13-glyph', wrap=False, xalign=0.5))
            inner.append(label(f'{round(size * 100)} %', 'caption', wrap=False, xalign=0.5))
            b.set_child(inner)
            b.update_property([Gtk.AccessibleProperty.LABEL],
                              [_('Text size %d percent') % round(size * 100)])
            if first:
                b.set_group(first)
            else:
                first = b
            b.set_active(i == nearest)
            b.connect('toggled', self._size_toggled, size)
            row.append(b)
        box.append(row)
        if not self.settings and now != 1.0:
            self._apply_size(now)

        sample = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6, margin_top=8)
        sample.add_css_class('card')
        sample.add_css_class('a13-sample')
        top = Gtk.Box(spacing=8)
        name = label(_('Anna'), 'heading', wrap=False)
        name.set_hexpand(True)
        top.append(name)
        top.append(label('18:30', 'dim-label', 'caption', wrap=False))
        sample.append(top)
        sample.append(label(_('Running ten minutes late. See you at the station!')))
        box.append(sample)
        return scroll

    def _language_page(self):
        scroll, box = page('preferences-desktop-locale-symbolic', LANGUAGES[self.lang],
                           _('The phone speaks your language once its language package is in: '
                             'it comes from the internet, about 70 MB.'))
        self.pack_row = Adw.ActionRow(title=_('Language package'))
        self.pack_row.set_subtitle_lines(0)
        self.pack_icon = Gtk.Image(valign=Gtk.Align.CENTER)
        self.pack_row.add_suffix(self.pack_icon)
        group = Adw.PreferencesGroup(margin_top=8)
        group.add(self.pack_row)
        box.append(group)
        box.append(label(_('Some apps show the language only after the phone is restarted.'),
                         'dim-label', xalign=0.5))
        self._update_pack()
        return scroll

    def _network_page(self):
        scroll, box = page('network-cellular-signal-good-symbolic', _('Mobile network'),
                           _('The first time, the phone can take up to 15 minutes to find the mobile '
                             'network. Until then it shows no signal: that is normal. Keep it '
                             'switched on.'))
        if sim_locked():
            group = Adw.PreferencesGroup(margin_top=8)
            row = Adw.ActionRow(title=_('The SIM card asks for its PIN'),
                                subtitle=_('This phone cannot unlock it yet. Turn the SIM PIN off '
                                           'in another phone, then put the card back.'))
            row.set_title_lines(0)
            row.set_subtitle_lines(0)
            icon = Gtk.Image(icon_name='dialog-warning-symbolic', valign=Gtk.Align.CENTER)
            icon.add_css_class('warning')
            row.add_prefix(icon)
            group.add(row)
            box.append(group)
        return scroll

    def _apps_page(self):
        scroll, box = page('system-software-install-symbolic', _('Get more apps'),
                           _('Pick what you want: it comes from the internet. Settings > Extras '
                             'adds or removes these later, and has more.'))
        self.apps_group = Adw.PreferencesGroup(margin_top=8)
        box.append(self.apps_group)
        self.apps_status = label('', 'dim-label', xalign=0.5)
        box.append(self.apps_status)
        self.apps_button = Gtk.Button(label=_('Install'), halign=Gtk.Align.CENTER, sensitive=False)
        self.apps_button.add_css_class('pill')
        self.apps_button.add_css_class('suggested-action')
        self.apps_button.connect('clicked', self._apps_install)
        box.append(self.apps_button)
        self._apps_fill()
        return scroll

    def _done_page(self):
        scroll, box = page('emblem-ok-symbolic', _('All set'),
                           _('More is in Settings, when you want it:'))
        group = Adw.PreferencesGroup(margin_top=8)
        for icon, title, sub in (
                ('list-add-symbolic', _('Extras'),
                 _('Office, Android apps, Maps, the assistant and more')),
                ('avatar-default-symbolic', _('Face unlock'),
                 _('Unlock by looking at the phone')),
                ('preferences-desktop-wallpaper-symbolic', _('Lock screen'),
                 _('A picture or a moving background')),
                ('find-location-symbolic', _('Find my phone'),
                 _('Make it ring or tell where it is, by SMS'))):
            row = Adw.ActionRow(title=title, subtitle=sub)
            row.set_subtitle_lines(0)
            row.add_prefix(Gtk.Image(icon_name=icon))
            group.add(row)
        box.append(group)
        return scroll

    # --- behaviour ---
    def _apply_size(self, size):
        if self.settings:
            self.settings.set_double('text-scaling-factor', size)
        else:
            # the PC: this window only (96 dpi times the factor, in 1/1024)
            Gtk.Settings.get_default().set_property('gtk-xft-dpi', int(96 * 1024 * size))

    def _size_toggled(self, button, size):
        if button.get_active():
            self._apply_size(size)

    def _update_pack(self):
        """The language row; True while the package is not in yet."""
        if not self.pack_row:
            return False
        state = pack_state(self.lang)
        if state == 'installed':
            self.pack_row.set_subtitle(_('Installed'))
            self.pack_icon.set_from_icon_name('emblem-ok-symbolic')
        elif online():
            self.pack_row.set_subtitle(_('Downloading and installing…'))
            self.pack_icon.set_from_icon_name('folder-download-symbolic')
        else:
            self.pack_row.set_subtitle(_('Comes as soon as the phone is on Wi-Fi'))
            self.pack_icon.set_from_icon_name('network-wireless-offline-symbolic')
        return state != 'installed'

    def _apps_fill(self):
        """The feature rows; True while the page still waits for the network
        or for the list."""
        if self._installing:
            return True
        listed = [] if self.app_checks else features()
        if not self.app_checks and listed:
            for f in listed:
                title = _(TITLES[f['name']]) if f['name'] in TITLES else f['summary']
                row = Adw.ActionRow(title=title)
                row.set_subtitle_lines(0)
                sub = _('%(download)s to download, %(disk)s on the phone') % {
                    'download': size_text(f['download']), 'disk': size_text(f['disk'])}
                if f['extra']:
                    sub += '\n' + _('then %s more when first used') % size_text(f['extra'])
                row.set_subtitle(sub)
                check = Gtk.CheckButton(valign=Gtk.Align.CENTER)
                check.connect('toggled', lambda *_a: self._apps_update_button())
                row.add_prefix(check)
                row.set_activatable_widget(check)
                self.apps_group.add(row)
                self.app_checks[f['package']] = (check, row)
        have = installed_packages() if self.app_checks else set()
        for package, (check, row) in self.app_checks.items():
            if package in have:
                check.set_active(True)
                check.set_sensitive(False)
                row.set_subtitle(_('Already on the phone'))
        is_online = online()
        if not is_online:
            self.apps_status.set_label(_('Connect to Wi-Fi first: the apps come from the internet.'))
        elif not self.app_checks:
            if not self._apps_refreshed:
                self._apps_refreshed = True
                self.apps_status.set_label(_('Getting the list of apps…'))
                if not DRY:
                    refresh_lists(lambda: GLib.idle_add(self._apps_fill))
                return True
            self.apps_status.set_label(_('The list of apps is not here yet. '
                                         'Settings > Extras has them once the phone has updated.'))
        else:
            self.apps_status.set_label('')
        self._apps_update_button()
        return not is_online or not self.app_checks

    def _apps_chosen(self):
        return [p for p, (check, _row) in self.app_checks.items()
                if check.get_active() and check.get_sensitive()]

    def _apps_update_button(self):
        self.apps_button.set_sensitive(bool(self._apps_chosen()) and online() and not self._installing)

    def _apps_install(self, *_a):
        chosen = self._apps_chosen()
        if not chosen:
            return
        self._installing = True
        self.apps_button.set_sensitive(False)
        for p in chosen:
            self.app_checks[p][0].set_sensitive(False)
        self.apps_status.set_label(_('Installing… The phone may ask for your PIN. '
                                     'It goes on if you finish here.'))
        if DRY:
            print('a13-first-run: would install ' + ' '.join(chosen))
            GLib.timeout_add(1500, self._apps_done, chosen, True, None)
            return
        PackageKit(chosen, self._apps_progress,
                   lambda ok, err: self._apps_done(chosen, ok, err))

    def _apps_progress(self, pct):
        self.apps_status.set_label(_('Installing… %d %%') % pct)

    def _apps_done(self, chosen, ok, error):
        self._installing = False
        if ok:
            self.apps_status.set_label(_('Installed. The new apps are in the app grid.'))
            for p in chosen:
                check, row = self.app_checks[p]
                row.set_subtitle(_('Already on the phone'))
        else:
            for p in chosen:
                self.app_checks[p][0].set_sensitive(True)
            self.apps_status.set_label(_('Not installed: %s') % (error or _('PackageKit gave no reason')) +
                                       '\n' + _('Settings > Extras can try again.'))
        self._apps_update_button()
        return GLib.SOURCE_REMOVE

    def _apps_tick(self):
        if self._apps_fill():
            return GLib.SOURCE_CONTINUE
        self._apps_timer = 0
        return GLib.SOURCE_REMOVE

    def _page_changed(self, carousel, index):
        last = index == len(self.pages) - 1
        self.back.set_sensitive(index > 0)
        self.next.set_label(_('Done') if last else _('Next'))
        if self._pack_timer == 0 and self._update_pack():
            self._pack_timer = GLib.timeout_add_seconds(3, self._pack_tick)
        if self._apps_timer == 0 and self._apps_fill():
            self._apps_timer = GLib.timeout_add_seconds(5, self._apps_tick)

    def _pack_tick(self):
        if self._update_pack():
            return GLib.SOURCE_CONTINUE
        self._pack_timer = 0
        return GLib.SOURCE_REMOVE

    def _go(self, step):
        i = round(self.carousel.get_position()) + step
        if i >= len(self.pages):
            self._finish()
        elif i >= 0:
            self.carousel.scroll_to(self.pages[i], True)

    def _finish(self):
        if not DRY:
            try:
                os.makedirs(os.path.dirname(DONE), exist_ok=True)
                with open(DONE, 'w') as f:
                    f.write('done\n')
            except OSError as e:
                print(f'a13-first-run: {e}', file=sys.stderr)
        self.get_application().quit()

    def _close(self, *_a):
        # closed on the last page: as Done; before it: again at the next login
        if round(self.carousel.get_position()) == len(self.pages) - 1:
            self._finish()
        return False


def shoot(win, outdir):
    """Each page into OUTDIR/page-N.png (the PC's check), then quit."""
    os.makedirs(outdir, exist_ok=True)

    def one(i):
        if i == len(win.pages):
            win.get_application().quit()
            return GLib.SOURCE_REMOVE
        win.carousel.scroll_to(win.pages[i], False)

        def snap():
            paintable = Gtk.WidgetPaintable(widget=win)
            snapshot = Gtk.Snapshot()
            paintable.snapshot(snapshot, win.get_width(), win.get_height())
            node = snapshot.to_node()
            if node:
                tex = win.get_native().get_renderer().render_texture(node, None)
                tex.save_to_png(os.path.join(outdir, f'page-{i + 1}.png'))
            GLib.timeout_add(300, one, i + 1)
            return GLib.SOURCE_REMOVE
        GLib.timeout_add(700, snap)
        return GLib.SOURCE_REMOVE
    GLib.timeout_add(900, one, 0)


class App(Adw.Application):
    def __init__(self):
        super().__init__(application_id=APP_ID, flags=Gio.ApplicationFlags.DEFAULT_FLAGS)

    def do_activate(self):
        win = self.get_active_window()
        if win:
            win.present()
            return
        if not DRY and os.path.exists(DONE):
            self.quit()
            return
        css = Gtk.CssProvider()
        css.load_from_data(CSS, len(CSS))
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css,
                                                  Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        set_layouts(language())
        win = FirstRun(self)
        win.present()
        if SHOT:
            shoot(win, SHOT)


if __name__ == '__main__':
    sys.exit(App().run([sys.argv[0]]))
