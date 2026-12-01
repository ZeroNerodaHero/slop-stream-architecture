import argparse
import base64
import json
import os
import random
import socket
import struct
import sys
import threading
import time

RESTART_SPREAD = 1.5
RETRY_FIRST = 0.25
RETRY_MAX = 30.0


class Closed(Exception):
    def __init__(self, code):
        super().__init__(f"closed {code}")
        self.code = code


class Ws:
    def __init__(self, port, path, cookie=None, timeout=10):
        self.s = socket.create_connection(("127.0.0.1", port), timeout=timeout)
        self.buf = bytearray()
        self.lock = threading.Lock()
        key = base64.b64encode(os.urandom(16)).decode()
        extra = f"Cookie: login={cookie}\r\n" if cookie else ""
        self.s.sendall(f"GET {path} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n{extra}\r\n".encode())
        deadline = time.time() + timeout
        while b"\r\n\r\n" not in self.buf:
            if time.time() >= deadline:
                self.s.close()
                raise OSError("no upgrade answer")
            self.s.settimeout(max(0.05, deadline - time.time()))
            chunk = self.s.recv(65536)
            if not chunk:
                self.s.close()
                raise OSError("closed during the upgrade")
            self.buf += chunk
        head, _, rest = bytes(self.buf).partition(b"\r\n\r\n")
        self.buf = bytearray(rest)
        lines = head.decode("latin-1").split("\r\n")
        self.headers = {}
        for line in lines[1:]:
            k, _, v = line.partition(":")
            self.headers[k.strip().lower()] = v.strip()
        if " 101 " not in lines[0] + " ":
            self.s.close()
            raise OSError(f"upgrade refused: {lines[0].strip()}")

    def served(self):
        return f"{self.headers.get('x-served-by', '?')}#{self.headers.get('x-served-instance', '?')}"

    def raw(self, op, data):
        mask = os.urandom(4)
        n = len(data)
        if n < 126:
            head = bytes([0x80 | op, 0x80 | n])
        elif n < 65536:
            head = bytes([0x80 | op, 0x80 | 126]) + struct.pack(">H", n)
        else:
            head = bytes([0x80 | op, 0x80 | 127]) + struct.pack(">Q", n)
        body = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        with self.lock:
            self.s.settimeout(10)
            self.s.sendall(head + mask + body)

    def send(self, obj):
        self.raw(1, json.dumps(obj).encode())

    def need(self, n, within):
        deadline = time.time() + within
        while len(self.buf) < n:
            left = deadline - time.time()
            if left <= 0:
                return False
            self.s.settimeout(left)
            try:
                chunk = self.s.recv(65536)
            except socket.timeout:
                return False
            if not chunk:
                raise Closed(1006)
            self.buf += chunk
        return True

    def recv(self, timeout):
        if not self.need(2, timeout):
            return None
        op = self.buf[0] & 0x0F
        masked = self.buf[1] & 0x80
        n = self.buf[1] & 0x7F
        at = 2
        if n == 126:
            if not self.need(4, 10):
                raise OSError("a partial frame")
            n = struct.unpack(">H", bytes(self.buf[2:4]))[0]
            at = 4
        elif n == 127:
            if not self.need(10, 10):
                raise OSError("a partial frame")
            n = struct.unpack(">Q", bytes(self.buf[2:10]))[0]
            at = 10
        if masked:
            at += 4
        if not self.need(at + n, 10):
            raise OSError("a partial frame")
        data = bytes(self.buf[at:at + n])
        if masked:
            mask = bytes(self.buf[at - 4:at])
            data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        del self.buf[:at + n]
        if op == 8:
            code = struct.unpack(">H", data[:2])[0] if len(data) >= 2 else 1005
            try:
                self.raw(8, data[:2])
            except OSError:
                pass
            raise Closed(code)
        if op == 9:
            self.raw(10, data)
            return {}
        if op == 1:
            try:
                return json.loads(data)
            except ValueError:
                return {}
        return {}

    def close(self):
        try:
            self.s.close()
        except OSError:
            pass


def id_key(line_id):
    a, _, b = line_id.partition("-")
    return (int(a), int(b or 0))


def wait_for(ws, kind, within, seen=None):
    deadline = time.time() + within
    while time.time() < deadline:
        m = ws.recv(max(0.1, deadline - time.time()))
        if m is None:
            continue
        if seen is not None and m.get("type") == "message":
            seen(m)
        if m.get("type") == kind:
            return m
        if m.get("type") == "error":
            raise OSError(f"server said: {m.get('error')}")
    raise OSError(f"no {kind} within {within}s")


class Listener:
    def __init__(self, port, room, stop):
        self.port, self.topic, self.stop = port, f"chat:{room}", stop
        self.rev = 0
        self.latest = None
        self.received = []
        self.closes = []
        self.reconnects = []
        self.errors = []
        self.connections = []
        self.subbed = threading.Event()

    def saw(self, m):
        if m.get("topic") != self.topic or not isinstance(m.get("id"), str):
            return
        self.received.append({"id": m["id"], "text": m.get("text", ""), "t": time.time()})
        if self.latest is None or id_key(m["id"]) > id_key(self.latest):
            self.latest = m["id"]

    def session(self, since_close):
        ws = Ws(self.port, "/rt")
        try:
            ws.send({"type": "hello", "v": 1})
            wait_for(ws, "ready", 10, self.saw)
            self.rev += 1
            sub = {"type": "sub", "rev": self.rev, "topics": [self.topic]}
            if self.latest:
                sub["since"] = {self.topic: self.latest}
            ws.send(sub)
            wait_for(ws, "subbed", 10, self.saw)
            if since_close is not None:
                self.reconnects.append(round(time.time() - since_close, 3))
            self.connections.append(ws.served())
            self.subbed.set()
            beat = time.time()
            while not self.stop.is_set():
                m = ws.recv(0.5)
                if m and m.get("type") == "message":
                    self.saw(m)
                if time.time() - beat > 10:
                    ws.send({"type": "beat"})
                    beat = time.time()
            return None
        except Closed as c:
            self.closes.append({"code": c.code, "t": time.time(), "on": ws.served()})
            return c.code
        finally:
            ws.close()

    def run(self):
        failures = 0
        since_close = None
        while not self.stop.is_set():
            subscribed = len(self.connections)
            try:
                code = self.session(since_close)
            except (OSError, ValueError) as e:
                self.errors.append(f"{time.time():.2f} {e}")
                code = 1006
            if self.stop.is_set():
                break
            if len(self.connections) > subscribed or since_close is None:
                since_close = time.time()
            if code == 1001:
                failures = 0
                wait = RESTART_SPREAD * random.random()
            else:
                failures += 1
                base = min(RETRY_MAX, RETRY_FIRST * 2 ** max(0, failures - 1))
                wait = min(RETRY_MAX, base + base * 0.5 * random.random())
            time.sleep(wait)


class Poster:
    def __init__(self, ports, room, cookie, every, stop):
        self.ports, self.topic, self.cookie, self.every, self.stop = ports, f"chat:{room}", cookie, every, stop
        self.posted = []
        self.unanswered = 0
        self.nacks = []
        self.errors = []

    def run(self):
        k = 0
        n = 0
        while not self.stop.is_set():
            port = self.ports[k % len(self.ports)]
            k += 1
            try:
                ws = Ws(port, "/rt", self.cookie)
            except OSError as e:
                self.errors.append(f"{time.time():.2f} {port}: {e}")
                time.sleep(0.25)
                continue
            try:
                ws.send({"type": "hello", "v": 1})
                wait_for(ws, "ready", 10)
                ws.send({"type": "sub", "rev": 1, "topics": [self.topic]})
                wait_for(ws, "subbed", 10)
                while not self.stop.is_set():
                    n += 1
                    rid = f"r{n}"
                    text = f"roll line {n}"
                    ws.send({"type": "say", "rid": rid, "topic": self.topic, "text": text})
                    deadline = time.time() + 5
                    answered = False
                    while time.time() < deadline:
                        m = ws.recv(0.5)
                        if not m or m.get("rid") != rid:
                            continue
                        answered = True
                        if m.get("type") == "ack" and m.get("id"):
                            self.posted.append({"id": m["id"], "text": text, "t": time.time()})
                        else:
                            self.nacks.append(f"{text}: {m.get('error')}")
                            time.sleep((m.get("wait") or 1000) / 1000)
                        break
                    if not answered:
                        self.unanswered += 1
                    self.stop.wait(self.every)
            except (Closed, OSError, ValueError) as e:
                if not isinstance(e, Closed):
                    self.errors.append(f"{time.time():.2f} {port}: {e}")
                time.sleep(0.25)
            finally:
                ws.close()


def run(a):
    stop = threading.Event()
    listener = Listener(a.port, a.room, stop)
    lt = threading.Thread(target=listener.run, daemon=True)
    lt.start()
    if not listener.subbed.wait(30):
        stop.set()
        json.dump({"error": "the listener never subscribed", "errors": listener.errors}, open(a.out, "w"))
        return 1
    post_stop = threading.Event()
    cookie = open(a.cookie).read().strip()
    poster = Poster([int(p) for p in a.post_ports.split(",")], a.room, cookie, a.every, post_stop)
    pt = threading.Thread(target=poster.run, daemon=True)
    pt.start()
    with open(a.ready, "w") as f:
        f.write("ready\n")
    while not os.path.exists(a.stop):
        time.sleep(0.2)
    post_stop.set()
    pt.join(timeout=15)
    time.sleep(a.settle)
    stop.set()
    lt.join(timeout=15)
    json.dump({
        "received": listener.received,
        "closes": listener.closes,
        "reconnects": listener.reconnects,
        "connections": listener.connections,
        "listener_errors": listener.errors,
        "posted": poster.posted,
        "unanswered": poster.unanswered,
        "nacks": poster.nacks,
        "poster_errors": poster.errors,
    }, open(a.out, "w"))
    return 0


def report(a):
    d = json.load(open(a.out))
    if "error" in d:
        print(f"error {d['error']}")
        return
    got = [r["id"] for r in d["received"]]
    seen = set()
    doubled = 0
    first = []
    for i in got:
        if i in seen:
            doubled += 1
        else:
            seen.add(i)
            first.append(i)
    out_of_order = sum(1 for x, y in zip(first, first[1:]) if id_key(y) <= id_key(x))
    posted = [p["id"] for p in d["posted"]]
    missing = [p for p in posted if p not in seen]
    by_instance = {}
    for c in d["closes"]:
        by_instance[c["on"]] = by_instance.get(c["on"], 0) + (1 if c["code"] == 1001 else 0)
    print(f"posted {len(posted)}")
    print(f"missing {len(missing)}")
    print(f"doubled {doubled}")
    print(f"out_of_order {out_of_order}")
    print(f"closes_1001 {sum(1 for c in d['closes'] if c['code'] == 1001)}")
    print(f"other_closes {sum(1 for c in d['closes'] if c['code'] != 1001)}")
    print(f"most_1001_on_one_instance {max(by_instance.values(), default=0)}")
    print(f"slowest_reconnect {max(d['reconnects'], default=0)}")
    print(f"reconnects {len(d['reconnects'])}")
    print(f"listener_errors {len(d['listener_errors'])}")
    print(f"connections {' '.join(d['connections'])}")
    print(f"closes {' '.join(str(c['code']) + '@' + c['on'] for c in d['closes']) or '-'}")
    print(f"nacks {len(d['nacks'])}")
    for m in missing[:5]:
        print(f"missing_id {m}")
    for e in (d["listener_errors"] + d["poster_errors"] + d["nacks"])[:8]:
        print(f"note {e}")


def main():
    p = argparse.ArgumentParser(description="a /rt socket through caddy that reconnects like the browser, for test/fleet/roll-test.sh")
    sub = p.add_subparsers(dest="mode", required=True)
    r = sub.add_parser("run")
    r.add_argument("--port", type=int, required=True)
    r.add_argument("--room", required=True)
    r.add_argument("--cookie", required=True)
    r.add_argument("--post-ports", required=True)
    r.add_argument("--every", type=float, default=3.5)
    r.add_argument("--settle", type=float, default=3.0)
    r.add_argument("--out", required=True)
    r.add_argument("--ready", required=True)
    r.add_argument("--stop", required=True)
    s = sub.add_parser("report")
    s.add_argument("--out", required=True)
    a = p.parse_args()
    if a.mode == "run":
        return run(a)
    report(a)
    return 0


if __name__ == "__main__":
    sys.exit(main())
