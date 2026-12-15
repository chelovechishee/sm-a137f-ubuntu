# SPDX-License-Identifier: GPL-2.0-or-later
"""The request log, for finding where the model or the executor goes wrong.

One JSON line per request in $XDG_STATE_HOME/a13-assistant/requests.jsonl
(~/.local/state/…): file 0600, directory 0700, the last MAX_LINES lines
kept. Switch: request_log = on|off in /etc/a13-assistant.conf. It is never
sent anywhere; it holds what the person typed or said and the SMS text, so
it stays on the phone. Fields (absent when they do not apply):

  t          local time, ISO 8601, seconds
  source     "typed" | "voice"
  input      the request text (for voice: the transcript as acted on)
  asr        {"engine", "ms", "wait_ms", "audio_s", "spec"} for voice
  raw        the model's raw reply
  parsed     {"kind": answer|tool|error, "tool", "args"} or the answer text
  outcome    answered | card_shown | confirmed | cancelled | dismissed |
             refused | error | not_resolved | superseded | stopped
  reason     a short reason for refused / error / not_resolved
  result     the line the person saw after a confirmed action
  launch     the launch result of an app or URI ("ok dbus sm.puri.Chatty", "error: …")
  state      the facts prefix's saved state before the request
             (facts_state.py): {"action": restored | clean | built | off |
             error, "ms", "n_tokens"}; "clean": slot 0 already held it
  rule       a pipeline.postprocess() rule that changed the model's reply
  timings    {"load_ms", "asr_ms", "prefill_ms", "prefill_n", "gen_ms", "gen_n", "total_ms"}
"""
import json
import os
import threading
import time

MAX_LINES = 1000
_lock = threading.Lock()
_count = None


def path():
    base = os.environ.get("XDG_STATE_HOME") or os.path.join(os.path.expanduser("~"), ".local", "state")
    return os.path.join(base, "a13-assistant", "requests.jsonl")


def _prepare(p):
    d = os.path.dirname(p)
    os.makedirs(d, mode=0o700, exist_ok=True)
    os.chmod(d, 0o700)


def write(entry):
    """append one entry (a dict); rotates to the last MAX_LINES lines"""
    global _count
    p = path()
    line = json.dumps(entry, ensure_ascii=False, separators=(",", ":")) + "\n"
    with _lock:
        _prepare(p)
        fd = os.open(p, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        try:
            os.fchmod(fd, 0o600)
            os.write(fd, line.encode("utf-8"))
        finally:
            os.close(fd)
        if _count is None:
            with open(p, "rb") as f:
                _count = sum(1 for _ in f)
        else:
            _count += 1
        if _count > MAX_LINES + 50:
            with open(p, "rb") as f:
                keep = f.readlines()[-MAX_LINES:]
            tmp = p + ".tmp"
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "wb") as f:
                f.writelines(keep)
            os.replace(tmp, p)
            _count = len(keep)


class Request:
    """One request's record; finish() writes it once (later calls are ignored)."""

    def __init__(self, cfg, source, text, asr=None):
        self.on = str(cfg.get("request_log", "on")).lower() in ("on", "1", "yes", "true")
        self.t0 = time.monotonic()
        self.e = {"t": time.strftime("%Y-%m-%dT%H:%M:%S"), "source": source, "input": text}
        if asr:
            self.e["asr"] = asr
        self.timings = {}
        if asr and "ms" in asr:
            self.timings["asr_ms"] = asr["ms"]
        self.done = False

    def model(self, res, load_ms=None):
        """the pipeline's Result"""
        if getattr(res, "raw", None) is not None:
            self.e["raw"] = res.raw
        if getattr(res, "state", None):
            self.e["state"] = res.state
        if getattr(res, "rule", None):
            self.e["rule"] = res.rule
        if res.kind == "tool":
            self.e["parsed"] = {"kind": "tool", "tool": res.name, "args": res.args}
        elif res.kind == "answer":
            self.e["parsed"] = {"kind": "answer", "text": res.name}
        else:
            self.e["parsed"] = {"kind": res.kind, "detail": str(res.name)[:300]}
        pre = gen = pn = gn = 0
        for t in res.timings or []:
            pre += t.get("prompt_ms", 0) or 0
            pn += t.get("prompt_n", 0) or 0
            gen += t.get("predicted_ms", 0) or 0
            gn += t.get("predicted_n", 0) or 0
        if res.timings:
            self.timings.update(prefill_ms=round(pre), prefill_n=pn, gen_ms=round(gen), gen_n=gn)
        if load_ms is not None:
            self.timings["load_ms"] = round(load_ms)

    def finish(self, outcome, **kw):
        if self.done:
            return
        self.done = True
        if not self.on:
            return
        self.e["outcome"] = outcome
        for k, v in kw.items():
            if v is not None:
                self.e[k] = v
        self.timings["total_ms"] = round((time.monotonic() - self.t0) * 1000)
        self.e["timings"] = self.timings
        try:
            write(self.e)
        except OSError:
            from . import log
            log.exc("request log")
