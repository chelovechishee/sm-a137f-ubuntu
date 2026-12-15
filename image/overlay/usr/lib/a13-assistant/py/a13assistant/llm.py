# SPDX-License-Identifier: GPL-2.0-or-later
"""llama-server: start, stop, health and a streaming /completion client over
a unix socket.

The server runs as a transient user service (systemd-run --user), so its
memory is capped and it is the first thing the OOM killer takes:
  MemoryMax (config), MemorySwapMax=0 (the model never goes to zram),
  OOMScoreAdjust=800.
With keep_server_after_close_s = 0 the service is bound to the app's own
scope (BindsTo=), so it also stops if the app dies. Otherwise a transient
timer stops it that long after the window closed, and a reopen in time cancels
the timer and reuses the loaded model.
Without systemd-run (a development run on the PC) the server is a plain child
process.
"""
import http.client
import json
import os
import shutil
import signal
import socket
import subprocess
import threading
import time

from . import config, facts_state

UNIT = "a13-assistant-llm"
STOP_UNIT = "a13-assistant-llm-stop"


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, path, timeout=300):
        super().__init__("localhost", timeout=timeout)
        self._path = path

    def connect(self):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(self.timeout)
        s.connect(self._path)
        self.sock = s


def _own_unit():
    """the systemd unit (scope) this process runs in, or None"""
    try:
        for line in open("/proc/self/cgroup"):
            path = line.strip().split(":", 2)[-1]
            last = path.rsplit("/", 1)[-1]
            if last.endswith(".scope") or last.endswith(".service"):
                return last
    except OSError:
        pass
    return None


def _systemctl(*args, timeout=5):
    try:
        return subprocess.run(["systemctl", "--user", *args], stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=timeout).returncode
    except (OSError, subprocess.TimeoutExpired):
        return -1


class Server:
    def __init__(self, cfg):
        self.cfg = cfg
        self.sock = os.path.join(config.runtime_dir(), "llm.sock")
        self.proc = None          # only without systemd
        self.use_systemd = bool(shutil.which("systemd-run")) and os.environ.get("A13_ASSISTANT_NO_SYSTEMD") != "1"
        self.started_at = None
        # +1 at every start and stop: a new server process has an empty slot
        # (facts_state.py restores the prefix state into it)
        self.generation = 0
        self._lock = threading.Lock()

    # -- lifecycle ----------------------------------------------------------
    def argv(self):
        c = self.cfg
        return [c.server, "-m", c.model, "--host", self.sock, "-c", str(c.ctx), "-np", "1",
                "-t", str(c.threads), "-tb", str(c.threads_batch), "--no-webui",
                # the facts prefix's saved state (facts_state.py): slot 0 is
                # restored from this directory before every request
                "--slot-save-path", facts_state.prepare_dir() + "/",
                # no host-memory prompt cache (default 8 GiB) and no
                # recurrent-state checkpoints (~19 MiB each on a hybrid 2B model):
                # the restore puts the prefix back, a checkpoint would only
                # make a cold full prompt roll back to its first batch.
                # No --sleep-idle-seconds: it drops the slot; the app's own
                # idle_unload_s stops the server instead.
                # --no-repack (config repack = off): the CPU repack copied the
                # weights into 1.38 GB of anonymous memory at every start
                # (warm load 9-10 s, 30-37 s when the page cache was cold or
                # the 1700M MemoryMax pushed the mapped file out); without it
                # the weights stay the mapped file (anon 140 MB, warm load
                # 2.7-2.9 s). Prefill 18.8 -> 12.3 t/s, generation 5.2 -> 5.0
                # (phone bench 11-28): +0.1-0.5 s per request (4-18 tokens).
                "--cache-ram", "0", "--ctx-checkpoints", "0", "--log-disable"] + \
            ([] if c.repack else ["--no-repack"])

    def healthy(self, timeout=1.0):
        try:
            conn = UnixHTTPConnection(self.sock, timeout=timeout)
            conn.request("GET", "/health")
            r = conn.getresponse()
            r.read()
            conn.close()
            return r.status == 200
        except (OSError, http.client.HTTPException):
            return False

    def running(self):
        if self.proc is not None:
            return self.proc.poll() is None
        if self.use_systemd:
            return _systemctl("is-active", "--quiet", UNIT + ".service") == 0
        return False

    def start(self):
        """Start (or adopt) the server; returns at once. ready() tells when it serves."""
        with self._lock:
            if self.use_systemd:
                _systemctl("stop", STOP_UNIT + ".timer")  # a reopen within the keep time
                if self.running():
                    return
            elif self.proc is not None and self.proc.poll() is None:
                return
            try:
                os.unlink(self.sock)
            except OSError:
                pass
            self.generation += 1
            self.started_at = time.monotonic()
            if self.use_systemd:
                props = ["-p", "MemoryMax=" + self.cfg.memory_max, "-p", "MemorySwapMax=0",
                         "-p", "OOMScoreAdjust=800", "-p", "Nice=5"]
                own = _own_unit()
                if own and int(self.cfg.keep_server_after_close_s) <= 0:
                    props += ["-p", "BindsTo=" + own, "-p", "After=" + own]
                _systemctl("reset-failed", UNIT + ".service")
                subprocess.Popen(["systemd-run", "--user", "--quiet", "--collect",
                                  "--unit=" + UNIT, "--service-type=exec",
                                  "-p", "StandardOutput=null", "-p", "StandardError=null",
                                  *props, *self.argv()],
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            else:
                self.proc = subprocess.Popen(self.argv(), stdout=subprocess.DEVNULL,
                                             stderr=subprocess.DEVNULL, start_new_session=True)

    def ready(self):
        return os.path.exists(self.sock) and self.healthy()

    def wait_ready(self, timeout=60, cancel=None):
        t0 = time.monotonic()
        while time.monotonic() - t0 < timeout:
            if cancel is not None and cancel.is_set():
                return False
            if self.ready():
                return True
            if self.proc is not None and self.proc.poll() is not None:
                return False
            time.sleep(0.15)
        return False

    def stop(self):
        with self._lock:
            self.started_at = None
            self.generation += 1
            if self.proc is not None:
                if self.proc.poll() is None:
                    self.proc.send_signal(signal.SIGTERM)
                    try:
                        self.proc.wait(2)
                    except subprocess.TimeoutExpired:
                        self.proc.kill()
                self.proc = None
            elif self.use_systemd:
                _systemctl("stop", UNIT + ".service", timeout=4)

    def release_on_close(self):
        """The window closes: stop now, or after keep_server_after_close_s."""
        keep = int(self.cfg.keep_server_after_close_s)
        if keep <= 0 or not self.use_systemd:
            self.stop()
            return
        subprocess.Popen(["systemd-run", "--user", "--quiet", "--collect",
                          "--unit=" + STOP_UNIT, "--on-active=%ds" % keep,
                          "systemctl", "--user", "stop", UNIT + ".service"],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    # -- requests -----------------------------------------------------------
    def complete(self, body, on_text=None, cancel=None):
        """POST /completion with streaming. on_text(text_so_far) per chunk; returning
        False from it (or setting `cancel`) aborts: closing the connection makes the
        server stop generating. Returns (text, timings dict, aborted)."""
        body = dict(body, stream=True)
        conn = UnixHTTPConnection(self.sock, timeout=120)
        conn.request("POST", "/completion", json.dumps(body), {"Content-Type": "application/json"})
        r = conn.getresponse()
        if r.status != 200:
            msg = r.read()[:200]
            conn.close()
            raise RuntimeError("server status %d %r" % (r.status, msg))
        text, timings, aborted = "", {}, False
        try:
            while True:
                line = r.readline()
                if not line:
                    break
                line = line.strip()
                if not line.startswith(b"data:"):
                    continue
                d = json.loads(line[5:])
                text += d.get("content", "")
                if d.get("timings"):
                    timings = d["timings"]
                if d.get("stop"):
                    break
                if (cancel is not None and cancel.is_set()) or (on_text and on_text(text) is False):
                    aborted = True
                    break
        finally:
            conn.close()
        return text, timings, aborted

    def post(self, path, body, timeout=30):
        conn = UnixHTTPConnection(self.sock, timeout=timeout)
        conn.request("POST", path, json.dumps(body), {"Content-Type": "application/json"})
        r = conn.getresponse()
        data = r.read()
        conn.close()
        return json.loads(data or b"{}")
