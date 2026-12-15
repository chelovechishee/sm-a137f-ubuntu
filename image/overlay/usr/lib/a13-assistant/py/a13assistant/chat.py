# SPDX-License-Identifier: GPL-2.0-or-later
"""The generic chat format: a general model (a GGUF the person added, run by
llama-server on the phone) or an online OpenAI-compatible service.

The fine-tuned model of the owner's phone keeps format 7 (pipeline.py with
facts_state.py); everything else comes here:

  system  kb/instructions-<lang>.txt (not editable: the reply's JSON format
          and the tools, with the installed apps and Settings pages put in)
          + the facts of facts.current_path(lang) (editable in Settings)
  user    the request

The system message is byte-identical on every request (no time, no counter
in or before it), so a provider's automatic prefix caching can hit, and
llama-server's own slot keeps it between requests (cache_prompt).
The reply is one JSON object ({"answer": ...} or {"tool": ..., "args": ...},
prompt.parse_json_reply); a reply that is not JSON is taken as the answer.
"""
import json
import os
import re

import facts
import prompt

from . import config, llm, pipeline

TOOL_NAMES = {t["function"]["name"] for t in prompt.TOOLS}


def instructions(lang, apps=None, pages=None):
    """the instructions text for this language with the lists put in"""
    path = os.path.join(facts.KB_DIR, "instructions-%s.txt" % lang)
    if not os.path.exists(path):
        path = os.path.join(facts.KB_DIR, "instructions-en.txt")
    with open(path, encoding="utf-8") as f:
        lines = [ln.rstrip() for ln in f if not ln.startswith("#")]
    if apps is None or pages is None:
        from . import system
        apps = system.apps_available() if apps is None else apps
        pages = system.pages_available() if pages is None else pages
    text = "\n".join(lines).strip()
    return text.replace("@APPS@", "|".join(apps)).replace("@PAGES@", "|".join(pages))


def system_text(lang=None):
    lang = lang or config.lang()
    lines = facts.load(facts.current_path(lang))
    return instructions(lang) + "\n" + facts.block(lines)


def messages(query, system):
    return [{"role": "system", "content": system}, {"role": "user", "content": query}]


_OBJ = re.compile(r"\{.*\}", re.S)


def parse(text):
    """the model's reply -> (kind, name, args)"""
    t = (text or "").strip()
    if t.startswith("```"):
        t = t.strip("`")
        t = t[t.find("{"):] if "{" in t else t
    m = _OBJ.search(t)
    if m:
        kind, name, args = prompt.parse_json_reply(m.group(0))
        if kind == "tool" and name not in TOOL_NAMES:
            return ("error", t[:200], None)
        if kind != "error":
            return kind, name, args
    return ("answer", t[:600], None) if t else ("error", "empty", None)


def schema():
    """llama-server's grammar for a local general model: the same objects"""
    return prompt.output_schema()


class LocalChat:
    """a general GGUF on the phone: /v1/chat/completions over the unix socket"""

    def __init__(self, server, cfg):
        self.server, self.cfg = server, cfg
        self._system = None
        self._sig = None

    def system(self):
        lang = config.lang()
        p = facts.current_path(lang)
        try:
            st = os.stat(p)
            sig = (p, st.st_size, st.st_mtime_ns)
        except OSError:
            sig = None
        if sig != self._sig or self._system is None:
            self._system = system_text(lang)
            self._sig = sig
        return self._system

    def run(self, query, on_answer_text=None, cancel=None):
        query = " ".join(query.split())[:400]
        if cancel is not None and cancel.is_set():
            return pipeline.Result("cancelled", "", None)
        body = {"messages": messages(query, self.system()), "temperature": 0,
                "max_tokens": int(self.cfg.max_tokens), "cache_prompt": True,
                "response_format": {"type": "json_object", "schema": schema()}}
        conn = llm.UnixHTTPConnection(self.server.sock, timeout=180)
        try:
            conn.request("POST", "/v1/chat/completions", json.dumps(body),
                         {"Content-Type": "application/json"})
            r = conn.getresponse()
            data = r.read()
        finally:
            conn.close()
        if r.status != 200:
            return pipeline.Result("error", "server: status %d %r" % (r.status, data[:200]), None)
        d = json.loads(data or b"{}")
        try:
            text = d["choices"][0]["message"]["content"] or ""
        except (KeyError, IndexError, TypeError):
            return pipeline.Result("error", "server: format", None)
        t = d.get("timings") or {}
        kind, name, args = parse(text)
        kind, name, args, rule = pipeline.postprocess(query, kind, name, args)
        res = pipeline.Result(kind, name, args, [t], text, {"action": "generic"}, rule)
        if kind == "answer" and on_answer_text:
            on_answer_text(name)
        return res


class OnlineChat:
    """the online service (api.py); raises api.ApiError for the caller's
    fallback decision"""

    def __init__(self, cfg):
        self.cfg = cfg

    def run(self, query, key, on_answer_text=None, cancel=None):
        from . import api
        query = " ".join(query.split())[:400]
        c = self.cfg
        text, usage = api.chat(c.api_url, key, c.api_model, messages(query, system_text()),
                               max_tokens=max(200, int(c.max_tokens)),
                               connect_s=float(c.api_connect_s), total_s=float(c.api_total_s),
                               kind=c.api_kind)
        if cancel is not None and cancel.is_set():
            return pipeline.Result("cancelled", "", None)
        kind, name, args = parse(text)
        kind, name, args, rule = pipeline.postprocess(query, kind, name, args)
        res = pipeline.Result(kind, name, args, [], text, {"action": "online", "usage": usage}, rule)
        res.via = "online"
        if kind == "answer" and on_answer_text:
            on_answer_text(name)
        return res
