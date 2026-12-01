import json
import sys


def handlers(v, errors=False, inside=False):
    if isinstance(v, dict):
        if v.get("handler") == "reverse_proxy" and inside == errors:
            yield v
        for k, x in v.items():
            yield from handlers(x, errors, inside or k == "errors")
    elif isinstance(v, list):
        for x in v:
            yield from handlers(x, errors, inside)


def main():
    mode, port = sys.argv[1], sys.argv[2]
    raw = sys.stdin.read()
    try:
        config = json.loads(raw)
    except ValueError:
        print("unreadable")
        return
    found = []
    for h in handlers(config, errors=mode == "errors"):
        dials = [u.get("dial", "") for u in h.get("upstreams", [])]
        if any(d.rsplit(":", 1)[-1] == port for d in dials):
            found.append((h, dials))
    if mode in ("set", "errors"):
        print(" ".join(sorted({d for _, ds in found for d in ds})))
    elif mode == "order":
        for h, dials in found:
            print(" ".join(dials), (h.get("load_balancing") or {}).get("selection_policy", {}).get("policy", "-"))


if __name__ == "__main__":
    main()
