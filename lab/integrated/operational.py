#!/usr/bin/env python3
"""Sustained, disposable production-container acceptance on a Linux Docker host."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from copy import deepcopy
import hashlib
import importlib.util
import ipaddress
import json
import os
from pathlib import Path
import random
import shlex
import signal
import subprocess
import sys
import threading
import time
import traceback
import uuid

import run as integrated
from fixture_cache import FixtureCache

b = integrated.b
LAB = integrated.LAB
NODES = ("a", "b", "c", "d")
ROOMS = ("http://11.77.0.100:8080", "http://11.77.0.100:8082")
NAMES = {"a": ("Alpha", "Beta"), "b": ("Bravo",),
         "c": ("Charlie",), "d": ("Delta",)}
# Rates are household bottlenecks, independent of the application's own shaper.
LINKS = {"a": (12000, 40000, 8, 2, 0.02),
         "b": (1200, 25000, 28, 8, 0.1),
         "c": (3500, 16000, 42, 12, 0.2)}
WAN = {"a": "11.77.0.10", "b": "11.77.0.20", "c": "100.64.77.2"}
LAN = {"a": "10.77.1.1", "b": "10.77.2.1", "c": "10.77.3.1"}
REPORT = b.REPORT
REPORT.update(profile="operational", events=[], samples=[], fixtures={})
api = integrated.api
progress = integrated.progress


def event(kind, **fields):
    REPORT["events"].append({"at": time.time(), "kind": kind, **fields})
    print(kind + " " + json.dumps(fields, default=str), flush=True)


def cli(*args, timeout=120, **kwargs):
    return subprocess.run(args, check=True, timeout=timeout, **kwargs)


def volumes(service, *entries):
    service.setdefault("volumes", []).extend(entries)


def named(name, target, read_only=False):
    return {"type": "volume", "source": name, "target": target,
            "read_only": read_only}


def scale_members(count):
    return [(f"cache-{index + 1}", "abc"[index % 3], index) for index in range(count - len(NODES))]


def add_cache_nodes(services, volume, image, count):
    # Private addresses are accepted only through the local discovery worker.
    # Public routes cannot reach the relay from its own LAN without hairpin NAT.
    households = {"a": ["a", "d"], "b": ["b"], "c": ["c"]}
    for node, household, index in scale_members(count):
        households[household].append(node)
        home = deepcopy(services["home-" + household])
        home["networks"]["lan-" + household]["ipv4_address"] = (
            f"10.77.{'abc'.index(household) + 1}.{20 + index}")
        services["home-" + node] = home
        data = volume("data-" + node)
        services["theater-" + node] = {
            "image": image, "network_mode": "service:home-" + node,
            "depends_on": ["home-" + node], "init": True,
            "environment": {"NODE_EXTRA_CA_CERTS": "/lab/tls/cert.pem"},
            "volumes": [named(data, "/data"), named("fixture-trust", "/lab/tls", True),
                        named(volume("discovery-"+node), "/run/rt-discovery", True)],
        }
        discovery = deepcopy(services["discovery-a"])
        discovery.update(network_mode="service:home-"+node, depends_on=["home-"+node],
                         volumes=[named("discovery-"+node, "/run/rt-discovery")])
        services["discovery-"+node] = discovery
        shaper = deepcopy(services["bandwidth-a"])
        shaper.update(network_mode="service:home-" + node,
                      depends_on=["theater-" + node], volumes=[named(data, "/data")])
        services["bandwidth-" + node] = shaper
    return households


def topology(args, directory):
    # Resolve the existing acceptance Compose file, then extend its topology.
    # This preserves the tested image, router, shaper and volume boundaries.
    cfg = json.loads(b.run("config", "--format", "json"))
    services = cfg["services"]
    project = b.PROJECT
    def volume(name):
        cfg["volumes"][name] = {"name": project + "_" + name}
        return name

    # Fail before provisioning if this address plan overlaps an existing
    # Docker network. Never remove or reconfigure a network we do not own.
    ids = cli("docker", "network", "ls", "-q", capture_output=True,
              text=True).stdout.split()
    if ids:
        existing = json.loads(cli("docker", "network", "inspect", *ids,
                                 capture_output=True).stdout)
        needed = [ipaddress.ip_network(n) for n in
                  ["11.77.0.0/24", "10.77.1.0/24", "10.77.2.0/24",
                   "10.77.3.0/24", "100.64.77.0/24"]]
        for net in existing:
            for ipam in net.get("IPAM", {}).get("Config", []) or []:
                if not ipam.get("Subnet"):
                    continue
                actual = ipaddress.ip_network(ipam["Subnet"], strict=False)
                if actual.version == 4 and any(actual.overlaps(n) for n in needed):
                    raise RuntimeError("Lab subnet overlaps Docker network " + net["Name"])

    # Home D is a second computer on A's LAN, not another independent router.
    for prefix in ("home", "theater", "bandwidth"):
        source = services[prefix + "-a"]
        services[prefix + "-d"] = json.loads(json.dumps(source)
            .replace("home-a", "home-d").replace("theater-a", "theater-d")
            .replace("data-a", "data-d").replace("media-a", "media-d"))
    services["home-d"]["networks"]["lan-a"]["ipv4_address"] = "10.77.1.3"
    volume("data-d")
    volume("media-d")

    # C has a home NAT router and an ISP NAT router. The latter never
    # forwards unsolicited inbound connections.
    cfg["networks"]["carrier-c"] = {
        "name": project + "_carrier-c", "internal": True,
        "ipam": {"config": [{"subnet": "100.64.77.0/24",
                             "gateway": "100.64.77.254"}]},
    }
    carrier = deepcopy(services["router-c"])
    carrier["networks"] = {
        "wan": {"ipv4_address": "11.77.0.30"},
        "carrier-c": {"ipv4_address": "100.64.77.1"},
    }
    carrier["command"] = ["sh", "/lab/router.sh", "carrier",
                          "100.64.77.0/24", "100.64.77.2", "11.77.0.30"]
    services["carrier-c"] = carrier
    router = services["router-c"]
    router["networks"].pop("wan")
    router["networks"]["carrier-c"] = {"ipv4_address": "100.64.77.2"}
    router["command"] = ["sh", "-ec",
        "ip route replace 11.77.0.0/24 via 100.64.77.1; "
        "exec sh /lab/router.sh c 10.77.3.0/24 10.77.3.2 100.64.77.2"]
    router["depends_on"] = {"carrier-c": {"condition": "service_started"}}

    # A disposable certificate and hosts entry affect only lab containers.
    # Do not override production networking code or disable TLS verification.
    tls = directory / "tls"
    tls.mkdir(mode=0o700)
    cli("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-days", "2", "-subj", "/CN=raw.githubusercontent.com",
        "-addext", "subjectAltName=DNS:raw.githubusercontent.com",
        "-keyout", str(tls / "key.pem"), "-out", str(tls / "cert.pem"),
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    (tls / "key.pem").chmod(0o600)
    # Docker-managed volumes avoid host DAC/SELinux bind-mount differences.
    # The initializer is networkless; only the fixture receives the private
    # key and script. The trust volume contains the public certificate alone.
    fixture_files, trust = volume("fixture-files"), volume("fixture-trust")
    services["fixture-init"] = {
        "image": args.image, "network_mode": "none",
        "entrypoint": ["python3", "-c"],
        "command": [
            "import base64,json,sys; from pathlib import Path; "
            "p=json.load(sys.stdin); "
            "[(Path(target).write_bytes(base64.b64decode(p[key],validate=True)), "
            "Path(target).chmod(mode)) for key,target,mode in "
            "[('script','/data/operational-fixture.mjs',0o644),"
            "('key','/data/key.pem',0o600),('cert','/media/cert.pem',0o644)]]"
        ],
        "cap_drop": ["ALL"], "security_opt": ["no-new-privileges:true"],
        "read_only": True, "healthcheck": {"disable": True},
        "volumes": [named(fixture_files, "/data"), named(trust, "/media")],
    }
    fixture = services["fixture"]
    fixture["image"] = args.image
    fixture["entrypoint"] = ["node", "/app/lab-fixture/operational-fixture.mjs"]
    fixture["volumes"] = [named(fixture_files, "/app/lab-fixture", True),
                          named(trust, "/lab/tls", True)]
    for n in NODES:
        home = services["home-" + n]
        home["extra_hosts"] = {"raw.githubusercontent.com": "11.77.0.100"}
        theater = services["theater-" + n]
        theater["image"] = services["bandwidth-" + n]["image"] = args.image
        theater["environment"] = {"NODE_EXTRA_CA_CERTS": "/lab/tls/cert.pem"}
        volumes(theater, named(trust, "/lab/tls", True),
                named(volume("discovery-" + n), "/run/rt-discovery", True))
        theater["command"] = ["node", "server/main.mjs", "--desktop"]
        theater["init"] = True
        x11, session = volume("x11-" + n), volume("session-" + n)
        services["display-" + n] = {
            "build": {"context": str(LAB / "virtual-desktop")},
            "network_mode": "none", "init": True,
            "volumes": [named(x11, "/tmp/.X11-unix"), named(session, "/session")],
        }
        # Same production desktop worker and protocol as the shipping stack.
        services["desktop-" + n] = {
            "image": args.image, "init": True, "network_mode": "service:home-" + n,
            "depends_on": ["theater-" + n, "display-" + n],
            "entrypoint": ["node", "/app/server/desktop.mjs"], "command": [],
            "healthcheck": {"disable": True}, "cap_drop": ["ALL"],
            "security_opt": ["no-new-privileges:true"], "read_only": True,
            "tmpfs": ["/tmp:mode=1777"],
            "volumes_from": ["theater-" + n + ":ro"],
            "volumes": [named(x11, "/tmp/.X11-unix", True),
                        named(session, "/run/rt-session", True)],
        }
        services["discovery-" + n] = {
            "image": args.image, "network_mode": "service:home-" + n,
            "depends_on": ["home-" + n], "cap_drop": ["ALL"],
            "entrypoint": ["python3", "/app/server/lan-discovery.py"], "command": [],
            "healthcheck": {"disable": True}, "read_only": True,
            "volumes": [named("discovery-" + n, "/run/rt-discovery")],
        }

    # D's host-storage worker sees a synthetic host, never the real /.
    host_data, host_socket = volume("host-d"), volume("host-socket-d")
    volumes(services["theater-d"], named(host_socket, "/run/rt-storage", True))
    # Prepare the disposable host volume before the unprivileged worker
    # starts. Only this short-lived initializer can change ownership, and
    # it has neither network access nor a mount of the real host.
    services["host-init-d"] = {
        "image": args.image, "network_mode": "none", "user": "0:0",
        "entrypoint": ["/bin/sh", "-ec"],
        "command": ["mkdir -p -m 0755 /host/Movies /host/Managed; "
                    "chown 1000:1000 /host/Movies /host/Managed"],
        "healthcheck": {"disable": True}, "cap_drop": ["ALL"],
        "cap_add": ["CHOWN"], "security_opt": ["no-new-privileges:true"],
        "read_only": True, "volumes": [named(host_data, "/host")],
    }
    services["host-storage-d"] = {
        "image": args.image, "network_mode": "none", "init": True,
        "depends_on": {"host-init-d": {"condition": "service_completed_successfully"}},
        "entrypoint": ["python3", "/app/server/host-storage.py"], "command": [],
        "healthcheck": {"disable": True}, "cap_drop": ["ALL"],
        "security_opt": ["no-new-privileges:true"], "read_only": True,
        "volumes": [named(host_data, "/host"), named(host_socket, "/run/rt-storage")],
    }
    services["nas-b"] = {
        "build": {"context": str(LAB.parent / "nas")},
        "networks": {"lan-b": {"ipv4_address": "10.77.2.3"}},
        "volumes": [named(volume("nas-media"), "/share"),
                    named(volume("nas-writable"), "/writable")],
    }
    households = add_cache_nodes(services, volume, args.image, args.installations)
    # Defense in depth: a generated stack must never publish a host port,
    # join the host network or mount arbitrary host directories.
    for name, service in services.items():
        if service.get("ports") or service.get("privileged") or service.get("network_mode") == "host":
            raise RuntimeError("Unsafe lab service " + name)
        if service.get("container_name"):
            raise RuntimeError("Unscoped container name " + name)
        for mount in service.get("volumes", []):
            if mount.get("type") == "bind":
                source = Path(mount["source"]).resolve()
                if not source.is_relative_to(LAB.parent):
                    raise RuntimeError("Unexpected bind mount " + str(source))
    path = directory / "compose.json"
    path.write_text(json.dumps(cfg, indent=2))
    b.BASE = ["docker", "compose", "-p", project, "-f", str(path)]
    REPORT["topology"] = {
        "project": project, "networks": cfg["networks"],
        "services": {k: {"networks": v.get("networks"),
                         "network_mode": v.get("network_mode")}
                     for k, v in services.items()},
        "households": households, "installations": args.installations,
        "forwarded": ["a"], "carrier_nat": ["c"],
        "rooms": dict(zip(ROOMS, [["Alpha", "Beta", "Delta"], ["Bravo", "Charlie"]])),
        "directory": "isolated HTTPS endpoint; production directory hostname mapped inside lab",
    }
    b.run("config", "--quiet")
    return path


def provision_fixture(directory):
    # Send the three files over stdin, not through host mounts or command
    # arguments. The image's UID 1000 owns /data and /media on volume creation.
    files = {"script": LAB / "operational-fixture.mjs",
             "key": directory / "tls" / "key.pem",
             "cert": directory / "tls" / "cert.pem"}
    payload = json.dumps({k: base64.b64encode(p.read_bytes()).decode("ascii")
                          for k, p in files.items()}).encode()
    b.run("run", "--rm", "--no-deps", "-T", "fixture-init", data=payload, timeout=90)
    # Validate the actual unprivileged fixture process before any reachability
    # tests. A failed script or certificate must not masquerade as a NAT fault.
    b.run("up", "-d", "--no-build", "--pull", "never", "fixture", timeout=90)
    progress("MRR fixture startup", lambda: b.node(
        "fixture", "curl", "-fsS", "--max-time", "5",
        "http://127.0.0.1:8099/ready") == b"ready", timeout=30)
    directory_path = "/legop3/multi-roomba-rover-instance-directory/refs/heads/main/directory.json"
    raw = b.node("fixture", "curl", "-fsS", "--max-time", "5",
                 "--cacert", "/lab/tls/cert.pem", "--resolve",
                 "raw.githubusercontent.com:443:127.0.0.1",
                 "https://raw.githubusercontent.com" + directory_path)
    b.check("fixture_https_directory_ready",
            {x["url"] for x in json.loads(raw)} == set(ROOMS))


def interface(router, address):
    lines = b.node(router, "ip", "-o", "-4", "addr", "show").decode().splitlines()
    return next(l.split()[1].split("@")[0] for l in lines
                if l.split()[3].split("/")[0] == address)


def shape(n, link):
    upload, download, delay, jitter, loss = link
    for address, rate in ((WAN[n], upload), (LAN[n], download)):
        dev = interface("router-" + n, address)
        b.node("router-" + n, "tc", "qdisc", "replace", "dev", dev, "root",
               "netem", "delay", str(delay) + "ms", str(jitter) + "ms",
               "loss", str(loss) + "%", "rate", str(rate) + "kbit", "limit", "1000")
    event("link", household=n, upload_kbps=upload, download_kbps=download,
          delay_per_direction_ms=delay, jitter_ms=jitter, loss_percent=loss)


def calibrate_uploads():
    # Measure payload goodput through the same shaper and household router.
    def probe(n):
        size = 524288
        result = b.node("home-"+n, "curl", "-fsS", "--max-time", "45",
                        "-H", "Expect:", "-w", " %{time_total}", "--data-binary", "@-",
                        ROOMS[0]+"/lab/upload", data=bytes(size), timeout=50)
        received, seconds = result.split()
        if int(received) != size or float(seconds) <= 0:
            raise AssertionError(f"Incomplete upload calibration on {n}: {result!r}")
        return n, dict(bytes=size, seconds=float(seconds),
                       kbps=round(size*8/float(seconds)/1000, 1), configured_kbps=LINKS[n][0])
    with ThreadPoolExecutor(max_workers=3) as pool:
        measured = dict(pool.map(probe, LINKS))
    REPORT["observations"]["upload_calibration"] = measured
    b.check("household_payload_goodput", all(row["kbps"] >= 100 for row in measured.values()), measured)


def playback_budget(size, readers, measured):
    # Clamp anomalously low samples to half the configured bottleneck so a
    # stalled connection can never grant the test an unlimited deadline.
    rate = min(max(row["configured_kbps"]/2, min(row["configured_kbps"], row["kbps"]))
               for row in measured.values())
    ideal = readers * size * 8 / (rate * 1000)
    return ideal, int(ideal * 1.5 + 180)


def partition(n, enabled):
    b.node("router-" + n, "iptables", "-I" if enabled else "-D",
           "FORWARD", *(["1"] if enabled else []), "-j", "DROP")
    event("partition", household=n, enabled=enabled)


def change_public_ip():
    # Change the actual translated source address inside the dedicated WAN.
    # Keeping Docker's primary address avoids disrupting Docker's IPAM state.
    router = "router-b"
    dev = interface(router, WAN["b"])
    def observed():
        return b.one(b.node("home-b", "curl", "-fsS", "--max-time", "15",
                            ROOMS[0] + "/lab/source-ip"))["address"]
    previous = observed()
    alternate = "11.77.0.21"
    b.node(router, "ip", "addr", "replace", alternate + "/24", "dev", dev)
    b.node(router, "iptables", "-t", "nat", "-I", "POSTROUTING", "1", "-s",
           "10.77.2.0/24", "-o", dev, "-j", "SNAT", "--to-source", alternate)
    try:
        # Flush only the disposable router's own connections.
        b.node(router, "conntrack", "-F")
        actual = progress("new external NAT source IP",
                          lambda: (ip if ip.endswith(alternate) else None)
                          if (ip := observed()) else None, timeout=60)
        b.check("public_ip_churn_observed", previous != actual,
                {"previous": previous, "current": actual})
        event("public_ip_change", household="b", previous=previous, current=actual)
        progress("MRR reconnects after public IP change", lambda:
                 all(p["mrr"]["connected"] for p in status("b")["theaters"]), timeout=180)
    finally:
        b.node(router, "iptables", "-t", "nat", "-D", "POSTROUTING", "-s",
               "10.77.2.0/24", "-o", dev, "-j", "SNAT", "--to-source", alternate)
        b.node(router, "ip", "addr", "del", alternate + "/24", "dev", dev)
        b.node(router, "conntrack", "-F")


def router_evidence():
    return {n: {label: b.node(n, *command).decode(errors="replace")
                for label, command in (
                    ("addresses", ("ip", "-4", "addr")),
                    ("routes", ("ip", "route")),
                    ("filter", ("iptables", "-S")),
                    ("nat", ("iptables", "-t", "nat", "-S")),
                    ("queues", ("tc", "-s", "qdisc", "show")))}
            for n in ("router-a", "router-b", "router-c", "carrier-c")}


def chat(room, text, viewer=0):
    event("chat", room=room, viewer=viewer, text=text)
    return b.one(b.node("fixture", "curl", "-fsS", "--max-time", "10",
                       "-H", "Content-Type: application/json", "--data-binary", "@-",
                       "http://127.0.0.1:8099/chat",
                       data=json.dumps(dict(room=room, viewer=viewer, text=text)).encode()))


def mode_matrix():
    def switch(mode):
        b.node("fixture","curl","-fsS","--max-time","10","--data-binary","@-",
               "http://127.0.0.1:8099/mode",data=json.dumps({"room":0,"mode":mode}).encode())
        def observed():
            screens = players(all_status(("a","d")))
            if len(screens)==3 and all(p["mrr"]["mode"]==mode for p in screens.values()):
                return {name:(p["requestsAllowed"],p["autoplay"]) for name,p in screens.items()}
        return progress("room mode "+mode,observed,timeout=45)
    try:
        for mode in ("restricted","admin","lockdown","turns"):
            states=switch(mode)
            expected={name:(mode=="turns" or (mode=="restricted" and name=="Alpha"),
                            mode=="turns" or (mode=="restricted" and name=="Beta"))
                      for name in ("Alpha","Beta","Delta")}
            b.check("independent_mode_policies_"+mode,states==expected,states)
    finally:
        states=switch("open")
        b.check("room_reopened",all(pair==(True,True) for pair in states.values()),states)


def fixture_sessions():
    return b.one(b.node("fixture", "curl", "-fsS", "--max-time", "5",
                        "http://127.0.0.1:8099/sessions"))


def recovered_session(name, since):
    # A local connected flag can outlive a broken WAN connection. Require a
    # fresh Engine.IO heartbeat from both the player and its command router.
    sessions = [s for s in fixture_sessions()["sessions"]
                if s["room"] == 1 and s["lastPong"] > since]
    for player in sessions:
        if player["nickname"] != name:
            continue
        for router in sessions:
            if router["address"] == player["address"] and router["nickname"] == "RoverTheater directory":
                return {"player": player, "directory": router}
    return None


def status(n):
    return api(n, "status")


def all_status(nodes=NODES):
    def get(n):
        begin = time.monotonic()
        result = status(n)
        return n, {"sample_at": (begin + time.monotonic()) / 2, "status": result}
    with ThreadPoolExecutor(max_workers=len(nodes)) as pool:
        return dict(pool.map(get, nodes))


def players(snapshots):
    return {p["name"]: {**p, "host": n, "sample_at": v["sample_at"]}
            for n, v in snapshots.items() for p in v["status"]["theaters"]}


def current(name, title=None, position=0.5, *, after=None, same=None):
    host = next(node for node, screens in NAMES.items() if name in screens)
    def predicate():
        p = players(all_status((host,))).get(name)
        return p if (p and p["playerRunning"] and p["state"] == "playing"
                     and isinstance(p["position"], (float, int))
                     and (after is None or (p.get("openedAt") or 0) > after)
                     and (same is None or p.get("openedAt")==same)
                     and p["position"] >= position
                     and (title is None or p["current"] == title)) else None
    return predicate


def playing(name, title, timeout=240, *, after=None):
    started = time.monotonic()
    result = progress(name + " playing " + title, current(name, title, after=after), timeout=timeout)
    first_seen = time.monotonic()
    # A successful play response or an open process is not sufficient:
    # require the reported mpv media clock to advance on the requested title.
    advanced = progress(name + " advancing media clock",
                        current(name, title, result["position"] + 1.0, same=result["openedAt"]), timeout=15)
    event("decoded_playback", theater=name, title=title,
          before=result["position"], after=advanced["position"],
          wait_to_play_seconds=round(first_seen-started,3),
          wait_to_confirm_seconds=round(time.monotonic()-started,3))
    return advanced


def group_playing(names, title):
    hosts = [node for node, screens in NAMES.items() if any(name in screens for name in names)]
    p = players(all_status(hosts))
    selected = [p.get(n) for n in names]
    if not all(x and x.get("synchronization") and x["synchronization"]["phase"] == "playing"
               and not x["synchronization"]["paused"]
               and x["current"] == title and isinstance(x["position"], (int, float))
               and x["position"] > 0.5 for x in selected):
        return None
    # Normalize the concurrently collected media clock samples to a common
    # monotonic instant. Keep both the raw and corrected spread as evidence.
    raw = [x["position"] for x in selected]
    corrected = [x["position"] - x["sample_at"] for x in selected]
    return {"players": selected, "raw_drift_seconds": max(raw) - min(raw),
            "drift_seconds": max(corrected) - min(corrected)}


def independent_autoplay(names):
    """Verify each independent player actually advances after leaving a group.

    Different titles have different preparation and playback durations. The
    initial independent-playback gate already requires simultaneous output on
    all screens. After shuffle, require each to advance, not a coincidental
    instant when every randomly chosen file happens to be playing.
    """
    # Allow for competing downloads from the slowest household, protocol
    # overhead, retry and verification. Do not alter the imposed link rates.
    max_bytes = max(f["bytes"] for f in REPORT["fixtures"].values())
    ideal_seconds, deadline = playback_budget(max_bytes, len(names), REPORT["observations"]["upload_calibration"])
    evidence = {"deadline_seconds": deadline, "ideal_contended_seconds": ideal_seconds,
                "players": {}, "latest": {}}
    REPORT["observations"]["independent_autoplay"] = evidence
    first = {}
    hosts = tuple(n for n in NODES if any(name in NAMES[n] for name in names))

    def detached():
        current = players(all_status(hosts))
        return all(current.get(name, {}).get("autoplay")
                   and not current[name]["synchronization"] for name in names)

    progress("all selected players left their group and enabled autoplay", detached, timeout=30)

    def advance():
        current = players(all_status(hosts))
        for name in names:
            p = current[name]
            evidence["latest"][name] = {k: p.get(k) for k in (
                "current", "position", "state", "autoplay", "synchronization",
                "error", "diagnostics", "statusScreen", "videoOutput")}
            if not p["autoplay"] or p["synchronization"]:
                raise AssertionError(name + " left independent autoplay unexpectedly")
            if name in evidence["players"]:
                continue
            pos = p["position"]
            if (p["state"] != "playing" or not p["playerRunning"]
                    or not p["current"] or not isinstance(pos, (float, int))
                    or pos < .5 or p["videoOutput"].get("vo-configured") is not True):
                first.pop(name, None)
                continue
            before = first.get(name)
            if not before or before["title"] != p["current"] or pos < before["position"]:
                first[name] = {"title": p["current"], "position": pos, "at": p["sample_at"]}
            elif pos >= before["position"] + 1:
                evidence["players"][name] = {"before": before, "after": pos,
                                              "at": p["sample_at"]}
                event("independent_autoplay_advanced", theater=name, title=p["current"],
                      before=before["position"], after=pos)
        return len(evidence["players"]) == len(names)

    progress("independent autoplay advances on each selected screen", advance, timeout=deadline)
    b.check("independent_autoplay_restored", True, evidence)


def media(n, filename, duration, resolution, quality, frequency, cache=None, encoder=None):
    target = "/media/" + filename
    service = "theater-" + n
    command = ["ffmpeg", "-v", "error", "-y",
               "-f", "lavfi", "-i", "testsrc2=size=" + resolution + ":rate=24",
               "-f", "lavfi", "-i", "sine=frequency=" + str(frequency) + ":sample_rate=48000",
               "-t", str(duration), "-c:v", "mpeg4", "-q:v", str(quality),
               "-threads", "2", "-c:a", "aac", "-b:a", "96k", target]
    # A recipe includes the full encoder version and arguments. The cache
    # contains no application state, and is never mounted in a container.
    recipe = hashlib.sha256(json.dumps([encoder, command]).encode()).hexdigest()
    payload = cache.read(filename, recipe) if cache else None
    hit = payload is not None
    if hit:
        b.node(service, "sh", "-ec", 'cat > "$1"', "sh", target, data=payload)
    else:
        b.node(service, *command, timeout=150)
    sha = b.node(service, "sha256sum", target).decode().split()[0]
    size = int(b.node(service, "stat", "-c", "%s", target))
    if cache:
        if payload is None:
            payload = b.node(service, "cat", target)
        if len(payload) != size or hashlib.sha256(payload).hexdigest() != sha:
            raise RuntimeError("Fixture bytes changed during installation: " + filename)
        if not hit:
            cache.save(filename, recipe, payload)
        event("fixture_cache", title=filename, hit=hit, bytes=size)
    REPORT["fixtures"][filename] = {"owner": n, "path": target, "sha256": sha,
                                    "bytes": size, "duration": duration}
    return target


def verify_host_storage():
    # Fail before generating media if the fixture is not usable under the
    # same UID and dropped capabilities as the shipping storage worker.
    worker = "host-storage-d"
    uid = b.node(worker, "id", "-u").decode().strip()
    ownership = b.node(worker, "stat", "-c", "%u:%g:%a",
                       "/host/Movies", "/host/Managed").decode().splitlines()
    caps = b.node(worker, "awk", "/^CapEff:/ {print $2}",
                  "/proc/self/status").decode().strip()
    b.check("host_fixture_worker_unprivileged",
            uid == "1000" and bool(caps) and int(caps, 16) == 0,
            {"uid": uid, "effective_capabilities": caps})
    b.check("host_fixture_owned_by_application",
            ownership == ["1000:1000:755", "1000:1000:755"],
            {"directories": ownership})
    # Exercise actual create/remove access rather than inferring it from mode.
    b.node(worker, "sh", "-ec",
           'for dir in /host/Movies /host/Managed; do '
           'probe=$(mktemp "$dir/.lab-probe.XXXXXX"); rm "$probe"; done')
    b.check("host_fixture_writable_by_application", True)


def install_media(cache=None):
    encoder = b.node("theater-a", "ffmpeg", "-version").decode() if cache else None
    # Vary durations, resolutions, format containers, compression and content.
    # The sustained workload uses distinct bytes, not hard links.
    for i, (n, title, duration, resolution, quality) in enumerate([
        ("a", "Harbor.mp4", 90, "320x180", 4),
        ("a", "Garden.mkv", 90, "480x270", 5),
        ("b", "Ocean.mp4", 100, "640x360", 3),
        ("b", "Mountain.mkv", 75, "480x270", 3),
        ("d", "Forest.mp4", 90, "320x180", 4),
        ("d", "Desert.mkv", 80, "480x270", 5),
        ("d", "Contribution.mp4", 25, "320x180", 5),
    ]):
        media(n, title, duration, resolution, quality, 300 + i * 73, cache, encoder)
    # A real network share on home B, not a mocked native adapter.
    b.node("nas-b", "rm", "-f", "/share/Movies/test.mp4")
    for title in ("Ocean.mp4", "Mountain.mkv"):
        payload = b.node("theater-b", "cat", "/media/" + title)
        b.node("nas-b", "sh", "-ec", 'cat > "/share/Movies/$1"; chmod 644 "/share/Movies/$1"',
               "sh", title, data=payload)
        b.node("theater-b", "rm", "/media/" + title)
        REPORT["fixtures"][title].update(owner="nas-b", path="/share/Movies/" + title)
    # The synthetic directories were provisioned before the worker started.
    # Install originals as the ordinary application user, never as root.
    for title in ("Forest.mp4", "Desert.mkv"):
        payload = b.node("theater-d", "cat", "/media/" + title)
        b.node("host-storage-d", "sh", "-ec", 'cat > "/host/Movies/$1"', "sh", title, data=payload)
        b.node("theater-d", "rm", "/media/" + title)
        REPORT["fixtures"][title].update(owner="host-storage-d", path="/host/Movies/" + title)


def configure():
    # Both MRR rooms have real active production players. C has no originals.
    for n in NODES:
        c = api(n, "config")
        c["scanSeconds"] = 10
        base = c["theaters"][0]
        c["theaters"] = [{**base, "id": "lab-" + name.lower(), "name": name,
                          "enabled": True, "autoplay": False, "fullscreen": False,
                          "requestModes": ["open","turns"] + (["restricted"] if name=="Alpha" else []),
                          "autoplayModes": ["open","turns"] + (["restricted"] if name=="Beta" else []),
                          "audioDevice": "pulse/lab", "screenName": "", "screen": 0,
                          "mrrUrl": ROOMS[0 if n in ("a", "d") else 1]}
                         for name in NAMES[n]]
        c["network"].update(enabled=True, name="Home " + n, replicas=2,
                            uploadKbps=12000 if n == "a" else 3500 if n == "c" else 1500,
                            relay=n == "a", autoMapping=False,
                            shareOriginals=n != "c",
                            publicHost=WAN["a"] if n == "a" else "")
        for loc in c["storage"]:
            loc["minFreeBytes"] = 0
            loc["maxBytes"] = 90_000_000
        if n == "b":
            c["roots"].append({"id": "samba", "type": "smb", "enabled": True,
                               "shareOriginals": True, "smb": {
                                   "host": "10.77.2.3", "share": "Media",
                                   "folder": "Movies", "user": "guest",
                                   "domain": "", "password": ""}})
            c["storage"].append({"id": "nas-managed", "slot": 1, "type": "remote",
                                 "enabled": True, "maxBytes": 60_000_000, "minFreeBytes": 0,
                                 "remote": {"protocol": "smb", "host": "10.77.2.3",
                                            "share": "Writable", "folder": "", "user": "guest",
                                            "domain": "", "password": ""}})
        if n == "c":
            c["roots"] = []
            c["storage"][0]["maxBytes"] = 1_000_000
            c["storage"][1]["maxBytes"] = 55_000_000
        if n == "d":
            c["roots"] = [{"id": "host-movies", "type": "remote", "enabled": True, "writable": True,
                           "shareOriginals": True, "remote": {
                               "protocol": "host", "folder": "/Movies", "mount": "/"}}]
            c["storage"].append({"id": "host-managed", "slot": 1, "type": "remote",
                                 "enabled": True, "maxBytes": 50_000_000, "minFreeBytes": 0,
                                 "remote": {"protocol": "host", "folder": "/Managed", "mount": "/"}})
            c["contributions"].update(enabled=True, allowFolders=True, destinationRoot="host-movies")
        api(n, "config", c)


def contribution():
    # Upload from the ordinary contribution HTTP listener, then approve through
    # the private operator endpoint. Assert original bytes at the destination.
    data = b.node("theater-d", "cat", "/media/Contribution.mp4")
    # The upload listener alone is forwarded by the synthetic household router.
    # B exercises its own WAN uplink. The operator API stays LAN-only.
    rules = [
        (["-t", "nat"], "PREROUTING", ["-d", WAN["a"], "-p", "tcp", "--dport", "8081",
                                      "-j", "DNAT", "--to-destination", "10.77.1.3:8081"]),
        ([], "FORWARD", ["-d", "10.77.1.3", "-p", "tcp", "--dport", "8081",
                         "-m", "conntrack", "--ctstate", "DNAT", "-j", "ACCEPT"]),
    ]
    with ExitStack() as cleanup:
        for table, chain, rule in rules:
            b.node("router-a", "iptables", *table, "-I", chain, "1", *rule)
            cleanup.callback(b.node, "router-a", "iptables", *table, "-D", chain, *rule)
        token = uuid.uuid4().hex + uuid.uuid4().hex
        endpoint = "http://" + WAN["a"] + ":8081/submission"
        public = ["curl", "-fsS", "--max-time", "90", "-H", "Authorization: Bearer " + token]
        import io
        import wave
        recording = io.BytesIO()
        with wave.open(recording, "wb") as audio:
            audio.setparams((1, 1, 8000, 0, "NONE", ""))
            audio.writeframes(bytes([128]) * 8000)
        extra = recording.getvalue()
        manifest = {"destination": "", "files": [
            {"path": "Incoming/Contribution.mp4", "size": len(data)},
            {"path": "Incoming/Audio/Extra.wav", "size": len(extra)}]}
        batch = b.one(b.node("home-b", *public, "-H", "Content-Type: application/json",
                             "--data-binary", "@-", endpoint, data=json.dumps(manifest).encode(), timeout=100))
        id_ = batch["files"][0]["id"]
        chunk_bytes = min(batch["chunkLimit"], max(1, len(data) // 2))
        for offset in range(0, len(data), chunk_bytes):
            chunk = data[offset:offset + chunk_bytes]
            put = [*public, "-X", "PUT", "-H", "Content-Type: application/octet-stream",
                   "-H", "Upload-Offset: " + str(offset), "-H",
                   "Upload-Checksum: " + hashlib.sha256(chunk).hexdigest(), "--data-binary", "@-",
                   endpoint + "/" + id_]
            receipt = b.one(b.node("home-b", *put, data=chunk, timeout=100))
            if receipt["received"] != offset + len(chunk):
                raise RuntimeError("Contribution acknowledgement did not match transferred bytes")
            if offset == 0:
                resumed = b.one(b.node("home-b", *public, endpoint))["files"][0]
                replay = b.one(b.node("home-b", *put, data=chunk, timeout=100))
                b.check("operational_upload_resume_and_idempotent_retry",
                        resumed["id"] == id_ and resumed["received"] == len(chunk) and replay == receipt)
        extra_id = batch["files"][1]["id"]
        # A second household behind CGNAT submits independently during
        # the same review window. Only B's batch will be approved.
        alternate = [*public[:-1], "Authorization: Bearer " + uuid.uuid4().hex + uuid.uuid4().hex]
        proposed = {"destination":"", "files":[{"path":"Incoming/Unapproved.wav","size":len(extra)}]}
        other = b.one(b.node("home-c", *alternate, "-H", "Content-Type: application/json",
                      "--data-binary", "@-", endpoint, data=json.dumps(proposed).encode(), timeout=100))
        rejected_id = other["files"][0]["id"]

        def send_audio(entry):
            node, client, file_id = entry
            return b.one(b.node(node, *client, "-X", "PUT",
                "-H", "Content-Type: application/octet-stream", "-H", "Upload-Offset: 0",
                "-H", "Upload-Checksum: " + hashlib.sha256(extra).hexdigest(), "--data-binary", "@-",
                endpoint + "/" + file_id, data=extra, timeout=100))

        with ThreadPoolExecutor(max_workers=2) as pool:
            receipts = list(pool.map(send_audio, [("home-b",public,extra_id),("home-c",alternate,rejected_id)]))
        b.check("concurrent_household_uploads", all(r["state"] == "pending" for r in receipts), receipts)
        for node in NODES:
            for title in ("Contribution.mp4","Extra.wav","Unapproved.wav"):
                matches = [x["name"] for x in api(node,"library?q="+title)["items"]
                           if x["name"].split("/")[-1] == title]
                b.check("operational_contribution_quarantined_"+node+"_"+title, not matches, matches)
    rejection = b.one(b.node("home-d", "curl", "-fsS", "--max-time", "90",
           "-H", "Content-Type: application/json", "--data-binary", "@-",
           "http://127.0.0.1:8080/api/contributions/review",
           data=json.dumps({"id": rejected_id, "action": "reject"}).encode(), timeout=100))
    b.check("second_household_submission_rejected", rejection["ok"] and any(
        x["id"] == rejected_id and x["state"] == "rejected" for x in api("d","contributions")["items"]))
    decisions = [{"id": id_, "path": "Contribution.mp4"},
                 {"id": extra_id, "path": "Reviewed/Audio/Extra.wav"}]
    reviewed = b.one(b.node("home-d", "curl", "-fsS", "--max-time", "90",
           "-H", "Content-Type: application/json", "--data-binary", "@-",
           "http://127.0.0.1:8080/api/contributions/review",
           data=json.dumps({"files": decisions, "action": "approve"}).encode(), timeout=100))
    b.check("operational_folder_review", reviewed["results"] == [
        {"id": f["id"], "ok": True} for f in decisions], reviewed)
    companion = "/host/Movies/Reviewed/Audio/Extra.wav"
    b.check("approved_companion_identical", b.node("host-storage-d", "cat", companion) == extra)
    REPORT["fixtures"]["published-Extra.wav"] = {"owner": "host-storage-d", "path": companion,
        "sha256": hashlib.sha256(extra).hexdigest(), "bytes": len(extra)}
    digest = hashlib.sha256(data).hexdigest()
    path = "/host/Movies/Contribution.mp4"
    actual = b.node("host-storage-d", "sha256sum", path).decode().split()[0]
    b.check("operational_contribution_published_identically", actual == digest,
            {"id": id_, "sha256": actual})
    REPORT["fixtures"]["published-Contribution.mp4"] = {
        "owner": "host-storage-d", "path": path, "sha256": digest, "bytes": len(data)}
    progress("published contribution discoverable remotely", lambda: any(
        x["name"] == "Contribution.mp4" and x["available"]
        for x in api("a", "library")["items"]), timeout=180)
    progress("published contribution discoverable on Bravo's MRR instance", lambda: any(
        x["name"] == "Contribution.mp4" and x["available"]
        for x in api("b", "library?q=Contribution")["items"]), timeout=180)
    chat(1, "play Contribution on Bravo")
    playback = playing("Bravo", "Contribution", timeout=300)
    b.check("approved_library_file_decoded_across_households_and_mrr_instances",
            playback["host"] == "b" and playback["videoOutput"].get("vo-configured") is True,
            {"library_node": "d", "library_room": ROOMS[0], "player_room": ROOMS[1],
             "player_node": playback["host"], "title": playback["current"],
             "position": playback["position"], "sha256": actual})

    # Change a different title on the same native library while the approved
    # video plays across the WAN. Keep checking both the file and the clock.
    folder = "Reviewed/Audio"
    listing = api("d", "library/directory?root=host-movies&path=Reviewed%2FAudio")
    rename = {"root":"host-movies", "path":folder, "version":listing["version"],
              "name":"Extra.wav", "newName":"Retitled.wav"}
    b.node("home-d","curl","--fail-with-body","-sS","--max-time","30",
           "-H","Content-Type: application/json","--data-binary","@-",
           "http://127.0.0.1:8080/api/library/rename",data=json.dumps(rename).encode(),timeout=40)
    new_path = "/host/Movies/" + folder + "/Retitled.wav"
    REPORT["fixtures"]["published-Extra.wav"]["path"] = new_path
    advancing = progress("Bravo advances through catalog change",
                         current("Bravo","Contribution",playback["position"]+1,same=playback["openedAt"]),timeout=15)
    b.check("catalog_mutation_during_remote_playback",
            b.node("host-storage-d","cat",new_path) == extra and
            b.node("host-storage-d","test","!","-e",companion) == b"",
            {"before": playback["position"], "after": advancing["position"]})
    progress("updated folder title reaches the other room", lambda: any(
        x["name"] == folder + "/Retitled.wav" and x["available"]
        for x in api("b","library?q=Retitled.wav")["items"]),timeout=240)


def capture_outputs(expected):
    # Capture all desktops concurrently. A successful media clock by itself
    # can be audio-only playback, and a window by itself can be an idle slate.
    def capture(n):
        windows = b.node("display-" + n, "env", "DISPLAY=:0", "xwininfo",
                         "-root", "-tree").decode()
        audio = b.node("display-" + n, "env", "PULSE_SERVER=unix:/session/pulse",
                       "pactl", "list", "short", "sink-inputs").decode()
        current = status(n)["theaters"]
        return n, {"windows": windows, "audio_streams": audio, "players": current}

    with ThreadPoolExecutor(max_workers=len(NODES)) as pool:
        observations = dict(pool.map(capture, NODES))
    REPORT["observations"]["virtual_outputs"] = observations
    for n, value in observations.items():
        current = {p["name"]: p for p in value["players"]}
        b.check("virtual_outputs_" + n,
                all("RoverTheater2-lab-" + name.lower() in value["windows"]
                    and current[name]["state"] == "playing"
                    and current[name]["current"] == expected[name]
                    and current[name]["videoOutput"].get("vo-configured") is True
                    and (current[name]["videoOutput"].get("video-out-params") or {}).get("w", 0) > 0
                    and (current[name]["videoOutput"].get("video-out-params") or {}).get("h", 0) > 0
                    for name in NAMES[n])
                and len(value["audio_streams"].splitlines()) >= len(NAMES[n]), value)
    return observations


RESOURCE_LIMITS = dict(peak_mib=640, peak_tasks=256, disk_growth_kib=384 * 1024)
REPORT["resource_limits"] = RESOURCE_LIMITS


def resource_metrics(samples, nodes, project):
    result = {}
    for node in nodes:
        memory, tasks, disk = [], [], []
        name = f"{project}-theater-{node}-1"
        for sample in samples:
            for row in sample.get("docker_stats", []):
                if row["Name"] != name or row["PIDs"] in ("0", "--"):
                    continue
                used = row["MemUsage"].split()[0]
                for unit, scale in (("GiB",1024), ("MiB",1), ("KiB",1/1024), ("B",1/1048576)):
                    if used.endswith(unit):
                        memory.append(float(used[:-len(unit)]) * scale)
                        tasks.append(int(row["PIDs"]))
                        break
            usage = sample["nodes"].get(node, {}).get("disk_kib")
            if usage:
                disk.append(sum(int(line.split()[0]) for line in usage.splitlines()))
        metrics = dict(samples=len(memory), peak_mib=max(memory, default=0),
                       peak_tasks=max(tasks, default=0), disk_samples=len(disk))
        if disk:
            metrics.update(initial_kib=disk[0], final_kib=disk[-1], disk_growth_kib=max(disk)-disk[0])
        metrics["passed"] = (len(memory) >= 2 and (node not in NODES or len(disk) >= 2)
                             and all(metrics.get(k, 0) <= limit for k,limit in RESOURCE_LIMITS.items()))
        result[node] = metrics
    return result


def monitor(stop, interval):
    # Sample independently of commands, so congestion and failures are visible
    # during transfers, preparation and fault recovery, not just afterwards.
    while not stop.is_set():
        sample = {"at": time.time(), "nodes": {}, "errors": {}}
        for n in NODES:
            try:
                s = status(n)
                sample["nodes"][n] = {k: s.get(k) for k in
                    ("uptime", "theaters", "storage", "storageSummary", "storageJobs", "recentTransfers",
                     "storageFailure", "storageError", "sharedLibrary", "network",
                     "contributions")}
                counters = b.node("home-" + n, "cat", "/sys/class/net/eth0/statistics/tx_bytes",
                                  "/sys/class/net/eth0/statistics/rx_bytes", timeout=15).split()
                sample["nodes"][n]["wire"] = {"at":time.time(), "sent":int(counters[0]),
                                               "received":int(counters[1])}
                sample["nodes"][n]["disk_kib"] = b.node(
                    "theater-" + n, "du", "-sk", "/data", "/media", timeout=20
                ).decode().strip()
            except Exception as exc:
                sample["errors"][n] = str(exc)
        try:
            ids = b.run("ps", "-q", timeout=20).decode().split()
            if ids:
                output = cli("docker", "stats", "--no-stream", "--format", "{{json .}}",
                             *ids, timeout=30, capture_output=True).stdout
                sample["docker_stats"] = [json.loads(x) for x in output.splitlines()]
        except Exception as exc:
            sample["errors"]["docker_stats"] = str(exc)
        REPORT["samples"].append(sample)
        stop.wait(interval)


def scripted():
    expected = sum(len(x) for x in NAMES.values())
    for n in NODES:
        progress("all room directory entries visible from " + n, lambda n=n:
                 len([e for e in status(n)["theaterDirectory"]["entries"] if e["available"]])
                 == expected, timeout=240)
    for n in NODES:
        progress("native display and audio on " + n, lambda n=n:
                 not status(n)["headless"] and status(n)["display"]["audio"], timeout=90)
    # Inspect only the relevant Kubo configuration fields, never the private
    # identity key. A's existing repository has already survived the baseline
    # acceptance phase; D's repositories are newly provisioned.
    lan_filters = {"/ip4/10.0.0.0/ipcidr/8", "/ip4/100.64.0.0/ipcidr/10",
                   "/ip4/169.254.0.0/ipcidr/16", "/ip4/172.16.0.0/ipcidr/12",
                   "/ip4/192.168.0.0/ipcidr/16"}
    policy = {}
    for n in ("a", "d"):
        progress("default swarm active on " + n, lambda n=n: any(
            r["slot"] == 0 and r["online"] for r in status(n)["network"]["stores"]),
            timeout=120)
        policy[n] = b.one(b.node("theater-" + n, "python3", "-c",
            "import json; c=json.load(open('/data/storage/.rovertheater2-ipfs/config')); "
            "print(json.dumps(dict(dial=c['Swarm']['AddrFilters'], "
            "announce=c['Addresses']['NoAnnounce'], mdns=c['Discovery']['MDNS']['Enabled'])))"))
    b.check("kubo_lan_policy_migrated", all(
        not lan_filters.intersection(p["dial"] or [])
        and lan_filters.issubset(p["announce"] or [])
        and "/ip4/192.0.2.0/ipcidr/24" in (p["dial"] or [])
        and p["mdns"] is False for p in policy.values()), policy)

    # The router intentionally has no NAT hairpin rule. A and D must use
    # each other's real LAN endpoints, not A's forwarded WAN address.
    def lan_route(source, target, address):
        source_net = status(source)["network"]
        target_ids = {r["peer"] for r in status(target)["network"]["stores"]}
        return next((c for r in source_net["stores"]
                     for c in r.get("connections", [])
                     if c["Peer"] in target_ids
                     and c["Remote"].startswith("/ip4/" + address + "/")
                     and "/p2p-circuit" not in c["Remote"]), None)

    direct_ad = progress("A directly connected to D over LAN",
                         lambda: lan_route("a", "d", "10.77.1.3"), timeout=180)
    direct_da = progress("D directly connected to A over LAN",
                         lambda: lan_route("d", "a", "10.77.1.2"), timeout=180)
    b.check("same_lan_without_nat_hairpin", True, {"a_to_d": direct_ad, "d_to_a": direct_da})
    # A local relay reservation must still advertise its public endpoint to
    # remote installations. Require D to reach both external households.
    for remote in ("b", "c"):
        progress("D connected to household " + remote, lambda remote=remote: any(
            p["name"] == "Home " + remote and p["route"] in ("Direct", "Relayed")
            for p in status("d")["network"]["peers"]), timeout=180)
    b.check("local_relay_reaches_remote_households", True)
    for n in NODES:
        progress("network library on " + n, lambda n=n: all(
            any(x["name"] == t and x["available"] for x in api(n, "library")["items"])
            for t in ("Harbor.mp4", "Ocean.mp4", "Forest.mp4")), timeout=240)

    # Normal human chat entry, two rooms and simultaneous unrelated requests.
    chat(0, "find title Harbor")
    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(lambda command: chat(*command),
                      [(0, "play Harbor on Alpha"), (1, "play Ocean on Bravo")]))
    chat(0, "play Garden on Beta", 1)
    chat(0, "play Forest on Delta")
    chat(1, "play Harbor on Charlie", 1)
    with ThreadPoolExecutor(max_workers=5) as pool:
        list(pool.map(lambda x: playing(*x), [
            ("Alpha", "Harbor"), ("Beta", "Garden"), ("Bravo", "Ocean"),
            ("Delta", "Forest"), ("Charlie", "Harbor")]))
    capture_outputs({"Alpha": "Harbor", "Beta": "Garden", "Bravo": "Ocean",
                     "Delta": "Forest", "Charlie": "Harbor"})
    b.check("all_five_production_players_advance", True)

    # Group on three screens on two computers. Real media identity/barrier
    # behavior is exercised through the ordinary chat routing.
    chat(0, "play Harbor on all theaters")
    def aligned():
        x = group_playing(NAMES["a"] + NAMES["d"], "Harbor")
        return x if x and x["drift_seconds"] <= 0.5 else None
    result = progress("three synchronized screens within 500 ms", aligned, timeout=240)
    b.check("cross_computer_group_synchronized", True, result)
    # B and C receive the same chat as directory spectators, but their
    # independent players must not join the group or lose their API.
    foreign = players(all_status(("b", "c")))
    b.check("unrelated_room_survives_group_playback", all(
        not foreign[name]["synchronization"]
        and foreign[name]["current"] in (title, None)
        and foreign[name]["mrr"]["connected"]
        for name, title in (("Bravo", "Ocean"), ("Charlie", "Harbor"))),
        {name: {"current": p["current"], "synchronization": p["synchronization"],
                "mrr": p["mrr"]} for name, p in foreign.items()})
    chat(0, "pause on all theaters")
    paused = progress("group paused", lambda: (p if all(
        (p.get(n, {}).get("synchronization") or {}).get("paused")
        for n in NAMES["a"] + NAMES["d"]) else None)
        if (p := players(all_status())) else None, timeout=35)
    time.sleep(2)
    later = players(all_status())
    b.check("group_pause_holds_media_clock", all(abs(paused[n]["position"] - later[n]["position"]) < .3
            for n in NAMES["a"] + NAMES["d"]))
    chat(0, "queue Garden on all theaters")
    progress("group queue persisted", lambda: all("Garden" in p["queue"]
             for p in players(all_status()).values() if p["name"] in NAMES["a"] + NAMES["d"]), timeout=45)
    chat(0, "skip on all theaters")
    progress("group loads next paused round", lambda: all(
        p.get(n, {}).get("current") == "Garden"
        and (p[n].get("synchronization") or {}).get("phase") == "playing"
        and p[n]["synchronization"]["paused"]
        for n in NAMES["a"] + NAMES["d"])
        if (p := players(all_status())) else None, timeout=240)
    chat(0, "resume on all theaters")
    progress("group advanced queued media", lambda: group_playing(NAMES["a"] + NAMES["d"], "Garden"), timeout=240)
    chat(0, "shuffle all theaters")
    independent_autoplay(NAMES["a"] + NAMES["d"])
    mode_matrix()

    # Actual destination viewer vote. A persistent different-room viewer cannot
    # approve the request on behalf of the destination.
    target = next(e for e in status("a")["theaterDirectory"]["entries"] if e["name"] == "Charlie")
    chat(0, "play @" + target["address"] + " Forest")
    pending = progress("cross-instance consent pending", lambda: next(
        (r for r in status("c")["theaterDirectory"]["externalRequests"]
         if r["theater"] == "Charlie"), None), timeout=45)
    chat(0, "yes " + pending["id"], 1)
    b.check("cross_instance_does_not_execute_before_consent",
            players(all_status())["Charlie"]["current"] != "Forest")
    chat(1, "yes " + pending["id"], 0)
    playing("Charlie", "Forest", timeout=300)
    b.check("cross_instance_approved_playback", True, pending)
    # A second cross-room request is refused by the actual destination
    # electorate. Wait through the complete voting period, not merely the ack.
    chat(0, "play @" + target["address"] + " Mountain")
    denied = progress("second cross-instance request pending", lambda: next(
        (r for r in status("c")["theaterDirectory"]["externalRequests"]
         if r["theater"] == "Charlie" and r["id"] != pending["id"]), None), timeout=45)
    chat(1, "no " + denied["id"], 0)
    progress("destination vote completed", lambda: not any(
        r["id"] == denied["id"] for r in status("c")["theaterDirectory"]["externalRequests"]),
        timeout=55)
    b.check("cross_instance_denied_playback",
            players(all_status())["Charlie"]["current"] != "Mountain", denied)
    contribution()


def join_cache_nodes(count):
    members = scale_members(count)
    if not members:
        return
    b.run("up", "-d", "--build", *["home-" + node for node, _, _ in members], timeout=600)
    b.run("up", "-d", "--no-build", "--pull", "never",
          *[prefix + node for node, _, _ in members for prefix in ("theater-", "bandwidth-", "discovery-")],
          timeout=600)
    for node, _, index in members:
        progress("cache installation ready " + node, lambda node=node: api(node, "health"), timeout=180)
        config = api(node, "config")
        config["roots"] = []
        config["theaters"][0].update(enabled=False, mrrUrl=ROOMS[index % 2])
        config["network"].update(enabled=True, name=node, shareOriginals=False, autoMapping=False,
                                 replicas=3, uploadKbps=1500)
        config["storage"][0].update(maxBytes=90_000_000, minFreeBytes=0)
        api(node, "config", config)
        REPORT["observations"].setdefault("cache_joined",{})[node] = time.time()


def replica_inventory(nodes):
    def read(node):
        offset = 0
        contents = {}
        while True:
            page = api(node, "library?filter=stored&offset="+str(offset))
            for row in page["items"]:
                if row.get("stored") and row.get("cid"):
                    contents[row["cid"]] = {"name":row["name"],"bytes":row["size"]}
            offset += len(page["items"])
            if not page["items"] or offset >= page["total"]:
                return node,contents
    with ThreadPoolExecutor(max_workers=4) as pool:
        inventory = dict(pool.map(read,nodes))
    by_cid = {}
    for node,contents in inventory.items():
        for cid,item in contents.items():
            entry = by_cid.setdefault(cid,{**item,"nodes":[]})
            entry["nodes"].append(node)
    REPORT["observations"]["replication"] = {
        "by_cid":by_cid, "unique_bytes":sum(item["bytes"] for item in by_cid.values()),
        "replica_bytes":sum(item["bytes"]*len(item["nodes"]) for item in by_cid.values()),
        "installations":{node:len(items) for node,items in inventory.items()}}
    return inventory


def cycle_cache_node(node):
    initial = api(node,"config")
    for turn in (1,2):
        leaving = deepcopy(initial)
        leaving["network"]["enabled"] = False
        api(node,"config",leaving)
        progress("cache leaves network "+node, lambda: not any(
            repo["online"] for repo in integrated.state(node)["stores"]),timeout=90)
        api(node,"config",initial)
        progress("cache rejoins network "+node,lambda:integrated.ready(node),timeout=180)
        b.check(f"cache_rejoined_{turn}", api(node,"config") == initial, {"node":node})


def verify_cache_nodes(count):
    members = scale_members(count)
    pending = {node:(household,index) for node,household,index in members}
    observations = REPORT["observations"]["cache_only_installations"] = []
    latest = REPORT["observations"]["cache_waiting"] = {}
    def inspect(node):
        try:
            network = integrated.state(node)
            stores = network["stores"]
            ready = network["shaped"] and stores and all(s["online"] for s in stores)
            item = next((row for row in api(node,"library?q=Contribution")["items"]
                         if row["name"]=="Contribution.mp4" and row["available"]),None) if ready else None
            return node, network, item
        except (RuntimeError,ValueError,subprocess.TimeoutExpired) as exc:
            return node, {"error":str(exc)}, None
    def sample():
        for node,network,item in pool.map(inspect,list(pending)):
            if item is None:
                latest[node] = network
                continue
            household,index = pending.pop(node)
            latest.pop(node,None)
            elapsed = time.time()-REPORT["observations"]["cache_joined"][node]
            observations.append({"node":node, "household":household, "room":ROOMS[index%2],
                                 "catalog_entry":item, "network":network,
                                 "observed_after_join_seconds":elapsed})
            event("cache_catalog_available",node=node,seconds=round(elapsed,1))
        return not pending
    if pending:
        # A single deadline covers the entire group, even when several peers
        # are unreachable. Only nodes still missing the title get polled.
        with ThreadPoolExecutor(max_workers=4) as pool:
            progress("all cache catalogs and stores ready",sample,timeout=540)
    b.check("all_scaled_installations_active_and_converged", len(observations) + len(NODES) == count)
    cache_nodes = [node for node,_,_ in members]
    if cache_nodes:
        def has_copy():
            return next((node for node in cache_nodes if integrated.state(node)["localCount"]),None)
        owner = progress("additional cache participant holds verified content", has_copy, timeout=360)
        cycle_cache_node(owner)
        progress("copy retained on rejoin",lambda:integrated.state(owner)["localCount"],timeout=180)
    inventory = replica_inventory([*NODES,*cache_nodes])
    if cache_nodes:
        candidates = inventory[owner]
        cid,item = min(candidates.items(),key=lambda entry:entry[1]["bytes"])
        received = b.node("home-"+owner,"curl","-fsS","--max-time","90",
                          "http://127.0.0.1:18081/ipfs/"+cid, timeout=100)
        digest = hashlib.sha256(received).hexdigest()
        fixtures = {f["sha256"] for f in REPORT["fixtures"].values()}
        # The integrated scenario also leaves its separately generated video.
        fixtures.add(REPORT["observations"]["concurrent_downloads"]["transfers"][0]["sha256"])
        b.check("rejoined_cache_bytes_match_fixture",len(received)==item["bytes"] and digest in fixtures,
                {"owner":owner,"cid":cid,"bytes":len(received),"sha256":digest})


def sustained(args):
    rng = random.Random(args.seed)
    start = time.monotonic()
    end = start + args.seconds
    titles = ("Harbor", "Garden", "Ocean", "Mountain", "Forest", "Desert", "Contribution")
    turn = 0
    # Each cycle has concurrently issued viewer demand plus an independently
    # changing household link. Explicit recovery checks follow each fault.
    while time.monotonic() < end:
        turn += 1
        # Always cover Bravo's SMB recovery after a partition, even on short runs.
        n = "b" if turn==1 else rng.choice(("b", "c"))
        name = rng.choice(("Alpha", "Beta", "Delta"))
        title = rng.choice(titles)
        other = rng.choice(("Bravo", "Charlie"))
        other_title = rng.choice(titles)
        event("workload_round", round=turn, targets=[name, other], titles=[title, other_title])
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(lambda x: chat(*x), [
                (0, "play " + title + " on " + name, rng.randrange(2)),
                (1, "play " + other_title + " on " + other, rng.randrange(2))]))
        # Congest a home during real user demand. The application shaper remains
        # enabled, but the router imposes an independent aggregate bottleneck.
        link = LINKS[n]
        shape(n, (max(400, link[0] // 3), link[1] // 2,
                  link[2] + 40, link[3] + 10, 0.5))
        time.sleep(min(12, max(0, end - time.monotonic())))
        chat(0, "queue " + rng.choice(titles) + " on " + name)
        if turn % 3 == 1:
            partition(n, True)
            try:
                chat(0, "skip on " + name)
                time.sleep(12)
            finally:
                partition(n, False)
        elif turn % 3 == 2:
            event("router_restart", household=n)
            b.run("restart", "router-" + n, timeout=60)
            progress("router restored " + n,
                     lambda: b.node("router-" + n, "test", "-f", "/tmp/ready") == b"")
        else:
            # Persistent configuration and verified inventory must survive
            # normal process/container restarts.
            event("installation_restart", node=n)
            before = api(n, "config")
            b.run("restart", "theater-" + n, timeout=60)
            progress("application restarted " + n, lambda: integrated.ready(n), timeout=180)
            b.check("restart_config_" + str(turn), api(n, "config") == before)
        shape(n, link)
        progress("post-fault MRR and storage " + n, lambda: integrated.ready(n)
                 and all(p["mrr"]["connected"] and p["playerRunning"]
                         for p in status(n)["theaters"]), timeout=180)
        # Verify a concrete outcome after recovery rather than trusting an ack.
        recovery_title = "Ocean" if n == "b" else "Harbor"
        target = NAMES[n][0]
        since = fixture_sessions()["now"]
        restored = progress("fresh room heartbeat from " + target,
                            lambda: recovered_session(target, since), timeout=120)
        event("post_fault_heartbeat", household=n, **restored)
        before = players(all_status((n,)))[target].get("openedAt") or 0
        chat(1, "play " + recovery_title + " on " + target)
        playing(target, recovery_title, timeout=300, after=before)
        b.check("round_" + str(turn) + "_recovered_playback", True)
        time.sleep(min(rng.randint(5, 20), max(0, end - time.monotonic())))
    b.check("sustained_workload_completed", turn > 0, {"rounds": turn,
            "seed": args.seed, "elapsed_seconds": time.monotonic() - start})


def integrity():
    for name, fixture in REPORT["fixtures"].items():
        owner = fixture["owner"]
        service = "theater-" + owner if owner in NODES else owner
        digest = b.node(service, "sha256sum", fixture["path"]).decode().split()[0]
        b.check("original_integrity_" + name, digest == fixture["sha256"],
                {"expected": fixture["sha256"], "actual": digest})
    for n in NODES:
        snapshot = status(n)
        b.check("no_persistent_playback_cache_" + n,
                all(s.get("cache", 0) == 0 for s in snapshot["storage"] if s["online"]))
        b.check("managed_quota_" + n,
                all(s["used"] <= s["maxBytes"] for s in snapshot["storage"] if s["online"]),
                snapshot["storage"])
        REPORT["observations"]["final_" + n] = snapshot


def transfer_metrics(samples):
    result = {}
    for node in NODES:
        history, rates = {}, []
        last = None
        for sample in samples:
            snapshot = sample["nodes"].get(node) or {}
            for job in snapshot.get("recentTransfers") or []:
                history[(job["queuedAt"],job["id"])] = job
            wire = snapshot.get("wire")
            if not wire:
                continue
            if last and wire["at"] > last["at"] and wire["sent"] >= last["sent"]:
                rates.append((wire["sent"]-last["sent"])*8/1000/(wire["at"]-last["at"]))
            last = wire
        jobs = list(history.values())
        result[node] = {
            "observed_transfers":len(jobs),
            "observed_failed":sum(job["outcome"]=="failed" for job in jobs),
            "observed_cancelled":sum(job["outcome"]=="cancelled" for job in jobs),
            "peak_sampled_egress_kbps":round(max(rates),1) if rates else None,
            "longest_progress_gap_ms":max((job["longestGapMs"] for job in jobs),default=None),
            "longest_wait_ms":max((job["waitMs"] for job in jobs),default=None),
            "transfers":jobs,
        }
    return result


def summary(directory):
    lines = ["# RoverTheater2 operational acceptance", "",
             "Result: " + REPORT.get("result", "failed").upper(),
             "Seed: " + str(REPORT.get("seed")),
             "Requested sustained seconds: " + str(REPORT.get("duration_seconds")),
             "Samples: " + str(len(REPORT["samples"])),
             "Events: " + str(len(REPORT["events"])), "",
             "## Assertions"]
    for name, result in REPORT["checks"].items():
        lines.append(("- PASS " if result["pass"] else "- FAIL ") + name)
    lines.extend(["", "## Observed transfers", "",
                  "| Home | Jobs | Failed | Cancelled | Peak egress (kbps) | Longest wait (ms) | Longest progress gap (ms) |",
                  "|---|---:|---:|---:|---:|---:|---:|"])
    for node, metrics in REPORT["transfer_metrics"].items():
        fields = [metrics[key] for key in ("observed_transfers","observed_failed","observed_cancelled",
                  "peak_sampled_egress_kbps","longest_wait_ms","longest_progress_gap_ms")]
        lines.append("| " + node + " | " + " | ".join("—" if x is None else str(x) for x in fields) + " |")
    lines.extend(["", "Egress includes all traffic on the installation interface. Transfer progress measures logical bytes.",
                  "Samples can miss jobs during restarts or when more than 32 jobs finish between polls."])
    if REPORT.get("resource_metrics"):
        lines.extend(["", "## Sampled resource peaks", "",
                      "| Installation | Samples | MiB | Tasks | Disk growth (KiB) | Within limits |",
                      "|---|---:|---:|---:|---:|---|"])
        for node, row in REPORT["resource_metrics"].items():
            lines.append(f"| {node} | {row['samples']} | {row['peak_mib']:.1f} | {row['peak_tasks']} | "
                         f"{row.get('disk_growth_kib','—')} | {'Yes' if row['passed'] else 'No'} |")
    relay = REPORT["checks"].get("relay_forwarded_bytes", {}).get("detail")
    if relay:
        lines.extend(["", "## Relay before restart", "",
                      f"Forwarded {relay['bytes']} bytes across {relay['opened']} circuits."])
    inventory = REPORT["observations"].get("replication")
    if inventory:
        lines.extend(["", "## Stored content by installation", "",
                      f"{inventory['unique_bytes']} unique bytes and {inventory['replica_bytes']} bytes across all copies.",
                      "", "| Title | Bytes | Installations |", "|---|---:|---|"])
        for row in inventory["by_cid"].values():
            lines.append(f"| {row['name']} | {row['bytes']} | {', '.join(row['nodes'])} |")
    if REPORT.get("resource_error"):
        lines.extend(["", "## Resource check failure", REPORT["resource_error"]])
    if REPORT.get("error"):
        lines.extend(["", "## Failure", REPORT["error"]])
    if REPORT.get("cleanup_error"):
        lines.extend(["", "## Cleanup failure", REPORT["cleanup_error"]])
    lines.extend(["", "Detailed topology, observations, timestamps, link conditions,",
                  "resource samples and evidence: report.json. Complete container",
                  "logs: docker.log. Existing storage gate: storage-runtime.json/log."])
    (directory / "summary.md").write_text("\n".join(lines) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    images = parser.add_mutually_exclusive_group()
    images.add_argument("--image")
    images.add_argument("--local", action="store_true",
                        help="Build the current checkout with Docker caching and reuse synthetic fixtures")
    parser.add_argument("--no-pull", action="store_true")
    parser.add_argument("--installations", type=int, choices=(4, 10, 20), default=4)
    parser.add_argument("--seconds", type=int, default=1800,
                        help="Minimum sustained-workload duration after deterministic acceptance")
    parser.add_argument("--seed", type=int, default=20261217)
    parser.add_argument("--sample-seconds", type=int, default=10)
    parser.add_argument("--report-dir", type=Path, default=Path("operational-test-results"))
    parser.add_argument("--keep", action="store_true", help="Retain only this disposable project")
    args = parser.parse_args()
    if not 60 <= args.seconds <= 86400 or not 5 <= args.sample_seconds <= 300:
        parser.error("seconds must be 60–86400; sample-seconds must be 5–300")
    if args.local:
        # Never replace the operator's deployed image tag or share a mutable
        # test tag between runs. Docker's build cache persists independently.
        args.image = "rovertheater2:local-" + b.PROJECT
        args.no_pull = True
    else:
        args.image = args.image or integrated.DEFAULT_IMAGE
    directory = (args.report_dir / (time.strftime("%Y%m%d-%H%M%S") + "-" +
                 str(args.seed) + "-" + uuid.uuid4().hex[:8])).resolve()
    directory.mkdir(parents=True)
    REPORT.update(seed=args.seed, duration_seconds=args.seconds, image=args.image,
                  result="failed", started_at=time.time())
    attempted = False
    built = False
    cache = None
    stop = threading.Event()
    thread = None
    # Normal SIGTERM reaches finally; a killed Docker daemon or SIGKILL cannot
    # guarantee cleanup, so the report records the exact project and file.
    def interrupted(signum, frame):
        raise KeyboardInterrupt("Signal " + str(signum))
    signal.signal(signal.SIGTERM, interrupted)
    try:
        cli("docker", "compose", "version")
        cli("docker", "info", "--format", "{{.ServerVersion}}")
        if args.local:
            root = LAB.parent.parent
            print("Building current checkout (persistent Docker build cache)...", flush=True)
            with (directory / "build.log").open("wb") as log:
                # Stream the build output into the report and terminal.
                build = subprocess.Popen(
                    ["docker", "build", "-t", args.image, str(root)],
                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
                try:
                    for line in build.stdout:
                        log.write(line)
                        log.flush()
                        sys.stdout.buffer.write(line)
                        sys.stdout.buffer.flush()
                    if build.wait():
                        raise RuntimeError("Local production image build failed")
                    built = True
                finally:
                    if build.poll() is None:
                        build.terminate()
                        try:
                            build.wait(timeout=10)
                        except subprocess.TimeoutExpired:
                            build.kill()
                            build.wait()
                    build.stdout.close()
            cache_home = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache")
            cache = FixtureCache(cache_home / "rovertheater2" / "operational-media")
        elif not args.no_pull:
            cli("docker", "pull", args.image, timeout=600)
        REPORT["image_id"] = cli("docker", "image", "inspect", args.image,
                                 "--format", "{{.Id}}", capture_output=True, text=True).stdout.strip()
        # Keep the existing storage gate, including reclamation with an offline
        # original and leases, as an independent acceptance prerequisite.
        spec = importlib.util.spec_from_file_location("storage_gate", LAB.parent / "storage" / "run.py")
        storage_gate = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(storage_gate)
        storage_gate.storage(args.image, directory)
        b.check("existing_storage_gate", True)
        topology(args, directory)
        attempted = True
        provision_fixture(directory)
        b.run("up", "-d", "--build", "carrier-c", timeout=360)
        progress("carrier NAT", lambda: b.node("carrier-c", "test", "-f", "/tmp/ready") == b"")
        # The existing three-home acceptance scenario runs unchanged first.
        integrated.start()
        REPORT["result"] = "failed"
        b.run("up", "-d", "--build", "home-d", "nas-b",
              *["display-" + n for n in NODES], timeout=600)
        b.run("up", "-d", "--no-build", "--pull", "never", "theater-b", "theater-d",
              "bandwidth-d", "host-storage-d",
              *["desktop-" + n for n in NODES],
              *["discovery-" + n for n in NODES], timeout=240)
        for n in NODES:
            progress("installation " + n, lambda n=n: api(n, "health"), timeout=120)
        progress("MRR fixture", lambda: b.node("fixture", "curl", "-fsS",
                 "http://127.0.0.1:8099/ready") == b"ready")
        verify_host_storage()
        install_media(cache)
        configure()
        for n, link in LINKS.items():
            shape(n, link)
        calibrate_uploads()
        REPORT["observations"]["initial_router_state"] = router_evidence()
        thread = threading.Thread(target=monitor, args=(stop, args.sample_seconds), daemon=True)
        thread.start()
        scripted()
        join_cache_nodes(args.installations)
        change_public_ip()
        sustained(args)
        verify_cache_nodes(args.installations)
        integrity()
        REPORT["observations"]["final_router_state"] = router_evidence()
        b.check("resource_samples_collected", len(REPORT["samples"]) >= 2)
        REPORT["result"] = "passed"
    except BaseException as exc:
        REPORT["result"] = "failed"
        REPORT["error"] = str(exc) or type(exc).__name__
        REPORT["traceback"] = traceback.format_exc()
        print(REPORT["traceback"], file=sys.stderr, flush=True)
    finally:
        stop.set()
        if thread:
            thread.join(timeout=180)
            if thread.is_alive():
                REPORT["result"] = "failed"
                REPORT["error"] = "Resource sampling did not terminate"
        members = list(NODES) + [n for n, _, _ in scale_members(args.installations)]
        try:
            usage = resource_metrics(REPORT["samples"], members, b.PROJECT)
            REPORT["resource_metrics"] = usage
            if REPORT["result"] == "passed":
                b.check("bounded_resources", all(m["passed"] for m in usage.values()), usage)
        except Exception as exc:
            REPORT["result"] = "failed"
            REPORT["resource_error"] = str(exc)
        if attempted:
            try:
                # Complete logs rather than the final 300 lines.
                with (directory / "docker.log").open("wb") as log:
                    cli(*b.BASE, "ps", "-a", stdout=log, stderr=subprocess.STDOUT)
                    cli(*b.BASE, "logs", "--no-color", "--timestamps",
                        stdout=log, stderr=subprocess.STDOUT, timeout=180)
            except Exception as exc:
                REPORT["diagnostic_error"] = str(exc)
                REPORT["result"] = "failed"
            for n in NODES:
                try:
                    REPORT["observations"]["last_" + n] = status(n)
                except Exception as exc:
                    REPORT["observations"]["last_" + n] = {"error": str(exc)}
            if not args.keep:
                try:
                    b.run("down", "-v", "--remove-orphans", timeout=180)
                except Exception as exc:
                    REPORT["cleanup_error"] = str(exc)
                    REPORT["result"] = "failed"
            if args.keep or REPORT.get("cleanup_error"):
                REPORT["cleanup_command"] = shlex.join(b.BASE + ["down", "-v", "--remove-orphans"])
                print("Cleanup: " + REPORT["cleanup_command"], flush=True)
        if built and not args.keep and not REPORT.get("cleanup_error"):
            try:
                cli("docker", "image", "rm", args.image, timeout=60,
                    stdout=subprocess.DEVNULL)
            except Exception as exc:
                REPORT["local_image_cleanup_error"] = str(exc)
                REPORT["result"] = "failed"
        REPORT["transfer_metrics"] = transfer_metrics(REPORT["samples"])
        REPORT["finished_at"] = time.time()
        # Never preserve the disposable certificate private key in reports.
        if not args.keep and not REPORT.get("cleanup_error"):
            (directory / "tls" / "key.pem").unlink(missing_ok=True)
        (directory / "report.json").write_text(json.dumps(REPORT, indent=2))
        summary(directory)
        print("RESULT: " + REPORT["result"].upper() + "\nReports: " + str(directory), flush=True)
    return 0 if REPORT["result"] == "passed" else 1


if __name__ == "__main__":
    sys.exit(main())
