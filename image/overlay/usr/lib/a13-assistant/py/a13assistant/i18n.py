# SPDX-License-Identifier: GPL-2.0-or-later
"""The window's and the cards' words: English in the code, the other
languages in /usr/share/locale/LANG/LC_MESSAGES/a13-phone.mo (the phone's
own domain: image/locale/LANG/a13-phone.po, compiled by the image build).
A13_LOCALEDIR points elsewhere (tests). The language is the session's:
LANGUAGE, LC_ALL, LC_MESSAGES, LANG.

What the model writes is not here: it answers in the language of its
facts and prompt (kb/facts-<lang>.md by the session's language,
kb/instructions-<lang>.txt, prompt.py), and the speech recognition
is set to Russian (asr.py, -l ru).

  from .i18n import _, C_
  _('Cancel'); C_('button', 'Open'); _('Calling: %s') % name
"""
import gettext
import os

DOMAIN = "a13-phone"
LOCALEDIR = os.environ.get("A13_LOCALEDIR") or "/usr/share/locale"
_translation = gettext.translation(DOMAIN, LOCALEDIR, fallback=True)


def _(msg):
    return _translation.gettext(msg)


def C_(context, msg):
    return _translation.pgettext(context, msg)
