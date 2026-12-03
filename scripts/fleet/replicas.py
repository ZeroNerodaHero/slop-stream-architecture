#!/usr/bin/env python3
import argparse
import copy
import json
import os
import subprocess
import sys
import tempfile

REPLICABLE = ("api", "chat", "events", "home")
MAX = 8
BLOCK = {"api": 4010, "chat": 4020, "events": 4030, "home": 4040}
FIRST = {"api": 4000, "chat": 4100, "events": 4101, "home": 4102}
INNER = {"api": 4000, "chat": 4100, "events": 4100, "home": 4100}
DROPPED = ("container_name", "ports", "depends_on", "hostname", "build", "profiles", "links", "domainname")
GENERATED_BY = "scripts/fleet/replicas.py"
REFUSED = {
    "relay": "relay runs once per machine: the hub's udp 8189 is forwarded to exactly one node",
    "dummy": "dummy keeps one instance and its own restart",
}


def port_of(service, i):
    if service not in FIRST or not 1 <= i <= MAX:
        return None
    return FIRST[service] if i == 1 else BLOCK[service] + i


def instance_name(service, i):
    return service if i == 1 else f"{service}-{i}"


def parse_counts(text):
    out = {}
    for part in (text or "").split(","):
        part = part.strip()
        if not part:
            continue
        name, sep, n = part.partition("=")
        name = name.strip()
        if not sep:
            raise ValueError(f"'{part}' isn't service=count, e.g. api=3")
        if name in REFUSED:
            raise ValueError(f"{name} can't have replicas: {REFUSED[name]}")
        if name not in REPLICABLE:
            raise ValueError(f"'{name}' can't have replicas: only {', '.join(REPLICABLE)}")
        n = n.strip()
        if not n.isdigit() or not 1 <= int(n) <= MAX:
            raise ValueError(f"{name}: 1 to {MAX} instances, got '{n}'")
        out[name] = int(n)
    return out


def counts_text(counts):
    return ",".join(f"{s}={counts[s]}" for s in REPLICABLE if s in counts)


def merged(docker, project, root, files, services, env_file=None):
    cmd = [*docker.split(), "compose", "-p", project, "--project-directory", root]
    for f in files:
        cmd += ["-f", f]
    if env_file:
        cmd += ["--env-file", env_file]
    cmd += ["config", "--no-interpolate", "--format", "json", *services]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"docker compose config failed: {(r.stderr or r.stdout).strip()[:400]}")
    return json.loads(r.stdout).get("services") or {}


def labels_of(svc):
    labels = svc.get("labels") or {}
    if isinstance(labels, list):
        labels = dict(l.split("=", 1) if "=" in l else (l, "") for l in labels)
    return dict(labels)


def env_of(svc):
    env = svc.get("environment") or {}
    if isinstance(env, list):
        env = dict(e.split("=", 1) if "=" in e else (e, None) for e in env)
    return dict(env)


def networks_with_alias(svc, alias):
    nets = svc.get("networks")
    if isinstance(nets, list):
        nets = {n: None for n in nets}
    nets = dict(nets or {})
    if not nets:
        nets = {"default": None}
    target = "default" if "default" in nets else next(iter(nets))
    conf = dict(nets.get(target) or {})
    aliases = [a for a in conf.get("aliases") or [] if a != alias]
    conf["aliases"] = aliases + [alias]
    nets[target] = conf
    return nets


def stamp(svc, service, i):
    labels = labels_of(svc)
    labels["slop.role"] = service
    labels["slop.instance"] = str(i)
    env = env_of(svc)
    env["INSTANCE"] = str(i)
    return labels, env


def copy_instance(base, service, i, node):
    svc = copy.deepcopy(base)
    for k in DROPPED:
        svc.pop(k, None)
    name = base.get("container_name") or service
    svc["container_name"] = f"{name}-{i}"
    if node:
        svc["ports"] = [f"${{NODE_IP:?}}:{port_of(service, i)}:{INNER[service]}"]
    svc["labels"], svc["environment"] = stamp(base, service, i)
    svc["networks"] = networks_with_alias(base, f"{service}-any")
    return svc


def first_instance(base, service):
    labels, env = stamp(base, service, 1)
    return {"labels": labels, "environment": {"INSTANCE": env["INSTANCE"]}, "networks": networks_with_alias(base, f"{service}-any")}


def append_entries(value, entries):
    value = value or ""
    have = {e.split("=", 1)[0] for e in value.split(",")}
    extra = [e for e in entries if e.split("=", 1)[0] not in have]
    if not extra:
        return value
    return ",".join([value, *extra]) if value else ",".join(extra)


def agent_entries(counts, present):
    timings, health, online = [], [], []
    for service in REPLICABLE:
        if service not in present:
            continue
        for i in range(2, counts.get(service, 1) + 1):
            name = instance_name(service, i)
            timings.append(f"{name}=http://{name}:9300")
            if service != "api":
                health.append(f"{name}=http://{name}:{INNER[service]}/health")
            if service in ("events", "chat"):
                online.append(f"{name}=http://{name}:{INNER[service]}/online")
    return {"TIMINGS_FROM": timings, "HEALTH_FROM": health, "COUNTS_FROM": online}


def generate(services, counts, node):
    out = {}
    present = [s for s in REPLICABLE if s in services]
    for service in present:
        base = services[service]
        if base.get("hostname"):
            raise ValueError(f"{service} sets hostname:, and every instance needs its own (A18)")
        out[service] = first_instance(base, service)
        for i in range(2, counts.get(service, 1) + 1):
            out[instance_name(service, i)] = copy_instance(base, service, i, node)
    agent = services.get("agent")
    if agent:
        env = env_of(agent)
        add = {}
        for key, entries in agent_entries(counts, present).items():
            if entries:
                add[key] = append_entries(env.get(key), entries)
        if add:
            out["agent"] = {"environment": add}
    if node and "relay" in services and "api" in present:
        out["relay"] = {"environment": {"API_URL": "http://api-any:4000"}}
    return {"x-generated-by": GENERATED_BY, "services": out}


def write(path, doc):
    d = os.path.dirname(os.path.abspath(path))
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=d)
    with os.fdopen(fd, "w") as f:
        json.dump(doc, f, indent=2, sort_keys=True)
        f.write("\n")
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def read_counts(path):
    try:
        with open(path) as f:
            doc = json.load(f)
    except (OSError, ValueError):
        return {}
    out = {}
    for name, svc in (doc.get("services") or {}).items():
        labels = labels_of(svc) if isinstance(svc, dict) else {}
        role, i = labels.get("slop.role"), labels.get("slop.instance", "")
        if role in REPLICABLE and i.isdigit():
            out[role] = max(out.get(role, 1), int(i))
    return out


def build(docker, project, root, files, counts, node, out, env_file=None):
    wanted = list(REPLICABLE) + ["agent"] + (["relay"] if node else [])
    services = merged(docker, project, root, files, [], env_file)
    services = {k: v for k, v in services.items() if k in wanted}
    doc = generate(services, counts, node)
    write(out, doc)
    return doc


def main():
    p = argparse.ArgumentParser(description="write the compose services for the extra instances of api, chat, events and home (docs/rolling-deploys.md)")
    p.add_argument("counts", nargs="*", help="service=count, e.g. api=3 chat=2. a service not named runs 1")
    p.add_argument("-f", "--file", action="append", default=[], help="a compose file, in the order compose takes them")
    p.add_argument("--out", required=True, help="where the generated file goes")
    p.add_argument("--node", action="store_true", help="a fleet node: extra instances publish their ports on ${NODE_IP}")
    p.add_argument("--project", default="stream")
    p.add_argument("--project-directory", default=os.getcwd())
    p.add_argument("--env-file")
    p.add_argument("--docker", default=os.environ.get("SLOP_DOCKER", "docker"))
    a = p.parse_args()
    try:
        counts = parse_counts(",".join(a.counts))
        doc = build(a.docker, a.project, a.project_directory, a.file or ["docker-compose.yml"], counts, a.node, a.out, a.env_file)
    except (ValueError, RuntimeError) as e:
        sys.exit(str(e))
    names = sorted(k for k, v in doc["services"].items() if "container_name" in v)
    print(f"{a.out}: {', '.join(names) if names else 'one instance of each'}")


if __name__ == "__main__":
    main()
