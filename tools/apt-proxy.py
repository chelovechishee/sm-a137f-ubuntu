#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""An HTTP proxy on the PC for apt on the phone, before the phone has a
network of its own: it listens on the PC's address of the USB network
only and forwards plain HTTP requests and CONNECT tunnels (https).

  tools/apt-proxy.py [PORT]            # 3142
  on the phone:  apt -o Acquire::http::Proxy=http://172.16.42.X:3142/ ...
                 (or tools/apt-proxy.py prints the line for /etc/apt/apt.conf.d)
No root needed; nothing is cached.
"""
import select
import socket
import subprocess
import sys
import threading
from urllib.parse import urlsplit

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 3142


def usb_addr():
    out = subprocess.run(["ip", "-o", "route", "get", "172.16.42.1"],
                         capture_output=True, text=True).stdout.split()
    return out[out.index("src") + 1]


def pipe(a, b):
    socks = [a, b]
    try:
        while True:
            r, _, x = select.select(socks, [], socks, 300)
            if x or not r:
                return
            for s in r:
                d = s.recv(65536)
                if not d:
                    return
                (b if s is a else a).sendall(d)
    except OSError:
        return


def handle(c):
    try:
        head = b""
        while b"\r\n\r\n" not in head:
            d = c.recv(65536)
            if not d:
                return
            head += d
        line, rest = head.split(b"\r\n", 1)
        method, target, ver = line.decode().split(" ", 2)
        if method == "CONNECT":
            host, port = target.rsplit(":", 1)
            u = socket.create_connection((host, int(port)), timeout=30)
            c.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
            body = rest.split(b"\r\n\r\n", 1)[1]
            if body:
                u.sendall(body)
        else:
            p = urlsplit(target)
            u = socket.create_connection((p.hostname, p.port or 80), timeout=30)
            path = (p.path or "/") + ("?" + p.query if p.query else "")
            hdrs = b"\r\n".join(h for h in rest.split(b"\r\n")
                                if not h.lower().startswith((b"proxy-connection:", b"proxy-authorization:")))
            u.sendall(f"{method} {path} {ver}\r\n".encode() + hdrs)
        pipe(c, u)
        u.close()
    except Exception as e:
        print("proxy:", e, file=sys.stderr)
    finally:
        c.close()


def main():
    addr = usb_addr()
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind((addr, PORT))
    s.listen(16)
    print(f"Acquire::http::Proxy \"http://{addr}:{PORT}/\";", flush=True)
    while True:
        c, _ = s.accept()
        threading.Thread(target=handle, args=(c,), daemon=True).start()


if __name__ == "__main__":
    main()
