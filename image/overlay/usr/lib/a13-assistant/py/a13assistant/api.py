# SPDX-License-Identifier: GPL-2.0-or-later
"""An OpenAI-compatible online service (Settings -> Assistant -> Online).

  api_url    https://host/v1 (http only for localhost or a LAN address)
  api_model  the model name the service knows
  the key    the GNOME keyring (libsecret, schema org.a13.Assistant,
             attribute url = api_url), stored by Settings; never in a file,
             the request log or the journal

Timeouts: connect within api_connect_s (8 s), the whole answer within
api_total_s (30 s). Every failure is an ApiError with a category Settings
and the app turn into plain words:
  no_network dns tls timeout auth billing no_model rate server format
  bad_url no_key refused
Only text leaves the phone: the facts prompt, the request's words; never
audio (speech is turned into text on the phone first).
"""
import http.client
import ipaddress
import json
import socket
import ssl
import subprocess
import time
import urllib.parse

SCHEMA = "org.a13.Assistant"
FALLBACK = ("no_network", "dns", "timeout", "server", "rate", "tls", "refused")


class ApiError(Exception):
    def __init__(self, category, detail="", status=None):
        super().__init__("%s: %s" % (category, detail))
        self.category, self.detail, self.status = category, detail, status


# ---------------------------------------------------------------- the key --
def key_lookup(url):
    """the key for this address from the keyring, or None"""
    try:
        import gi
        gi.require_version("Secret", "1")
        from gi.repository import Secret
        schema = Secret.Schema.new(SCHEMA, Secret.SchemaFlags.NONE,
                                   {"url": Secret.SchemaAttributeType.STRING})
        return Secret.password_lookup_sync(schema, {"url": url}, None)
    except (ImportError, ValueError):
        pass
    except Exception:  # noqa: BLE001 - a locked or missing keyring: no key
        return None
    try:   # without the Secret typelib: libsecret's own tool
        r = subprocess.run(["secret-tool", "lookup", "xdg:schema", SCHEMA, "url", url],
                           capture_output=True, text=True, timeout=10)
        return r.stdout.rstrip("\n") or None if r.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired):
        return None


# ---------------------------------------------------------------- the URL --
def check_url(url):
    """-> (scheme, host, port, base path); ApiError bad_url"""
    u = urllib.parse.urlsplit((url or "").strip())
    if u.scheme not in ("https", "http") or not u.hostname:
        raise ApiError("bad_url", url)
    if u.scheme == "http" and not local_host(u.hostname):
        raise ApiError("bad_url", "http is only for this network: " + u.hostname)
    return u.scheme, u.hostname, u.port, u.path.rstrip("/")


def local_host(host):
    if host in ("localhost",) or host.endswith(".local") or host.endswith(".lan"):
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    return ip.is_private or ip.is_loopback or ip.is_link_local


def host_of(url):
    try:
        return urllib.parse.urlsplit(url).hostname or ""
    except ValueError:
        return ""


# ------------------------------------------------------------ the request --
def _status_category(status):
    if status == 401:
        return "auth"
    if status in (402, 403):
        return "billing"
    if status == 404:
        return "no_model"
    if status == 429:
        return "rate"
    if status >= 500:
        return "server"
    return "format"


def request(url, key, method, path, body=None, connect_s=8.0, total_s=30.0):
    """one HTTP request -> the parsed JSON reply; ApiError otherwise"""
    scheme, host, port, base = check_url(url)
    t_end = time.monotonic() + float(total_s)
    cls = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
    kw = {"context": ssl.create_default_context()} if scheme == "https" else {}
    conn = cls(host, port, timeout=float(connect_s), **kw)
    headers = {"Accept": "application/json", "User-Agent": "a13-assistant"}
    if key:
        headers["Authorization"] = "Bearer " + key
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    try:
        try:
            conn.connect()
        except socket.gaierror as e:
            raise ApiError("dns", str(e)) from None
        except ssl.SSLError as e:
            raise ApiError("tls", str(e)[:200]) from None
        except (socket.timeout, TimeoutError):
            raise ApiError("timeout", "connect") from None
        except ConnectionRefusedError as e:
            raise ApiError("refused", str(e)) from None
        except OSError as e:
            raise ApiError("no_network", str(e)[:200]) from None
        conn.sock.settimeout(max(0.5, t_end - time.monotonic()))
        try:
            conn.request(method, base + path, data, headers)
            r = conn.getresponse()
            chunks = []
            while True:
                left = t_end - time.monotonic()
                if left <= 0:
                    raise ApiError("timeout", "total")
                conn.sock.settimeout(left)
                b = r.read1(65536) if hasattr(r, "read1") else r.read(65536)
                if not b:
                    break
                chunks.append(b)
        except (socket.timeout, TimeoutError):
            raise ApiError("timeout", "answer") from None
        except ssl.SSLError as e:
            raise ApiError("tls", str(e)[:200]) from None
        except (OSError, http.client.HTTPException) as e:
            raise ApiError("no_network", str(e)[:200]) from None
        raw = b"".join(chunks)
        if r.status != 200:
            msg = raw[:300].decode("utf-8", "replace")
            cat = _status_category(r.status)
            if r.status in (400, 404) and "model" in msg.lower():
                cat = "no_model"
            raise ApiError(cat, msg, r.status)
        try:
            return json.loads(raw)
        except ValueError:
            raise ApiError("format", raw[:200].decode("utf-8", "replace")) from None
    finally:
        conn.close()


def list_models(url, key, cfg=None):
    """-> (names, kind): kind "llamacpp" when the server says so"""
    d = request(url, key, "GET", "/models", connect_s=8, total_s=15)
    items = d.get("data") if isinstance(d, dict) else None
    if not isinstance(items, list):
        raise ApiError("format", "no data list")
    names = sorted(str(m.get("id")) for m in items if isinstance(m, dict) and m.get("id"))
    kind = "llamacpp" if any(isinstance(m, dict) and m.get("owned_by") == "llamacpp"
                             for m in items) else ""
    return names, kind


def chat(url, key, model, messages, max_tokens=200, connect_s=8.0, total_s=30.0, kind=""):
    """-> (text, usage dict)"""
    body = {"model": model, "messages": messages, "max_tokens": int(max_tokens),
            "temperature": 0}
    if kind == "llamacpp":
        body["cache_prompt"] = True   # llama.cpp keeps the facts prefix in its slot
    d = request(url, key, "POST", "/chat/completions", body, connect_s, total_s)
    try:
        text = d["choices"][0]["message"]["content"] or ""
    except (KeyError, IndexError, TypeError):
        raise ApiError("format", json.dumps(d)[:200]) from None
    return text, d.get("usage") or {}


def test(url, key, model, connect_s=8.0, total_s=15.0):
    """a tiny request -> {"ms", "reply", "model"}"""
    t0 = time.monotonic()
    text, _ = chat(url, key, model, [{"role": "user", "content": "Reply with the word OK."}],
                   max_tokens=8, connect_s=connect_s, total_s=total_s)
    return {"ms": round((time.monotonic() - t0) * 1000), "reply": text.strip()[:60], "model": model}
