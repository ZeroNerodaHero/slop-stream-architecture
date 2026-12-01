#!/usr/bin/env python3
import argparse
import hashlib
import hmac
import json
import os
import platform
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
NODE_DIR = os.environ.get("SLOP_NODE_DIR", "/etc/slop-node")
IFACE = os.environ.get("SLOP_NODE_IFACE", "wg-slop")
PROJECT = "stream"
FILES = ["docker-compose.yml", "fleet/node.yml"]
GROUPS = [
    ("stateless", ["api", "chat", "events", "home"]),
    ("stats and control", ["agent", "agent-docker", "node-ctl", "ctl-docker"]),
    ("replicas", ["database-replica", "redis-replica"]),
    ("primary data", ["database", "redis", "s3"]),
]
NODE_SERVICES = {s for _, group in GROUPS for s in group}
ALWAYS = {"agent", "agent-docker", "node-ctl", "ctl-docker"}
TRUSTED_ONLY = {"api", "chat", "events", "home", "redis-replica", "database-replica"}
PRIMARY = {"database", "redis", "s3"}
WITH_SECRETS = {"api", "chat", "events", "home", "agent", "database-replica", "redis-replica"}
REPLICA_URL = "postgres://stream:{}@database-replica:5432/stream"
DRAIN_SECS = 30
ROUTED = {"api", "chat", "events", "home", "agent"}
FLEET_PORT = int(os.environ.get("SLOP_FLEET_PORT", "4400"))


def read_env(path):
    out = {}
    try:
        with open(path) as f:
            for line in f:
                line = line.rstrip("\n")
                if "=" in line and not line.startswith("#"):
                    k, v = line.split("=", 1)
                    out[k.strip()] = v
    except FileNotFoundError:
        pass
    return out


def write_private(path, text):
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path))
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


class Node:
    def __init__(self, dry=False):
        self.dry = dry
        self.pair = read_env(os.path.join(NODE_DIR, "pair.env"))
        if not self.pair.get("NODE_IP"):
            sys.exit(f"this machine is not paired ({NODE_DIR}/pair.env is missing). run ./scripts/pair.sh first")
        self.name = self.pair["NODE_NAME"]
        self.trusted = self.pair.get("NODE_TRUSTED") == "yes"
        self.replica = self.trusted and self.pair.get("NODE_REPLICA") == "yes"
        self.state = read_env(os.path.join(NODE_DIR, "node.env"))

    def chosen(self):
        raw = self.state.get("NODE_SERVICES", "")
        return [s for s in raw.split(",") if s] or sorted(ALWAYS)

    def env_text(self, services):
        env = {
            "NODE_NAME": self.name,
            "NODE_IP": self.pair["NODE_IP"],
            "HUB_IP": self.pair["HUB_IP"],
            "NODE_DIR": NODE_DIR,
            "CTL_CHECK_SOURCE": "0" if platform.system() == "Darwin" else "1",
        }
        try:
            with open(os.path.join(NODE_DIR, "ops_token")) as f:
                env["NODE_OPS_TOKEN"] = f.read().strip()
        except FileNotFoundError:
            pass
        for s in services:
            env.update(read_env(os.path.join(NODE_DIR, "secrets", f"{s}.env")))
        if "database-replica" in services:
            env["NODE_DATABASE_REPLICA_URL"] = REPLICA_URL.format(env.get("POSTGRES_PASSWORD", ""))
        return "".join(f"{k}={v}\n" for k, v in env.items())

    def compose(self, services, *args, capture=False):
        fd, path = tempfile.mkstemp(dir=NODE_DIR if os.access(NODE_DIR, os.W_OK) else None)
        try:
            with os.fdopen(fd, "w") as f:
                f.write(self.env_text(services))
            os.chmod(path, 0o600)
            cmd = ["docker", "compose", "-p", PROJECT, "--project-directory", ROOT]
            for f in FILES:
                cmd += ["-f", os.path.join(ROOT, f)]
            cmd += ["--env-file", path, *args]
            if self.dry and not capture:
                print("[dry-run]", " ".join(c if c != path else "<node env>" for c in cmd))
                return subprocess.CompletedProcess(cmd, 0, "", "")
            return subprocess.run(cmd, text=True, capture_output=capture)
        finally:
            os.unlink(path)

    def fleet(self, path, body):
        try:
            with open(os.path.join(NODE_DIR, "node_secret")) as f:
                secret = f.read().strip().encode()
        except FileNotFoundError:
            return False, "no node secret"
        raw = json.dumps(body, separators=(",", ":")).encode()
        ts = str(int(time.time()))
        nonce = os.urandom(16).hex()
        digest = hashlib.sha256(raw).hexdigest()
        sig = hmac.new(secret, f"POST\n{path}\n{ts}\n{nonce}\n{digest}".encode(), hashlib.sha256).hexdigest()
        url = f"http://{self.pair['HUB_IP']}:{FLEET_PORT}{path}"
        if self.dry:
            print(f"[dry-run] POST {url} {raw.decode()}")
            return True, "dry run"
        req = urllib.request.Request(url, data=raw, method="POST", headers={
            "content-type": "application/json",
            "x-fleet-node": self.name,
            "x-fleet-ts": ts,
            "x-fleet-nonce": nonce,
            "x-fleet-sig": sig,
        })
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return True, r.read().decode()
        except urllib.error.HTTPError as e:
            return False, f"{e.code} {e.read().decode()[:200]}"
        except (urllib.error.URLError, OSError) as e:
            return False, str(e)

    def register(self, services):
        ok, why = self.fleet("/node/register", {"services": sorted(set(services) & ROUTED)})
        if not ok:
            print(f"fleet didn't take the registration ({why}). the services run, but the hub won't send them traffic until it does")

    def defined(self):
        r = self.compose(sorted(ALWAYS), "config", "--services", capture=True)
        return set(r.stdout.split()) if r.returncode == 0 else set()

    def blocked(self, svc, allow_primary, defined):
        if svc not in NODE_SERVICES:
            return "not a node service: frontend, video, voice, relay and the rest stay on the hub"
        if svc not in defined:
            return "not in this version"
        if svc in TRUSTED_ONLY and not self.trusted:
            return "trusted nodes only"
        if svc == "database-replica" and not self.replica:
            return "a replica holds every password hash, so only a node invited with --trusted --replica runs one"
        if svc in PRIMARY and not allow_primary:
            return "needs --allow-primary"
        return None

    def pair_sh(self, *args):
        cmd = [os.path.join(ROOT, "scripts", "pair.sh"), *args]
        if self.dry:
            cmd.append("--dry-run")
        user = os.environ.get("SLOP_NODE_USER")
        if user and user != "root" and os.geteuid() == 0:
            cmd = ["sudo", "-u", user, *cmd]
        return subprocess.run(cmd).returncode == 0

    def apply(self, wanted, allow_primary=False, refresh=False):
        defined = self.defined()
        wanted = sorted(set(wanted) | ALWAYS)
        for s in wanted:
            why = self.blocked(s, allow_primary, defined)
            if why:
                sys.exit(f"can't run {s} here: {why}")
        before = set(self.chosen())
        for s in wanted:
            if s in PRIMARY and s not in before and not self.pair_sh("--primary", "claim", s):
                sys.exit(f"the hub refused the {s} primary: there can only be one")
        for s in wanted:
            if s in WITH_SECRETS and (refresh or not os.path.exists(os.path.join(NODE_DIR, "secrets", f"{s}.env"))):
                if not self.pair_sh("--fetch-secrets", s):
                    sys.exit(f"could not fetch what {s} needs from the hub")
        gone = sorted(before - set(wanted))
        if gone:
            self.stop(gone)
        r = self.compose(wanted, "up", "-d", "--no-deps", *wanted)
        if r.returncode != 0:
            sys.exit("docker compose up failed")
        self.register(wanted)
        for s in gone:
            if s in PRIMARY:
                self.pair_sh("--primary", "release", s)
        self.state["NODE_SERVICES"] = ",".join(wanted)
        if not self.dry:
            write_private(os.path.join(NODE_DIR, "node.env"), "".join(f"{k}={v}\n" for k, v in self.state.items()))
        print(f"running: {', '.join(wanted)}")

    def stop(self, services, off=False):
        if not services:
            return
        routed = sorted(set(services) & ROUTED - {"agent"})
        if off:
            ok, _ = self.fleet("/node/off", {})
        elif routed:
            ok, _ = self.fleet("/node/deregister", {"services": routed})
        else:
            ok = False
        if ok and routed and not self.dry:
            print(f"draining {', '.join(routed)}: the hub stopped sending new requests, waiting {DRAIN_SECS}s")
            time.sleep(DRAIN_SECS)
        print(f"stopping {', '.join(services)}")
        self.compose(services, "stop", "-t", str(DRAIN_SECS), *services)

    def stop_all(self):
        self.stop(self.chosen(), off=True)
        for s in self.chosen():
            if s in PRIMARY:
                self.pair_sh("--primary", "release", s)

    def handshake(self):
        try:
            r = subprocess.run(["wg", "show", IFACE, "latest-handshakes"], capture_output=True, text=True, timeout=5)
            if r.returncode != 0:
                return "tunnel down"
            out = r.stdout.split()
            t = int(out[1]) if len(out) > 1 else 0
            return f"{int(time.time()) - t}s ago" if t else "never"
        except (OSError, ValueError, subprocess.TimeoutExpired):
            return "tunnel down"

    def containers(self):
        r = self.compose(self.chosen(), "ps", "--all", "--format", "json", capture=True)
        rows = []
        for line in r.stdout.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                v = json.loads(line)
            except json.JSONDecodeError:
                continue
            rows.extend(v if isinstance(v, list) else [v])
        return {row.get("Service"): f"{row.get('State', '?')} {row.get('Health', '')}".strip() for row in rows}

    def status_lines(self):
        lines = [
            f"{self.name}  {self.pair['NODE_IP']}  {'trusted' if self.trusted else 'not trusted'}",
            f"tunnel to {self.pair['HUB_IP']}: last handshake {self.handshake()}",
            f"cpu {cpu_pct():.0f}%  ram {ram()}",
            "",
        ]
        ps = self.containers()
        for s in self.chosen():
            lines.append(f"  {s:<18} {ps.get(s, 'not running')}")
        return lines


def cpu_times():
    try:
        with open("/proc/stat") as f:
            v = [int(x) for x in f.readline().split()[1:9]]
        return sum(v), v[3] + v[4]
    except (OSError, ValueError, IndexError):
        return None


def cpu_pct():
    a = cpu_times()
    time.sleep(0.2)
    b = cpu_times()
    if not a or not b or b[0] == a[0]:
        return 0.0
    return 100.0 * (1 - (b[1] - a[1]) / (b[0] - a[0]))


def ram():
    m = {}
    try:
        with open("/proc/meminfo") as f:
            for line in f:
                k, v = line.split(":", 1)
                m[k] = int(v.split()[0]) * 1024
    except (OSError, ValueError):
        return "?"
    used = m.get("MemTotal", 0) - m.get("MemAvailable", 0)
    return f"{used / 2**30:.1f} / {m.get('MemTotal', 0) / 2**30:.1f} GiB"


def menu(node, allow_primary):
    import curses

    defined = node.defined()
    rows = []
    for group, names in GROUPS:
        if group == "primary data" and not allow_primary:
            continue
        rows.append(("group", group))
        rows.extend(("svc", n) for n in names)
    picked = set(node.chosen()) | ALWAYS
    result = {}

    def draw(scr):
        curses.curs_set(0)
        cur = next(i for i, r in enumerate(rows) if r[0] == "svc")
        msg = "space: pick   a: apply   s: status   q: quit"
        while True:
            scr.erase()
            h, w = scr.getmaxyx()
            scr.addnstr(0, 0, f"slop node: {node.name} ({node.pair['NODE_IP']})", w - 1, curses.A_BOLD)
            for i, (kind, val) in enumerate(rows):
                y = i + 2
                if y >= h - 2:
                    break
                if kind == "group":
                    scr.addnstr(y, 0, val, w - 1, curses.A_UNDERLINE)
                    continue
                why = node.blocked(val, allow_primary, defined)
                box = "[x]" if val in picked else "[ ]"
                text = f"  {box} {val}" + (f"  ({why})" if why else "") + ("  (always on)" if val in ALWAYS else "")
                attr = curses.A_REVERSE if i == cur else 0
                if why:
                    attr |= curses.A_DIM
                scr.addnstr(y, 0, text, w - 1, attr)
            scr.addnstr(h - 1, 0, msg, w - 1)
            k = scr.getch()
            svc_rows = [i for i, r in enumerate(rows) if r[0] == "svc"]
            if k in (curses.KEY_UP, ord("k")):
                cur = max([i for i in svc_rows if i < cur], default=cur)
            elif k in (curses.KEY_DOWN, ord("j")):
                cur = min([i for i in svc_rows if i > cur], default=cur)
            elif k == ord(" "):
                val = rows[cur][1]
                if val in ALWAYS or node.blocked(val, allow_primary, defined):
                    msg = f"{val} can't be changed here"
                else:
                    picked.symmetric_difference_update({val})
                    msg = "space: pick   a: apply   s: status   q: quit"
            elif k == ord("s"):
                scr.erase()
                for i, line in enumerate(node.status_lines()[: h - 2]):
                    scr.addnstr(i, 0, line, w - 1)
                scr.addnstr(h - 1, 0, "any key: back", w - 1)
                scr.getch()
            elif k == ord("a"):
                result["apply"] = sorted(picked)
                return
            elif k in (ord("q"), 27):
                return

    curses.wrapper(draw)
    if "apply" in result:
        node.apply(result["apply"], allow_primary)


def main():
    p = argparse.ArgumentParser(description="pick which services this paired machine runs (docs/fleet.md)")
    p.add_argument("--services", help="comma list, e.g. api,chat. agent is always on")
    p.add_argument("--status", action="store_true")
    p.add_argument("--stop-all", action="store_true")
    p.add_argument("--allow-primary", action="store_true", help="show database, redis and s3. the hub refuses a second primary")
    p.add_argument("--refresh-secrets", action="store_true", help="fetch every picked service's variables again")
    p.add_argument("--dry-run", action="store_true")
    a = p.parse_args()
    node = Node(dry=a.dry_run)
    if a.stop_all:
        node.stop_all()
    elif a.status:
        print("\n".join(node.status_lines()))
    elif a.services is not None:
        node.apply([s.strip() for s in a.services.split(",") if s.strip()], a.allow_primary, a.refresh_secrets)
    elif a.refresh_secrets:
        node.apply(node.chosen(), a.allow_primary, True)
    elif sys.stdin.isatty() and sys.stdout.isatty():
        menu(node, a.allow_primary)
    else:
        print("\n".join(node.status_lines()))
        print("\nno terminal: pass --services api,chat to pick, or --status")


if __name__ == "__main__":
    main()
