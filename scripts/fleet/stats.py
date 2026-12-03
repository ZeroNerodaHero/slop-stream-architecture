#!/usr/bin/env python3
import argparse
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
from collections import deque
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import node as slopnode

PROC = os.environ.get("SLOP_STATS_PROC", "/proc")
EVERY = max(1.0, float(os.environ.get("SLOP_STATS_EVERY", "3")))
HTTP_TIMEOUT = float(os.environ.get("SLOP_STATS_TIMEOUT", "2"))
PUBLIC_URL = os.environ.get("SLOP_STATS_PUBLIC_URL", "https://nodentity.xyz/api/health")
HUB_IFACE = os.environ.get("SLOP_STATS_HUB_IFACE", "wg0")
STALE_HANDSHAKE = 180
HIST = 240
SERIES = ("cpu", "iowait", "mem", "rx", "tx", "ffmpeg", "viewers", "live", "hub_ms", "net_ms", "api_ms")
ERROR_RE = re.compile(r"\b(error|panic|panicked|fatal|failed|refused|timed out|warn)\b", re.I)
MASKS = [
    (re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+"), r"\1 ***"),
    (re.compile(r"(?i)(rtmps?|srt|whip|whep)://[^\s\"']+"), r"\1://***"),
    (re.compile(r"(?i)\b([a-z0-9_]*(?:token|secret|key|password|passwd|pass|auth|sig|totp|invite|cookie|session)[a-z0-9_]*)(\s*[=:]\s*|\"\s*:\s*\")([^\s\"',&]+)"), r"\1\2***"),
    (re.compile(r"(?i)([?&](?:token|key|sig|secret|auth|pass|password)=)[^&\s\"']+"), r"\1***"),
    (re.compile(r"://([^/\s:@]+):([^@\s/]+)@"), r"://\1:***@"),
    (re.compile(r"\b(?:live_|sk_|ghp_|gho_|xox[abp]-)[A-Za-z0-9_-]{8,}"), "***"),
    (re.compile(r"\b[A-Fa-f0-9]{32,}\b"), "***"),
    (re.compile(r"\b[A-Za-z0-9+_-]{40,}={0,2}"), "***"),
]


def mask(text):
    for rx, rep in MASKS:
        text = rx.sub(rep, text)
    return text


def run(args, timeout=8):
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as e:
        return None, type(e).__name__
    return r, None


def read(path):
    try:
        with open(path) as f:
            return f.read()
    except OSError:
        return None


def human_bytes(n):
    for unit in ("B", "KiB", "MiB", "GiB", "TiB"):
        if abs(n) < 1024 or unit == "TiB":
            return f"{n:.0f}{unit}" if unit == "B" else f"{n:.1f}{unit}"
        n /= 1024.0
    return f"{n:.1f}TiB"


def human_secs(s):
    s = int(s)
    if s < 60:
        return f"{s}s"
    if s < 3600:
        return f"{s // 60}m{s % 60:02d}s"
    if s < 86400:
        return f"{s // 3600}h{(s % 3600) // 60:02d}m"
    return f"{s // 86400}d{(s % 86400) // 3600}h"


ROLL_DONE_SHOWN = 600


def roll_line(path=None, now=None):
    try:
        with open(path or slopnode.ROLL_FILE) as f:
            d = json.load(f)
    except (OSError, ValueError):
        return None
    if not isinstance(d, dict) or not isinstance(d.get("service"), str):
        return None
    now = time.time() if now is None else now
    since = d.get("since")
    age = max(0, int(now - since)) if isinstance(since, (int, float)) else None
    phase = str(d.get("phase") or "?")
    k, n = d.get("k"), d.get("n")
    finished = phase in ("done", "removed") and k == n
    if finished and (age is None or age > ROLL_DONE_SHOWN):
        return None
    text = f"roll: {d['service']} {k}/{n} {phase}"
    if isinstance(d.get("instance"), int):
        text += f" (instance {d['instance']})"
    if age is not None:
        text += f" · {human_secs(age)}"
    if d.get("error"):
        text += f" · {mask(str(d['error']))[:160]}"
    return text, "bad" if phase in ("rolled-back", "failed", "rolling-back") else ""


class Box:
    def __init__(self):
        self.pair = slopnode.read_env(os.path.join(slopnode.NODE_DIR, "pair.env"))
        self.unreadable = self.pair.why if isinstance(self.pair, slopnode.Unreadable) else None
        self.is_node = bool(self.pair.get("NODE_IP")) or bool(self.unreadable)
        if self.is_node:
            self.role = "node"
            self.name = self.pair.get("NODE_NAME") or socket.gethostname()
            self.ip = self.pair.get("NODE_IP", "")
            self.iface = slopnode.IFACE
            hub_ip = self.pair.get("HUB_IP") or ("" if self.unreadable else "10.66.0.1")
            default_url = f"http://{hub_ip}:{slopnode.FLEET_PORT}/health" if hub_ip else None
            self.hub_url = os.environ.get("SLOP_STATS_HUB_URL", default_url)
            self.hub_label = f"hub {hub_ip}:{slopnode.FLEET_PORT}" if hub_ip else "hub"
        else:
            env = slopnode.read_env(os.path.join(slopnode.ROOT, ".env"))
            self.role = "hub"
            self.name = env.get("MACHINE_NAME") or env.get("ENV_NAME") or socket.gethostname()
            self.ip = ""
            self.iface = HUB_IFACE
            self.hub_url = None
            self.hub_label = ""

    def ip_text(self):
        if self.ip:
            return self.ip
        return f"ip unavailable ({self.unreadable})" if self.unreadable else ""

    def ops_token(self):
        if self.is_node:
            t = (read(os.path.join(slopnode.NODE_DIR, "ops_token")) or "").strip()
        else:
            t = slopnode.read_env(os.path.join(slopnode.ROOT, ".env")).get("OPS_TOKEN", "").strip()
        return t or None

    def no_token_why(self):
        return f"ops token unavailable ({self.unreadable})" if self.unreadable else "no ops token here"


def http_get(url, timeout=HTTP_TIMEOUT, token=None, limit=256 * 1024):
    headers = {"user-agent": "slop-stats"}
    if token:
        headers["authorization"] = f"Bearer {token}"
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=timeout) as r:
            body = r.read(limit)
            return {"ok": True, "code": r.status, "ms": (time.monotonic() - t0) * 1000, "body": body}
    except urllib.error.HTTPError as e:
        return {"ok": False, "code": e.code, "ms": (time.monotonic() - t0) * 1000, "why": f"http {e.code}"}
    except (urllib.error.URLError, OSError, ValueError) as e:
        why = getattr(e, "reason", e)
        why = "timed out" if isinstance(why, socket.timeout) or "timed out" in str(why) else str(why)
        return {"ok": False, "code": None, "ms": (time.monotonic() - t0) * 1000, "why": mask(why)[:60]}


def as_json(res):
    try:
        return json.loads(res.get("body") or b"{}")
    except (ValueError, TypeError):
        return {}


def cpu_sample():
    text = read(os.path.join(PROC, "stat")) or ""
    line = text.splitlines()[0] if text else ""
    try:
        v = [int(x) for x in line.split()[1:9]]
        return sum(v), v[3] + v[4], v[4]
    except (ValueError, IndexError):
        return None


def mem():
    m = {}
    for line in (read(os.path.join(PROC, "meminfo")) or "").splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            try:
                m[k] = int(v.split()[0]) * 1024
            except (ValueError, IndexError):
                pass
    total = m.get("MemTotal", 0)
    return total - m.get("MemAvailable", 0), total


def swap():
    m = {}
    for line in (read(os.path.join(PROC, "meminfo")) or "").splitlines():
        k, _, v = line.partition(":")
        if k in ("SwapTotal", "SwapFree"):
            try:
                m[k] = int(v.split()[0]) * 1024
            except (ValueError, IndexError):
                pass
    total = m.get("SwapTotal", 0)
    return total - m.get("SwapFree", total), total


def default_iface(route_text):
    best = None
    for line in (route_text or "").splitlines()[1:]:
        f = line.split()
        if len(f) < 8 or f[1] != "00000000" or f[7] != "00000000":
            continue
        try:
            metric = int(f[6])
        except ValueError:
            continue
        if best is None or metric < best[0]:
            best = (metric, f[0])
    return best[1] if best else None


def net_counters(iface=None):
    dev = read(os.path.join(PROC, "net", "dev"))
    if not dev:
        return None
    counters = {}
    for line in dev.splitlines()[2:]:
        name, _, rest = line.partition(":")
        f = rest.split()
        if len(f) >= 9:
            try:
                counters[name.strip()] = (int(f[0]), int(f[8]))
            except ValueError:
                continue
    iface = iface or os.environ.get("SLOP_STATS_IFACE") or default_iface(read(os.path.join(PROC, "net", "route")))
    if not iface or iface not in counters:
        iface = next((n for n in counters if n != "lo"), None)
    if not iface:
        return None
    rx, tx = counters[iface]
    return iface, rx, tx


def size_bytes(text):
    m = re.match(r"\s*([0-9.]+)\s*([KMGTP]?)(i?)B", text or "", re.I)
    if not m:
        return None
    unit = m.group(2).upper()
    base = 1024 if m.group(3) or unit == "" else 1000
    return float(m.group(1)) * base ** ("KMGTP".index(unit) + 1 if unit else 0)


def percent(text):
    try:
        return float(str(text).strip().rstrip("%"))
    except (ValueError, TypeError):
        return None


def loadavg():
    parts = (read(os.path.join(PROC, "loadavg")) or "").split()
    return parts[:3] if len(parts) >= 3 else None


def uptime():
    try:
        return float((read(os.path.join(PROC, "uptime")) or "").split()[0])
    except (ValueError, IndexError):
        return None


def disks():
    out = []
    seen = set()
    for path in ("/", "/var/lib/docker"):
        try:
            st = os.stat(path)
            if st.st_dev in seen:
                continue
            seen.add(st.st_dev)
            u = shutil.disk_usage(path)
            out.append((path, u.used, u.total))
        except OSError:
            continue
    return out


def proc_times():
    out = {}
    try:
        pids = [p for p in os.listdir(PROC) if p.isdigit()]
    except OSError:
        return out
    for pid in pids:
        text = read(os.path.join(PROC, pid, "stat"))
        if not text or ")" not in text:
            continue
        try:
            comm = text[text.index("(") + 1:text.rindex(")")]
            rest = text[text.rindex(")") + 2:].split()
            out[pid] = (comm, int(rest[11]) + int(rest[12]))
        except (ValueError, IndexError):
            continue
    return out


def handshakes(iface):
    r, err = run(["wg", "show", iface, "latest-handshakes"], timeout=5)
    if r is None or r.returncode != 0:
        return None
    now = int(time.time())
    ages = []
    for line in r.stdout.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[1].isdigit():
            t = int(parts[1])
            ages.append(now - t if t else None)
    return ages


def docker_json_lines(args, timeout):
    r, err = run([slopnode.DOCKER, *args], timeout=timeout)
    if r is None:
        return None, f"{slopnode.DOCKER} {err}"
    if r.returncode != 0:
        why = (r.stderr or r.stdout or "").strip().splitlines()
        return None, mask(why[-1] if why else f"{slopnode.DOCKER} exit {r.returncode}")[:90]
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
    return [x for x in rows if isinstance(x, dict)], None


def labels(row):
    raw = row.get("Labels") or ""
    if isinstance(raw, dict):
        return raw
    out = {}
    for part in raw.split(","):
        if "=" in part:
            k, v = part.split("=", 1)
            out[k] = v
    return out


def container_name(row):
    n = row.get("Names") or row.get("Name") or ""
    if isinstance(n, list):
        n = n[0] if n else ""
    return n.lstrip("/")


class Collector:
    def __init__(self, box):
        self.box = box
        self.lock = threading.Lock()
        self.data = {}
        self.stop = threading.Event()
        self.prev_cpu = None
        self.prev_procs = None
        self.prev_at = None
        self.prev_net = None
        self.hist = {k: deque(maxlen=HIST) for k in SERIES}
        self.chist = {}
        self.last_sample_at = None
        self.seeded = None

    def put(self, key, value):
        with self.lock:
            self.data[key] = (time.time(), value)

    def get(self, key):
        with self.lock:
            return self.data.get(key, (None, None))

    def push(self, key, value):
        if isinstance(value, (int, float)):
            with self.lock:
                self.hist[key].append(float(value))

    def push_container(self, name, cpu, mem_used):
        with self.lock:
            ch = self.chist.setdefault(name, {"cpu": deque(maxlen=HIST), "mem": deque(maxlen=HIST)})
            if isinstance(cpu, (int, float)):
                ch["cpu"].append(float(cpu))
            if isinstance(mem_used, (int, float)):
                ch["mem"].append(float(mem_used))

    def series(self, key):
        with self.lock:
            return list(self.hist.get(key, ()))

    def container_series(self, name, key):
        with self.lock:
            return list(self.chist.get(name, {}).get(key, ()))

    def seed(self, samples):
        cols = {k: [] for k in SERIES}
        per = {}
        for smp in samples if isinstance(samples, list) else []:
            if not isinstance(smp, dict):
                continue
            h = smp.get("host") or {}
            net = h.get("net") or {}
            site = smp.get("site") or {}
            for key, v in (("cpu", h.get("cpu_pct")), ("iowait", h.get("iowait_pct")), ("mem", h.get("mem_used")), ("viewers", site.get("viewers")), ("live", site.get("live"))):
                if isinstance(v, (int, float)):
                    cols[key].append(float(v))
            for key, v in (("rx", net.get("rx_bps")), ("tx", net.get("tx_bps"))):
                if isinstance(v, (int, float)):
                    cols[key].append(float(v) / 8)
            for ct in smp.get("containers") or []:
                if isinstance(ct, dict) and isinstance(ct.get("name"), str):
                    d = per.setdefault(ct["name"], {"cpu": [], "mem": []})
                    if isinstance(ct.get("cpu_pct"), (int, float)):
                        d["cpu"].append(float(ct["cpu_pct"]))
                    if isinstance(ct.get("mem_bytes"), (int, float)):
                        d["mem"].append(float(ct["mem_bytes"]))
        with self.lock:
            for k, vals in cols.items():
                if vals:
                    self.hist[k] = deque(vals + list(self.hist[k]), maxlen=HIST)
            for name, d in per.items():
                ch = self.chist.setdefault(name, {"cpu": deque(maxlen=HIST), "mem": deque(maxlen=HIST)})
                for k in ("cpu", "mem"):
                    if d[k]:
                        ch[k] = deque(d[k] + list(ch[k]), maxlen=HIST)
            last = samples[-1] if isinstance(samples, list) and samples and isinstance(samples[-1], dict) else {}
            if last.get("at"):
                self.last_sample_at = last["at"]
        return sum(len(v) for v in cols.values())

    def seed_from_agent(self):
        agent = self.endpoint("agent", 4300, "/health", "SLOP_STATS_AGENT_URL")
        if not agent.get("ok"):
            self.seeded = {"ok": False, "why": agent.get("why") or "agent not answering"}
            return self.seeded
        token = self.box.ops_token()
        if not token:
            self.seeded = {"ok": False, "why": self.box.no_token_why()}
            return self.seeded
        base = agent["url"].rsplit("/health", 1)[0]
        m = http_get(base + "/api/metrics?since=1970-01-01T00:00:00Z", timeout=max(HTTP_TIMEOUT, 4), token=token, limit=8 * 1024 * 1024)
        token = None
        if not m["ok"]:
            self.seeded = {"ok": False, "why": m.get("why")}
            return self.seeded
        samples = as_json(m).get("samples") or []
        self.seed(samples)
        self.seeded = {"ok": True, "samples": len(samples)}
        return self.seeded

    def host(self):
        now = time.monotonic()
        cpu = cpu_sample()
        procs = proc_times()
        pct = None
        top = []
        if self.prev_cpu and cpu and cpu[0] > self.prev_cpu[0]:
            pct = 100.0 * (1 - (cpu[1] - self.prev_cpu[1]) / (cpu[0] - self.prev_cpu[0]))
        if self.prev_procs is not None and self.prev_at:
            ticks = os.sysconf("SC_CLK_TCK") if hasattr(os, "sysconf") else 100
            dt = max(0.001, now - self.prev_at)
            for pid, (comm, t) in procs.items():
                old = self.prev_procs.get(pid)
                if old and old[0] == comm and t >= old[1]:
                    p = 100.0 * (t - old[1]) / ticks / dt
                    if p > 0:
                        top.append((comm, p, pid))
        iowait = None
        if self.prev_cpu and cpu and cpu[0] > self.prev_cpu[0]:
            iowait = 100.0 * (cpu[2] - self.prev_cpu[2]) / (cpu[0] - self.prev_cpu[0])
        top.sort(key=lambda x: -x[1])
        net = net_counters()
        rx = tx = None
        if net and self.prev_net and self.prev_net[1] == net[0] and self.prev_at:
            dt = max(0.001, now - self.prev_net[0])
            if net[1] >= self.prev_net[2] and net[2] >= self.prev_net[3]:
                rx, tx = (net[1] - self.prev_net[2]) / dt, (net[2] - self.prev_net[3]) / dt
        self.prev_net = (now, net[0], net[1], net[2]) if net else None
        self.prev_cpu, self.prev_procs, self.prev_at = cpu, procs, now
        used, total = mem()
        ffmpeg = [x for x in top if x[0].startswith("ffmpeg")]
        ffmpeg_cpu = sum(p for _, p, _ in ffmpeg)
        self.put("host", {
            "cpu": pct, "iowait": iowait, "cores": os.cpu_count() or 1, "load": loadavg(), "mem": (used, total),
            "swap": swap(), "disks": disks(), "uptime": uptime(), "top": top,
            "ffmpeg": ffmpeg, "ffmpeg_cpu": ffmpeg_cpu,
            "ffmpeg_count": sum(1 for comm, _ in procs.values() if comm.startswith("ffmpeg")),
            "net": {"iface": net[0] if net else None, "rx": rx, "tx": tx},
        })
        if pct is not None:
            self.push("cpu", pct)
            self.push("iowait", iowait)
            self.push("ffmpeg", ffmpeg_cpu)
        if total:
            self.push("mem", used)
        self.push("rx", rx)
        self.push("tx", tx)

    def tunnel(self):
        self.put("tunnel", handshakes(self.box.iface))

    def containers(self):
        rows, err = docker_json_lines(["ps", "-a", "--format", "{{json .}}"], timeout=8)
        self.put("ps", {"rows": rows or [], "err": err})

    def stats(self):
        rows, err = docker_json_lines(["stats", "--no-stream", "--format", "{{json .}}"], timeout=15)
        by = {}
        for r in rows or []:
            by[container_name(r)] = r
        self.put("stats", {"by": by, "err": err})
        for name, r in by.items():
            used = str(r.get("MemUsage") or "").split("/")[0]
            self.push_container(name, percent(r.get("CPUPerc")), size_bytes(used))

    def service_ips(self, service):
        ips = []
        _, ps = self.get("ps")
        for row in (ps or {}).get("rows", []):
            if labels(row).get("com.docker.compose.service") == service and str(row.get("State", "")).lower() == "running":
                r, _ = run([slopnode.DOCKER, "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}", container_name(row)], timeout=5)
                if r is not None and r.returncode == 0:
                    ips += [ip for ip in r.stdout.split() if ip]
        return ips

    def endpoint(self, service, port, path, env_key):
        override = os.environ.get(env_key)
        if override:
            urls = [override]
        else:
            hosts = ["127.0.0.1"] + ([self.box.ip] if self.box.ip else []) + self.service_ips(service)
            urls = []
            for h in hosts:
                u = f"http://{h}:{port}{path}"
                if u not in urls:
                    urls.append(u)
        last = None
        for u in urls[:4]:
            res = http_get(u, timeout=min(HTTP_TIMEOUT, 1.5))
            res["url"] = u
            if res["ok"] or res.get("code"):
                return res
            last = res
        return last or {"ok": False, "why": "no address", "url": ""}

    def local(self):
        api = self.endpoint("api", 4000, "/api/health", "SLOP_STATS_API_URL")
        agent = self.endpoint("agent", 4300, "/health", "SLOP_STATS_AGENT_URL")
        metrics = None
        if agent.get("ok"):
            token = self.box.ops_token()
            if token:
                base = agent["url"].rsplit("/health", 1)[0]
                m = http_get(base + "/api/metrics", token=token)
                token = None
                metrics = {"ok": m["ok"], "why": m.get("why"), "json": as_json(m) if m["ok"] else {}}
            else:
                metrics = {"ok": False, "why": self.box.no_token_why(), "json": {}}
        if api.get("ok"):
            self.push("api_ms", api.get("ms"))
        if metrics and metrics["ok"]:
            samples = metrics["json"].get("samples") or []
            last = samples[-1] if samples and isinstance(samples[-1], dict) else {}
            if last.get("at") != self.last_sample_at:
                self.last_sample_at = last.get("at")
                site = last.get("site") or {}
                self.push("viewers", site.get("viewers"))
                self.push("live", site.get("live"))
        self.put("local", {"api": api, "api_json": as_json(api) if api.get("ok") else {}, "agent": agent, "agent_json": as_json(agent) if agent.get("ok") else {}, "metrics": metrics})

    def hub(self):
        res = http_get(self.box.hub_url) if self.box.hub_url else None
        if res and res.get("ok"):
            self.push("hub_ms", res.get("ms"))
        self.put("hub", res)

    def internet(self):
        res = http_get(PUBLIC_URL) if PUBLIC_URL else None
        if res and res.get("ok"):
            self.push("net_ms", res.get("ms"))
        self.put("internet", res)

    def errors(self):
        seen, ps = self.get("ps")
        if seen is None:
            self.containers()
            _, ps = self.get("ps")
        found = []
        for row in (ps or {}).get("rows", []):
            if str(row.get("State", "")).lower() != "running":
                continue
            name = container_name(row)
            r, _ = run([slopnode.DOCKER, "logs", "--tail", "120", "--timestamps", name], timeout=6)
            if r is None:
                continue
            for line in ((r.stdout or "") + (r.stderr or "")).splitlines():
                if ERROR_RE.search(line):
                    found.append((line[:30], name, mask(line.strip())))
        found.sort(key=lambda x: x[0])
        self.put("errors", [(n, line) for _, n, line in found[-200:]])

    def loop_once(self, fn):
        try:
            fn()
        except Exception as e:
            self.put(f"crash:{fn.__name__}", mask(f"{type(e).__name__}: {e}"))

    def loop(self, fn, every):
        while not self.stop.is_set():
            try:
                fn()
            except Exception as e:
                self.put(f"crash:{fn.__name__}", mask(f"{type(e).__name__}: {e}"))
            self.stop.wait(every)

    def start(self):
        threading.Thread(target=self.loop_once, args=(self.seed_from_agent,), daemon=True).start()
        jobs = [(self.host, EVERY), (self.tunnel, EVERY), (self.containers, EVERY), (self.stats, EVERY), (self.local, EVERY), (self.hub, max(EVERY, 5)), (self.internet, max(EVERY, 10)), (self.errors, 15)]
        for fn, every in jobs:
            threading.Thread(target=self.loop, args=(fn, every), daemon=True).start()

    def once(self):
        self.host()
        time.sleep(0.5)
        threads = [threading.Thread(target=fn) for fn in (self.host, self.tunnel, self.containers, self.stats, self.hub, self.internet)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.local()
        self.errors()


def check_text(res, label):
    if res is None:
        return f"{label} checking..", "dim"
    if res.get("ok"):
        return f"{label} ok {res['ms']:.0f}ms", ""
    return f"{label} unreachable ({res.get('why') or 'no answer'})", "bad"


def tunnel_text(box, ages, seen):
    if seen is None:
        return f"tunnel {box.iface} checking..", "dim"
    if ages is None:
        return f"tunnel {box.iface} down", "bad"
    if not ages:
        return f"tunnel {box.iface} no peers", "bad"
    if box.is_node:
        a = ages[0]
        if a is None:
            return f"tunnel {box.iface} never handshook", "bad"
        return f"tunnel {box.iface} handshake {human_secs(a)} ago", "bad" if a > STALE_HANDSHAKE else ""
    fresh = sum(1 for a in ages if a is not None and a <= STALE_HANDSHAKE)
    return f"tunnel {box.iface} {fresh}/{len(ages)} peers fresh", "" if fresh == len(ages) else "bad"


def header_lines(c):
    box = c.box
    out = []
    when = time.strftime("%H:%M:%S %Z")
    ip = box.ip_text()
    out.append((f"slop stats: {box.name}  {ip + '  ' if ip else ''}{box.role}  {when}  every {EVERY:.0f}s  read-only", "bold"))
    if box.unreadable:
        out.append((f"pair   {slopnode.NODE_DIR}/pair.env unavailable ({box.unreadable}): no node ip, hub address or ops token. run without SLOP_STATS_NO_SUDO for them", "bad"))
    _, h = c.get("host")
    if h:
        cpu = f"{h['cpu']:.0f}%" if h["cpu"] is not None else ".."
        load = " ".join(h["load"]) if h["load"] else "?"
        used, total = h["mem"]
        disk = "  ".join(f"disk {p} {100 * u / t:.0f}% ({human_bytes(u)} / {human_bytes(t)})" for p, u, t in h["disks"] if t)
        up = f"  up {human_secs(h['uptime'])}" if h["uptime"] else ""
        hot = h["cpu"] is not None and h["cpu"] >= 90
        out.append((f"host   cpu {cpu} of {h['cores']} cores  load {load}  ram {human_bytes(used)} / {human_bytes(total)}  {disk}{up}", "bad" if hot else ""))
        ff = h["ffmpeg"]
        ff_total = sum(p for _, p, _ in ff)
        top = "  ".join(f"{comm} {p:.0f}%" for comm, p, _ in [x for x in h["top"] if x[1] >= 1][:6])
        out.append((f"ffmpeg {h['ffmpeg_count']} running, {ff_total:.0f}% cpu ({ff_total / max(1, h['cores']):.0f}% of the box)   top: {top or '..'}", "bad" if ff_total / max(1, h["cores"]) >= 80 else ""))
    else:
        out.append(("host   reading..", "dim"))
    seen, ages = c.get("tunnel")
    parts = [tunnel_text(box, ages, seen)]
    if box.is_node and box.hub_url:
        seen_h, hub = c.get("hub")
        parts.append(check_text(hub if seen_h else None, box.hub_label))
    elif box.is_node:
        parts.append((f"hub address unavailable ({box.unreadable or 'not paired'})", "dim"))
    seen_i, net = c.get("internet")
    if PUBLIC_URL:
        parts.append(check_text(net if seen_i else None, "internet"))
    bad = any(k == "bad" for _, k in parts)
    out.append(("net    " + "   ".join(t for t, _ in parts), "bad" if bad else ""))
    if box.is_node:
        seen_h, hub = c.get("hub")
        if seen_h and hub and not hub.get("ok"):
            out.append(("       the hub can't be reached from here. everything below is read from this machine only", "bad"))
    _, loc = c.get("local")
    if loc:
        api, aj = loc["api"], loc["api_json"]
        if api.get("ok"):
            bits = [f"api ok {api['ms']:.0f}ms"]
            for k in ("build", "version", "live"):
                if aj.get(k) is not None and not isinstance(aj.get(k), (dict, list)):
                    bits.append(f"{k} {aj[k]}")
            api_t = " ".join(bits)
        else:
            api_t = f"api {'http ' + str(api['code']) if api.get('code') else 'not answering'}"
        ag, gj = loc["agent"], loc["agent_json"]
        if ag.get("ok"):
            ag_t = f"agent ok build {gj.get('build', '?')} up {human_secs(gj.get('up_secs', 0))} {gj.get('samples', '?')} samples"
        else:
            ag_t = f"agent {'http ' + str(ag['code']) if ag.get('code') else 'not answering'}"
        out.append((f"local  {api_t}   {ag_t}", "" if api.get("ok") and ag.get("ok") else "bad"))
        m = loc.get("metrics")
        if m and m.get("ok"):
            samples = m["json"].get("samples") or []
            s = samples[-1] if samples else {}
            probs = s.get("problems") or []
            site = s.get("site") or {}
            site_t = "  ".join(f"{k} {v}" for k, v in site.items())
            out.append((f"agent  {len(probs)} problem{'' if len(probs) == 1 else 's'}{': ' + mask('; '.join(probs))[:200] if probs else ''}{'   ' + site_t if site_t else ''}", "bad" if probs else ""))
        elif m:
            out.append((f"agent  metrics unavailable: {m.get('why') or 'no answer'}", "dim"))
    else:
        out.append(("local  asking api and agent..", "dim"))
    for key in list(c.data.keys()):
        if key.startswith("crash:"):
            out.append((f"{key[6:]} broke: {c.get(key)[1]}", "bad"))
    return out


def container_rows(c):
    _, ps = c.get("ps")
    _, st = c.get("stats")
    rows = []
    for row in (ps or {}).get("rows", []):
        name = container_name(row)
        s = (st or {}).get("by", {}).get(name, {})
        state = str(row.get("State") or "?")
        status = str(row.get("Status") or "")
        m = re.search(r"\((healthy|unhealthy|health: starting)\)", status)
        health = m.group(1) if m else ""
        rows.append({
            "name": name,
            "service": labels(row).get("com.docker.compose.service", ""),
            "state": f"{state} {health}".strip(),
            "status": status,
            "cpu": s.get("CPUPerc") if isinstance(s.get("CPUPerc"), str) else "",
            "mem": mem_text(s),
            "bad": state.lower() not in ("running",) or health == "unhealthy",
        })
    rows.sort(key=lambda r: (not r["bad"], r["name"]))
    return rows, (ps or {}).get("err"), (st or {}).get("err")


def mem_text(s):
    m = s.get("MemUsage")
    if isinstance(m, str):
        return m
    if isinstance(m, (int, float)) and isinstance(s.get("MemLimit"), (int, float)):
        return f"{human_bytes(m)} / {human_bytes(s['MemLimit'])}"
    return ""


def row_text(r):
    return f"{r['name'][:34]:<34} {r['state'][:20]:<20} {r['cpu'][:8]:>8}  {r['mem'][:24]:<24} {r['status'][:30]}"


def text_snapshot(c):
    lines = [t for t, _ in header_lines(c)]
    rows, perr, serr = container_rows(c)
    lines.append("")
    if perr:
        lines.append(f"containers: {perr}")
    lines.append(f"  {'container':<34} {'state':<20} {'cpu':>8}  {'mem':<24} status")
    lines += [("! " if r["bad"] else "  ") + row_text(r) for r in rows]
    if serr:
        lines.append(f"  docker stats: {serr}")
    roll = roll_line()
    if roll:
        lines.append(f"  {roll[0]}")
    _, errs = c.get("errors")
    lines.append("")
    lines.append(f"recent log errors ({len(errs or [])})")
    lines += [f"  {n[:24]:<24} {line}" for n, line in (errs or [])[-12:]]
    return lines


def screen(scr):
    import curses

    box = Box()
    c = Collector(box)
    c.start()
    curses.curs_set(0)
    scr.timeout(1000)
    cur = 0
    msg = ""
    attrs = {"bold": curses.A_BOLD, "bad": curses.A_BOLD, "dim": curses.A_DIM, "": 0}
    try:
        while True:
            h, w = scr.getmaxyx()
            scr.erase()
            y = 0
            for text, kind in header_lines(c):
                if y < h - 2:
                    scr.addnstr(y, 0, text, w - 1, attrs.get(kind, 0))
                y += 1
            rows, perr, serr = container_rows(c)
            _, errs = c.get("errors")
            errs = errs or []
            cur = max(0, min(cur, len(rows) - 1))
            y += 1
            if perr and y < h - 2:
                scr.addnstr(y, 0, f"containers: {perr}", w - 1, curses.A_BOLD)
                y += 1
            if y < h - 2:
                scr.addnstr(y, 0, f"  {'container':<34} {'state':<20} {'cpu':>8}  {'mem':<24} status", w - 1, curses.A_UNDERLINE)
            y += 1
            room = max(0, h - 2 - y - min(len(errs), 6) - 2)
            first = max(0, cur - room + 1) if room else 0
            for i, r in enumerate(rows[first:first + room], start=first):
                attr = curses.A_REVERSE if i == cur else 0
                if r["bad"]:
                    attr |= curses.A_BOLD
                scr.addnstr(y, 0, ("! " if r["bad"] else "  ") + row_text(r), w - 1, attr)
                y += 1
            if serr and y < h - 2:
                scr.addnstr(y, 0, f"  docker stats: {serr}", w - 1, curses.A_DIM)
                y += 1
            roll = roll_line()
            if roll and y < h - 2:
                scr.addnstr(y, 0, f"  {roll[0]}", w - 1, attrs.get(roll[1], 0))
                y += 1
            y += 1
            if y < h - 2:
                scr.addnstr(y, 0, f"recent log errors ({len(errs)})  e: all", w - 1, curses.A_UNDERLINE)
                y += 1
            for n, line in errs[-max(0, h - 2 - y):] if h - 2 - y > 0 else []:
                scr.addnstr(y, 0, f"  {n[:24]:<24} {line}", w - 1)
                y += 1
            scr.addnstr(h - 2, 0, msg, w - 1)
            scr.addnstr(h - 1, 0, "j/k: pick  enter: logs  e: log errors  q: quit   read-only, nothing here changes the machine", w - 1)
            k = scr.getch()
            if k == -1:
                continue
            msg = ""
            if k in (curses.KEY_UP, ord("k")):
                cur -= 1
            elif k in (curses.KEY_DOWN, ord("j")):
                cur += 1
            elif k in (ord("q"), 27):
                return
            elif k == ord("e"):
                scr.timeout(-1)
                slopnode.pager(scr, "log errors, read from this machine", [f"{n}  {line}" for n, line in errs] or ["no errors in the last 120 lines of any container"])
                scr.timeout(1000)
            elif k in (10, 13, curses.KEY_ENTER, ord("l")) and rows:
                name = rows[cur]["name"]
                r, err = run([slopnode.DOCKER, "logs", "--tail", "300", "--timestamps", name], timeout=10)
                lines = [mask(x) for x in ((r.stdout or "") + (r.stderr or "")).splitlines()] if r is not None else [f"docker logs: {err}"]
                scr.timeout(-1)
                slopnode.pager(scr, f"logs: {name}", lines or [f"no logs for {name}"])
                scr.timeout(1000)
    finally:
        c.stop.set()


def main():
    p = argparse.ArgumentParser(description="read-only local view of this machine: containers, cpu, tunnel, hub, errors. works with the hub down (docs/local-stats.md)")
    p.add_argument("--once", action="store_true", help="print one snapshot and exit")
    a = p.parse_args()
    if a.once or not (sys.stdin.isatty() and sys.stdout.isatty()):
        c = Collector(Box())
        c.once()
        print("\n".join(text_snapshot(c)))
        return
    import curses

    curses.wrapper(screen)


if __name__ == "__main__":
    main()
