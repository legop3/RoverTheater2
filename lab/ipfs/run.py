#!/usr/bin/env python3
# Early isolated feasibility experiment for Kubo and IPFS Cluster; retained for historical comparison, not the production distribution implementation.

"""Destructive only to its uniquely named, disposable Compose project."""
import argparse
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import subprocess
import time
import uuid

LAB = Path(__file__).resolve().parent
NODES = ("a", "b", "c")
PROJECT = "rt2-ipfs-" + uuid.uuid4().hex[:10]
BASE = ["docker", "compose", "-p", PROJECT, "-f", str(LAB / "compose.yaml")]
REPORT = {"project": PROJECT, "checks": {}, "observations": {}}


# Invoke the Compose/CLI harness with bounded execution time and captured output.
def run(*args, data=None, timeout=120):
    proc = subprocess.run(
        BASE + list(args),
        input=data,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
    )
    if proc.returncode:
        raise RuntimeError(
            f"{' '.join(args)}: {(proc.stdout + proc.stderr).decode(errors='replace')[-3000:]}"
        )
    return proc.stdout


# Execute a command inside a named lab service.
def node(service, *args, data=None, timeout=120):
    return run("exec", "-T", service, *args, data=data, timeout=timeout)


# Convenience wrapper around the Kubo CLI.
def ipfs(n, *args, **kwargs):
    return node("ipfs-" + n, "ipfs", "--api=/ip4/127.0.0.1/tcp/5001", *args, **kwargs)


# Convenience wrapper around the IPFS Cluster CLI.
def cluster(n, *args, **kwargs):
    return node("cluster-" + n, "ipfs-cluster-ctl", "--enc", "json", *args, **kwargs)


# Decode CLI JSON output, including successive records.
def decoded(raw):
    # CLI may emit successive JSON records rather than an array.
    text = raw.decode().strip()
    result = []
    decoder = json.JSONDecoder()
    while text:
        v, end = decoder.raw_decode(text)
        result.extend(v if isinstance(v, list) else [v])
        text = text[end:].lstrip()
    return result


def one(raw):
    values = decoded(raw)
    if len(values) != 1:
        raise RuntimeError(f"Expected one JSON result, got {len(values)}")
    return values[0]


# Poll runtime observations with a deadline.
def wait(label, fn, timeout=180):
    end = time.monotonic() + timeout
    last = None
    while time.monotonic() < end:
        try:
            value = fn()
            if value:
                return value
        except (RuntimeError, ValueError, subprocess.TimeoutExpired) as exc:
            last = str(exc)
        time.sleep(2)
    raise RuntimeError(f"{label} timed out; last error: {last}")


# Record an explicit acceptance assertion and its supporting detail.
def check(label, condition, detail=None):
    REPORT["checks"][label] = {"pass": bool(condition), "detail": detail}
    print(json.dumps({label: REPORT["checks"][label]}), flush=True)
    if not condition:
        raise AssertionError(label)


def address(n, peer_id, kind):
    port = 4001 if kind == "ipfs" else 9096
    return f"/dns4/{kind}-{n}/tcp/{port}/p2p/{peer_id}"


# Construct a discovery fixture using actual runtime identities.
def announcement(n):
    k = one(ipfs(n, "id", timeout=10))
    c = one(cluster(n, "id", timeout=10))
    # This envelope stands in for a received hidden MRR message. No actual
    # MRR connection is used; addresses/identities are real runtime values.
    return json.dumps(
        {
            "protocol": "rovertheater2-lab/1",
            "node": n,
            "ipfs": address(n, k["ID"], "ipfs"),
            "cluster": address(n, c["id"], "cluster"),
            "cluster_id": c["id"],
        }
    )


# Validate a simulated discovery announcement.
def receive(raw):
    msg = json.loads(raw)
    if msg["protocol"] != "rovertheater2-lab/1" or msg["node"] not in NODES:
        raise ValueError("Unexpected discovery envelope")
    return msg


# Connect Kubo nodes using the discovered addresses.
def mesh_ipfs(messages, nodes=NODES):
    for n in nodes:
        for m in messages:
            if m["node"] != n and m["node"] in nodes:
                ipfs(n, "swarm", "connect", m["ipfs"], timeout=25)


# Join a Cluster peer using the runtime-discovered address.
def bootstrap_cluster(n, msg):
    # Use only a discovered address; no static identities or common secret.
    node(
        "cluster-" + n,
        "sh",
        "-c",
        'printf "%s\\n" "$1" > /data/ipfs-cluster/lab-bootstrap',
        "sh",
        msg["cluster"],
    )
    run("restart", "cluster-" + n)


# Read actual Cluster membership.
def members(n):
    return {
        p["id"]
        for p in decoded(cluster(n, "peers", "ls", timeout=20))
        if not p.get("error")
    }


# Wait for allocation metrics rather than only membership.
def allocation_ready(n, expected):
    # Cluster membership does not imply allocation metrics have arrived.
    cfg = one(node("cluster-" + n, "cat", "/data/ipfs-cluster/service.json"))
    names = cfg["allocator"]["balanced"]["allocate_by"]
    snapshot = {}
    for name in names:
        metrics = decoded(cluster(n, "health", "metrics", name, timeout=15))
        snapshot[name] = metrics
        if not expected.issubset({m["peer"] for m in metrics if m.get("valid", True)}):
            return None
    return snapshot


# Verify the CID is really pinned in Kubo.
def pinned(n, cid):
    try:
        return cid in ipfs(n, "pin", "ls", "--type=recursive", cid, timeout=10).decode()
    except RuntimeError:
        return False


# Import payload bytes and retrieve the returned CID.
def upload(n, payload):
    return (
        ipfs(n, "add", "--cid-version=1", "--pin=true", "-Q", data=payload)
        .decode()
        .strip()
    )


# Read complete bytes by CID for integrity verification.
def download(n, cid):
    return ipfs(n, "cat", cid, timeout=120)


# Measure outgoing traffic for the bandwidth experiment.
def tx():
    return int(node("shaper", "cat", "/sys/class/net/eth0/statistics/tx_bytes"))


# Exercise discovery, real allocation, pinning, aggregate bandwidth and origin-loss recovery.
def experiment():
    run("up", "-d", "ipfs-a", "ipfs-b", "ipfs-c", timeout=360)
    for n in NODES:
        wait("Kubo " + n, lambda n=n: ipfs(n, "id", timeout=10))
    run(
        "up",
        "-d",
        "--build",
        "cluster-a",
        "cluster-b",
        "cluster-c",
        "shaper",
        timeout=360,
    )
    for n in NODES:
        wait("Cluster " + n, lambda n=n: cluster(n, "id", timeout=10))
    msgs = [receive(announcement(n)) for n in NODES]
    for n in NODES:
        cfg = one(ipfs(n, "config", "show"))
        check(
            "no_public_discovery_" + n,
            cfg["Bootstrap"] == []
            and not cfg["Discovery"]["MDNS"]["Enabled"]
            and cfg["Routing"]["Type"] == "none"
            and not cfg["AutoConf"]["Enabled"],
        )
        check("initially_disconnected_" + n, not ipfs(n, "swarm", "peers").strip())
        ccfg = one(node("cluster-" + n, "cat", "/data/ipfs-cluster/service.json"))
        check("no_cluster_shared_secret_" + n, ccfg["cluster"]["secret"] == "")
        check("cluster_mdns_disabled_" + n, ccfg["cluster"]["mdns_interval"] == "0s")
        check("initial_cluster_is_singleton_" + n, len(members(n)) == 1)

    mesh_ipfs(msgs)
    for n in ("b", "c"):
        bootstrap_cluster(n, msgs[0])
    ids = {m["cluster_id"] for m in msgs}
    wait("three-node CRDT membership", lambda: all(members(n) == ids for n in NODES))
    check("explicit_discovery_mesh", True, sorted(ids))
    metrics = wait(
        "allocator metrics from all three peers", lambda: allocation_ready("a", ids)
    )
    check("allocator_metrics_ready", True, metrics)

    # Real local import, real Cluster pin allocation, then independent
    # Kubo pin status. The origin's manual pin is not counted as a Cluster
    # replica; allocation excludes it by selecting the two remote peers
    # in a separate test after the automatic placement test.
    payload = os.urandom(4 * 1024 * 1024)
    digest = hashlib.sha256(payload).hexdigest()
    cid = upload("a", payload)
    check(
        "local_import_integrity",
        hashlib.sha256(download("a", cid)).hexdigest() == digest,
    )
    check("content_addressed_dedup", upload("a", payload) == cid)
    REPORT["observations"]["cid"] = cid
    cluster("a", "pin", "add", "--replication", "2", "--no-status", cid)
    allocation = wait(
        "automatic allocation",
        lambda: (
            p
            if len((p := one(cluster("a", "pin", "ls", cid)))["allocations"]) == 2
            else None
        ),
    )
    check(
        "automatic_two_replica_allocation",
        len(allocation["allocations"]) == 2,
        allocation["allocations"],
    )
    assigned = [m["node"] for m in msgs if m["cluster_id"] in allocation["allocations"]]
    wait("allocated Kubo pins complete", lambda: all(pinned(n, cid) for n in assigned))
    check(
        "automatic_replica_bytes",
        all(hashlib.sha256(download(n, cid)).hexdigest() == digest for n in assigned),
    )
    check(
        "crdt_allocation_convergence",
        bool(
            wait(
                "allocation convergence",
                lambda: all(
                    set(one(cluster(n, "pin", "ls", cid))["allocations"])
                    == set(allocation["allocations"])
                    for n in NODES
                ),
            )
        ),
    )

    # Limit aggregate egress of Kubo A (not the separate Cluster control plane).
    # Two concurrent fresh transfers share one qdisc; disable the B-C link for
    # this measurement by giving them DIFFERENT payloads, so no cross-seeding.
    payloads = [os.urandom(3 * 1024 * 1024) for _ in range(2)]
    cids = [upload("a", p) for p in payloads]
    node(
        "shaper",
        "tc",
        "qdisc",
        "replace",
        "dev",
        "eth0",
        "root",
        "tbf",
        "rate",
        "2mbit",
        "burst",
        "32kb",
        "latency",
        "400ms",
    )
    try:
        before = tx()
        start = time.monotonic()
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            out = list(pool.map(lambda pair: download(*pair), zip(("b", "c"), cids)))
        elapsed = time.monotonic() - start
        delta = tx() - before
        measured = delta * 8 / elapsed / 1_000_000
        useful = sum(map(len, out)) * 8 / elapsed / 1_000_000
        check("concurrent_transfer_integrity", out == payloads)
        check(
            "aggregate_origin_egress_cap",
            measured <= 2.2 and elapsed >= 20,
            {
                "target_mbps": 2,
                "interface_mbps": round(measured, 3),
                "useful_mbps": round(useful, 3),
                "seconds": round(elapsed, 2),
                "tx_bytes": delta,
            },
        )
        REPORT["observations"]["tc"] = node(
            "shaper", "tc", "-s", "qdisc", "show", "dev", "eth0"
        ).decode()
    finally:
        node("shaper", "tc", "qdisc", "del", "dev", "eth0", "root")

    # Explicitly place both permanent replicas away from A, using fresh
    # content so Cluster is not updating existing allocation choices.
    remote_payload = os.urandom(2 * 1024 * 1024)
    remote_cid = upload("a", remote_payload)
    remote_ids = [m["cluster_id"] for m in msgs if m["node"] != "a"]
    cluster(
        "a",
        "pin",
        "add",
        "--replication",
        "2",
        "--allocations",
        ",".join(remote_ids),
        "--no-status",
        remote_cid,
    )
    wait("remote pins", lambda: pinned("b", remote_cid) and pinned("c", remote_cid))
    check("two_complete_remote_replicas", True)
    run("stop", "shaper", "cluster-a", "ipfs-a")
    check(
        "origin_offline_read",
        download("b", remote_cid) == remote_payload
        and download("c", remote_cid) == remote_payload,
    )
    run("restart", "ipfs-b", "cluster-b")
    wait("restarted peer ready", lambda: ipfs("b", "id", timeout=10))
    check(
        "replica_survives_restart",
        pinned("b", remote_cid) and download("b", remote_cid) == remote_payload,
    )
    # Reconnect explicitly after restart, then verify a new pin/catalog change
    # can be created without origin A or its cluster daemon.
    mesh_ipfs(msgs, ("b", "c"))
    bootstrap_cluster("b", msgs[2])
    wait("remaining peers connected", lambda: msgs[2]["cluster_id"] in members("b"))
    wait(
        "remaining allocator metrics",
        lambda: allocation_ready("b", {msgs[1]["cluster_id"], msgs[2]["cluster_id"]}),
    )
    new_payload = os.urandom(512 * 1024)
    new_cid = upload("b", new_payload)
    cluster(
        "b",
        "pin",
        "add",
        "--replication",
        "1",
        "--allocations",
        msgs[2]["cluster_id"],
        "--no-status",
        new_cid,
    )
    wait("new replica with origin offline", lambda: pinned("c", new_cid))
    check("no_origin_required_for_new_content", download("c", new_cid) == new_payload)
    REPORT["observations"]["repositories"] = {
        n: one(ipfs(n, "repo", "stat", "--enc=json")) for n in ("b", "c")
    }


# Set up and tear down isolated services and write experiment results.
def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--keep", action="store_true", help="Keep disposable lab for debugging"
    )
    parser.add_argument("--report", default="ipfs-lab-report.json")
    args = parser.parse_args()
    print("Disposable project:", PROJECT, flush=True)
    try:
        experiment()
        REPORT["result"] = "passed"
    except Exception as exc:
        REPORT["result"] = "failed"
        REPORT["error"] = str(exc)
        raise
    finally:
        Path(args.report).write_text(json.dumps(REPORT, indent=2))
        print("Report:", args.report, flush=True)
        if args.keep:
            print("Inspect or remove with:", " ".join(BASE), "down -v", flush=True)
        else:
            try:
                print(run("ps", "-a").decode(errors="replace"), flush=True)
                print(
                    run("logs", "--tail", "80").decode(errors="replace")[-30000:],
                    flush=True,
                )
            except Exception:
                pass
            run("down", "-v", "--remove-orphans", timeout=120)


if __name__ == "__main__":
    main()
