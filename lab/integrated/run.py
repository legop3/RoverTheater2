#!/usr/bin/env python3
"""End-to-end acceptance for the actual application in isolated NAT homes."""
import importlib.util
import json
import os
from pathlib import Path
import time
import uuid

LAB = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("baseline", LAB.parent / "ipfs" / "run.py")
b = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b)
b.PROJECT = "rt2-app-" + uuid.uuid4().hex[:10]
b.BASE = ["docker", "compose", "-p", b.PROJECT, "-f", str(LAB / "compose.yaml")]
b.REPORT = {"project": b.PROJECT, "checks": {}, "observations": {}}
NODES = ("a", "b", "c")


def api(n, resource, data=None):
    args = ["curl", "-fsS", "--max-time", "15"]
    if data is not None:
        args += ["-X", "PUT", "-H", "Content-Type: application/json", "--data-binary", "@-"]
    args += ["http://127.0.0.1:8080/api/" + resource]
    return b.one(b.node("home-" + n, *args, data=None if data is None else json.dumps(data).encode(), timeout=20))


def state(n):
    return api(n, "status")["network"]


def ready(n):
    x = state(n)
    return x if x["shaped"] and x["stores"] and all(s["online"] for s in x["stores"]) else None


def catalog(n):
    return api(n, "catalog")["items"]


def target_copy():
    return next((x for x in catalog("c") if x["local"] and x["name"] == "shared.mp4"), None)


def start():
    b.run("up", "-d", "--build", "router-a", "router-b", "router-c", timeout=360)
    for n in NODES:
        b.wait("router " + n, lambda n=n: b.node("router-" + n, "test", "-f", "/tmp/ready") == b"")
    b.run("up", "-d", "home-a", "home-b", "home-c", timeout=120)
    for n in NODES:
        b.wait("home route " + n, lambda n=n: "via 10.77." in b.node("home-" + n, "ip", "route", "show", "11.77.0.0/24").decode())
    b.run("up", "-d", "--no-build", "--pull", "never", "fixture",
          *["theater-" + n for n in NODES], *["bandwidth-" + n for n in NODES], timeout=180)
    for n in NODES:
        b.wait("operator API " + n, lambda n=n: api(n, "health"), timeout=90)
        b.wait("shaper " + n, lambda n=n: state(n)["shaped"], timeout=60)
    # A only relays, B contributes media, C has two differently sized stores.
    # Neither B nor C has a forwarded port. Prevent A and C's first repo
    # from being selected for replica storage by preserving extra free space.
    for n in NODES:
        c = api(n, "config")
        c["scanSeconds"] = 10
        c["theaters"][0]["mrrUrl"] = "http://11.77.0.100:8080"
        c["network"].update({"enabled": True, "name": "Home " + n, "uploadKbps": 2000,
                             "replicas": 2, "relay": n == "a", "shareOriginals": n == "b",
                             "publicHost": "11.77.0.10" if n == "a" else ""})
        c["network"]["stores"][0]["quotaGB"] = 1
        c["network"]["stores"][0]["minFreeGB"] = 100000 if n in ("a", "c") else 0
        if n == "c":
            # Explicit mount and UID 1000 ownership, like a contributed NAS.
            b.node("theater-c", "sh", "-c", "test -w /media/replicas")
            c["network"]["stores"].append({"id": "second", "slot": 1, "path": "/media/replicas",
                                            "enabled": True, "quotaGB": 2, "minFreeGB": 0})
        api(n, "config", c)
    for n in NODES:
        b.wait("storage " + n, lambda n=n: ready(n), timeout=180)
    payload = os.urandom(2 * 1024 * 1024)
    b.node("theater-b", "sh", "-ec", "cat > /media/shared.mp4", data=payload)
    b.wait("source imported", lambda: next((x for x in catalog("b") if x["local"]), None), timeout=180)
    b.check("source_imported", True)
    copy = b.wait("remote replica on C", target_copy, timeout=420)
    b.check("catalog_and_remote_replication", copy["size"] == len(payload), copy)
    s = state("c")
    b.check("two_physical_repositories", len(s["stores"]) == 2)
    c2 = next(x for x in s["stores"] if x["id"] == "second")
    b.check("selected_capacity_on_second_mount", c2["used"] >= len(payload), c2)
    b.check("relay_not_storage_provider", not any(x["local"] for x in catalog("a")))
    b.check("relayed_connection_observed", any("/p2p-circuit" in c["Remote"] for x in s["stores"] for c in x["connections"]))
    b.check("retrieved_bytes", b.node("home-c", "curl", "-fsS", "--max-time", "30",
              "http://127.0.0.1:18082/ipfs/" + copy["cid"], timeout=40) == payload)
    # Origin outage and restart: persistent replica is still playable.
    b.run("stop", "theater-b", timeout=60)
    b.run("restart", "theater-c", timeout=60)
    b.wait("C restarted", lambda: ready("c"), timeout=180)
    b.wait("persistent replica", target_copy, timeout=90)
    b.check("replica_survives_origin_loss_and_restart",
            b.node("home-c", "curl", "-fsS", "--max-time", "30",
                   "http://127.0.0.1:18082/ipfs/" + copy["cid"], timeout=40) == payload)
    for n in NODES:
        if n != "b":
            b.REPORT["observations"][n] = state(n)
    b.REPORT["result"] = "passed"


if __name__ == "__main__":
    try:
        start()
    except Exception as exc:
        b.REPORT["result"] = "failed"
        b.REPORT["error"] = str(exc)
        raise
    finally:
        Path("integrated-lab-report.json").write_text(json.dumps(b.REPORT, indent=2))
        try:
            print(b.run("ps", "-a").decode(), flush=True)
            print(b.run("logs", "--tail", "100").decode(errors="replace")[-30000:], flush=True)
        finally:
            b.run("down", "-v", "--remove-orphans", timeout=120)
