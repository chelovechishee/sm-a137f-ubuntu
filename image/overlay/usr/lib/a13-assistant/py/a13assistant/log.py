# SPDX-License-Identifier: GPL-2.0-or-later
"""Journal lines (stderr: the app's systemd unit sends them to the journal).

Only states, reasons, counts and timings go here, never what the person
typed or said: that goes to the local request log (reqlog.py) alone.
    journalctl --user -u a13-assistant.service
"""
import sys
import threading
import traceback


def info(event, **kw):
    parts = ["a13-assistant:", event]
    parts += ["%s=%s" % (k, v) for k, v in kw.items()]
    try:
        print(" ".join(parts), file=sys.stderr, flush=True)
    except (OSError, ValueError):
        pass


def exc(where):
    """the current exception with its traceback"""
    try:
        print("a13-assistant: exception in %s\n%s" % (where, traceback.format_exc().rstrip()),
              file=sys.stderr, flush=True)
    except (OSError, ValueError):
        pass


def install_hooks():
    """unexpected exceptions anywhere (main loop callbacks, threads) reach the journal"""
    def hook(t, v, tb):
        print("a13-assistant: uncaught exception\n" + "".join(traceback.format_exception(t, v, tb)).rstrip(),
              file=sys.stderr, flush=True)
    sys.excepthook = hook

    def thook(args):
        if args.exc_type is SystemExit:
            return
        print("a13-assistant: uncaught exception in thread %s\n%s" % (
            getattr(args.thread, "name", "?"),
            "".join(traceback.format_exception(args.exc_type, args.exc_value, args.exc_traceback)).rstrip()),
            file=sys.stderr, flush=True)
    threading.excepthook = thook
