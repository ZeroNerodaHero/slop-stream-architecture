import asyncio
import hashlib
import hmac
import http.client
import json
import os
import sys
import time

import websockets

PORT = int(os.environ["CTL_PORT"])
SECRET = os.environ["CTL_SECRET"].encode()
STREAM = os.environ["CTL_STREAM"]
OTHER = os.environ["CTL_OTHER"]
INSTANCE = os.environ.get("CTL_INSTANCE", "")
NO_SHELL = os.environ["CTL_NO_SHELL"].split(",")
SOCKET = os.environ["CTL_SOCKET"].split(",")
PASS = 0
FAIL = 0


def is_(what, got, want):
    global PASS, FAIL
    if got == want:
        PASS += 1
        print(f"  ok   {what}")
    else:
        FAIL += 1
        print(f"  FAIL {what} (got {got!r}, want {want!r})")


def headers(method, path, body=b"", ts=None, nonce=None, secret=SECRET):
    ts = str(int(time.time())) if ts is None else str(ts)
    nonce = nonce or os.urandom(16).hex()
    canon = f"{method}\n{path}\n{ts}\n{nonce}\n{hashlib.sha256(body).hexdigest()}"
    sig = hmac.new(secret, canon.encode(), hashlib.sha256).hexdigest()
    return {"x-fleet-node": "hub", "x-fleet-ts": ts, "x-fleet-nonce": nonce, "x-fleet-sig": sig}


def call(method, path, h=None, source="127.0.0.1", body=b""):
    c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=20, source_address=(source, 0))
    c.request(method, path, body=body if method == "POST" else None, headers=h if h is not None else headers(method, path, body))
    r = c.getresponse()
    raw = r.read()
    try:
        return r.status, json.loads(raw or b"null")
    except ValueError:
        return r.status, raw.decode(errors="replace")


def state(name):
    _, out = call("GET", "/containers")
    for c in out["containers"]:
        if c["name"] == name:
            return c["state"]
    return None


async def shell(target=STREAM, what="a stack container"):
    path = f"/exec/{target}"
    url = f"ws://127.0.0.1:{PORT}{path}"
    async with websockets.connect(url, additional_headers=headers("GET", path)) as ws:
        await ws.send(json.dumps({"resize": {"cols": 100, "rows": 30}}))
        await ws.send(b"stty size; echo fleet-$((6*7))\n")
        seen = b""
        deadline = time.time() + 10
        while time.time() < deadline and b"fleet-42" not in seen:
            try:
                m = await asyncio.wait_for(ws.recv(), timeout=2)
            except asyncio.TimeoutError:
                continue
            seen += m if isinstance(m, bytes) else m.encode()
        is_(f"a shell runs commands in {what}", b"fleet-42" in seen, True)
        is_(f"resize reaches the terminal in {what}", b"30 100" in seen, True)
        await ws.send(b"exit\n")
    if target != STREAM:
        return
    try:
        async with websockets.connect(f"ws://127.0.0.1:{PORT}/exec/{OTHER}", additional_headers=headers("GET", f"/exec/{OTHER}")):
            is_("no shell into a container outside the stack", "opened", "refused")
    except websockets.exceptions.InvalidStatus as e:
        is_("no shell into a container outside the stack", e.response.status_code, 403)
    for name in NO_SHELL:
        try:
            async with websockets.connect(f"ws://127.0.0.1:{PORT}/exec/{name}", additional_headers=headers("GET", f"/exec/{name}")):
                is_(f"no shell into {name} (a proxy, the agent or a socket holder)", "opened", "refused")
        except websockets.exceptions.InvalidStatus as e:
            is_(f"no shell into {name} (a proxy, the agent or a socket holder)", e.response.status_code, 403)
    try:
        async with websockets.connect(url):
            is_("no unsigned shell", "opened", "refused")
    except websockets.exceptions.InvalidStatus as e:
        is_("no unsigned shell", e.response.status_code, 401)


def main():
    is_("health needs nothing", call("GET", "/health", h={})[0], 200)
    is_("unsigned is refused", call("GET", "/containers", h={})[0], 401)
    is_("a bad signature is refused", call("GET", "/containers", h=headers("GET", "/containers", secret=b"x" * 64))[0], 401)
    is_("a stale request is refused", call("GET", "/containers", h=headers("GET", "/containers", ts=int(time.time()) - 120))[0], 401)
    h = headers("GET", "/containers")
    first = call("GET", "/containers", h=h)[0]
    is_("a replayed request is refused", (first, call("GET", "/containers", h=h)[0]), (200, 401))
    is_("a signed request from the wrong address is refused", call("GET", "/containers", source="127.0.0.2")[0], 403)
    sig_for_other_path = headers("POST", f"/containers/{STREAM}/start")
    is_("a signature for one path does not open another", call("POST", f"/containers/{STREAM}/stop", h=sig_for_other_path)[0], 401)

    status, out = call("GET", "/containers")
    names = sorted(c["name"] for c in out["containers"]) if status == 200 else []
    is_("the list only has stack containers", names, sorted([STREAM] + ([INSTANCE] if INSTANCE else []) + NO_SHELL))
    shells = {c["name"]: c.get("shell") for c in out.get("containers", [])} if status == 200 else {}
    is_("only the app containers offer a shell, an instance with slop.role too", sorted(n for n, ok in shells.items() if ok), sorted([STREAM] + ([INSTANCE] if INSTANCE else [])))
    for name in SOCKET:
        is_(f"stop on {name}, which holds the docker socket, is refused", call("POST", f"/containers/{name}/stop")[0], 403)

    is_("stop outside the stack is refused", call("POST", f"/containers/{OTHER}/stop")[0], 403)
    is_("kill is not a thing", call("POST", f"/containers/{STREAM}/kill")[0], 404)
    is_("create is not a thing", call("POST", "/containers/create")[0], 404)
    is_("a bad id is refused", call("POST", "/containers/a%2F..%2Fx/stop")[0] in (400, 404), True)
    is_("other paths are 404", call("GET", "/images/json")[0], 404)

    is_("stop works", call("POST", f"/containers/{STREAM}/stop")[0], 200)
    is_("it is stopped", state(STREAM), "exited")
    is_("start works", call("POST", f"/containers/{STREAM}/start")[0], 200)
    is_("it is running", state(STREAM), "running")
    is_("restart works", call("POST", f"/containers/{STREAM}/restart")[0], 200)
    is_("it is running again", state(STREAM), "running")

    asyncio.run(shell())
    if INSTANCE:
        asyncio.run(shell(INSTANCE, "an app instance (api-2, slop.role=api)"))
    print(f"{PASS} passed, {FAIL} failed")
    sys.exit(1 if FAIL else 0)


if __name__ == "__main__":
    main()
