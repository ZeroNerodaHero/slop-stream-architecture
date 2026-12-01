import argparse
import http.client
import json
import os
import sys
import threading
import time

OK = {"/api/me": (200,), "/api/health": (200,), "/rt/ticket": (200,), "write": (200,)}


def one(port, method, path, body=None, cookie=None):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    headers = {"user-agent": "roll-test-load"}
    if body is not None:
        headers["content-type"] = "application/json"
    if cookie:
        headers["cookie"] = f"login={cookie}"
    try:
        c.request(method, path, body=body, headers=headers)
        r = c.getresponse()
        r.read()
        return r.status, r.getheader("x-served-by") or "", r.getheader("x-served-instance") or "", None
    except (OSError, http.client.HTTPException) as e:
        return None, "", "", f"{type(e).__name__}: {e}"
    finally:
        c.close()


def run(a):
    cookie = open(a.cookie).read().strip() if a.cookie else None
    stop = threading.Event()
    lock = threading.Lock()
    out = open(a.out, "w")

    def record(kind, status, by, inst, err):
        with lock:
            out.write(json.dumps({"t": time.time(), "kind": kind, "status": status, "by": by, "i": inst, "err": err}) + "\n")

    def reader(n):
        paths = [("GET", "/api/me"), ("GET", "/api/health"), ("POST", "/rt/ticket")]
        k = n
        while not stop.is_set():
            method, path = paths[k % len(paths)]
            k += 1
            status, by, inst, err = one(a.port, method, path, b"" if method == "POST" else None, cookie if n % 2 else None)
            record(path, status, by, inst, err)
            time.sleep(a.pause)

    def writer():
        k = 0
        while not stop.is_set():
            k += 1
            body = json.dumps({"bio": f"rolling {k}"}).encode()
            status, by, inst, err = one(a.port, "PUT", f"/api/streamers/{a.name}", body, cookie)
            record("write", status, by, inst, err)
            time.sleep(a.pause * 4)

    threads = [threading.Thread(target=reader, args=(n,), daemon=True) for n in range(a.clients)]
    if cookie and a.name:
        threads.append(threading.Thread(target=writer, daemon=True))
    for t in threads:
        t.start()
    with open(a.ready, "w") as f:
        f.write("ready\n")
    while not os.path.exists(a.stop):
        time.sleep(0.2)
    stop.set()
    for t in threads:
        t.join(timeout=20)
    out.close()


def events(path):
    out = []
    try:
        with open(path) as f:
            for line in f:
                parts = line.split()
                if len(parts) >= 3:
                    out.append((float(parts[0]), parts[1], parts[2]))
    except FileNotFoundError:
        pass
    return out


def role_of(kind):
    return "chat" if kind == "/rt/ticket" else "api"


def report(a):
    rows = [json.loads(line) for line in open(a.records) if line.strip()]
    failed = [r for r in rows if r["status"] not in OK.get(r["kind"], (200,))]
    print(f"requests {len(rows)}")
    print(f"failed {len(failed)}")
    print(f"writes {sum(1 for r in rows if r['kind'] == 'write' and r['status'] == 200)}")
    print(f"hub {sum(1 for r in rows if r['by'] == 'hub')}")
    for r in failed[:10]:
        print(f"failure {r['kind']} {r['status']} {r['err'] or ''} at {r['t']:.2f} from {r['by'] or '-'}#{r['i'] or '-'}".rstrip())
    ev = events(a.events)
    for name in a.instances.split(","):
        role, _, i = name.partition("-")
        i = i or "1"
        stopped = [t for t, what, n in ev if n == name and what == "stopping"]
        started = [t for t, what, n in ev if n == name and what == "started"]
        mine = [r["t"] for r in rows if r["by"] == a.machine and r["i"] == i and role_of(r["kind"]) == role and r["status"] == 200]
        if not stopped or not started:
            print(f"served {name} unrestarted")
            continue
        before = any(t < min(stopped) for t in mine)
        after = any(t > max(started) for t in mine)
        print(f"served {name} {'before' if before else 'not-before'} {'after' if after else 'not-after'}")


def main():
    p = argparse.ArgumentParser(description="load through caddy for test/fleet/roll-test.sh")
    sub = p.add_subparsers(dest="mode", required=True)
    r = sub.add_parser("run")
    r.add_argument("--port", type=int, required=True)
    r.add_argument("--clients", type=int, default=20)
    r.add_argument("--pause", type=float, default=0.1)
    r.add_argument("--cookie")
    r.add_argument("--name")
    r.add_argument("--out", required=True)
    r.add_argument("--ready", required=True)
    r.add_argument("--stop", required=True)
    s = sub.add_parser("report")
    s.add_argument("--records", required=True)
    s.add_argument("--events", required=True)
    s.add_argument("--machine", default="pc1")
    s.add_argument("--instances", default="api,api-2,api-3,chat,chat-2")
    a = p.parse_args()
    if a.mode == "run":
        run(a)
    else:
        report(a)


if __name__ == "__main__":
    sys.exit(main())
