// SPDX-License-Identifier: GPL-2.0-or-later
// The extension's words: gettext, domain a13-phone (metadata.json's
// gettext-domain), English msgids; the Russian is image/locale/ru/a13-phone.po
// (build-rootfs.sh compiles it into /usr/share/locale/ru/LC_MESSAGES/; the
// Russian language package carries it in the release).
//
// GLib's d*gettext straight away, not GNOME's extension gettext(): that one
// finds the extension from the caller's stack and needs the Extension object
// to exist, while our tables of text are made when a module is imported.
// A system extension's .mo lives in the shell's own locale directory, which
// is gettext's default, so nothing has to be bound.
//
//   import {_, ngettext, pgettext, fmt} from './i18n.js';
//   fmt(_('Call SOS number %d?'), i + 1)

import GLib from 'gi://GLib';

export const DOMAIN = 'a13-phone';

export const _ = text => GLib.dgettext(DOMAIN, text);
export const ngettext = (one, many, n) => GLib.dngettext(DOMAIN, one, many, n);
export const pgettext = (context, text) => GLib.dpgettext2(DOMAIN, context, text);

// printf-like for translated text: %s and %d take the arguments in turn,
// %% is a percent sign (xgettext marks these strings javascript-format, so
// msgfmt -c checks that the Russian keeps the same places)
export function fmt(text, ...args) {
    let i = 0;
    return text.replace(/%[sd%]/g, m => (m === '%%' ? '%' : String(args[i++])));
}

// the UI's language is Russian (for the few things gettext does not carry,
// such as how other apps' Russian texts are recognised)
export const RUSSIAN = GLib.get_language_names()[0].startsWith('ru');
