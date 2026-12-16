#!/usr/bin/env python3
# Focused historical experiment comparing limited and unlimited libp2p relay circuits for echo versus real Bitswap. Not part of normal deployment.

"""Explicit relay reservation and Bitswap feasibility using the actual Kubo host."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import time
import uuid
from urllib.parse import urlencode

LAB = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location(
    "baseline", LAB.parent / "ipfs" / "run.py"
)
b = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b)
b.PROJECT = "rt2-relay-" + uuid.uuid4().hex[:10]
b.BASE = ["docker", "compose", "-p", b.PROJECT, "-f", str(LAB / "compose.yaml")]
b.REPORT = {"project": b.PROJECT, "checks": {}, "observations": {}}
REPORT = b.REPORT
NODES = ("a", "b", "c")


# Record each measured result in the experiment report.
def observe(name, value):
    REPORT["observations"][name] = value
    print(json.dumps({name: value}), flush=True)


# Call the lab plugin's local control endpoint.
def api(n, action, **params):
    url = "http://127.0.0.1:17777/" + action + "?" + urlencode(params)
    args = ["curl", "-sS", "--max-time", "40"]
    if action != "status":
        args += ["-X", "POST"]
    data = b.one(b.node("home-" + n, *args, url, timeout=45))
    if "error" in data:
        raise RuntimeError(f"{n} {action}: {data['error']}")
    return data


# Inspect actual connections to a peer.
def links(n, peer):
    return [c for c in api(n, "status")["connections"] if c["Peer"] == peer]


# Check for a relay circuit with the expected limited flag.
def circuit(n, peer, limited):
    conns = links(n, peer)
    return bool(conns) and all(
        "/p2p-circuit" in c["Remote"] and c["Limited"] == limited for c in conns
    )


# Wait for the lab node's control interface.
def ready(n):
    b.wait("live daemon and relay API " + n, lambda: api(n, "status"))


# Read interface transmit counters for the experiment.
def tx():
    return int(
        b.node(
            "router-a",
            "sh",
            "-ec",
            'dev=$(ip -o -4 addr show | awk \'$4=="11.77.0.10/24" {print $2}\'); cat /sys/class/net/"$dev"/statistics/tx_bytes',
        )
    )


# Request and inspect a real relay reservation.
def reserve(n, address):
    res = api(n, "reserve", address=address)
    observe("reservation_" + n, res)
    return res


# Run echo and content retrieval for one relay mode, recording the distinction.
def run_mode(ids, relay, mode):
    limited = mode == "limited"
    for n in ("b", "c"):
        res = reserve(n, relay)
        b.check(
            f"{mode}_reservation_{n}",
            res["id"] == ids[n]
            and res["relay"] == ids["a"]
            and bool(res["expiration"]),
        )
        b.check(
            f"{mode}_limit_{n}", (res["limit_data"] > 0) == limited, res["limit_data"]
        )
    target = relay + "/p2p-circuit/p2p/" + ids["c"]
    api("b", "dial", address=target)
    b.wait(
        f"{mode} circuit established",
        lambda: circuit("b", ids["c"], limited) and circuit("c", ids["b"], limited),
        timeout=25,
    )
    b.check(
        f"{mode}_circuit", True, {"b": links("b", ids["c"]), "c": links("c", ids["b"])}
    )
    echo = api("b", "echo", peer=ids["c"])
    b.check(
        f"{mode}_libp2p_echo",
        echo["bytes"] == 1 << 20
        and echo["limited"] == limited
        and "/p2p-circuit" in echo["remote"],
        echo,
    )
    payload = os.urandom(8 * 1024 * 1024)
    cid = b.upload("b", payload)
    b.check(f"{mode}_source_integrity", b.download("b", cid) == payload)
    b.check(
        f"{mode}_relay_not_provider_before",
        cid not in b.ipfs("a", "refs", "local").decode().splitlines(),
    )
    before = tx()
    start = time.monotonic()
    try:
        output = b.ipfs("c", "--timeout=35s", "cat", cid, timeout=45)
        elapsed = time.monotonic() - start
        result = {
            "success": output == payload,
            "seconds": elapsed,
            "mbps": round(len(output) * 8 / elapsed / 1e6, 3),
            "relay_wan_tx_bytes": tx() - before,
        }
    except Exception as exc:
        result = {
            "success": False,
            "error": str(exc),
            "relay_wan_tx_bytes": tx() - before,
        }
    observe(f"{mode}_bitswap_result", result)
    b.check(
        f"{mode}_relay_not_provider_after",
        cid not in b.ipfs("a", "refs", "local").decode().splitlines(),
    )
    b.check(
        f"{mode}_no_direct_bypass",
        circuit("b", ids["c"], limited) and circuit("c", ids["b"], limited),
    )
    if limited:
        # Intentional experiment: record the limitation rather than pretend
        # a working echo proves Bitswap. The unlimited case must pass.
        return result["success"]
    b.check(
        "unlimited_bitswap_real_media_transfer",
        result["success"] and result["relay_wan_tx_bytes"] >= len(payload),
        result,
    )
    return True


# Start isolated peers, derive real identities and compare the two modes.
def experiment():
    b.run("up", "-d", "--build", "router-a", "router-b", "router-c", timeout=360)
    for n in NODES:
        b.wait(
            "router " + n,
            lambda n=n: b.node("router-" + n, "test", "-f", "/tmp/ready") == b"",
        )
    b.run("up", "-d", "home-a", "home-b", "home-c", timeout=120)
    for n in NODES:
        b.wait(
            "home route " + n,
            lambda n=n: "via 10.77."
            in b.node("home-" + n, "ip", "route", "show", "11.77.0.0/24").decode(),
        )
    print("Building pinned Kubo with lab-only explicit relay API", flush=True)
    b.run("build", "ipfs-a", timeout=900)
    b.run(
        "up",
        "-d",
        "--no-build",
        "--pull",
        "never",
        "ipfs-a",
        "ipfs-b",
        "ipfs-c",
        timeout=180,
    )
    for n in NODES:
        ready(n)
    ids = {n: b.one(b.ipfs(n, "id"))["ID"] for n in NODES}
    for n in NODES:
        b.check("same_kubo_identity_" + n, api(n, "status")["id"] == ids[n])
        b.check("no_initial_connections_" + n, not api(n, "status")["connections"])
    # Runtime discovery-message fixture; no known peer IDs or public bootstrap.
    relay = "/ip4/11.77.0.10/tcp/4001/p2p/" + ids["a"]
    target = "/ip4/11.77.0.30/tcp/4001/p2p/" + ids["c"]
    try:
        api("b", "dial", address=target)
    except RuntimeError:
        b.check("unforwarded_peer_unreachable", not links("b", ids["c"]))
    else:
        b.check("unforwarded_peer_unreachable", False)
    b.check("limited_relay_mode", api("a", "status")["mode"] == "limited")
    limited_ok = run_mode(ids, relay, "limited")
    observe("limited_bitswap_supported", limited_ok)
    api("b", "disconnect", peer=ids["c"])
    b.node("ipfs-a", "sh", "-c", "printf yes > /data/ipfs/lab-unlimited")
    b.run("restart", "ipfs-a")
    ready("a")
    b.check("relay_identity_survives_restart", api("a", "status")["id"] == ids["a"])
    b.check("unlimited_relay_mode", api("a", "status")["mode"] == "unlimited")
    run_mode(ids, relay, "unlimited")


# Manage lab lifecycle and produce a JSON report.
def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--keep", action="store_true")
    parser.add_argument("--report", default="relay-lab-report.json")
    args = parser.parse_args()
    print("Disposable project:", b.PROJECT, flush=True)
    try:
        experiment()
        REPORT["result"] = "passed"
    except Exception as exc:
        REPORT["result"] = "failed"
        REPORT["error"] = str(exc)
        raise
    finally:
        Path(args.report).write_text(json.dumps(REPORT, indent=2))
        if args.keep:
            print("Cleanup:", " ".join(b.BASE), "down -v", flush=True)
        else:
            try:
                print(b.run("ps", "-a").decode(), flush=True)
                print(
                    b.run("logs", "--tail", "60").decode(errors="replace")[-24000:],
                    flush=True,
                )
            finally:
                b.run("down", "-v", "--remove-orphans", timeout=120)


if __name__ == "__main__":
    main()
