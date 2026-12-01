import asyncio
import base64
import hashlib
import hmac
import http.client
import json
import os
import struct
import subprocess
import sys
import time

import websockets

PORT = int(os.environ["FLEET_PORT"])
HOST = f"127.0.0.1:{PORT}"
ORIGIN = f"http://{HOST}"
PASSWORD = os.environ["ADMIN_PASSWORD"]
SECRET = os.environ["TOTP_SECRET"]
OPS = os.environ["OPS_TOKEN"]
TARGETS = os.environ["TARGETS_TOKEN"]
REGISTRY = os.environ["REGISTRY"]
STREAM = os.environ["CTL_STREAM"]
PROXY = os.environ["CTL_PROXY"]
PSQL = os.environ["PSQL"].split()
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


def totp(t=None):
    key = base64.b32decode(SECRET.upper() + "=" * (-len(SECRET) % 8))
    counter = int((t or time.time()) // 30)
    mac = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    o = mac[-1] & 15
    return f"{(struct.unpack('>I', mac[o:o + 4])[0] & 0x7FFFFFFF) % 1000000:06d}"


def call(method, path, body=None, cookie=None, csrf=None, host=HOST, origin=ORIGIN, headers=None):
    h = {"host": host}
    if origin:
        h["origin"] = origin
    if cookie:
        h["cookie"] = cookie
    if csrf:
        h["x-fleet-csrf"] = csrf
    if body is not None:
        h["content-type"] = "application/json"
    h.update(headers or {})
    c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=40)
    c.request(method, path, body=json.dumps(body) if body is not None else None, headers=h)
    r = c.getresponse()
    raw = r.read()
    try:
        data = json.loads(raw or b"null")
    except ValueError:
        data = raw.decode(errors="replace")
    return r.status, data, r.getheader("set-cookie") or ""


def sql(q):
    return subprocess.run([*PSQL, "-c", q], capture_output=True, text=True)


def login(code=None, password=PASSWORD, name="billy"):
    return call("POST", "/fleet/api/login", {"name": name, "password": password, "code": code or totp()})


async def shell(cookie, csrf):
    s, t, _ = call("POST", "/fleet/api/exec-ticket", {"machine": "pc1", "container": STREAM}, cookie=cookie, csrf=csrf)
    is_("a shell ticket comes back", s, 200)
    ticket = t["ticket"]
    url = f"ws://{HOST}/fleet/api/exec?ticket={ticket}"
    try:
        async with websockets.connect(url, additional_headers={"cookie": cookie}, origin=None):
            is_("a shell socket without the fleet origin is refused", "opened", "refused")
    except websockets.exceptions.InvalidStatus as e:
        is_("a shell socket without the fleet origin is refused", e.response.status_code, 403)
    s, t, _ = call("POST", "/fleet/api/exec-ticket", {"machine": "pc1", "container": STREAM}, cookie=cookie, csrf=csrf)
    ticket = t["ticket"]
    url = f"ws://{HOST}/fleet/api/exec?ticket={ticket}"
    async with websockets.connect(url, additional_headers={"cookie": cookie}, origin=ORIGIN) as ws:
        await ws.send(json.dumps({"resize": {"cols": 90, "rows": 20}}))
        await ws.send(b"echo admin-$((40+2))\n")
        seen = b""
        deadline = time.time() + 15
        while time.time() < deadline and b"admin-42" not in seen:
            try:
                m = await asyncio.wait_for(ws.recv(), timeout=2)
            except asyncio.TimeoutError:
                continue
            seen += m if isinstance(m, bytes) else m.encode()
        is_("the browser shell reaches the container through node-ctl", b"admin-42" in seen, True)
        await ws.send(b"exit\n")
        try:
            await asyncio.wait_for(ws.recv(), timeout=5)
        except Exception:
            pass
    s, t, _ = call("POST", "/fleet/api/exec-ticket", {"machine": "pc1", "container": PROXY}, cookie=cookie, csrf=csrf)
    proxy_url = f"ws://{HOST}/fleet/api/exec?ticket={t['ticket']}"
    seen = b""
    async with websockets.connect(proxy_url, additional_headers={"cookie": cookie}, origin=ORIGIN) as ws:
        await ws.send(b"echo pwned-$((40+2))\n")
        deadline = time.time() + 15
        while time.time() < deadline:
            try:
                m = await asyncio.wait_for(ws.recv(), timeout=2)
            except asyncio.TimeoutError:
                continue
            except websockets.exceptions.ConnectionClosed:
                break
            seen += m if isinstance(m, bytes) else m.encode()
    is_("a shell into the docker socket proxy is refused by node-ctl", (b"pwned-42" in seen, b"refused" in seen), (False, True))
    try:
        async with websockets.connect(url, additional_headers={"cookie": cookie}, origin=ORIGIN):
            is_("a ticket works once", "opened", "refused")
    except websockets.exceptions.InvalidStatus as e:
        is_("a ticket works once", e.response.status_code, 403)
    try:
        async with websockets.connect(url.replace(ticket, "0" * len(ticket)), additional_headers={"cookie": cookie}, origin=ORIGIN):
            is_("a made-up ticket is refused", "opened", "refused")
    except websockets.exceptions.InvalidStatus as e:
        is_("a made-up ticket is refused", e.response.status_code, 403)


def main():
    s, me, _ = call("GET", "/fleet/api/me")
    is_("me says fleet, nobody logged in", (s, me.get("fleet"), me.get("name")), (200, True, None))
    is_("a wrong Host header is refused (dns rebinding)", call("GET", "/fleet/api/me", host="evil.example:14410")[0], 403)
    is_("login from another origin is refused", call("POST", "/fleet/api/login", {"name": "billy", "password": PASSWORD, "code": totp()}, origin="http://evil.example")[0], 403)
    is_("the page itself is served", call("GET", "/fleet")[0], 200)
    is_("no session, no machines", call("GET", "/fleet/api/machines")[0], 401)

    code = totp()
    s, body, cookie_hdr = login(code)
    is_("billy logs in with password and code", s, 200)
    is_("the cookie is HttpOnly and SameSite=Strict", ("HttpOnly" in cookie_hdr, "SameSite=Strict" in cookie_hdr), (True, True))
    cookie = cookie_hdr.split(";")[0]
    csrf = body["csrf"] if isinstance(body, dict) else ""
    is_("the same code can't log in twice", login(code)[0], 401)
    is_("a wrong password is refused", login(password="nope-nope-nope")[0], 401)
    is_("a wrong code is refused", login(code="000000" if totp() != "000000" else "111111")[0], 401)
    is_("a name outside ADMIN_NAMES is refused", login(name="mallory")[0], 401)

    s, m, _ = call("GET", "/fleet/api/machines", cookie=cookie)
    is_("machines are listed", (s, [x["name"] for x in m.get("machines", [])] if isinstance(m, dict) else m), (200, ["pc1"]))
    s, c, _ = call("GET", "/fleet/api/machines/pc1/containers", cookie=cookie)
    names = [x["name"] for x in c.get("containers", [])] if isinstance(c, dict) else c
    is_("containers come from node-ctl", (s, sorted(names)), (200, sorted([STREAM, PROXY])))
    shells = {x["name"]: x.get("shell") for x in c.get("containers", [])} if isinstance(c, dict) else {}
    is_("only the app container offers a shell, not the socket proxy", (shells.get(STREAM), shells.get(PROXY)), (True, False))
    is_("restart without the csrf header is refused", call("POST", f"/fleet/api/machines/pc1/containers/{STREAM}/restart", cookie=cookie)[0], 403)
    is_("restart from another origin is refused", call("POST", f"/fleet/api/machines/pc1/containers/{STREAM}/restart", cookie=cookie, csrf=csrf, origin="http://evil.example")[0], 403)
    is_("restart with session, origin and csrf works", call("POST", f"/fleet/api/machines/pc1/containers/{STREAM}/restart", cookie=cookie, csrf=csrf)[0], 200)
    is_("kill is not a thing", call("POST", f"/fleet/api/machines/pc1/containers/{STREAM}/kill", cookie=cookie, csrf=csrf)[0], 404)
    is_("an unknown machine is refused", call("GET", "/fleet/api/machines/nope/containers", cookie=cookie)[0], 404)

    asyncio.run(shell(cookie, csrf))

    is_("stats-targets needs the token", call("GET", "/stats-targets")[0], 401)
    is_("stats-targets refuses a wrong token", call("GET", "/stats-targets", headers={"authorization": "Bearer nope"})[0], 401)
    is_("stats-targets refuses the hub's OPS_TOKEN: it has its own", call("GET", "/stats-targets", headers={"authorization": f"Bearer {OPS}"})[0], 401)
    s, t, _ = call("GET", "/stats-targets", headers={"authorization": f"Bearer {TARGETS}"})
    is_("stats-targets lists each node's agent", (s, [(x["name"], x["url"]) for x in t] if isinstance(t, list) else t), (200, [("pc1", "http://127.0.0.1:4300")]))
    is_("rolls needs a token", call("GET", "/rolls")[0], 401)
    is_("rolls refuses a wrong token", call("GET", "/rolls", headers={"authorization": "Bearer nope"})[0], 401)
    s, r, _ = call("GET", "/rolls", headers={"authorization": f"Bearer {TARGETS}"})
    is_("rolls answers the monitor's token with active, recent and draining", (s, sorted(r) if isinstance(r, dict) else r), (200, ["active", "draining", "recent"]))
    is_("and the hub's OPS_TOKEN", call("GET", "/rolls", headers={"authorization": f"Bearer {OPS}"})[0], 200)
    os.rename(REGISTRY, REGISTRY + ".hidden")
    try:
        is_("an unreadable registry is a 503, not an empty list", call("GET", "/stats-targets", headers={"authorization": f"Bearer {TARGETS}"})[0], 503)
        is_("machines say 503 too", call("GET", "/fleet/api/machines", cookie=cookie)[0], 503)
    finally:
        os.rename(REGISTRY + ".hidden", REGISTRY)
    is_("the list is back once the registry reads again", call("GET", "/stats-targets", headers={"authorization": f"Bearer {TARGETS}"})[0], 200)

    time.sleep(1)
    kinds = sql("SELECT string_agg(DISTINCT kind, ',' ORDER BY kind) FROM fleet_audit").stdout.strip()
    is_("the audit log has logins, the action and the shell", all(k in kinds.split(",") for k in ["login", "login-failed", "action", "shell-start", "input", "shell-end"]), True)
    is_("the audit log recorded the keys typed", "admin-" in sql("SELECT string_agg(convert_from(data, 'UTF8'), '') FROM fleet_audit WHERE kind = 'input'").stdout, True)
    is_("the refused proxy shell is in the audit log", sql(f"SELECT count(*) FROM fleet_audit WHERE kind = 'shell-end' AND container = '{PROXY}' AND detail = 'node-ctl refused'").stdout.strip(), "1")
    is_("audit rows can't be changed", sql("UPDATE fleet_audit SET who = 'x'").returncode != 0, True)
    is_("audit rows can't be deleted", sql("DELETE FROM fleet_audit").returncode != 0, True)
    is_("the audit table can't be emptied", sql("TRUNCATE fleet_audit").returncode != 0, True)

    is_("logout works", call("POST", "/fleet/api/logout", cookie=cookie, csrf=csrf)[0], 200)
    is_("the old cookie is dead after logout", call("GET", "/fleet/api/machines", cookie=cookie)[0], 401)

    login(code="000000" if totp() != "000000" else "111111")
    is_("after 5 misses even the right password and code wait 15 minutes", login(code=totp(time.time() + 30))[0], 429)

    print(f"{PASS} passed, {FAIL} failed")
    sys.exit(1 if FAIL else 0)


if __name__ == "__main__":
    main()
