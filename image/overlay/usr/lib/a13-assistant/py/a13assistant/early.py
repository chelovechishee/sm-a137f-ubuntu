# SPDX-License-Identifier: GPL-2.0-or-later
"""The model server is started before GTK is imported.

On the phone the imports of gi, GTK 4 and libadwaita take 0.5-2.1 s
between the D-Bus activation and App.__init__ (journal 11-27/28), and the
server used to start only in do_activate after that. The launcher calls
start() first thing; App takes the same Server object, so nothing starts
twice. No gi here.

Only the app's own start (`a13-assistant --gapplication-service`, the D-Bus
activation) starts it, and only with load_on = open. A start for some other
D-Bus call (no window) stops the server again in do_shutdown.

No read-ahead of the model file here: a cold load is bound by the eMMC
(legacy high-speed, 48 MHz: 1225 MiB in 29-31 s sequential, the same as
llama-server's own mmap load, phone bench 11-28), so a prefetch gained
nothing."""
import os
import time

T_EXEC = time.monotonic()   # the launcher imports this module first
EARLY = {"server": None, "t0": None}


def start(argv):
    if "--gapplication-service" not in argv or os.environ.get("A13_ASSISTANT_DEMO"):
        return None
    try:
        from . import config, llm
        cfg = config.load()
        if cfg.load_on != "open" or (cfg.mode == "online" and cfg.api_url):
            return None
        t0 = time.monotonic()
        srv = llm.Server(cfg)
        srv.start()
        EARLY.update(server=srv, t0=t0)
        return srv
    except Exception:  # noqa: BLE001  (the app starts the server itself then)
        return None


def take():
    """-> (server or None, its start time); once"""
    srv, t0 = EARLY["server"], EARLY["t0"]
    EARLY.update(server=None, t0=None)
    return srv, t0
