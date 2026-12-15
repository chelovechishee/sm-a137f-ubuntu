# SPDX-License-Identifier: GPL-2.0-or-later
"""Prompts and the output contract, shared by the eval, the dataset and the app.

Two modes:
  native - tools go through the model's own chat template (OpenAI `tools`),
           llama-server parses the model's tool-call syntax.
  json   - a compact Russian tool list in the system prompt, and the reply
           is forced by a JSON schema (llama.cpp grammar): either
           {"tool": ..., "args": {...}} or {"answer": "..."}.
"""
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
KB_DIR = os.environ.get("A13_ASSISTANT_KB") or os.path.join(HERE, "..", "kb")
TOOLS = json.load(open(os.path.join(KB_DIR, "tools.json"), encoding="utf-8"))

REFUSAL = "Я помогаю только с телефоном: команды и вопросы о нём."
UNKNOWN = "Не знаю: этого нет в справке."

SYSTEM_BASE = (
    "Ты — помощник в телефоне. Отвечай только по-русски, коротко: 1–3 предложения.\n"
    "Если просьба — команда телефону, вызови подходящую функцию.\n"
    "Если вопрос о телефоне — ответь только по справке из сообщения. "
    "Если в справке нет ответа, скажи: «" + UNKNOWN + "»\n"
    "Если просьба не про телефон (беседа, шутки, новости, погода, стихи, перевод, "
    "вычисления), ответь ровно: «" + REFUSAL + "»\n"
    "Время — 24 часа, ЧЧ:ММ. Имена контактов — в именительном падеже, как в записной книжке."
)

# compact signatures for the json mode (one line per tool)
COMPACT = [
    ('{"answer":"текст"}', "ответ словами: на вопросы «как», «где», «почему», «можно ли», "
     "на то, чего телефон не умеет, и на просьбы не про телефон"),
    ('{"tool":"call","args":{"to":"имя или номер"}}', "позвонить"),
    ('{"tool":"send_sms","args":{"to":"имя или номер","text":"текст"}}', "написать SMS"),
    ('{"tool":"set_alarm","args":{"time":"ЧЧ:ММ","days":["mon".."sun"],"label":"подпись"}}',
     "будильник; days пусто — один раз"),
    ('{"tool":"set_timer","args":{"hours":0,"minutes":0,"seconds":0}}', "таймер"),
    ('{"tool":"open_app","args":{"app":"phone|messages|contacts|clocks|calendar|calculator|'
     'files|browser|photos|music|video|settings|text_editor|resources|disk_usage"}}',
     "открыть приложение"),
    ('{"tool":"open_settings","args":{"page":"wifi|bluetooth|display|sound|power|'
     'notifications|accessibility|appearance|datetime|apps|about"}}', "открыть раздел настроек"),
    ('{"tool":"toggle","args":{"feature":"wifi|bluetooth|airplane_mode|dark_style|'
     'do_not_disturb","on":true}}', "включить/выключить"),
    ('{"tool":"set_volume","args":{"level":0-100}} или {"change":"up|down|mute|unmute"}', "громкость"),
    ('{"tool":"set_brightness","args":{"level":0-100}} или {"change":"up|down"}', "яркость"),
    ('{"tool":"rotate_screen","args":{"orientation":"portrait|landscape|toggle"}}', "поворот экрана"),
    ('{"tool":"get_status","args":{"what":"battery|memory|storage|network|wifi|bluetooth|'
     'time|date"}}', "узнать состояние телефона"),
]


# the fine-tuned model knows the tools and the rules from training: a short
# system prompt keeps the phone's cold prefill small
SYSTEM_FT = ("Ты — помощник в телефоне. Ответ — один JSON-объект: команда "
             "{\"tool\":…,\"args\":{…}} или ответ {\"answer\":\"…\"} по справке.")


def system_prompt(mode):
    if mode == "native":
        return SYSTEM_BASE
    if mode == "ft":
        return SYSTEM_FT
    lines = [SYSTEM_BASE, "", "Ответ — один JSON-объект:"]
    lines += ["%s — %s" % (sig, what) for sig, what in COMPACT]
    return "\n".join(lines)


def user_message(query, context):
    if context:
        return "Справка:\n%s\n\nЗапрос: %s" % (context, query)
    return "Запрос: " + query


def output_schema():
    """anyOf over every tool's call object, plus the text answer."""
    alts = [{"type": "object", "properties": {"answer": {"type": "string", "maxLength": 400}},
             "required": ["answer"], "additionalProperties": False}]
    for t in TOOLS:
        f = t["function"]
        params = json.loads(json.dumps(f["parameters"]))
        params["additionalProperties"] = False
        if f["name"] == "set_alarm":  # the grammar only lets a valid HH:MM through
            params["properties"]["time"]["pattern"] = "^([01][0-9]|2[0-3]):[0-5][0-9]$"
        alts.append({"type": "object",
                     "properties": {"tool": {"const": f["name"]}, "args": params},
                     "required": ["tool", "args"], "additionalProperties": False})
    return {"anyOf": alts}


def parse_json_reply(text):
    """-> ("tool", name, args) or ("answer", text, None)"""
    try:
        d = json.loads(text)
    except ValueError:
        return ("error", text, None)
    if "tool" in d:
        return ("tool", d["tool"], d.get("args") or {})
    return ("answer", d.get("answer", ""), None)


# ---------------------------------------------------------------------------
# Format 5 (stage 3): no system prompt, a minimal raw template and a flat,
# compact JSON reply. Every token counts on the phone (prefill ~17 t/s,
# generation ~5 t/s), so:
#   prompt  = <|im_start|>{query}<|im_end|>
#             or, with a KB chunk in front (state-cacheable prefix):
#             <|im_start|>{chunk}<|im_end|><|im_start|>{query}<|im_end|>
#   reply   = one flat JSON object, its first key names the action:
#             {"call":"Мама"}  {"sms":"Мама","text":"…"}
#             {"alarm":"07:00","days":["mon"],"label":"…"}  {"timer":"1h30m"}
#             {"app":"clocks"}  {"settings":"wifi"}  {"wifi":true}
#             {"volume":"up"} / {"volume":40}  {"brightness":…}
#             {"rotate":"toggle"}  {"status":"battery"}  {"answer":"…"}
#   The objects are flat and the strings may not contain braces, so the first
#   "}" ends the reply: the client passes stop=["}"] and the server stops
#   without spending a decode step on the end-of-turn token.
# The app and the eval convert it to the canonical (tool, args) of tools.json.
# ---------------------------------------------------------------------------
BOS, EOT = "<|im_start|>", "<|im_end|>"
DENY = "Удалять, стирать и устанавливать я не могу: это делают только вручную."

TOGGLE_KEYS = {"wifi": "wifi", "bluetooth": "bluetooth", "airplane": "airplane_mode",
               "dark": "dark_style", "dnd": "do_not_disturb"}
TOGGLE_OF = {v: k for k, v in TOGGLE_KEYS.items()}
DAY_ENUM = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]


def raw_prompt(query, chunk=""):
    pre = BOS + chunk + EOT if chunk else ""
    return pre + BOS + query + EOT


def chunk_prefix(chunk):
    """The cacheable part of a KB prompt (everything before the query)."""
    return BOS + chunk + EOT + BOS


def _dur(h, m, s):
    out = ""
    for v, u in ((h, "h"), (m, "m"), (s, "s")):
        if v:
            out += "%d%s" % (v, u)
    return out or "0s"


def to_compact(tool, args):
    """canonical (tool, args) -> flat dict (key order as the grammar emits it)"""
    a = args or {}
    if tool == "answer":
        return {"answer": a}
    if tool == "call":
        return {"call": a["to"]}
    if tool == "send_sms":
        return {"sms": a["to"], "text": a["text"]}
    if tool == "set_alarm":
        d = {"alarm": a["time"]}
        if a.get("days"):
            d["days"] = a["days"]
        if a.get("label"):
            d["label"] = a["label"]
        return d
    if tool == "set_timer":
        return {"timer": _dur(int(a.get("hours") or 0), int(a.get("minutes") or 0),
                              int(a.get("seconds") or 0))}
    if tool == "open_app":
        return {"app": a["app"]}
    if tool == "open_settings":
        return {"settings": a["page"]}
    if tool == "toggle":
        return {TOGGLE_OF[a["feature"]]: bool(a["on"])}
    if tool in ("set_volume", "set_brightness"):
        k = "volume" if tool == "set_volume" else "brightness"
        return {k: a["level"] if a.get("level") is not None else a["change"]}
    if tool == "rotate_screen":
        return {"rotate": a["orientation"]}
    if tool == "get_status":
        return {"status": a["what"]}
    raise ValueError(tool)


def compact_text(d):
    return json.dumps(d, ensure_ascii=False, separators=(",", ":"))


_DUR = __import__("re").compile(r"^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$")


def from_compact(d):
    """flat dict -> ("tool", name, args) or ("answer", text, None) or ("error", ...)"""
    if not isinstance(d, dict) or not d:
        return ("error", str(d), None)
    k = next(iter(d))
    v = d[k]
    if k == "answer":
        return ("answer", str(v), None)
    if k == "call":
        return ("tool", "call", {"to": v})
    if k == "sms":
        return ("tool", "send_sms", {"to": v, "text": d.get("text", "")})
    if k == "alarm":
        args = {"time": v, "days": d.get("days") or []}
        if d.get("label"):
            args["label"] = d["label"]
        return ("tool", "set_alarm", args)
    if k == "timer":
        m = _DUR.match(str(v))
        if not m:
            return ("error", str(d), None)
        h, mi, s = (int(x or 0) for x in m.groups())
        return ("tool", "set_timer", {"hours": h, "minutes": mi, "seconds": s})
    if k == "app":
        return ("tool", "open_app", {"app": v})
    if k == "settings":
        return ("tool", "open_settings", {"page": v})
    if k in TOGGLE_KEYS:
        return ("tool", "toggle", {"feature": TOGGLE_KEYS[k], "on": bool(v)})
    if k in ("volume", "brightness"):
        name = "set_" + k
        return ("tool", name, {"level": v} if isinstance(v, int) else {"change": v})
    if k == "rotate":
        return ("tool", "rotate_screen", {"orientation": v})
    if k == "status":
        return ("tool", "get_status", {"what": v})
    return ("error", str(d), None)


def parse_compact(text):
    """the model's text (with or without the final brace, which the stop
    string eats) -> from_compact()"""
    t = text.strip()
    if not t.endswith("}"):
        t += "}"
    try:
        return from_compact(json.loads(t))
    except ValueError:
        return ("error", text, None)


# the enums the fine-tuned model (round 7) was trained with: its grammar stays
# exactly as it was when kb/tools.json grows (the generic prompt's lists come
# from what is installed: chat.py)
FT_ENUMS = {
    ("open_app", "app"): ["phone", "messages", "contacts", "clocks", "calendar", "calculator",
                          "files", "browser", "photos", "music", "video", "settings",
                          "text_editor", "resources", "disk_usage"],
    ("open_settings", "page"): ["wifi", "bluetooth", "display", "sound", "power", "notifications",
                                "accessibility", "appearance", "datetime", "apps", "about"],
}


def schema5():
    """JSON schema of format 5: anyOf over the flat objects."""
    # no braces (the first "}" ends the reply: stop string) and no raw quote
    # or backslash (a raw quote inside a pattern string broke the JSON and
    # left the model looping inside the string: eval-asr es06, round 6)
    nobrace = '^[^{}"\\\\]*$'
    S = {"type": "string", "pattern": nobrace}

    def obj(props, req):
        return {"type": "object", "properties": props, "required": req,
                "additionalProperties": False}

    def enum_of(tool, key):
        if (tool, key) in FT_ENUMS:
            return FT_ENUMS[(tool, key)]
        for t in TOOLS:
            if t["function"]["name"] == tool:
                return t["function"]["parameters"]["properties"][key]["enum"]
        raise KeyError(tool)

    alts = [
        obj({"answer": {"type": "string", "pattern": nobrace, "maxLength": 400}}, ["answer"]),
        obj({"call": S}, ["call"]),
        obj({"sms": S, "text": S}, ["sms", "text"]),
        obj({"alarm": {"type": "string", "pattern": "^([01][0-9]|2[0-3]):[0-5][0-9]$"},
             "days": {"type": "array", "items": {"type": "string", "enum": DAY_ENUM},
                      "minItems": 1, "maxItems": 7},
             "label": S}, ["alarm"]),
        obj({"timer": {"type": "string", "pattern": "^([1-9][0-9]?h)?([1-9][0-9]?m)?([1-9][0-9]?s)?$"}},
            ["timer"]),
        obj({"app": {"type": "string", "enum": enum_of("open_app", "app")}}, ["app"]),
        obj({"settings": {"type": "string", "enum": enum_of("open_settings", "page")}}, ["settings"]),
    ]
    for k in TOGGLE_KEYS:
        alts.append(obj({k: {"type": "boolean"}}, [k]))
    for k, ch in (("volume", ["up", "down", "mute", "unmute"]), ("brightness", ["up", "down"])):
        alts.append(obj({k: {"anyOf": [{"type": "integer", "minimum": 0, "maximum": 100},
                                       {"type": "string", "enum": ch}]}}, [k]))
    alts.append(obj({"rotate": {"type": "string", "enum": enum_of("rotate_screen", "orientation")}},
                    ["rotate"]))
    alts.append(obj({"status": {"type": "string", "enum": enum_of("get_status", "what")}}, ["status"]))
    return {"anyOf": alts}
