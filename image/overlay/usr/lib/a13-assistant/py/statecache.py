#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""A saved, prefilled state of the facts prefix for llama-server (format 7).

The facts prefix (facts.py, ~600 tokens) is prefilled once per facts version
and its slot state is written to a file; every later load restores the file
(a ~25 MB read) instead of the ~40 s prefill on the phone, and every request
then prefills only the query.

What is in the file (a hybrid model of about 2B parameters, llama.cpp 15fcfc7,
f16 KV): the full-attention KV of the prefix (6 layers x 2 x 2 heads x 256 x
2 B = 12 KiB per token) and the recurrent state of the 18 Gated-DeltaNet
layers (~18.5 MiB, independent of length), plus llama-server's appended
context checkpoints, if any.

The app (app/a13assistant/facts_state.py) runs the server with
--ctx-checkpoints 0 and restores the file before every request (~10-30 ms
warm): checkpoints alone are not reliable (one cold full prompt puts them
at its first batch, and later requests roll back there), and a server
restart or a --sleep-idle-seconds wake drops the slot.

Server flags this needs: --slot-save-path DIR/ -np 1 (slot 0), the same -c,
KV types and model as when the file was written (all part of the key).

Library use (any transport: `post(path, body) -> dict`):
    sc = StateCache(post, slot_dir, cache_key(model, server, prefix_text, flags))
    info = sc.ensure(prefix_text, n_prefix)   # restore, or prefill + save
CLI (the coordinator, at install time or after a facts edit; starts its own
temporary server):
    statecache.py build --server llama-server --model M.gguf --slot-dir DIR \\
        [--facts kb/facts-ru.md] [--ctx 1024] [-t 6] [--taskset 2-7]
"""
import argparse
import glob
import hashlib
import json
import os
import socket
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import facts  # noqa: E402

FORMAT = "f7.1"  # bump when the prompt layout changes


def _file_id(path):
    """size, mtime and a hash of the first and last MiB: cheap on the phone
    (a full sha256 of a 1.2 GB model would take seconds) and still catches a
    replaced model file"""
    st = os.stat(path)
    h = hashlib.sha256()
    with open(path, "rb") as f:
        h.update(f.read(1 << 20))
        if st.st_size > (2 << 20):
            f.seek(-(1 << 20), os.SEEK_END)
            h.update(f.read(1 << 20))
    return "%d:%d:%s" % (st.st_size, st.st_mtime_ns, h.hexdigest()[:16])


def cache_key(model, server, prefix_text, flags=""):
    """flags: the server options that change the state's layout or numerics
    (-c, -ctk/-ctv, threads do not matter)"""
    h = hashlib.sha256()
    for part in (FORMAT, _file_id(model), _file_id(server) if server and os.path.exists(server) else "",
                 flags, prefix_text):
        h.update(part.encode("utf-8"))
        h.update(b"\0")
    return h.hexdigest()[:20]


class StateCache:
    def __init__(self, post, slot_dir, key, slot=0):
        self.post, self.dir, self.key, self.slot = post, slot_dir, key, slot
        self.name = "facts-%s.bin" % key
        self.meta = os.path.join(slot_dir, "facts-%s.json" % key)

    def path(self):
        return os.path.join(self.dir, self.name)

    def valid(self, n_prefix=None):
        if not (os.path.exists(self.path()) and os.path.exists(self.meta)):
            return False
        try:
            m = json.load(open(self.meta))
        except ValueError:
            return False
        return n_prefix is None or m.get("n_tokens") == n_prefix

    def restore(self):
        t0 = time.time()
        r = self.post("/slots/%d?action=restore" % self.slot, {"filename": self.name})
        return {"action": "restored", "ms": 1000 * (time.time() - t0),
                "server_ms": (r.get("timings") or {}).get("restore_ms"),
                "n_tokens": r.get("n_restored"), "bytes": r.get("n_read")}

    def build(self, prefix_text):
        t0 = time.time()
        r = self.post("/completion", {"prompt": prefix_text, "n_predict": 0, "cache_prompt": True})
        t1 = time.time()
        s = self.post("/slots/%d?action=save" % self.slot, {"filename": self.name})
        t2 = time.time()
        n = s.get("n_saved")
        tmp = self.meta + ".tmp"
        with open(tmp, "w") as f:
            json.dump({"n_tokens": n, "bytes": s.get("n_written"), "created": int(time.time()),
                       "prefill_ms": (r.get("timings") or {}).get("prompt_ms")}, f)
        os.replace(tmp, self.meta)
        self.prune()
        return {"action": "built", "ms": 1000 * (t2 - t0), "prefill_ms": 1000 * (t1 - t0),
                "save_ms": 1000 * (t2 - t1), "n_tokens": n, "bytes": s.get("n_written")}

    def prune(self):
        """drop the files of older facts versions or models"""
        for p in glob.glob(os.path.join(self.dir, "facts-*")):
            if os.path.basename(p).split(".")[0] != "facts-" + self.key:
                try:
                    os.unlink(p)
                except OSError:
                    pass

    def ensure(self, prefix_text, n_prefix=None):
        """restore the saved state, or build it; -> info dict"""
        if self.valid(n_prefix):
            try:
                info = self.restore()
                if n_prefix is None or info["n_tokens"] == n_prefix:
                    return info
            except Exception as e:  # a file from another build: rebuild it
                sys.stderr.write("statecache: restore failed (%s), rebuilding\n" % e)
        return self.build(prefix_text)


# ---------------------------------------------------------------------------
# CLI: build the file with a temporary server (TCP on 127.0.0.1)
# ---------------------------------------------------------------------------
def http_post(url):
    def post(path, body):
        req = urllib.request.Request(url + path, data=json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=600) as r:
            return json.loads(r.read())
    return post


def start_server(server, model, slot_dir, ctx, threads, taskset=None, extra=()):
    with socket.socket() as so:
        so.bind(("127.0.0.1", 0))
        port = so.getsockname()[1]
    cmd = [server, "-m", model, "--host", "127.0.0.1", "--port", str(port), "-c", str(ctx),
           "-np", "1", "-t", str(threads), "-tb", str(threads), "-ngl", "0", "--no-webui",
           "--cache-ram", "0", "--ctx-checkpoints", "0", "--slot-save-path", slot_dir.rstrip("/") + "/"]
    cmd += list(extra)
    if taskset:
        cmd = ["taskset", "-c", taskset] + cmd
    proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    url = "http://127.0.0.1:%d" % port
    for _ in range(600):
        try:
            with urllib.request.urlopen(url + "/health", timeout=2) as r:
                if r.status == 200:
                    return proc, url
        except Exception:
            pass
        if proc.poll() is not None:
            sys.exit("llama-server exited")
        time.sleep(0.5)
    proc.terminate()
    sys.exit("llama-server did not start")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["build", "key"])
    ap.add_argument("--server", required=True)
    ap.add_argument("--model", required=True)
    ap.add_argument("--slot-dir", default=os.path.expanduser("~/.cache/a13-assistant/state"))
    ap.add_argument("--facts", default=facts.DEFAULT)
    ap.add_argument("--ctx", type=int, default=1024)
    ap.add_argument("-t", "--threads", type=int, default=6)
    ap.add_argument("--taskset")
    ap.add_argument("--force", action="store_true", help="rebuild even if a valid file exists")
    a = ap.parse_args()
    lines = facts.load(a.facts)
    pre = facts.prefix(lines)
    key = cache_key(a.model, a.server, pre, "c%d" % a.ctx)
    if a.cmd == "key":
        print(key)
        return
    os.makedirs(a.slot_dir, mode=0o700, exist_ok=True)
    proc, url = start_server(a.server, a.model, a.slot_dir, a.ctx, a.threads, a.taskset)
    try:
        post = http_post(url)
        n = len(post("/tokenize", {"content": pre})["tokens"])
        sc = StateCache(post, a.slot_dir, key)
        if a.force and os.path.exists(sc.meta):
            os.unlink(sc.meta)
        info = sc.ensure(pre, n)
        info.update({"file": sc.path(), "n_prefix": n})
        print(json.dumps(info))
    finally:
        proc.terminate()
        proc.wait(10)


if __name__ == "__main__":
    main()
