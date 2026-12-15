# SPDX-License-Identifier: GPL-2.0-or-later
"""The facts prompt (format 7) and its saved, prefilled state.

Every request is facts.request(query, lines): the facts block of
kb/facts-<lang>.md (or the person's copy,
facts.current_path()) as the first turn, then the query. The prefix (everything
before the query, ~620 tokens) is prefilled once per facts version and model,
and llama-server writes that slot state to a file (statecache.py, ~26 MiB):

  ~/.cache/a13-assistant/state/facts-<key>.bin  (+ .json, directory 0700)

key = the prompt format, the model and server files (size, mtime, first and
last MiB), the context size and the prefix text, so an edit of facts-ru.md
or a new model gives a new key, and the next load builds a new file (~40 s on
the phone) and deletes the old one. Otherwise a load restores the file
(~0.1 s), and so does every request: the server runs with
--ctx-checkpoints 0, so after one request the slot holds prefix + query +
reply and cannot roll back to the prefix by itself (a hybrid model's
recurrent layers). A restore right after a build or a restore is skipped
("clean").

If anything here fails (no facts file, a server without slot actions, a full
disk), requests send the whole prompt: right answers, ~40 s each on the
phone; the request log says "state": {"action": "off" | "error"}.
"""
import os
import threading
import time

import facts
import statecache

from . import config, log
from .i18n import _

# the window's status line while the state is built (after an update)
BUILD_STATUS = _("Preparing the reference about the phone. This is needed once after an "
                  "update and takes about a minute. You can ask already: I will answer "
                  "when it is done.")


def state_dir():
    base = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(base, "a13-assistant", "state")


def prepare_dir():
    d = state_dir()
    os.makedirs(d, mode=0o700, exist_ok=True)
    os.chmod(d, 0o700)
    return d


class FactsState:
    def __init__(self, server, cfg):
        self.server, self.cfg = server, cfg
        self._lock = threading.Lock()
        self.lines = []          # the fact lines of the current file
        self.prefix = None       # facts.prefix(lines), None without facts
        self.n_prefix = None     # its tokens (asked from the server)
        self.building = False    # a build runs now (the UI shows a status)
        self.on_build = None     # callback(started: bool, n_tokens) from the worker thread
        self._file_sig = None
        self._key = None
        self._key_gen = None     # the server start the key and n_prefix belong to
        self._clean_gen = None   # the server start whose slot 0 holds exactly the prefix
        self._sc = None
        self._broken_gen = None  # a failure on this server start: send whole prompts
        self._read_facts()

    # -- the facts file -------------------------------------------------------
    def _read_facts(self):
        """reread facts-ru.md when it changed (a stat per request)"""
        path = facts.current_path(config.lang())
        try:
            st = os.stat(path)
            sig = (st.st_size, st.st_mtime_ns)
        except OSError:
            sig = None
        sig = sig and (path,) + sig
        if sig == self._file_sig:
            return
        self._file_sig = sig
        try:
            lines = facts.load(path) if sig else []
        except (OSError, UnicodeDecodeError) as e:
            log.info("facts unreadable", err=repr(e)[:120])
            lines = []
        probs = facts.problems(lines)
        if probs:
            log.info("facts problems", n=len(probs), first=probs[0][:120])
        self.lines = lines
        self.prefix = facts.prefix(lines) if lines else None
        self._key = None
        self._clean_gen = None
        log.info("facts loaded", lines=len(lines))

    def _post(self, path, body):
        # a build prefills ~620 tokens: ~40 s on the phone
        return self.server.post(path, body, timeout=300)

    # -- the state ------------------------------------------------------------
    # -- slot 0 has one user at a time: the loader's ensure() or a request's
    # ensure_locked() + completion (Pipeline.run), never both
    def acquire(self, cancel=None):
        """take slot 0; waits for a build or a request in another thread
        (cancellable) -> False if cancelled"""
        while not self._lock.acquire(timeout=0.2):
            if cancel is not None and cancel.is_set():
                return False
        return True

    def release(self):
        self._lock.release()

    def ensure(self, cancel=None):
        """make slot 0 hold exactly the prefilled prefix -> info dict for the
        request log: {"action": clean|restored|built|off|error, "ms", ...}"""
        if not self.acquire(cancel):
            return {"action": "cancelled"}
        try:
            return self.ensure_locked()
        finally:
            self.release()

    def ensure_locked(self):
        self._read_facts()
        gen = self.server.generation
        if self.prefix is None:
            return {"action": "off"}
        if self._broken_gen == gen:
            return {"action": "error"}
        if self._clean_gen == gen:
            return {"action": "clean"}
        t0 = time.monotonic()
        try:
            if self._key is None or self._key_gen != gen:
                self.n_prefix = len(self._post("/tokenize", {"content": self.prefix})["tokens"])
                self._key = statecache.cache_key(self.cfg.model, self.cfg.server, self.prefix,
                                                 "c%d" % int(self.cfg.ctx))
                self._key_gen = gen
                self._sc = statecache.StateCache(self._post, prepare_dir(), self._key)
            will_build = not self._sc.valid(self.n_prefix)
            if will_build:
                self.building = True
                log.info("facts state build", n=self.n_prefix)
                if self.on_build:
                    self.on_build(True, self.n_prefix)
            try:
                info = self._sc.ensure(self.prefix, self.n_prefix)
            finally:
                if will_build:
                    self.building = False
                    if self.on_build:
                        self.on_build(False, self.n_prefix)
        except Exception as e:  # noqa: BLE001 - fall back to whole prompts
            log.exc("facts state")
            self._broken_gen = gen
            return {"action": "error", "detail": repr(e)[:200]}
        self._clean_gen = gen
        out = {"action": info.get("action"), "ms": round((time.monotonic() - t0) * 1000),
               "n_tokens": info.get("n_tokens")}
        if info.get("action") == "built":
            out["prefill_ms"] = round(info.get("prefill_ms") or 0)
            log.info("facts state built", ms=out["ms"], n=out["n_tokens"])
        return out

    def dirty(self):
        """a completion is about to change slot 0"""
        self._clean_gen = None

    def cached(self, info):
        """the request may send prefix + query and prefill only the query"""
        return info.get("action") in ("clean", "restored", "built")

    def max_predict(self, query):
        """the reply's token budget inside -c (facts + query + reply); the
        query estimate is generous (~2 chars per token for Russian)"""
        room = int(self.cfg.ctx) - (self.n_prefix or 0) - (len(query) // 2 + 4)
        return max(16, min(int(self.cfg.max_tokens), room))
