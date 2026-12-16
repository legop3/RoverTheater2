#!/usr/bin/env python3
# Historical NAT/Cluster feasibility lab. Three simulated home networks distinguish public reachability, circuit relaying, hole punching and Cluster tracker behavior.

"""Real Kubo/Cluster processes behind three separate simulated home routers."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import time
import uuid

LAB = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location(
    "baseline", LAB.parent / "ipfs" / "run.py"
)
b = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b)
b.PROJECT = "rt2-nat-" + uuid.uuid4().hex[:10]
b.BASE = ["docker", "compose", "-p", b.PROJECT, "-f", str(LAB / "compose.yaml")]
b.REPORT = {"project": b.PROJECT, "checks": {}, "observations": {}}
REPORT = b.REPORT
NODES = ("a", "b", "c")
WAN = {"a": "11.77.0.10", "b": "11.77.0.20", "c": "11.77.0.30"}


# Record a measured observation without claiming an untested result.
def observe(name, value):
    REPORT["observations"][name] = value
    print(json.dumps({name: value}), flush=True)


# Run a probe and retain its failure so later independent experiments can continue.
def attempt(name, fn):
    try:
        result = fn()
        b.check(name, bool(result), result)
        return True
    except Exception as exc:
        REPORT["checks"][name] = {"pass": False, "detail": str(exc)}
        print(json.dumps({name: REPORT["checks"][name]}), flush=True)
        return False


# Query actual swarm connections.
def peers(n):
    return b.ipfs(n, "swarm", "peers", timeout=15).decode().splitlines()


# Inspect connections to one specific peer.
def between(n, peer):
    return [addr for addr in peers(n) if addr.endswith("/p2p/" + peer)]


# Read a relay address from the runtime node.
def relay_addr(n):
    ident = b.one(b.ipfs(n, "id", timeout=15))
    return next((a for a in ident.get("Addresses", []) if "/p2p-circuit/" in a), None)


# Construct a synthetic public endpoint from the lab's runtime identity.
def public_addr(n, peer, port):
    return f"/ip4/{WAN[n]}/tcp/{port}/p2p/{peer}"


# Write a configuration/test file inside the relevant lab service.
def write(n, filename, content):
    b.node(
        "ipfs-" + n,
        "sh",
        "-c",
        'cat > "$1"',
        "sh",
        "/data/ipfs/" + filename,
        data=content.encode(),
    )


# Configure a node's relay and optional hole-punch behavior before starting it.
def boot(n, relay, punch=False):
    write(n, "lab-relay.json", json.dumps([relay]))
    if punch:
        write(n, "lab-hole-punch", "yes")
    b.run("restart", "ipfs-" + n)
    b.wait("Kubo restarted " + n, lambda: b.ipfs(n, "id", timeout=10))
    b.ipfs(n, "swarm", "connect", relay, timeout=25)


# Test a negative reachability case rather than inferring failure from NAT topology.
def unable_to_dial(n, addr, peer):
    try:
        b.ipfs(n, "swarm", "connect", addr, timeout=12)
    except (RuntimeError, subprocess.TimeoutExpired):
        return not between(n, peer)
    return False


# Collect actual swarm, router and service diagnostics for the report.
def diagnostics(label):
    snapshot = {}
    for n in NODES:
        details = {}
        for args in (
            ("swarm", "peers", "--verbose"),
            ("bitswap", "stat"),
            ("bitswap", "wantlist"),
            ("stats", "bw"),
        ):
            try:
                details[" ".join(args)] = b.ipfs(n, *args, timeout=8).decode(
                    errors="replace"
                )
            except Exception as exc:
                details[" ".join(args)] = str(exc)
        for args in (
            ("iptables", "-L", "FORWARD", "-n", "-v", "-x"),
            ("iptables", "-t", "nat", "-L", "-n", "-v", "-x"),
        ):
            try:
                details[" ".join(args)] = b.node(
                    "router-" + n, *args, timeout=8
                ).decode()
            except Exception as exc:
                details[" ".join(args)] = str(exc)
        snapshot[n] = details
    observe(label, snapshot)


# Check whether the peer's addresses/identity have become known.
def identified(n, peer):
    ident = b.one(b.ipfs(n, "id", peer, timeout=12))
    return (
        ident
        if any("/ipfs/bitswap/" in p for p in ident.get("Protocols", []))
        else None
    )


# Exercise direct TCP/QUIC transfers against the only forwarded household.
def direct_probe(ids, addresses, transport):
    target = ids["a"]["ipfs"]
    addr = (
        addresses["a"]["ipfs"]
        if transport == "tcp"
        else f"/ip4/{WAN['a']}/udp/4001/quic-v1/p2p/{target}"
    )
    for n in ("b", "c"):
        if transport == "quic":
            # Remove the TCP peering entry before disconnecting, otherwise the
            # reconnection service can silently reconnect using TCP.
            try:
                b.ipfs(n, "swarm", "peering", "rm", target, timeout=10)
            except RuntimeError:
                pass
            for old in between(n, target):
                b.ipfs(n, "swarm", "disconnect", old, timeout=15)
        b.ipfs(n, "swarm", "connect", addr, timeout=25)
        b.ipfs(n, "swarm", "peering", "add", addr, timeout=15)
        info = b.wait(
            "Bitswap identify " + n, lambda n=n: identified(n, target), timeout=25
        )
        observe(f"{transport}_identify_{n}", info)
        ping = b.ipfs(n, "ping", "-n", "2", target, timeout=25).decode()
        observe(f"{transport}_ping_{n}", ping)
        links = between(n, target)
        b.check(
            f"{transport}_transport_{n}",
            any(
                ("/tcp/" in link if transport == "tcp" else "/quic-v1/" in link)
                and "/p2p-circuit/" not in link
                for link in links
            ),
            links,
        )
    # Use the exact original 256 KiB size as well as a multiblock file.
    # Confirm the source has the bytes before asking remote nodes for them.
    for size in (256 * 1024, 1024 * 1024):
        payload = os.urandom(size)
        cid = b.upload("a", payload)
        b.check(f"{transport}_local_source_{size}", b.download("a", cid) == payload)
        for n in ("b", "c"):
            try:
                received = b.ipfs(n, "--timeout=25s", "cat", cid, timeout=35)
                b.check(f"{transport}_fetch_{n}_{size}", received == payload)
            except Exception:
                diagnostics(f"{transport}_fetch_failure_{n}_{size}")
                raise
    return True


# Test a real circuit reservation and file transfer through the reachable household.
def relay_transfer(ids, addresses):
    for n in ("b", "c"):
        boot(n, addresses["a"]["ipfs"])
        b.ipfs(n, "swarm", "peering", "add", addresses["a"]["ipfs"], timeout=15)
    # AutoNAT and the relay reservation can take several minutes. Never
    # fabricate a successful reservation from a configured relay address.
    advertised = {}
    for n in ("b", "c"):
        advertised[n] = b.wait(
            "actual circuit reservation " + n, lambda n=n: relay_addr(n), timeout=240
        )
    observe("kubo_relay_reservations", advertised)
    b.ipfs("b", "swarm", "connect", advertised["c"], timeout=30)
    b.wait(
        "relayed Bitswap identify",
        lambda: identified("b", ids["c"]["ipfs"]),
        timeout=25,
    )
    links = b.wait(
        "relayed B-C connection",
        lambda: [a for a in between("b", ids["c"]["ipfs"]) if "/p2p-circuit/" in a],
    )
    b.check("kubo_circuit_connection", bool(links), links)
    payload = os.urandom(512 * 1024)
    cid = b.upload("b", payload)
    started = time.monotonic()
    received = b.download("c", cid)
    b.check(
        "bytes_across_circuit",
        payload == received,
        {"bytes": len(payload), "seconds": round(time.monotonic() - started, 3)},
    )
    observe("kubo_links_after_transfer", between("b", ids["c"]["ipfs"]))
    return True


# Test Cluster behavior across NAT, including actual tracker visibility.
def cluster_replication(ids, addresses):
    for n in ("b", "c"):
        b.bootstrap_cluster(n, {"cluster": addresses["a"]["cluster"]})
    expected = {ids[n]["cluster"] for n in NODES}
    metrics = b.wait(
        "allocator metrics across NAT",
        lambda: b.allocation_ready("b", expected),
        timeout=240,
    )
    observe("cluster_metrics", metrics)
    # Pin on C only, not on publicly reachable A. A must not become
    # an automatically selected storage destination for this CID.
    payload = os.urandom(256 * 1024)
    cid = b.upload("b", payload)
    b.cluster(
        "b",
        "pin",
        "add",
        "--replication",
        "1",
        "--allocations",
        ids["c"]["cluster"],
        "--no-status",
        cid,
    )
    b.wait("cluster remote pin across NAT", lambda: b.pinned("c", cid), timeout=180)
    allocated = b.one(b.cluster("b", "pin", "ls", cid))["allocations"]
    b.check(
        "cluster_allocated_to_nat_peer", allocated == [ids["c"]["cluster"]], allocated
    )
    b.check("cluster_replicated_bytes_across_nat", b.download("c", cid) == payload)
    # This RPC reveals whether B can actually query C's local tracker,
    # rather than merely exchanging CRDT metadata through A.
    status = b.one(b.cluster("b", "status", cid, timeout=30))
    observe("cluster_cross_nat_status", status)
    peer_status = status.get("peer_map", {}).get(ids["c"]["cluster"], {})
    b.check(
        "cluster_remote_tracker_status",
        peer_status.get("status") == "pinned",
        peer_status,
    )
    return True


# Observe whether an established circuit can upgrade to direct connectivity.
def hole_punch(ids, addresses):
    for n in ("b", "c"):
        boot(n, addresses["a"]["ipfs"], punch=True)
    target = b.wait(
        "renewed C circuit reservation", lambda: relay_addr("c"), timeout=240
    )
    b.ipfs("b", "swarm", "connect", target, timeout=30)
    deadline = time.monotonic() + 90
    direct = []
    while time.monotonic() < deadline:
        direct = [a for a in between("b", ids["c"]["ipfs"]) if "/p2p-circuit/" not in a]
        if direct:
            break
        time.sleep(2)
    # A punch is an optimization, not a universal connectivity guarantee.
    # No port forward exists at B or C. Record whether the direct upgrade
    # actually happened. Absence of a punch is not the same as success.
    observe(
        "hole_punch",
        {
            "direct_upgrade_observed": bool(direct),
            "direct_addresses": direct,
            "remaining_links": between("b", ids["c"]["ipfs"]),
        },
    )
    payload = os.urandom(128 * 1024)
    cid = b.upload("b", payload)
    b.check("transfer_after_clients_restart", b.download("c", cid) == payload)
    return True


# Run the topology, negative controls and independent networking probes.
def experiment():
    b.run("up", "-d", "--build", "router-a", "router-b", "router-c", timeout=360)
    for n in NODES:
        b.wait(
            "router ready " + n,
            lambda n=n: b.node("router-" + n, "test", "-f", "/tmp/ready") == b"",
        )
    b.run("up", "-d", "home-a", "home-b", "home-c", timeout=120)
    for n in NODES:
        b.wait(
            "home route " + n,
            lambda n=n: "via 10.77."
            in b.node("home-" + n, "ip", "route", "show", "11.77.0.0/24").decode(),
        )
    b.run("up", "-d", "ipfs-a", "ipfs-b", "ipfs-c", timeout=360)
    for n in NODES:
        b.wait("IPFS daemon " + n, lambda n=n: b.ipfs(n, "id", timeout=10))
    b.run("up", "-d", "cluster-a", "cluster-b", "cluster-c", timeout=360)
    for n in NODES:
        b.wait(
            "router ready " + n,
            lambda n=n: b.node("router-" + n, "test", "-f", "/tmp/ready") == b"",
        )
        b.wait("IPFS ready " + n, lambda n=n: b.ipfs(n, "id", timeout=10))
        b.wait("Cluster ready " + n, lambda n=n: b.cluster(n, "id", timeout=10))
        cfg = b.one(b.ipfs(n, "config", "show"))
        b.check(
            "public_discovery_disabled_" + n,
            cfg["Bootstrap"] == []
            and cfg["Routing"]["Type"] == "none"
            and not cfg["AutoConf"]["Enabled"]
            and not cfg["Discovery"]["MDNS"]["Enabled"],
        )
        b.check("initially_no_peers_" + n, not peers(n))
    ids = {
        n: {
            "ipfs": b.one(b.ipfs(n, "id"))["ID"],
            "cluster": b.one(b.cluster(n, "id"))["id"],
        }
        for n in NODES
    }
    # Simulates the existing MRR announcement transport; all identities are
    # derived at runtime. A's public port mapping represents a reachable home.
    announcements = json.dumps(
        [
            {
                "node": n,
                "ipfs": public_addr(n, ids[n]["ipfs"], 4001),
                "cluster": public_addr(n, ids[n]["cluster"], 9096),
            }
            for n in NODES
        ]
    )
    addresses = {m["node"]: m for m in json.loads(announcements)}
    observe("discovery_fixture", addresses)
    # Check negative reachability before connecting anything, while B/C
    # have no port forwards and no alternative paths in their peerstores.
    b.check(
        "unforwarded_home_not_directly_dialable",
        unable_to_dial("b", addresses["c"]["ipfs"], ids["c"]["ipfs"]),
    )
    for n in ("b", "c"):
        b.ipfs(n, "swarm", "connect", addresses["a"]["ipfs"], timeout=30)
        b.check(
            "direct_connection_to_forwarded_home_" + n,
            bool([a for a in between(n, ids["a"]["ipfs"]) if "/p2p-circuit/" not in a]),
        )
        observe(
            "nat_rules_" + n,
            b.node("router-" + n, "iptables", "-t", "nat", "-S").decode(),
        )
    # Direct content failure must not prevent the other networking probes.
    tcp_ok = attempt(
        "tcp_content_transfer", lambda: direct_probe(ids, addresses, "tcp")
    )
    quic_ok = attempt(
        "quic_content_transfer", lambda: direct_probe(ids, addresses, "quic")
    )
    relay_ok = attempt("kubo_relay_feasible", lambda: relay_transfer(ids, addresses))
    cluster_ok = attempt(
        "cluster_cross_nat_feasible", lambda: cluster_replication(ids, addresses)
    )
    if relay_ok:
        attempt("reconnect_and_hole_punch_probe", lambda: hole_punch(ids, addresses))
    else:
        observe("hole_punch", {"not_tested": "No working relay reservation/transfer"})
    if not tcp_ok or not quic_ok or not relay_ok or not cluster_ok:
        raise RuntimeError(
            "One or more networking feasibility checks failed; see independent results"
        )


# Manage the disposable environment and persist the findings.
def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--keep", action="store_true")
    parser.add_argument("--report", default="nat-lab-report.json")
    args = parser.parse_args()
    print("Disposable project:", b.PROJECT, flush=True)
    try:
        experiment()
        REPORT["result"] = (
            "passed" if all(c["pass"] for c in REPORT["checks"].values()) else "failed"
        )
        if REPORT["result"] != "passed":
            raise RuntimeError("One or more checks failed")
    except Exception as exc:
        REPORT["result"] = "failed"
        REPORT["error"] = str(exc)
        raise
    finally:
        Path(args.report).write_text(json.dumps(REPORT, indent=2))
        if args.keep:
            print("Inspect or clean up:", " ".join(b.BASE), "down -v", flush=True)
        else:
            try:
                print(b.run("ps", "-a").decode(errors="replace"), flush=True)
                print(
                    b.run("logs", "--tail", "80").decode(errors="replace")[-30000:],
                    flush=True,
                )
            finally:
                b.run("down", "-v", "--remove-orphans", timeout=120)


if __name__ == "__main__":
    main()
