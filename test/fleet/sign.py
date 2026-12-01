import hashlib
import hmac
import http.client
import json
import os
import sys
import time


def call(port, path, node, secret, body, source="127.0.0.1", ts=None, nonce=None, sig=None, method="POST", timeout=30):
    raw = json.dumps(body, separators=(",", ":")).encode()
    ts = str(int(time.time())) if ts is None else str(ts)
    nonce = nonce or os.urandom(16).hex()
    if sig is None:
        canon = f"{method}\n{path}\n{ts}\n{nonce}\n{hashlib.sha256(raw).hexdigest()}"
        sig = hmac.new(secret.encode(), canon.encode(), hashlib.sha256).hexdigest()
    headers = {"content-type": "application/json", "x-fleet-node": node, "x-fleet-ts": ts, "x-fleet-nonce": nonce, "x-fleet-sig": sig}
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout, source_address=(source, 0))
    c.request(method, path, body=raw, headers=headers)
    r = c.getresponse()
    return r.status, r.read().decode(), headers


def main():
    port, path, node, secret, body = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4], json.loads(sys.argv[5])
    mode = sys.argv[6] if len(sys.argv) > 6 else "good"
    if mode == "good":
        print(call(port, path, node, secret, body)[0])
    elif mode == "badsig":
        print(call(port, path, node, secret, body, sig="00" * 32)[0])
    elif mode == "stale":
        print(call(port, path, node, secret, body, ts=int(time.time()) - 120)[0])
    elif mode == "replay":
        s1, _, h = call(port, path, node, secret, body)
        s2, _, _ = call(port, path, node, secret, body, ts=h["x-fleet-ts"], nonce=h["x-fleet-nonce"], sig=h["x-fleet-sig"])
        print(f"{s1} {s2}")
    elif mode == "from2":
        print(call(port, path, node, secret, body, source="127.0.0.2")[0])
    elif mode == "unsigned":
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        c.request("POST", path, body=b"{}", headers={"content-type": "application/json"})
        print(c.getresponse().status)


if __name__ == "__main__":
    main()
