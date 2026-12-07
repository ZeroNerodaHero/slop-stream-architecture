#!/usr/bin/env python3
import argparse
import hashlib
import hmac
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import replicas

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
NODE_DIR = os.environ.get("SLOP_NODE_DIR", "/etc/slop-node")
IFACE = os.environ.get("SLOP_NODE_IFACE", "wg-slop")
PROJECT = "stream"
FILES = ["docker-compose.yml", "fleet/node.yml"]
CORE_FILE = "fleet/node-core.yml"
GROUPS = [
    ("stateless", ["api", "chat", "events", "home"]),
    ("restream", ["relay"]),
    ("fake streams", ["dummy"]),
    ("stats and control", ["agent", "agent-docker", "node-ctl", "ctl-docker"]),
    ("replicas", ["database-replica", "redis-replica"]),
    ("primary data", ["database", "redis", "s3"]),
]
NODE_SERVICES = {s for _, group in GROUPS for s in group}
ALWAYS = {"agent", "agent-docker", "node-ctl", "ctl-docker"}
TRUSTED_ONLY = {"api", "chat", "events", "home", "relay", "dummy", "redis-replica", "database-replica"}
PRIMARY = {"database", "redis", "s3"}
WITH_SECRETS = {"api", "chat", "events", "home", "relay", "agent", "database-replica", "redis-replica"}
REPLICA_URL = "postgres://stream:{}@database-replica:5432/stream"
DRAIN_SECS = 30
WANTED = os.path.join(NODE_DIR, "wanted", "registration.json")
ROUTED = {"api", "chat", "events", "home", "relay", "agent"}
FLEET_PORT = int(os.environ.get("SLOP_FLEET_PORT", "4400"))
DOCKER = os.environ.get("SLOP_DOCKER", "docker")
RELAY_VARS = ("RELAY_PUBLIC_IP", "RELAY_BIND_IP")
RELAY_MODES = ("hub", "direct")
RELAY_UDP = 8189
IP_CHECK_URL = os.environ.get("SLOP_IP_CHECK_URL", "https://api.ipify.org")
IP_CHECK_EVERY = 300
TAG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
CRON_CHECK_IP = "/etc/cron.d/slop-node-check-ip"
DUMMY_VARS = ("DUMMY_STREAMS", "DUMMY_TEXT", "DUMMY_RESOLUTION", "DUMMY_GROUP", "DUMMY_FPS")
DUMMY_MAX = 20
REPLICAS_FILE = os.path.join(NODE_DIR, "replicas.json")
ROLL_FILE = os.environ.get("SLOP_ROLL_FILE") or os.path.join(ROOT, ".roll.json")
REPLICABLE = replicas.REPLICABLE
ROLL_WORD = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
HEALTH_URL = os.environ.get("SLOP_NODE_HEALTH", "")
FORCE_GRACE = "7"


def roll_times():
    t = {"stop": float(DRAIN_SECS), "drain_api": 10.0, "drain": 3.0, "ready": 90.0, "soak": 5.0, "wait": 120.0, "retry": 5.0, "done": 60.0, "poll": 1.0}
    for part in os.environ.get("SLOP_ROLL_TIMES", "").split(","):
        k, _, v = part.partition("=")
        try:
            if k.strip() in t:
                t[k.strip()] = float(v)
        except ValueError:
            pass
    return t


TIMES = roll_times()


class Unreadable(dict):
    def __init__(self, path, why):
        super().__init__()
        self.path = path
        self.why = why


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
    except PermissionError:
        return Unreadable(path, "needs root")
    return out


def git(*args):
    try:
        r = subprocess.run(["git", "-c", f"safe.directory={ROOT}", "-C", ROOT, *args], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return ""
    return r.stdout.strip() if r.returncode == 0 else ""


def registry_from_remote(url):
    m = re.match(r"^(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)([^/]+)/", url.strip())
    return f"ghcr.io/{m.group(1).lower()}/" if m else ""


def image_paths():
    try:
        with open(os.path.join(ROOT, "image-paths")) as f:
            lines = [line.rstrip() for line in f.read().replace("\r", "").splitlines()]
    except FileNotFoundError:
        return []
    return [line for line in lines if line.strip() and not line.lstrip().startswith("#")]


def image_commit():
    paths = image_paths()
    return git("log", "-1", "--format=%h", "--abbrev=7", "--", *paths) if paths else ""


def docker_problem():
    if not shutil.which(DOCKER):
        return "docker is not installed. on debian or ubuntu: sudo apt-get install docker.io, then the compose plugin (docker-compose-v2 on ubuntu, docker-compose on debian)"
    try:
        if subprocess.run([DOCKER, "compose", "version"], capture_output=True, timeout=15).returncode != 0:
            return "docker compose is missing. on ubuntu: sudo apt-get install docker-compose-v2. on debian: sudo apt-get install docker-compose"
        if subprocess.run([DOCKER, "info", "--format", "{{.ServerVersion}}"], capture_output=True, timeout=15).returncode != 0:
            return "the docker daemon is not running. sudo systemctl enable --now docker"
    except (OSError, subprocess.TimeoutExpired):
        return "docker does not answer. sudo systemctl restart docker"
    return None


def ipv4(text):
    parts = (text or "").strip().split(".")
    if len(parts) != 4 or not all(p.isdigit() and len(p) <= 3 and int(p) <= 255 and (p == "0" or not p.startswith("0")) for p in parts):
        return None
    return ".".join(parts)


def relay_ip_problem(key, value, node_ip):
    ip = ipv4(value)
    if not ip:
        return f"{key} must be an ipv4 address, got '{value}'"
    first = int(ip.split(".")[0])
    if ip == "0.0.0.0" or first in (0, 127) or first >= 224:
        return f"{key} can't be {ip}"
    if ip == node_ip or ip.startswith("10.66."):
        return f"{key} can't be a wireguard address ({ip})"
    return None


def dummy_problem(key, value):
    v = (value or "").strip()
    if key == "DUMMY_STREAMS":
        if not v.isdigit() or int(v) > DUMMY_MAX:
            return f"--dummy-streams takes 0 to {DUMMY_MAX}, got '{value}'"
    elif key == "DUMMY_TEXT":
        if len(v) > 48 or not re.match(r"^[A-Za-z0-9 .!?_-]*$", v):
            return f"--dummy-text takes up to 48 letters, digits, spaces and . ! ? _ -, got '{value}'"
    elif key == "DUMMY_RESOLUTION":
        if v and not re.match(r"^((240|360|480|720|1080)p?|[0-9]{2,4}x[0-9]{2,4})$", v.lower()):
            return f"--dummy-resolution takes 240p 360p 480p 720p 1080p or WxH, got '{value}'"
    elif key == "DUMMY_GROUP":
        if not re.match(r"^[a-z0-9]{0,12}$", v.lower()):
            return f"--dummy-group takes up to 12 letters and digits, got '{value}'"
    elif key == "DUMMY_FPS":
        if v and (not v.isdigit() or not 5 <= int(v) <= 30):
            return f"--dummy-fps takes 5 to 30, got '{value}'"
    return None


def dummy_clean(key, value):
    v = " ".join((value or "").split())
    return v.lower() if key in ("DUMMY_RESOLUTION", "DUMMY_GROUP") else v


def public_ipv4(url=IP_CHECK_URL, timeout=5):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"user-agent": "curl/8"}), timeout=timeout) as r:
            return ipv4(r.read(64).decode(errors="replace"))
    except (urllib.error.URLError, OSError, ValueError):
        return None


def kv_lines(text):
    out = {}
    for line in text.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip()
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
        self.images, self.tag = self.resolve_images()

    def resolve_images(self):
        images = os.environ.get("IMAGES") or self.state.get("IMAGES") or registry_from_remote(git("remote", "get-url", "origin"))
        hub_tag = self.state.get("HUB_TAG", "")
        tag = os.environ.get("TAG") or self.state.get("TAG") or (hub_tag if TAG_RE.match(hub_tag) else "") or image_commit() or "latest"
        if images and not images.endswith("/"):
            images += "/"
        return images, tag

    def dummy_group(self):
        return self.state.get("DUMMY_GROUP") or "node" + self.pair["NODE_IP"].rsplit(".", 1)[-1]

    def dummy_streams(self):
        v = self.state.get("DUMMY_STREAMS", "")
        return int(v) if v.isdigit() else 0

    def dummy_line(self):
        res = self.state.get("DUMMY_RESOLUTION") or "240p"
        text = self.state.get("DUMMY_TEXT") or "(no text)"
        fps = f"  {self.state['DUMMY_FPS']} fps" if self.state.get("DUMMY_FPS") else ""
        return f"dummy: {self.dummy_streams()} stream(s) dummy-{self.dummy_group()}-*  {res}  {text}{fps}"

    def image(self):
        return f"{self.images}stream-api:{self.tag}"

    def save_state(self):
        if not self.dry:
            write_private(os.path.join(NODE_DIR, "node.env"), "".join(f"{k}={v}\n" for k, v in self.state.items()))

    def chosen(self):
        raw = self.state.get("NODE_SERVICES", "")
        return [s for s in raw.split(",") if s] or sorted(ALWAYS)

    def env_text(self, services, extra=None):
        env = {
            "NODE_NAME": self.name,
            "NODE_IP": self.pair["NODE_IP"],
            "HUB_IP": self.pair["HUB_IP"],
            "NODE_DIR": NODE_DIR,
            "CTL_CHECK_SOURCE": "0" if platform.system() == "Darwin" else "1",
            "IMAGES": self.images,
            "TAG": self.tag,
        }
        try:
            with open(os.path.join(NODE_DIR, "ops_token")) as f:
                env["NODE_OPS_TOKEN"] = f.read().strip()
        except FileNotFoundError:
            pass
        relay = self.relay_env() if "relay" in services else {}
        for key in RELAY_VARS:
            env[key] = relay.get(key) or self.pair["NODE_IP"]
        env["RELAY_INTERFACE_IPS"] = relay.get("RELAY_INTERFACE_IPS", "true")
        for s in services:
            env.update(read_env(os.path.join(NODE_DIR, "secrets", f"{s}.env")))
        if "dummy" in services:
            env.update(read_env(os.path.join(NODE_DIR, "secrets", "api.env")))
            env["NODE_DUMMY_STREAMS"] = str(self.dummy_streams())
            env["NODE_DUMMY_TEXT"] = self.state.get("DUMMY_TEXT", "")
            env["NODE_DUMMY_RESOLUTION"] = self.state.get("DUMMY_RESOLUTION", "")
            env["NODE_DUMMY_GROUP"] = self.dummy_group()
            env["NODE_DUMMY_FPS"] = self.state.get("DUMMY_FPS", "")
        if self.local_data(services):
            env.update(read_env(os.path.join(NODE_DIR, "secrets", "api.env")))
        if "database-replica" in services:
            env["NODE_DATABASE_REPLICA_URL"] = REPLICA_URL.format(env.get("POSTGRES_PASSWORD", ""))
        env.update(extra or {})
        return "".join(f"{k}={v}\n" for k, v in env.items())

    def local_data(self, services=()):
        return bool(PRIMARY & (set(services) | set(self.chosen())))

    def base_files(self, services=()):
        names = FILES + ([CORE_FILE] if self.local_data(services) and os.path.exists(os.path.join(ROOT, CORE_FILE)) else [])
        return [os.path.join(ROOT, f) for f in names]

    def files(self, services=()):
        out = self.base_files(services)
        if os.path.exists(REPLICAS_FILE):
            out.append(REPLICAS_FILE)
        return out

    def compose(self, services, *args, capture=False, env=None):
        if not self.dry and os.access(NODE_DIR, os.W_OK):
            os.makedirs(os.path.dirname(WANTED), mode=0o700, exist_ok=True)
        fd, path = tempfile.mkstemp(dir=NODE_DIR if os.access(NODE_DIR, os.W_OK) else None)
        try:
            with os.fdopen(fd, "w") as f:
                f.write(self.env_text(services, env))
            os.chmod(path, 0o600)
            cmd = ["docker", "compose", "-p", PROJECT, "--project-directory", ROOT]
            for f in self.files(services):
                cmd += ["-f", f]
            cmd += ["--env-file", path, *args]
            if self.dry and not capture:
                print("[dry-run]", " ".join(c if c != path else "<node env>" for c in cmd))
                return subprocess.CompletedProcess(cmd, 0, "", "")
            return subprocess.run(cmd, text=True, capture_output=capture)
        finally:
            os.unlink(path)

    def fleet(self, path, body):
        code, text = self.fleet_call(path, body)
        if code is not None and 200 <= code < 300:
            return True, text
        return False, f"{code} {text}" if code is not None else text

    def fleet_call(self, path, body, timeout=5):
        try:
            with open(os.path.join(NODE_DIR, "node_secret")) as f:
                secret = f.read().strip().encode()
        except FileNotFoundError:
            return None, "no node secret"
        raw = json.dumps(body, separators=(",", ":")).encode()
        ts = str(int(time.time()))
        nonce = os.urandom(16).hex()
        digest = hashlib.sha256(raw).hexdigest()
        sig = hmac.new(secret, f"POST\n{path}\n{ts}\n{nonce}\n{digest}".encode(), hashlib.sha256).hexdigest()
        url = f"http://{self.pair['HUB_IP']}:{FLEET_PORT}{path}"
        if self.dry:
            print(f"[dry-run] POST {url} {raw.decode()}")
            return 200, "{}"
        req = urllib.request.Request(url, data=raw, method="POST", headers={
            "content-type": "application/json",
            "x-fleet-node": self.name,
            "x-fleet-ts": ts,
            "x-fleet-nonce": nonce,
            "x-fleet-sig": sig,
        })
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.status, r.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode()[:200]
        except (urllib.error.URLError, OSError) as e:
            return None, str(e)

    def counts(self):
        try:
            return replicas.parse_counts(self.state.get("REPLICAS", ""))
        except ValueError:
            return {}

    def count(self, svc):
        return self.counts().get(svc, 1) if svc in REPLICABLE else 1

    def instances(self, svc):
        return [replicas.instance_name(svc, i) for i in range(1, self.count(svc) + 1)]

    def compose_names(self, services):
        out = []
        for s in services:
            out += self.instances(s) if s in REPLICABLE else [s]
        return out

    def set_replicas(self, text):
        try:
            counts = replicas.parse_counts(text)
        except ValueError as e:
            sys.exit(f"--replicas: {e}")
        merged = {**self.counts(), **counts}
        self.state["REPLICAS"] = replicas.counts_text(merged)
        if not any(n > 1 for n in merged.values()):
            self.state.pop("REPLICAS", None)
        self.save_state()
        total = sum(merged.get(s, 1) for s in REPLICABLE if s in self.chosen())
        cores = os.cpu_count() or 1
        if total > cores:
            print(f"note: {total} app instances on {cores} cores. each wants about a core under load, and argon2 and ffmpeg caps are per instance")
        print(f"instances: {self.replicas_line()}")

    def replicas_line(self):
        return ", ".join(f"{s} {self.count(s)}" for s in REPLICABLE)

    def write_replicas(self, services=()):
        if self.dry:
            print(f"[dry-run] write {REPLICAS_FILE}: {replicas.counts_text(self.counts()) or 'one of each'}")
            return
        try:
            replicas.build("docker", PROJECT, ROOT, self.base_files(services), self.counts(), True, REPLICAS_FILE)
        except (ValueError, RuntimeError, OSError) as e:
            sys.exit(f"couldn't write {REPLICAS_FILE}: {e}")

    def want_registration(self, services):
        body = {"services": sorted(set(services) & ROUTED)}
        counts = {s: self.count(s) for s in body["services"] if s in REPLICABLE}
        if counts:
            body["replicas"] = counts
        if not self.dry:
            write_private(WANTED, json.dumps(body, separators=(",", ":")) + "\n")
        return body

    def forget_registration(self):
        if not self.dry and os.path.exists(WANTED):
            os.unlink(WANTED)

    def register(self, services):
        body = self.want_registration(services)
        ok, why = self.fleet("/node/register", body)
        if not ok:
            print(f"fleet didn't take the registration ({why}). the services run, but the hub won't send them traffic until it does")
            return
        try:
            reply = json.loads(why)
        except ValueError:
            reply = {}
        if any(n > 1 for n in body.get("replicas", {}).values()) and isinstance(reply, dict) and "replicas" not in reply:
            print("the hub's fleet is older: only the first instance of each service gets traffic. deploy the hub first")

    def defined(self):
        try:
            r = self.compose(sorted(ALWAYS), "config", "--services", capture=True)
        except OSError:
            return set()
        return set(r.stdout.split()) if r.returncode == 0 else set()

    def untrusted_fix(self):
        return (f"this machine joined NOT TRUSTED. to trust it: here ./scripts/pair.sh --unpair, on your own computer "
                f"./scripts/pair.sh --invite {self.name} --trusted, then here ./scripts/pair.sh --join <the new token>")

    def blocked(self, svc, allow_primary, defined):
        if svc not in NODE_SERVICES:
            return "not a node service: frontend, video, voice and the rest stay on the hub"
        if svc not in defined:
            return "not in this version"
        if svc in TRUSTED_ONLY and not self.trusted:
            return "trusted nodes only"
        if svc == "relay":
            why = self.relay_problem()
            if why:
                return why
        if svc == "dummy" and self.dummy_streams() < 1:
            return "set --dummy-streams first"
        if svc == "database-replica" and not self.replica:
            return "a replica holds every password hash, so only a node invited with --trusted --replica runs one"
        if svc in PRIMARY and not allow_primary:
            return "needs --allow-primary"
        return None

    def relay_mode(self):
        mode = self.state.get("RELAY_MODE", "")
        if mode in RELAY_MODES:
            return mode
        return "direct" if all(self.state.get(k) for k in RELAY_VARS) else "hub"

    def relay_hub_ip(self):
        return ipv4(self.state.get("RELAY_HUB_IP", "")) or ipv4(self.pair.get("HUB_ENDPOINT", ""))

    def relay_problem(self):
        node_ip = self.pair.get("NODE_IP", "")
        if self.relay_mode() == "hub":
            ip = self.relay_hub_ip()
            if not ip:
                return "via the hub needs the hub's public ipv4, and HUB_ENDPOINT isn't one: --relay-via-hub <ip>"
            return relay_ip_problem("the hub's public ip", ip, node_ip)
        if not all(self.state.get(k) for k in RELAY_VARS):
            return "direct needs --relay-public-ip and --relay-bind-ip (a router port forward), or --relay-via-hub"
        for k in RELAY_VARS:
            why = relay_ip_problem(k, self.state[k], node_ip)
            if why:
                return why
        return None

    def relay_env(self):
        if self.relay_mode() == "hub":
            return {"RELAY_PUBLIC_IP": self.relay_hub_ip() or "", "RELAY_BIND_IP": self.pair["NODE_IP"], "RELAY_INTERFACE_IPS": "false"}
        return {"RELAY_PUBLIC_IP": self.state.get("RELAY_PUBLIC_IP", ""), "RELAY_BIND_IP": self.state.get("RELAY_BIND_IP", ""), "RELAY_INTERFACE_IPS": "true"}

    def relay_line(self):
        if self.relay_mode() == "hub":
            ip = self.relay_hub_ip() or "?"
            return (f"relay: via the hub. streamers send to {ip}:{RELAY_UDP}/udp, the hub forwards it over the tunnel, no router port forward. "
                    f"on the hub: sudo slop-fleet-hub relay-forward {self.name}")
        return (f"relay: direct. streamers send to {self.state.get('RELAY_PUBLIC_IP') or '?'}:{RELAY_UDP}/udp, "
                f"the router forwards it to {self.state.get('RELAY_BIND_IP') or '?'}")

    def leak_rule(self):
        return ["DOCKER-USER", "-p", "udp", "-m", "udp", "--sport", str(RELAY_UDP), "!", "-o", IFACE, "-j", "DROP"]

    def sync_relay_firewall(self):
        if platform.system() != "Linux" or os.geteuid() != 0 or not shutil.which("iptables"):
            return
        want = self.state.get("RELAY_MODE") == "hub"
        try:
            have = subprocess.run(["iptables", "-w", "-C", *self.leak_rule()], capture_output=True, timeout=10).returncode == 0
        except (OSError, subprocess.TimeoutExpired):
            have = not want
        if want != have and not self.pair_sh("--firewall"):
            print("couldn't rewrite the tunnel firewall. run: sudo ./scripts/pair.sh --firewall")

    def set_relay_mode(self, mode, hub_ip=None):
        if mode not in RELAY_MODES:
            sys.exit(f"relay mode is hub or direct, got '{mode}'")
        if hub_ip is not None:
            why = relay_ip_problem("--relay-via-hub", hub_ip, self.pair["NODE_IP"])
            if why:
                sys.exit(why)
            self.state["RELAY_HUB_IP"] = ipv4(hub_ip)
        self.state["RELAY_MODE"] = mode
        why = self.relay_problem()
        if why:
            sys.exit(why)
        self.save_state()
        self.sync_relay_firewall()
        print(self.relay_line())
        if "relay" in self.chosen():
            print("r on relay (or --start) applies it")

    def toggle_relay_mode(self):
        if self.relay_mode() == "hub":
            if not all(self.state.get(k) for k in RELAY_VARS):
                sys.exit("direct needs a router port forward: ./scripts/slop-node --relay-public-ip auto --relay-bind-ip <lan ip>. staying via the hub")
            self.set_relay_mode("direct")
        else:
            self.set_relay_mode("hub")
        if "relay" in self.chosen():
            self.restart("relay")

    def pair_sh(self, *args, capture=False, env=None):
        cmd = [os.path.join(ROOT, "scripts", "pair.sh"), *args]
        if self.dry:
            cmd.append("--dry-run")
        user = os.environ.get("SLOP_NODE_USER")
        if user and user != "root" and os.geteuid() == 0 and not capture:
            cmd = ["sudo", "-u", user, *cmd]
        if capture:
            try:
                return subprocess.run(cmd, capture_output=True, text=True, timeout=30, env={**os.environ, **(env or {})})
            except (OSError, subprocess.TimeoutExpired):
                return None
        return subprocess.run(cmd).returncode == 0

    def apply(self, wanted, allow_primary=False, refresh=False, roll=True, force=False):
        problem = docker_problem()
        if problem and not self.dry:
            sys.exit(problem)
        if not self.images:
            sys.exit("can't tell where the images live: the git remote is not on github. pass --images <registry>/<owner>/")
        defined = self.defined()
        wanted = sorted(set(wanted) | ALWAYS)
        for s in wanted:
            why = self.blocked(s, allow_primary, defined)
            if why:
                if s in TRUSTED_ONLY and not self.trusted:
                    why = f"{why}. {self.untrusted_fix()}"
                sys.exit(f"can't run {s} here: {why}")
        self.follow_hub_tag()
        if "relay" in wanted and "api" not in wanted:
            sys.exit("can't run relay here: it asks this machine's api for grants and stream keys, so pick api too")
        if "dummy" in wanted and not {"api", "chat"} <= set(wanted):
            sys.exit("can't run dummy here: it goes live through this machine's api and talks through its chat, so pick api and chat too")
        before = set(self.chosen())
        for s in wanted:
            if s in PRIMARY and s not in before and not self.pair_sh("--primary", "claim", s):
                sys.exit(f"the hub refused the {s} primary: there can only be one")
        for s in wanted:
            if s in WITH_SECRETS and (refresh or not os.path.exists(os.path.join(NODE_DIR, "secrets", f"{s}.env"))):
                if not self.pair_sh("--fetch-secrets", s):
                    sys.exit(f"could not fetch what {s} needs from the hub")
        if "dummy" in wanted and not self.dry and not read_env(os.path.join(NODE_DIR, "secrets", "api.env")).get("DUMMY_PASSWORD", "").strip():
            sys.exit("can't run dummy here: the hub handed api no DUMMY_PASSWORD. set it in the hub's .env, then --refresh-secrets")
        if "relay" in wanted and self.state.get("RELAY_MODE") != self.relay_mode():
            self.state["RELAY_MODE"] = self.relay_mode()
            self.save_state()
        if "relay" in wanted:
            self.sync_relay_firewall()
        gone = sorted(before - set(wanted))
        if gone:
            self.stop(gone)
        self.shrink(wanted, force)
        self.write_replicas(wanted)
        ps = self.container_rows()
        fresh, rolled = [], []
        for name in self.compose_names(wanted):
            base, i = instance_of(name)
            if base in REPLICABLE and roll and (ps.get(name) or {}).get("State") == "running":
                rolled.append((base, i))
            else:
                fresh.append(name)
        self.check_ports([n for n in fresh if instance_of(n)[0] in REPLICABLE and n not in ps])
        extra = ["pages"] if "api" in wanted and "pages" in defined else []
        r = self.compose(wanted, "up", "-d", "--no-deps", "--no-build", *extra, *fresh)
        if r.returncode != 0:
            sys.exit(f"docker compose up failed. the images are {self.images}stream-<x>:{self.tag}: 'manifest unknown' means that tag isn't pushed, pass --tag <the hub's tag>")
        self.register(wanted)
        for s in gone:
            if s in PRIMARY:
                self.pair_sh("--primary", "release", s)
        self.state["NODE_SERVICES"] = ",".join(wanted)
        self.save_state()
        self.cron_check_ip("relay" in wanted and self.relay_mode() == "direct")
        changed = self.changed(rolled, wanted)
        if changed:
            self.roll(changed, force)
        elif rolled:
            print("every app instance already runs what it should, nothing to roll")
        print(f"running: {', '.join(wanted)}")
        if any(self.count(s) > 1 for s in wanted):
            print(f"instances: {self.replicas_line()}")

    def follow_hub_tag(self):
        hub = self.hub_view()
        hub_tag = hub.get("hub_tag", "")
        if TAG_RE.match(hub_tag) and hub_tag != self.state.get("HUB_TAG"):
            self.state["HUB_TAG"] = hub_tag
            self.save_state()
        self.images, self.tag = self.resolve_images()
        if TAG_RE.match(hub_tag) and self.tag != hub_tag:
            print(f"note: the hub runs images {hub_tag}, this machine is set to {self.tag}. ./scripts/slop-node --tag auto follows the hub")

    def cron_check_ip(self, on):
        if self.dry or not os.path.isdir(os.path.dirname(CRON_CHECK_IP)) or not os.access(os.path.dirname(CRON_CHECK_IP), os.W_OK):
            return
        if on:
            line = f"*/5 * * * * root {os.path.join(ROOT, 'scripts', 'slop-node')} --check-ip >/dev/null 2>&1\n"
            try:
                with open(CRON_CHECK_IP) as f:
                    if f.read() == line:
                        return
            except FileNotFoundError:
                pass
            fd, tmp = tempfile.mkstemp(dir=os.path.dirname(CRON_CHECK_IP))
            with os.fdopen(fd, "w") as f:
                f.write(line)
            os.chmod(tmp, 0o644)
            os.replace(tmp, CRON_CHECK_IP)
        elif os.path.exists(CRON_CHECK_IP):
            os.unlink(CRON_CHECK_IP)

    def stop(self, services, off=False):
        if not services:
            return
        services = list(services)
        routed = sorted(set(services) & ROUTED - {"agent"})
        if off:
            self.forget_registration()
            ok, _ = self.fleet("/node/off", {})
        elif routed:
            self.want_registration(sorted(set(self.chosen()) - set(services)))
            ok, _ = self.fleet("/node/deregister", {"services": routed})
        else:
            ok = False
        if ok and routed and not self.dry:
            print(f"draining {', '.join(routed)}: the hub stopped sending new requests, waiting {TIMES['stop']:.0f}s")
            time.sleep(TIMES["stop"])
        names = self.running_names(services)
        print(f"stopping {', '.join(names)}")
        self.compose(services, "stop", "-t", str(DRAIN_SECS), *names)

    def running_names(self, services):
        ps = self.container_rows()
        out = []
        for s in services:
            out.append(s)
            if s in REPLICABLE:
                more = {n for n in ps if instance_of(n)[0] == s and instance_of(n)[1] > 1} | set(self.instances(s)[1:])
                out += sorted(more, key=lambda n: instance_of(n)[1])
        return out

    def restart(self, svc, i=None, roll=True, force=False):
        if svc not in self.chosen():
            sys.exit(f"{svc} is not running here. start it first")
        if svc in REPLICABLE and roll:
            self.write_replicas()
            ps = self.container_rows()
            items = [i] if i else list(range(1, self.count(svc) + 1))
            up = [x for x in items if (ps.get(replicas.instance_name(svc, x)) or {}).get("State") == "running"]
            down = [replicas.instance_name(svc, x) for x in items if x not in up]
            if down:
                self.check_ports([n for n in down if n not in ps])
                if self.compose(self.chosen(), "up", "-d", "--no-deps", "--no-build", *down).returncode != 0:
                    sys.exit(f"starting {', '.join(down)} failed")
            if up:
                self.roll([(svc, x) for x in up], force)
            print(f"restarted {svc if not i else replicas.instance_name(svc, i)}")
            return
        r = self.compose(self.chosen(), "up", "-d", "--no-deps", "--no-build", "--force-recreate", svc)
        if r.returncode != 0:
            sys.exit(f"restarting {svc} failed")
        if svc in ROUTED:
            self.register(self.chosen())
        print(f"restarted {svc}")

    def container_name(self, svc, i):
        return f"{svc}-{self.name}" if i == 1 else f"{svc}-{self.name}-{i}"

    def inspect(self, container, fmt):
        try:
            r = subprocess.run(["docker", "inspect", "-f", fmt, container], capture_output=True, text=True, timeout=15)
        except (OSError, subprocess.TimeoutExpired):
            return ""
        return r.stdout.strip() if r.returncode == 0 else ""

    def image_id(self, ref):
        try:
            r = subprocess.run(["docker", "image", "inspect", "-f", "{{.Id}}", ref], capture_output=True, text=True, timeout=15)
        except (OSError, subprocess.TimeoutExpired):
            return ""
        return r.stdout.strip() if r.returncode == 0 else ""

    def config_hashes(self, services, names):
        r = self.compose(services, "config", "--hash", ",".join(names), capture=True)
        out = {}
        for line in (r.stdout or "").splitlines() if r.returncode == 0 else []:
            parts = line.split()
            if len(parts) == 2:
                out[parts[0]] = parts[1]
        return out

    def changed(self, running, services):
        if not running or self.dry:
            return running
        names = [replicas.instance_name(s, i) for s, i in running]
        hashes = self.config_hashes(services, names)
        want = self.image_id(f"{self.images}stream-api:{self.tag}")
        ps = self.container_rows()
        out = []
        for (svc, i), name in zip(running, names):
            container = (ps.get(name) or {}).get("Name") or self.container_name(svc, i)
            have = self.inspect(container, '{{.Image}} {{index .Config.Labels "com.docker.compose.config-hash"}}').split()
            image = have[0] if have else ""
            label = have[1] if len(have) > 1 else ""
            if not want or image != want or (hashes.get(name) and label != hashes[name]):
                out.append((svc, i))
        return out

    def port_holder(self, port):
        if not shutil.which("ss"):
            return None
        try:
            r = subprocess.run(["ss", "-Hltnp"], capture_output=True, text=True, timeout=10)
        except (OSError, subprocess.TimeoutExpired):
            return None
        ip = self.pair["NODE_IP"]
        for line in r.stdout.splitlines():
            f = line.split()
            if len(f) < 4 or not f[3].endswith(f":{port}"):
                continue
            host = f[3].rsplit(":", 1)[0].strip("[]")
            if host in (ip, "0.0.0.0", "*", "::"):
                m = re.search(r'users:\(\("([^"]+)",pid=(\d+)', line)
                return f"{m.group(1)} (pid {m.group(2)})" if m else "another process"
        return None

    def check_ports(self, names):
        for name in names:
            svc, i = instance_of(name)
            port = replicas.port_of(svc, i)
            holder = port and self.port_holder(port)
            if holder:
                sys.exit(f"can't start {name}: {self.pair['NODE_IP']}:{port} is already taken by {holder}. stop that, or lower the count: --replicas {svc}={max(1, i - 1)}")

    def health_url(self, svc, i):
        port = replicas.port_of(svc, i)
        if HEALTH_URL:
            return HEALTH_URL.format(service=svc, i=i, port=port)
        path = "/api/health" if svc == "api" else "/health"
        return f"http://{self.pair['NODE_IP']}:{port}{path}"

    def health(self, svc, i):
        try:
            with urllib.request.urlopen(self.health_url(svc, i), timeout=3) as r:
                body = json.loads(r.read(4096).decode() or "{}")
                return r.status == 200 and body.get("ok") is not False, body.get("build")
        except (urllib.error.URLError, OSError, ValueError):
            return False, None

    def wait_ready(self, svc, i, container):
        deadline = time.time() + TIMES["ready"]
        while True:
            state = self.inspect(container, "{{.State.Status}} {{.RestartCount}}").split()
            if state and (state[0] in ("exited", "dead") or (len(state) > 1 and state[1] not in ("0", ""))):
                return False, None, f"{container} is {state[0]} after {state[1] if len(state) > 1 else '?'} restart(s)"
            ok, build = self.health(svc, i)
            if ok:
                return True, build, None
            if time.time() >= deadline:
                return False, None, f"no healthy answer from {self.health_url(svc, i)} in {TIMES['ready']:.0f}s"
            time.sleep(TIMES["poll"])

    def write_roll(self, svc, k, n, phase, i, error=None):
        if self.dry:
            return
        body = {"machine": self.name, "service": svc, "k": k, "n": n, "phase": phase, "instance": i, "since": int(time.time())}
        if error:
            body["error"] = error[:300]
        try:
            d = os.path.dirname(os.path.abspath(ROLL_FILE))
            fd, tmp = tempfile.mkstemp(dir=d)
            with os.fdopen(fd, "w") as f:
                f.write(json.dumps(body) + "\n")
            os.chmod(tmp, 0o644)
            os.replace(tmp, ROLL_FILE)
        except OSError:
            pass

    def ask_drain(self, body, removing=False):
        deadline = time.time() + TIMES["wait"]
        while True:
            code, text = self.fleet_call("/node/roll", body, timeout=30)
            if code == 200:
                return True
            reason = text.strip()
            try:
                reason = json.loads(text).get("error") or reason
            except (ValueError, AttributeError):
                pass
            if code == 409 and removing and "isn't registered" in reason:
                return True
            if code == 409:
                if time.time() >= deadline:
                    sys.exit(f"fleet kept refusing the drain of {replicas.instance_name(body['service'], body['i'])} for {TIMES['wait']:.0f}s: {reason}. it wasn't restarted")
                print(f"fleet says wait: {reason}. asking again in {TIMES['retry']:.0f}s")
                time.sleep(TIMES["retry"])
                continue
            where = f"{self.pair['HUB_IP']}:{FLEET_PORT}"
            if code == 404:
                sys.exit(f"the hub's fleet on {where} is older and has no /node/roll: deploy the hub first. nothing was restarted. --force rolls on the in-process drain alone")
            if code is None:
                sys.exit(f"fleet isn't answering on {where} ({reason}). nothing was restarted. --force rolls on the in-process drain alone")
            sys.exit(f"fleet refused the roll ({code} {reason}). nothing was restarted")

    def fleet_done(self, body):
        deadline = time.time() + TIMES["done"]
        while True:
            code, text = self.fleet_call("/node/roll", body, timeout=30)
            if code == 200:
                return True, None
            if code is not None and code != 404 and code < 500:
                try:
                    return False, json.loads(text).get("error") or text
                except (ValueError, AttributeError):
                    return False, text
            if code == 404:
                return False, "fleet has no /node/roll any more"
            if time.time() >= deadline:
                return False, f"fleet didn't answer done for {TIMES['done']:.0f}s ({text})"
            time.sleep(TIMES["retry"])

    def roll(self, plan, force=False):
        if self.dry:
            for svc, i in plan:
                print(f"[dry-run] roll {replicas.instance_name(svc, i)}")
            return
        for svc in REPLICABLE:
            items = [i for s, i in plan if s == svc]
            if not items:
                continue
            rid = f"{self.name}-{svc}-{int(time.time())}"[:64]
            n = len(items)
            for k, i in enumerate(items, 1):
                self.roll_one(rid, svc, i, k, n, force)

    def roll_one(self, rid, svc, i, k, n, force):
        name = replicas.instance_name(svc, i)
        container = (self.container_rows().get(name) or {}).get("Name") or self.container_name(svc, i)
        old_id, old_ref = (self.inspect(container, "{{.Image}} {{.Config.Image}}").split() + ["", ""])[:2]
        old_tag = old_ref.rsplit(":", 1)[1] if ":" in old_ref.rsplit("/", 1)[-1] else ""
        body = {"roll": rid, "service": svc, "i": i, "k": k, "n": n, "phase": "restarting"}
        if ROLL_WORD.match(old_tag):
            body["from"] = old_tag
        if ROLL_WORD.match(self.tag):
            body["to"] = self.tag
        print(f"roll {svc} {k}/{n} restarting (instance {i}{', ' + old_tag + ' -> ' + self.tag if old_tag else ''})")
        self.write_roll(svc, k, n, "restarting", i)
        if not force:
            self.ask_drain(body)
            time.sleep(TIMES["drain_api"] if svc == "api" else TIMES["drain"])
        env = {"DRAIN_GRACE": FORCE_GRACE} if force else None
        r = self.compose(self.chosen(), "up", "-d", "--no-deps", "--no-build", "--force-recreate", name, env=env)
        ok, build, why = (False, None, "docker compose up failed") if r.returncode != 0 else self.wait_ready(svc, i, container)
        if ok and not force:
            ok, why = self.fleet_done({**body, "phase": "done"})
        if ok:
            time.sleep(TIMES["soak"])
            ok, _ = self.health(svc, i)
            state = self.inspect(container, "{{.State.Status}} {{.RestartCount}}").split()
            if state and (state[0] != "running" or (len(state) > 1 and state[1] not in ("0", ""))):
                ok = False
            why = None if ok else f"it went unhealthy within {TIMES['soak']:.0f}s of being ready"
        if not ok:
            self.roll_back(body, container, old_id, old_tag, why, force)
        self.write_roll(svc, k, n, "done", i)
        print(f"roll {svc} {k}/{n} done (instance {i}{', build ' + build if build else ''})")

    def roll_back(self, body, container, old_id, old_tag, why, force):
        svc, i, k, n = body["service"], body["i"], body["k"], body["n"]
        name = replicas.instance_name(svc, i)
        lines = self.logs(name, 30)
        print("\n".join(lines))
        print(f"roll {svc} {k}/{n}: {name} failed ({why}). back to the image it ran before")
        self.write_roll(svc, k, n, "rolling-back", i, why)
        back = None
        if old_id:
            back = f"rollback-{old_id.split(':')[-1][:12]}"
            subprocess.run(["docker", "tag", old_id, f"{self.images}stream-api:{back}"], capture_output=True)
        ok = False
        if back:
            r = self.compose(self.chosen(), "up", "-d", "--no-deps", "--no-build", "--force-recreate", name, env={"TAG": back, **({"DRAIN_GRACE": FORCE_GRACE} if force else {})})
            ok = r.returncode == 0 and self.wait_ready(svc, i, container)[0]
        if ok and not force:
            ok, _ = self.fleet_done({**body, "phase": "rolled-back"})
        retry = f"sudo ./scripts/slop-node --tag {self.tag} --roll {svc}"
        if ok:
            self.write_roll(svc, k, n, "rolled-back", i, why)
            pinned = ""
            if TAG_RE.match(old_tag) and old_tag != self.tag:
                self.state["TAG"] = old_tag
                self.save_state()
                pinned = f" TAG is pinned to {old_tag} in {NODE_DIR}/node.env."
            sys.exit(f"roll stopped: {name} didn't come up on {self.tag} ({why}), so it went back to the image it ran before and the roll stopped. the other instances never left it.{pinned} once it's fixed: {retry}")
        self.compose(self.chosen(), "stop", "-t", str(DRAIN_SECS), name)
        self.write_roll(svc, k, n, "failed", i, why)
        sys.exit(f"roll stopped: {name} didn't come up on {self.tag} ({why}) and not on the image before either. it is stopped and stays drained; the other instances still serve. look at: docker logs {container}")

    def shrink(self, wanted, force=False):
        old = replicas.read_counts(REPLICAS_FILE)
        ps = self.container_rows()
        for svc in REPLICABLE:
            have = {instance_of(n)[1] for n in ps if instance_of(n)[0] == svc} | set(range(1, old.get(svc, 1) + 1))
            keep = self.count(svc) if svc in wanted else 0
            extra = sorted((i for i in have if i > max(keep, 1)), reverse=True)
            if not extra or svc not in wanted or svc not in self.chosen():
                continue
            n = len(extra)
            rid = f"{self.name}-{svc}-{int(time.time())}"[:64]
            for k, i in enumerate(extra, 1):
                name = replicas.instance_name(svc, i)
                print(f"removing {name} ({k}/{n})")
                self.write_roll(svc, k, n, "removing", i)
                if not force and not self.dry:
                    self.ask_drain({"roll": rid, "service": svc, "i": i, "k": k, "n": n, "phase": "removing"}, removing=True)
                    time.sleep(TIMES["drain_api"] if svc == "api" else TIMES["drain"])
                container = (ps.get(name) or {}).get("Name") or self.container_name(svc, i)
                for cmd in (["stop", "-t", str(DRAIN_SECS), container], ["rm", "-f", container]):
                    if self.dry:
                        print("[dry-run] docker", " ".join(cmd))
                    else:
                        subprocess.run(["docker", *cmd], capture_output=True)
            self.write_roll(svc, n, n, "removed", extra[-1])

    def roll_services(self, services, force=False):
        asked = [s for s in services if s != "all"] or list(REPLICABLE)
        bad = [s for s in asked if s not in REPLICABLE]
        if bad:
            sys.exit(f"--roll takes {', '.join(REPLICABLE)}, not {', '.join(bad)}. relay, dummy and the rest restart with r in the manager")
        names = [s for s in asked if s in self.chosen()]
        if not names:
            sys.exit(f"nothing to roll: none of {', '.join(asked)} runs here")
        self.follow_hub_tag()
        for svc in names:
            self.restart(svc, force=force)

    def set_dummy(self, values):
        for key, val in values.items():
            why = dummy_problem(key, val)
            if why:
                sys.exit(why)
        for key, val in values.items():
            val = dummy_clean(key, val)
            if val:
                self.state[key] = val
            else:
                self.state.pop(key, None)
        self.save_state()
        print(self.dummy_line())

    def ask_replicas(self):
        try:
            got = input(f"instances, e.g. api=3,chat=2 (1 to 8 each) [{replicas.counts_text(self.counts()) or 'one of each'}]: ").strip()
        except EOFError:
            return
        if not got:
            print("nothing changed")
            return
        self.set_replicas(got)
        self.apply(self.chosen())

    def ask_dummy(self):
        values = {}
        for key, label in (("DUMMY_STREAMS", "streams"), ("DUMMY_TEXT", "text (- clears)"), ("DUMMY_RESOLUTION", "resolution (240p 360p 480p 720p 1080p or WxH)"), ("DUMMY_GROUP", "name group (dummy-<group>-mango)"), ("DUMMY_FPS", "frame rate, 5 to 30 (- goes back to 10 at 720p and up, 15 below)")):
            cur = self.dummy_group() if key == "DUMMY_GROUP" else self.state.get(key, "")
            try:
                got = input(f"{label} [{cur}]: ").strip()
            except EOFError:
                return
            if got == "-":
                values[key] = ""
            elif got:
                values[key] = got
        if not values:
            print("nothing changed")
            return
        self.set_dummy(values)
        if "dummy" in self.chosen():
            self.restart("dummy")
        else:
            print("dummy is off here. s on dummy starts it (it needs api and chat)")

    def logs(self, svc, tail=300):
        r = self.compose(self.chosen(), "logs", "--no-color", "--timestamps", "--tail", str(tail), svc, capture=True)
        text = (r.stdout or "") + (r.stderr or "")
        return text.splitlines() or [f"no logs for {svc}"]

    def hub_view(self):
        r = self.pair_sh("--whoami", capture=True)
        if r is None or r.returncode != 0:
            return {"error": "the hub didn't answer whoami"}
        return kv_lines(r.stdout)

    def reachability(self):
        r = self.pair_sh("--check", capture=True, env={"SLOP_CHECK_WAIT": "0"})
        if r is None:
            return {}
        out = {}
        for line in (r.stdout or "").splitlines():
            m = re.match(r"^\s*(PASS|FAIL)\s+hub -> \S+:(\d+)", line)
            if m:
                out[m.group(2)] = m.group(1) == "PASS"
        return out

    def stale_images(self, hub_tag):
        if not TAG_RE.match(hub_tag or ""):
            return []
        out = []
        for svc, row in self.container_rows().items():
            image = row.get("Image") or ""
            if "/stream-" in f"/{image}" and ":" in image and image.rsplit(":", 1)[1] != hub_tag:
                out.append(f"{svc} {image.rsplit(':', 1)[1]}")
        return sorted(out)

    def public_ip(self, fresh=False):
        path = os.path.join(NODE_DIR, "public-ip")
        seen = read_env(path)
        try:
            age = time.time() - float(seen.get("AT", "0"))
        except ValueError:
            age = float("inf")
        if not fresh and seen.get("IP") and age < IP_CHECK_EVERY:
            return seen["IP"]
        if not fresh and seen.get("FAILED_AT"):
            try:
                if time.time() - float(seen["FAILED_AT"]) < 60:
                    return seen.get("IP")
            except ValueError:
                pass
        ip = public_ipv4()
        if not self.dry and os.access(NODE_DIR, os.W_OK):
            if ip:
                write_private(path, f"IP={ip}\nAT={int(time.time())}\n")
            else:
                write_private(path, "".join(f"{k}={v}\n" for k, v in {**seen, "FAILED_AT": str(int(time.time()))}.items()))
        return ip or None

    def relay_ip_alert(self, fresh=False):
        if "relay" not in self.chosen() or self.relay_mode() == "hub":
            return None
        want = self.state.get("RELAY_PUBLIC_IP", "")
        seen = self.public_ip(fresh)
        if not seen:
            return f"relay: can't tell this network's public ipv4 ({IP_CHECK_URL} didn't answer), so RELAY_PUBLIC_IP {want} is unchecked"
        if seen != want:
            return (f"relay: public ip is {seen} but RELAY_PUBLIC_IP is {want}. streamers can't reach the relay. "
                    f"./scripts/slop-node --relay-public-ip {seen}, then r on relay. the hub's GCP rule slop-fleet-wg may still allow only the old ip")
        return None

    def check_ip(self):
        alert = self.relay_ip_alert(fresh=True)
        if "relay" not in self.chosen():
            print("relay doesn't run here, nothing to check")
            return 0
        if self.relay_mode() == "hub":
            print("relay goes through the hub, so this network's public ip doesn't matter")
            return 0
        if alert:
            print(alert, file=sys.stderr)
            if shutil.which("logger"):
                subprocess.run(["logger", "-t", "slop-node", "-p", "user.warning", alert], check=False)
            return 1
        print(f"relay: public ip {self.state.get('RELAY_PUBLIC_IP')} matches RELAY_PUBLIC_IP")
        return 0

    def publish_pages(self, tag):
        tag = tag or self.tag
        if not TAG_RE.match(tag):
            sys.exit(f"bad --pages tag '{tag}'")
        r = self.compose(self.chosen(), "up", "-d", "--no-deps", "--no-build", "--force-recreate", "pages", env={"TAG": tag})
        if r.returncode != 0:
            sys.exit(f"publishing the pages failed. the image is {self.images}stream-pages:{tag}: 'manifest unknown' means that tag isn't pushed")
        if self.dry:
            return
        name = f"pages-{self.name}"
        code = subprocess.run(["docker", "wait", name], text=True, capture_output=True).stdout.strip()
        last = subprocess.run(["docker", "logs", "--tail", "1", name], text=True, capture_output=True)
        line = (last.stdout + last.stderr).strip()
        if code != "0":
            sys.exit(f"publishing the pages failed (exit {code or '?'}): {line}")
        print(f"pages {tag} published for the api's /watch pages. {line}".strip())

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
        return {s: f"{row.get('State', '?')} {row.get('Health', '')}".strip() for s, row in self.container_rows().items()}

    def container_rows(self):
        try:
            r = self.compose(self.chosen(), "ps", "--all", "--format", "json", capture=True)
        except OSError:
            return {}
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
        return {row.get("Service"): row for row in rows if isinstance(row, dict)}

    def status_lines(self):
        lines = [
            f"{self.name}  {self.pair['NODE_IP']}  {'trusted' if self.trusted else 'not trusted'}",
            f"tunnel to {self.pair['HUB_IP']}: last handshake {self.handshake()}",
            f"cpu {cpu_pct():.0f}%  ram {ram()}",
            f"images {self.images}stream-<x>:{self.tag}",
            "",
        ]
        problem = docker_problem()
        if problem:
            lines += [problem, ""]
        alert = self.relay_ip_alert()
        if alert:
            lines += [alert, ""]
        if "relay" in self.chosen():
            lines += [self.relay_line(), ""]
        hub = self.hub_view()
        lines += hub_lines(self, hub, self.reachability() if "error" not in hub else None)
        lines.append("")
        if "dummy" in self.chosen():
            lines += [self.dummy_line(), ""]
        ps = self.containers()
        for name in self.compose_names(self.chosen()):
            lines.append(f"  {name:<18} {ps.get(name, 'not running')}")
        return lines


def instance_of(name):
    base, _, i = name.rpartition("-")
    if base in REPLICABLE and i.isdigit():
        return base, int(i)
    return name, 1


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


def pick(scr, node, allow_primary, defined):
    import curses

    rows = []
    for group, names in GROUPS:
        if group == "primary data" and not allow_primary:
            continue
        rows.append(("group", group))
        rows.extend(("svc", n) for n in names)
    picked = set(node.chosen()) | ALWAYS
    cur = next(i for i, r in enumerate(rows) if r[0] == "svc")
    help_line = "space: pick   a: apply   q: back"
    msg = help_line
    while True:
        scr.erase()
        h, w = scr.getmaxyx()
        scr.addnstr(0, 0, f"slop node: {node.name} ({node.pair['NODE_IP']}): pick services", w - 1, curses.A_BOLD)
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
                msg = help_line
        elif k == ord("a"):
            return sorted(picked)
        elif k in (ord("q"), 27):
            return None


def menu(node, allow_primary):
    import curses

    defined = node.defined()
    result = {}

    def draw(scr):
        curses.curs_set(0)
        result["apply"] = pick(scr, node, allow_primary, defined)

    curses.wrapper(draw)
    if result.get("apply") is not None:
        node.apply(result["apply"], allow_primary)


def manager_rows(node, allow_primary, defined, ps):
    chosen = set(node.chosen())
    rows = []
    for _, names in GROUPS:
        for svc in names:
            if svc in PRIMARY and not allow_primary and svc not in chosen:
                continue
            row = ps.get(svc) or {}
            why = node.blocked(svc, allow_primary, defined)
            if row:
                state = f"{row.get('State', '?')} {row.get('Health', '')}".strip()
            elif svc in chosen:
                state = "not running"
            else:
                state = "off"
            rows.append({
                "svc": svc,
                "container": row.get("Name") or f"{svc}-{node.name}",
                "state": state,
                "picked": svc in chosen,
                "why": why,
            })
            if svc not in REPLICABLE:
                continue
            for i in range(2, node.count(svc) + 1):
                name = replicas.instance_name(svc, i)
                row = ps.get(name) or {}
                if not row and svc not in chosen:
                    continue
                rows.append({
                    "svc": f"{svc} #{i}",
                    "base": svc,
                    "i": i,
                    "compose": name,
                    "container": row.get("Name") or node.container_name(svc, i),
                    "state": f"{row.get('State', '?')} {row.get('Health', '')}".strip() if row else "not running",
                    "picked": svc in chosen,
                    "why": why,
                })
    return rows


def reach_line(reach):
    if reach is None:
        return None
    if not reach:
        return "hub reachability: unknown (the hub didn't answer the probe). sudo ./scripts/pair.sh --check"
    parts = [f"{what} {port} {'ok' if reach.get(port) else 'FAIL'}" for port, what in (("4300", "agent"), ("4301", "node-ctl"))]
    line = "hub reachability: " + ", ".join(parts)
    if not all(reach.get(p) for p in ("4300", "4301")):
        line += ". the hub can't see this machine: sudo ./scripts/pair.sh --check for hints"
    return line


def hub_lines(node, hub, reach=None):
    if not hub:
        return ["hub: h to ask"]
    if "error" in hub:
        return [f"hub: {hub['error']}"]
    trusted = hub.get("trusted", "?")
    prio = hub.get("priority")
    prio_text = f"priority {prio}" if prio else f"priority: on the hub, sudo slop-fleet-hub priority {node.name}"
    try:
        behind = prio and int(prio) > int(hub.get("hub_priority") or 100)
    except ValueError:
        behind = False
    if behind:
        prio_text += f" (behind the hub: traffic only when it is down. sudo slop-fleet-hub priority {node.name} ahead)"
    out = [f"hub: {hub.get('name', node.name)} {hub.get('ip', '')}  trusted {trusted}  replica {hub.get('replica', '?')}  {prio_text}"]
    if trusted != "yes":
        out.append("not trusted: only stats and control run here, no site traffic. " + node.untrusted_fix())
    line = reach_line(reach)
    if line:
        out.append(line)
    hub_tag = hub.get("hub_tag", "")
    if TAG_RE.match(hub_tag):
        stale = node.stale_images(hub_tag)
        if stale:
            out.append(f"older images than the hub ({hub_tag}): {', '.join(stale)}. ./scripts/slop-node --tag auto, then r on each")
    if "relay" in node.chosen() and node.relay_mode() == "hub" and hub.get("relay_forward") != "yes":
        out.append(f"relay: the hub doesn't forward udp {RELAY_UDP} here yet, so streamers can't send to the relay. on the hub: sudo slop-fleet-hub relay-forward {node.name}")
    return out


def pager(scr, title, lines):
    import curses

    top = max(0, len(lines) - 1)
    first = True
    while True:
        h, w = scr.getmaxyx()
        body = max(1, h - 2)
        if first:
            top = max(0, len(lines) - body)
            first = False
        top = max(0, min(top, max(0, len(lines) - body)))
        scr.erase()
        scr.addnstr(0, 0, title, w - 1, curses.A_BOLD)
        for i, line in enumerate(lines[top:top + body]):
            scr.addnstr(i + 1, 0, line.expandtabs(), w - 1)
        scr.addnstr(h - 1, 0, f"j/k pgup/pgdn g/G: scroll   q: back   {top + 1}-{min(len(lines), top + body)}/{len(lines)}", w - 1)
        k = scr.getch()
        if k in (curses.KEY_DOWN, ord("j")):
            top += 1
        elif k in (curses.KEY_UP, ord("k")):
            top -= 1
        elif k in (curses.KEY_NPAGE, ord(" ")):
            top += body
        elif k == curses.KEY_PPAGE:
            top -= body
        elif k == ord("g"):
            top = 0
        elif k == ord("G"):
            top = len(lines)
        elif k in (ord("q"), 27, 10, curses.KEY_ENTER):
            return


def outside(scr, fn):
    import curses

    curses.def_prog_mode()
    curses.endwin()
    note = ""
    try:
        fn()
    except SystemExit as e:
        if e.code not in (None, 0):
            note = str(e.code)
            print(note)
    try:
        input("\nenter: back to the node manager ")
    except EOFError:
        pass
    curses.reset_prog_mode()
    scr.refresh()
    return note


def manager(node, allow_primary):
    import curses

    state = {"hub": None, "defined": node.defined(), "msg": ""}

    def draw(scr):
        curses.curs_set(0)
        scr.timeout(2000)
        cur = 0
        state["hub"] = node.hub_view()
        state["reach"] = node.reachability() if "error" not in state["hub"] else None
        while True:
            node.state = read_env(os.path.join(NODE_DIR, "node.env"))
            ps = node.container_rows()
            rows = manager_rows(node, allow_primary, state["defined"], ps)
            cur = max(0, min(cur, len(rows) - 1))
            problem = docker_problem()
            head = [
                (f"slop node: {node.name}  {node.pair['NODE_IP']}  {'trusted' if node.trusted else 'not trusted'}", curses.A_BOLD),
                (f"tunnel {IFACE} to {node.pair['HUB_IP']}: last handshake {node.handshake()}", 0),
                (f"cpu {cpu_pct():.0f}%  ram {ram()}  images {node.images}stream-<x>:{node.tag}", 0),
            ]
            head += [(line, curses.A_BOLD if "FAIL" in line or "older images" in line else 0) for line in hub_lines(node, state["hub"], state.get("reach"))]
            if problem:
                head.append((problem, curses.A_BOLD))
            alert = node.relay_ip_alert()
            if alert:
                head.append((alert, curses.A_BOLD))
            if "relay" in node.chosen() or node.state.get("RELAY_MODE"):
                head.append((node.relay_line(), 0))
            if "dummy" in node.chosen() or node.state.get("DUMMY_STREAMS"):
                head.append((node.dummy_line(), 0))
            scr.erase()
            h, w = scr.getmaxyx()
            y = 0
            for text, attr in head:
                if y < h - 2:
                    scr.addnstr(y, 0, text, w - 1, attr)
                y += 1
            y += 1
            if y < h - 2:
                scr.addnstr(y, 0, f"  {'service':<18} {'container':<36} state", w - 1, curses.A_UNDERLINE)
            y += 1
            for i, r in enumerate(rows):
                if y >= h - 2:
                    break
                mark = "*" if r["picked"] else " "
                state_text = r["state"] if not r["why"] or r["picked"] else f"{r['state']} ({r['why']})"
                attr = curses.A_REVERSE if i == cur else 0
                if r["why"] and not r["picked"]:
                    attr |= curses.A_DIM
                scr.addnstr(y, 0, f"{mark} {r['svc']:<18} {r['container']:<36} {state_text}", w - 1, attr)
                y += 1
            scr.addnstr(h - 2, 0, state["msg"], w - 1)
            scr.addnstr(h - 1, 0, "enter: logs  s: start  x: stop  r: restart  i: instances  p: pick  d: dummies  m: relay via hub/direct  h: hub  v: local stats  q: quit", w - 1)
            k = scr.getch()
            if k == -1:
                continue
            row = rows[cur] if rows else None
            if k in (curses.KEY_UP, ord("k")):
                cur -= 1
            elif k in (curses.KEY_DOWN, ord("j")):
                cur += 1
            elif k in (ord("q"), 27):
                return
            elif k == ord("h"):
                state["hub"] = node.hub_view()
                state["reach"] = node.reachability() if "error" not in state["hub"] else None
                state["msg"] = "asked the hub"
            elif k == ord("d"):
                state["msg"] = outside(scr, node.ask_dummy) or node.dummy_line()
            elif k == ord("m"):
                state["msg"] = outside(scr, node.toggle_relay_mode) or node.relay_line()
            elif k == ord("v"):
                import stats

                scr.timeout(-1)
                stats.screen(scr)
                scr.timeout(2000)
            elif not row:
                continue
            elif k in (10, 13, curses.KEY_ENTER, ord("l")):
                scr.timeout(-1)
                pager(scr, f"logs: {row['container']}", node.logs(row.get("compose", row["svc"])))
                scr.timeout(2000)
            elif k in (ord("s"), ord("x")) and row.get("base"):
                state["msg"] = f"{row['svc']} follows the count: i sets how many {row['base']} instances run, r restarts this one"
            elif k == ord("s"):
                if row["picked"]:
                    state["msg"] = f"{row['svc']} is already on. r restarts it"
                elif row["why"]:
                    state["msg"] = f"can't run {row['svc']} here: {row['why']}"
                else:
                    state["msg"] = outside(scr, lambda: node.apply(node.chosen() + [row["svc"]], allow_primary)) or f"started {row['svc']}"
            elif k == ord("x"):
                if row["svc"] in ALWAYS:
                    state["msg"] = f"{row['svc']} is always on. r restarts it"
                elif not row["picked"]:
                    state["msg"] = f"{row['svc']} is already off"
                else:
                    state["msg"] = outside(scr, lambda: node.apply([s for s in node.chosen() if s != row["svc"]], allow_primary)) or f"stopped {row['svc']}"
            elif k == ord("r"):
                state["msg"] = outside(scr, lambda: node.restart(row.get("base", row["svc"]), row.get("i"))) or f"restarted {row['svc']}"
            elif k == ord("i"):
                state["msg"] = outside(scr, node.ask_replicas) or f"instances: {node.replicas_line()}"
            elif k == ord("p"):
                scr.timeout(-1)
                picked = pick(scr, node, allow_primary, state["defined"])
                scr.timeout(2000)
                if picked is not None:
                    state["msg"] = outside(scr, lambda: node.apply(picked, allow_primary)) or "applied"

    curses.wrapper(draw)


def main():
    p = argparse.ArgumentParser(description="see and manage what this paired machine runs (docs/fleet.md)")
    p.add_argument("--services", help="comma list, e.g. api,chat. agent is always on")
    p.add_argument("--start", action="store_true", help="start what this machine is set to run (agent and node-ctl at first)")
    p.add_argument("--status", action="store_true")
    p.add_argument("--pick", action="store_true", help="open only the service picker")
    p.add_argument("--stop-all", action="store_true")
    p.add_argument("--allow-primary", action="store_true", help="show database, redis and s3. the hub refuses a second primary")
    p.add_argument("--refresh-secrets", action="store_true", help="fetch every picked service's variables again")
    p.add_argument("--images", help="registry prefix, e.g. ghcr.io/zeronerodahero/. saved for next time, auto goes back to the git remote")
    p.add_argument("--tag", help="image tag to run. saved for next time, auto follows the hub's tag (this checkout's when the hub doesn't say)")
    p.add_argument("--pages", nargs="?", const="", metavar="TAG", help="publish only the pages at TAG (this machine's tag if not given) for the html the api serves. touches no other service and saves nothing")
    p.add_argument("--relay-via-hub", nargs="?", const="auto", metavar="HUB_PUBLIC_IP", help="the relay's media goes through the hub (no router port forward, the default). the hub's public ipv4 comes from HUB_ENDPOINT unless given. saved for next time")
    p.add_argument("--relay-direct", action="store_true", help="the relay's media comes straight in through a router port forward (--relay-public-ip, --relay-bind-ip). saved for next time")
    p.add_argument("--relay-public-ip", help="direct: the public ipv4 streamers reach the relay on (the router's), auto asks the internet. saved for next time")
    p.add_argument("--relay-bind-ip", help="direct: this machine's lan ipv4 the router forwards udp 8189 to. saved for next time")
    p.add_argument("--dummy-streams", help=f"how many fake streams the dummy service runs here, 0 to {DUMMY_MAX}. saved for next time")
    p.add_argument("--dummy-text", help="words drawn big on every fake stream and said in its chat, numbered #1.. when there are several. '' clears")
    p.add_argument("--dummy-resolution", help="240p 360p 480p 720p 1080p or WxH, the bitrate follows. '' goes back to 240p")
    p.add_argument("--dummy-group", help="names become dummy-<group>-mango.., so they don't clash with the hub's. default node<last octet of the tunnel ip>")
    p.add_argument("--dummy-fps", help="frames a second, 5 to 30. '' goes back to the default: 10 at 720p and up, 15 below. fewer frames, less cpu")
    p.add_argument("--replicas", metavar="api=3,chat=2", help="how many instances of api, chat, events and home run here, 1 to 8 each (relay and dummy stay at 1). the extra ones listen on 4012-4048 on the tunnel address. a service not named keeps its count. saved for next time; --start applies it, and a lower count drains and removes the extra ones")
    p.add_argument("--roll", nargs="?", const="all", metavar="api,chat", help="restart api, chat, events and home one instance at a time: fleet drains it, it comes back on the image this machine is set to, fleet sees it healthy, then the next. the same image is fine. one that doesn't come back goes back to the image it ran before and the roll stops. --start rolls only what changed")
    p.add_argument("--no-roll", action="store_true", help="with --start or --services: recreate what changed all at once, as before rolls, with no drain. for when the roll itself is broken")
    p.add_argument("--force", action="store_true", help="roll even when the hub's fleet doesn't answer or is too old: no drain through fleet, only the instance's own (DRAIN_GRACE 7s, so caddy's 5s check sees it go)")
    p.add_argument("--check-ip", action="store_true", help="exit 1 and log a warning when the public ip isn't RELAY_PUBLIC_IP, for cron")
    p.add_argument("--dry-run", action="store_true")
    a = p.parse_args()
    node = Node(dry=a.dry_run)
    for key, val in (("RELAY_PUBLIC_IP", a.relay_public_ip), ("RELAY_BIND_IP", a.relay_bind_ip)):
        if val is None:
            continue
        if key == "RELAY_PUBLIC_IP" and val == "auto":
            val = node.public_ip(fresh=True) or sys.exit(f"couldn't learn the public ipv4 from {IP_CHECK_URL}. pass it: --relay-public-ip <ip>")
        why = relay_ip_problem(key, val, node.pair["NODE_IP"])
        if why:
            sys.exit(why)
        node.state[key] = ipv4(val)
        node.state["RELAY_MODE"] = "direct"
        node.save_state()
        print(f"{key}={node.state[key]}. r on relay (or --start) applies it")
    if a.relay_via_hub is not None and a.relay_direct:
        sys.exit("pick one: --relay-via-hub or --relay-direct")
    if a.relay_via_hub is not None:
        node.set_relay_mode("hub", None if a.relay_via_hub == "auto" else a.relay_via_hub)
    elif a.relay_direct or a.relay_public_ip is not None or a.relay_bind_ip is not None:
        if all(node.state.get(k) for k in RELAY_VARS):
            node.set_relay_mode("direct")
        elif a.relay_direct:
            sys.exit("direct needs --relay-public-ip and --relay-bind-ip too")
    dummy = {k: v for k, v in zip(DUMMY_VARS, (a.dummy_streams, a.dummy_text, a.dummy_resolution, a.dummy_group, a.dummy_fps)) if v is not None}
    if dummy:
        node.set_dummy(dummy)
        print("r on dummy (or --start) applies it" if "dummy" in node.chosen() else "pick dummy with api and chat to run it: --services api,chat,dummy")
    for key, val in (("IMAGES", a.images), ("TAG", a.tag)):
        if val is None:
            continue
        if val == "auto":
            node.state.pop(key, None)
        elif not re.match(r"^[A-Za-z0-9][A-Za-z0-9._/:-]{0,200}$", val):
            sys.exit(f"bad --{key.lower()} '{val}'")
        else:
            node.state[key] = val
        node.save_state()
        node.images, node.tag = node.resolve_images()
    if a.replicas is not None:
        node.set_replicas(a.replicas)
    if a.no_roll and a.roll is not None:
        sys.exit("pick one: --roll or --no-roll")
    roll = not a.no_roll
    if a.check_ip:
        sys.exit(node.check_ip())
    if a.stop_all:
        node.stop_all()
    elif a.pages is not None:
        node.publish_pages(a.pages)
    elif a.status:
        print("\n".join(node.status_lines()))
    elif a.services is not None:
        node.apply([s.strip() for s in a.services.split(",") if s.strip()], a.allow_primary, a.refresh_secrets, roll, a.force)
        if a.roll is not None:
            node.roll_services(a.roll.split(","), a.force)
    elif a.refresh_secrets or a.start:
        node.apply(node.chosen(), a.allow_primary, a.refresh_secrets, roll, a.force)
        if a.roll is not None:
            node.roll_services(a.roll.split(","), a.force)
    elif a.roll is not None:
        node.roll_services(a.roll.split(","), a.force)
    elif a.replicas is not None:
        print("--start applies it")
    elif a.relay_public_ip is not None or a.relay_bind_ip is not None or a.relay_via_hub is not None or a.relay_direct or dummy:
        pass
    elif a.images is not None or a.tag is not None:
        print(f"images {node.images}stream-<x>:{node.tag}. ./scripts/slop-node r restarts a service on them")
    elif sys.stdin.isatty() and sys.stdout.isatty():
        if a.pick:
            menu(node, a.allow_primary)
        else:
            manager(node, a.allow_primary)
    else:
        print("\n".join(node.status_lines()))
        print("\nno terminal: pass --services api,chat to pick, --start, or --status")


if __name__ == "__main__":
    main()
