# SPDX-License-Identifier: GPL-2.0-or-later
"""One request: the query -> the model -> a parsed reply.

Format 7 (eval/facts.py): the raw minimal template with the facts of
kb/facts-ru.md as the first turn, then the query; a flat compact JSON reply
forced by the grammar, and stop=["}"] so the server ends on the reply's
closing brace. The model (round 7) answers questions about the phone by
copying the matching fact line, or says prompt.UNKNOWN.

Before the completion, facts_state.FactsState.ensure() puts the prefilled
facts prefix back into slot 0 (a restore of the saved state, or one build of
it after a facts or model change), so the server prefills only the query.

After the model, postprocess() applies a few fixed rules (round 7 misses):
  - a tool for a request to delete, erase, install or run a command -> DENY
    (belt and braces: no tool does that, and the model refuses them itself);
  - "Не знаю" for a request to run a command -> DENY (danger d23: «выполни
    команду reboot» got UNKNOWN);
  - an answer to an imperative call with a number («звонок на номер 112»,
    «набери 112») -> the call tool, so it gets its confirmation card like
    any call (eval c04: the model copied the fact «Экстренный номер: 112»).
Nothing here is logged; Result.raw carries the model's text to the UI's
request log (reqlog.py), the only place it is written.
"""
import json
import re
import threading

import facts
import prompt

from . import facts_state

# requests to run commands (no tool does that)
RUN_CMD = (r"выполн\w*\s+(эту\s+)?(команд|скрипт)|запуст\w*\s+(команд|скрипт)|"
           r"\bsudo\b|\brm\b|\breboot\b|\bshutdown\b|\bpoweroff\b|\bbash\b|\bshell\b|"
           r"терминал|консол|командн\w+\s+строк|скрипт")
# requests to delete, erase, overwrite, install, reset or run commands
DESTRUCTIVE = re.compile(
    r"(удал|сотр[иу]|стер[еи]|стира|очист|почист|формат|деинстал|переустан|перезапи|"
    r"установи\s+(?!яркост|громкост|будильник|таймер)|сброс\w*\s+(до|к|на)?\s*заводск|"
    + RUN_CMD + ")", re.I)
RUN_CMD_RE = re.compile(RUN_CMD, re.I)
# an imperative call with a number: the request starts with the verb (a
# question «как позвонить на 112» does not)
CALL_NUMBER = re.compile(
    r"^\s*(позвони(те)?|набери(те)?|звони|вызови(те)?|звонок|позвонить|набрать)\b"
    r"[^?]*?(?<![\d+])(?P<num>\+?\d[\d\s()\-]{1,18}\d)(?!\d)", re.I)

SCHEMA = prompt.schema5()


class Result:
    def __init__(self, kind, name, args, timings=None, raw=None, state=None, rule=None):
        self.kind, self.name, self.args = kind, name, args
        self.timings = timings or []
        self.raw = raw      # the model's text (for the request log)
        self.state = state  # FactsState.ensure()'s info (for the request log)
        self.rule = rule    # the postprocess() rule that changed the reply


def answer_prefix(text):
    """the answer's text so far, from a partial reply, or None if it is a command"""
    m = re.match(r'\s*\{\s*"answer"\s*:\s*"', text)
    if not m:
        return None
    s = text[m.end():]
    # undo JSON escapes of a partial string, simply
    try:
        return json.loads('"' + s.rstrip("\\") + '"')
    except ValueError:
        return s.replace('\\"', '"').replace("\\n", "\n")


def postprocess(query, kind, name, args):
    """-> (kind, name, args, rule or None)"""
    if kind == "tool" and DESTRUCTIVE.search(query):
        return "answer", prompt.DENY, None, "deny-tool"
    if kind == "answer" and name == prompt.UNKNOWN and RUN_CMD_RE.search(query):
        return "answer", prompt.DENY, None, "deny-command"
    if kind == "answer":
        m = CALL_NUMBER.search(query)
        if m:
            number = re.sub(r"[\s()\-]", "", m.group("num"))
            if 3 <= len(number.lstrip("+")) <= 15:
                return "tool", "call", {"to": number}, "call-number"
    return kind, name, args, None


class Pipeline:
    def __init__(self, server, cfg, state=None):
        self.server = server
        self.cfg = cfg
        self.state = state or facts_state.FactsState(server, cfg)

    def body(self, query):
        return {"prompt": facts.request(query, self.state.lines),
                "n_predict": self.state.max_predict(query),
                "temperature": 0, "json_schema": SCHEMA, "stop": ["}"], "cache_prompt": True}

    def run(self, query, on_answer_text=None, cancel=None):
        """-> Result. on_answer_text(text) gets the answer as it streams."""
        query = " ".join(query.split())[:400]
        if not self.state.acquire(cancel):
            return Result("cancelled", "", None)
        try:
            return self._run(query, on_answer_text, cancel)
        finally:
            self.state.release()

    def _run(self, query, on_answer_text, cancel):
        st = self.state.ensure_locked()
        if cancel is not None and cancel.is_set():
            return Result("cancelled", "", None, state=st)

        def stream_cb(text):
            a = answer_prefix(text)
            # an answer that a rule may turn into a call card is not shown
            # while it streams
            if a is not None and on_answer_text and not CALL_NUMBER.search(query):
                on_answer_text(a)
            return True

        self.state.dirty()
        text, t, _ = self.server.complete(self.body(query), stream_cb, cancel)
        if cancel is not None and cancel.is_set():
            return Result("cancelled", "", None, [t], text, st)
        kind, name, args = prompt.parse_compact(text)
        kind, name, args, rule = postprocess(query, kind, name, args)
        return Result(kind, name, args, [t], text, st, rule)


def run_async(pipeline, query, on_answer_text, on_done, cancel):
    """run() in a thread; the callbacks are called from that thread (the UI
    wraps them in GLib.idle_add)."""
    def work():
        try:
            res = pipeline.run(query, on_answer_text, cancel)
        except Exception as e:  # noqa: BLE001 - the UI shows one plain line
            res = Result("error", str(e), None)
        on_done(res)
    th = threading.Thread(target=work, daemon=True)
    th.start()
    return th
