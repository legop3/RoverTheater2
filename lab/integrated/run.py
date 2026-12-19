#!/usr/bin/env python3
# Acceptance harness for the production image across three isolated simulated households. Exercises real Compose, MRR fixture, Kubo, original transfers, replicas, bandwidth and restart recovery.

"""End-to-end acceptance for the actual application in isolated NAT homes."""
from concurrent.futures import ThreadPoolExecutor
import argparse
import hashlib
import importlib.util
import json
import shlex
import subprocess
from pathlib import Path
import time
import uuid

LAB = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location(
    "baseline", LAB.parent / "ipfs" / "run.py"
)
b = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b)
b.PROJECT = "rt2-app-" + uuid.uuid4().hex[:10]
b.BASE = ["docker", "compose", "-p", b.PROJECT, "-f", str(LAB / "compose.yaml")]
b.REPORT = {"project": b.PROJECT, "checks": {}, "observations": {}}
NODES = ("a", "b", "c")
# Latest is published only after the integrated acceptance run passes.
DEFAULT_IMAGE = "ghcr.io/legop3/rovertheater2:latest"


# Poll a real condition until it succeeds or the test deadline expires.
def progress(label, fn, timeout=180):
    print("Waiting for " + label + "...", flush=True)
    result = b.wait(label, fn, timeout=timeout)
    print("Ready: " + label, flush=True)
    return result


# Send a request to an installation's private operator API through the lab network.
def api(n, resource, data=None):
    args = ["curl", "--fail-with-body", "-sS", "--max-time", "15"]
    if data is not None:
        args += [
            "-X",
            "PUT",
            "-H",
            "Content-Type: application/json",
            "--data-binary",
            "@-",
        ]
    args += ["http://127.0.0.1:8080/api/" + resource]
    return b.one(
        b.node(
            "home-" + n,
            *args,
            data=None if data is None else json.dumps(data).encode(),
            timeout=20,
        )
    )


# Fetch a combined live status snapshot.
def state(n):
    return api(n, "status")["network"]


# Require the application and its storage controller to be operational.
def ready(n):
    x = state(n)
    return (
        x
        if x["shaped"] and x["stores"] and all(s["online"] for s in x["stores"])
        else None
    )


# Fetch the unified library visible to this installation.
def catalog(n):
    return api(n, "library?filter=stored")["items"]


# Identify the expected replica in the acceptance scenario.
def target_copy():
    return next(
        (x for x in catalog("c") if x["local"] and x["name"] == "shared.mp4"), None
    )


# Bring up the isolated topology, initialize each installation through the real API, and run the acceptance checks.
def concurrent_downloads(payload, control, peer, source_id):
    # The router's LAN interface reaches the public listener without a WAN
    # port mapping. C simultaneously requests the same original over libp2p.
    public = "http://10.77.2.2:8081"
    listing = b.one(b.node("router-b", "curl", "-fsS", public + "/catalog?q=shared.mp4"))
    public_id = next(x["id"] for x in listing["items"] if x["name"] == "shared.mp4")
    paths = [("public", "router-b", public + "/download/" + public_id),
             ("peer", "home-c", f"http://127.0.0.1:{control}/source?peer={peer['peer']}&id={source_id}")]
    cap = state("b")["uploadKbps"]
    ideal = len(payload) * 8 * len(paths) / (1000 * cap)
    deadline = int(ideal * 3 + 20)
    def transfer(route):
        label, service, url = route
        started = time.monotonic()
        data = b.node(service, "curl", "-fsS", "--max-time", str(deadline), url, timeout=deadline+10)
        finished = time.monotonic()
        return {"kind": label, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
                "start": started, "finish": finished, "kbps": len(data)*8/1000/(finished-started)}

    def transmitted():
        return int(b.node("home-b", "cat", "/sys/class/net/eth0/statistics/tx_bytes"))
    before, start = transmitted(), time.monotonic()
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(transfer, paths))
    sent, elapsed = transmitted()-before, time.monotonic()-start
    rate = sent * 8 / 1000 / elapsed
    overlap = min(r["finish"] for r in results) - max(r["start"] for r in results)
    metrics = {"limit_kbps": cap, "wire_kbps": rate, "tx_bytes": sent, "seconds": elapsed,
               "overlap_seconds": overlap, "deadline": deadline, "transfers": results}
    b.REPORT["observations"]["concurrent_downloads"] = metrics
    b.check("original_retrieved_without_import", all(
        r["bytes"] == len(payload) and r["sha256"] == hashlib.sha256(payload).hexdigest() for r in results), metrics)
    # Allow for the initial 16 KiB token bucket and one scheduler interval.
    b.check("aggregate_public_and_peer_upload_cap",
            sent >= 2 * len(payload) and rate <= 1.08 * cap + 16384*8/1000/elapsed, metrics)
    b.check("both_readers_make_progress", overlap > ideal/4 and
            all(r["kbps"] >= cap * 0.12 for r in results), metrics)


def unavailable_replica(rows, cid):
    # Title search is fuzzy and can include unrelated, playable streams.
    # Require the actual retained catalog identity to be marked unavailable.
    exact = [row for row in rows if row.get("kind") == "file" and row["name"] == "shared.mp4"]
    return any(row.get("cid") == cid for row in exact) and not any(row["available"] for row in exact)


def check_origin_recovery(copy, payload):
    # Tighten only the cache budget. The ordinary maintenance loop must
    # evict the last idle copy even with its original unreachable.
    cfg = api("c", "config")
    second = next(loc for loc in cfg["storage"] if loc["id"] == "second")
    second["maxBytes"] = 1_000_000
    api("c", "config", cfg)

    def no_copy():
        snapshot = api("c", "status")
        usage = next(loc for loc in snapshot["storage"] if loc["id"] == "second")
        rows = api("c", "library?q=shared.mp4")["items"]
        b.REPORT["observations"]["eviction"] = {
            "usage": usage, "media": rows, "storage_error": snapshot.get("storageError"),
            "network_error": snapshot["network"].get("error"),
            "jobs": snapshot.get("storageJobs"), "peers":snapshot["network"]["peers"]}
        if not usage["online"] or usage["used"] > second["maxBytes"] or target_copy():
            return False
        if not unavailable_replica(rows, copy["cid"]):
            return False
        return {"used":usage["used"], "remaining_entries":rows}

    offline = progress("idle eviction while origin is offline", no_copy, timeout=300)
    b.check("unavailable_without_surviving_copy", True, offline)
    b.run("start", "theater-b", timeout=90)
    progress("original household online again", lambda: ready("b"), timeout=180)
    returned = progress("original available after outage", lambda: next((
        row for row in api("c","library?q=shared.mp4")["items"]
        if row["name"] == "shared.mp4" and row.get("cid") == copy["cid"] and row["available"]),None), timeout=300)
    b.check("intact_original_reappears_after_eviction",
            not target_copy() and b.node("theater-b","cat","/media/shared.mp4") == payload, returned)


def start():
    print("Starting isolated virtual home routers...", flush=True)
    b.run("up", "-d", "--build", "router-a", "router-b", "router-c", timeout=360)
    for n in NODES:
        progress(
            "router " + n,
            lambda n=n: b.node("router-" + n, "test", "-f", "/tmp/ready") == b"",
        )
    b.run("up", "-d", "home-a", "home-b", "home-c", timeout=120)
    for n in NODES:
        progress(
            "home route " + n,
            lambda n=n: "via 10.77."
            in b.node("home-" + n, "ip", "route", "show", "11.77.0.0/24").decode(),
        )
    b.run(
        "up",
        "-d",
        "--no-build",
        "--pull",
        "never",
        "fixture",
        *["theater-" + n for n in NODES],
        *["bandwidth-" + n for n in NODES],
        timeout=180,
    )
    for n in NODES:
        progress("operator API " + n, lambda n=n: api(n, "health"), timeout=90)
        progress("shaper " + n, lambda n=n: state(n)["shaped"], timeout=60)
    # Record filesystem identity before applying storage reserves, so a
    # replication failure can be distinguished from shared-disk admission.
    devices = b.node("theater-c", "stat", "-c", "%d %n", "/data", "/media/replicas").decode().strip()
    print("C storage filesystem devices:\n" + devices, flush=True)
    b.REPORT["observations"]["c_storage_devices"] = devices
    # A only relays, B contributes media, C has two differently sized stores.
    # Neither B nor C has a forwarded port. Initially reserve the disk on
    # each default repository; verify shared-filesystem protection on C
    # before selecting a destination by its independent location quota.
    for n in NODES:
        c = api(n, "config")
        c["scanSeconds"] = 10
        if n == "b":
            c["roots"][0]["publicCatalog"] = True
            c["contributions"]["publicDownloads"] = True
        c["theaters"][0]["mrrUrl"] = "http://11.77.0.100:8080"
        c["network"].update(
            {
                "enabled": True,
                "name": "Home " + n,
                "uploadKbps": 2000,
                "replicas": 2,
                "relay": n == "a",
                "shareOriginals": n == "b",
                "publicHost": "11.77.0.10" if n == "a" else "",
            }
        )
        c["storage"][0]["maxBytes"] = 1_000_000_000
        c["storage"][0]["minFreeBytes"] = 100_000_000_000_000
        if n == "c":
            c["roots"] = []  # Cache-only household. Its second store sits under /media.
            # Explicit mount and UID 1000 ownership, like a contributed NAS.
            b.node("theater-c", "sh", "-c", "test -w /media/replicas")
            c["storage"].append(
                {
                    "id": "second",
                    "slot": 1,
                    "path": "/media/replicas",
                    "enabled": True,
                    "maxBytes": 2_000_000_000,
                    "minFreeBytes": 0,
                }
            )
        api(n, "config", c)
    for n in NODES:
        progress("storage " + n, lambda n=n: ready(n), timeout=180)
    same_device = len({line.split()[0] for line in devices.splitlines()}) == 1
    if same_device:
        blocked = progress(
            "shared filesystem reserve enforced",
            lambda: (snapshot if len((snapshot := api("c", "status"))["storage"]) == 2
                     and all(s["online"] and s["available"] == 0 for s in snapshot["storage"])
                     and snapshot["storageSummary"]["available"] == 0
                     and len(snapshot["storageVolumes"]) == 1 else None),
            timeout=90,
        )
        b.check("shared_filesystem_reserve_enforced", True, blocked)

    # Docker named volumes can share a filesystem. Limit the first location
    # by its own media quota, not a physical-disk reserve that blocks both.
    cfg = api("c", "config")
    cfg["storage"][0]["minFreeBytes"] = 0
    cfg["storage"][0]["maxBytes"] = 1_000_000
    api("c", "config", cfg)

    def replica_destination_ready():
        snapshot = api("c", "status")
        stores = {s["id"]: s for s in snapshot["storage"]}
        first, second = stores.get("default"), stores.get("second")
        if (first and second and first["online"] and second["online"]
                and first["maxBytes"] == 1_000_000 and first["available"] <= 1_000_000
                and second["available"] >= 10_000_000
                and snapshot["storageSummary"]["available"] >= 10_000_000):
            return stores
        return None

    destinations = progress("independent location quotas", replica_destination_ready, timeout=180)
    b.check("replica_destination_eligible", True, destinations)
    # Reachability must be independently confirmed on both transports; B and C
    # have no inbound forwarding and must not be marked verified by relay use.
    verified = progress(
        "fresh inbound TCP and UDP probes",
        lambda: (
            state("a")["connectivity"]
            if state("a")["connectivity"].get("reachability") == "verified"
            else None
        ),
        timeout=240,
    )
    b.check(
        "forwarded_peer_reachability_verified", len(verified["verified"]) == 2, verified
    )
    b.check(
        "nonforwarded_peers_not_verified",
        all(
            state(n)["connectivity"].get("reachability") != "verified"
            for n in ("b", "c")
        ),
    )
    print("Generating playable media and a large disposable library...", flush=True)
    # A genuine video, large enough to require C's second repository.
    # Hard-linked aliases exercise thousands of logical source identities
    # without filling the test runner's disk with duplicate fixture bytes.
    b.node("theater-b", "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
           "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24",
           "-t", "8", "-c:v", "mpeg4", "-q:v", "2", "-threads", "2",
           "-an", "/media/shared.mp4", timeout=90)
    payload = b.node("theater-b", "cat", "/media/shared.mp4")
    b.check("playable_fixture_exceeds_first_location", len(payload) > 1_000_000,
            {"bytes": len(payload), "sha256": hashlib.sha256(payload).hexdigest()})
    b.node("theater-b", "node", "-e",
           "const fs=require('node:fs');fs.mkdirSync('/media/phase7-bulk');"
           "for(let i=0;i<2048;i++)fs.linkSync('/media/shared.mp4',"
           "'/media/phase7-bulk/title-'+String(i).padStart(4,'0')+'.mp4');")
    # Read actual paginated catalogs and search the tail title, rather than
    # assuming an index count proves that a peer can discover the library.
    bulk = progress("2,049 originals discovered without upfront import",
                    lambda: api("c", "status")["sharedLibrary"]["remoteOriginals"] >= 2049
                    and api("c", "library?filter=network&q=title-2047"), timeout=420)
    b.check("large_library_discovered_before_import",
            any(x["name"] == "phase7-bulk/title-2047.mp4" and x["available"]
                for x in bulk["items"]) and not catalog("b"), bulk)
    b.check("large_library_uses_pagination",
            api("c", "library?filter=network")["total"] >= 2049 and
            len(api("c", "library?filter=network&offset=2000")["items"]) > 0)
    # Remove only disposable aliases before permitting background imports.
    # The primary original remains intact throughout the test.
    b.node("theater-b", "node", "-e",
           "const fs=require('node:fs');for(let i=0;i<2048;i++)fs.unlinkSync("
           "'/media/phase7-bulk/title-'+String(i).padStart(4,'0')+'.mp4');"
           "fs.rmdirSync('/media/phase7-bulk');")
    progress("removed aliases no longer advertised",
             lambda: api("c", "status")["sharedLibrary"]["remoteOriginals"] == 1, timeout=180)
    # Original is advertised without enough local space to create a replica.
    # The unified source catalog is mandatory.
    b.check("source_catalog_present", "sharedLibrary" in api("b", "status"))
    original = progress(
        "original advertised without a local copy",
        lambda: next(
            (
                x
                for x in api("c", "library")["items"]
                if x["name"] == "shared.mp4"
                and x["state"] == "Available from original"
            ),
            None,
        ),
        timeout=420,
    )
    b.check("original_discovered_without_import", not catalog("b"), original)
    def connected_source():
        snapshot = state("c")
        for peer in snapshot["peers"]:
            if peer["name"] != "Home b" or not peer.get("route"):
                continue
            for store in snapshot["stores"]:
                if any(c["Peer"] == peer["peer"] for c in store["connections"]):
                    return peer, 17777 + store["slot"]
        return None

    peer, control = progress("source peer connected", connected_source, timeout=120)
    # Use the same libp2p source endpoint that the application cache calls.
    source_id = original["id"].split(":")[-1]
    concurrent_downloads(payload, control, peer, source_id)
    # Shared public streams appear in other installations' library.
    cfg = api("b", "config")
    cfg["roots"][0]["publicCatalog"] = False
    cfg["contributions"]["publicDownloads"] = False
    cfg["playback"]["streams"].append(
        {"name": "Unique network channel", "url": "https://example.com/live.m3u8"}
    )
    api("b", "config", cfg)
    stream = progress(
        "remote stream discovery",
        lambda: next(
            (
                x
                for x in api("c", "library?filter=streams")["items"]
                if x["name"] == "Unique network channel"
            ),
            None,
        ),
        timeout=180,
    )
    b.check(
        "stream_shared_with_approval",
        stream["state"] == "Operator approval needed",
        stream,
    )
    cfg = api("c", "config")
    cfg["playback"]["trustPeerStreams"] = True
    api("c", "config", cfg)
    b.check(
        "stream_available_after_approval",
        any(
            x["name"] == "Unique network channel" and x["available"]
            for x in api("c", "library")["items"]
        ),
    )
    cfg = api("b", "config")
    cfg["storage"][0]["minFreeBytes"] = 0
    api("b", "config", cfg)
    progress(
        "source imported",
        lambda: next((x for x in catalog("b") if x["local"]), None),
        timeout=180,
    )
    b.check("source_imported", True)
    copy = progress("remote replica on C", target_copy, timeout=420)
    b.check("catalog_and_remote_replication", copy["size"] == len(payload), copy)
    s = state("c")
    b.check("two_storage_repositories", len(s["stores"]) == 2)
    c2 = next(x for x in api("c", "status")["storage"] if x["id"] == "second")
    b.check("selected_capacity_on_second_mount", c2["used"] >= len(payload), c2)
    b.check("relay_not_storage_provider", not any(x["local"] for x in catalog("a")))
    b.check(
        "relayed_connection_observed",
        any(
            "/p2p-circuit" in c["Remote"] for x in s["stores"] for c in x["connections"]
        ),
    )
    b.check(
        "retrieved_bytes",
        b.node(
            "home-c",
            "curl",
            "-fsS",
            "--max-time",
            "30",
            "http://127.0.0.1:18082/ipfs/" + copy["cid"],
            timeout=40,
        )
        == payload,
    )
    # Decode actual video through the receiver's committed local gateway.
    # C has no attached originals, and playback does not read from B now.
    def decode_replica():
        b.node("theater-c", "mpv", "--no-config", "--vo=null", "--ao=null",
               "--no-audio", "--length=1", "--really-quiet",
               "http://127.0.0.1:18082/ipfs/" + copy["cid"], timeout=30)
        return True
    b.check("remote_media_decodes_on_libraryless_installation", decode_replica())
    b.check("source_original_unchanged", b.node("theater-b", "cat", "/media/shared.mp4") == payload)
    # The only relay disappears. Existing reservations must not be reused
    # when the same persistent peer ID comes back on a new connection.
    relay_store = state("a")["stores"][0]
    load = relay_store["relayLoad"]
    b.check("relay_forwarded_bytes", load["bytes"] > 0 and load["opened"] > 0, load)
    relay_id = relay_store["peer"]
    b.run("stop", "theater-a", timeout=90)
    progress("loss of relay sessions", lambda: all(
        not any(p["peer"] == relay_id and p["route"] for p in state(n)["peers"])
        for n in ("b","c")), timeout=120)
    b.check("local_replica_decodes_without_relay", decode_replica())
    b.run("start","theater-a",timeout=90)
    relay = progress("relay restarted",lambda:ready("a"),timeout=180)
    b.check("relay_identity_persisted",relay["stores"][0]["peer"] == relay_id)
    def restored_circuit():
        for repo in state("c")["stores"]:
            for conn in repo["connections"]:
                if conn["Peer"] == peer["peer"] and "/p2p-circuit" in conn["Remote"]:
                    return conn
        return None
    route = progress("fresh relay circuit to original household",restored_circuit,timeout=300)
    b.check("relay_restart_reestablished_circuit",True,route)
    # Origin outage and restart: persistent replica is still playable.
    b.run("stop", "theater-b", timeout=60)
    b.run("restart", "theater-c", timeout=60)
    progress("C restarted", lambda: ready("c"), timeout=180)
    progress("persistent replica", target_copy, timeout=90)
    b.check(
        "replica_survives_origin_loss_and_restart",
        b.node(
            "home-c",
            "curl",
            "-fsS",
            "--max-time",
            "30",
            "http://127.0.0.1:18082/ipfs/" + copy["cid"],
            timeout=40,
        )
        == payload,
    )
    b.check("replica_decodes_after_origin_loss_and_restart", decode_replica())
    b.check("no_persistent_playback_cache", all(
        loc.get("cache", 0) == 0 for loc in api("c", "status")["storage"] if loc["online"]))
    b.check("committed_copy_reuses_cid_after_restart", target_copy()["cid"] == copy["cid"])
    check_origin_recovery(copy, payload)
    for n in NODES:
        if n != "b":
            b.REPORT["observations"][n] = state(n)
    b.REPORT["result"] = "passed"


# Manage the disposable Compose project, capture diagnostics and write the final JSON report.
def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--image",
        default=DEFAULT_IMAGE,
        help="Application image (default: published tested build)",
    )
    parser.add_argument(
        "--no-pull",
        action="store_true",
        help="Use an already installed image, as CI does",
    )
    parser.add_argument("--report", default="integrated-lab-report.json")
    parser.add_argument(
        "--keep",
        action="store_true",
        help="Keep only this test's disposable containers and volumes",
    )
    args = parser.parse_args()
    report = Path(args.report).resolve()
    log = report.with_name(report.stem + "-docker.log")
    # Override only image names, not network topology or application
    # configuration. No environment file or global image retagging.
    # Put the override in the report directory so --keep remains usable.
    override = report.with_name(b.PROJECT + "-override.json")
    report.parent.mkdir(parents=True, exist_ok=True)
    override.write_text(
        json.dumps(
            {
                "services": {
                    name: {"image": args.image, **({
                        "entrypoint": ["node", "--input-type=module", "--eval",
                                       (LAB / "fixture.mjs").read_text().replace("$", "$$")]
                    } if name == "fixture" else {})}
                    for name in ["fixture"]
                    + [
                        service + "-" + n
                        for n in NODES
                        for service in ("theater", "bandwidth")
                    ]
                }
            }
        )
    )
    b.BASE += ["-f", str(override)]
    b.REPORT["image"] = args.image
    print("RoverTheater2 local network test", flush=True)
    print("Disposable Docker project: " + b.PROJECT, flush=True)
    print("Image: " + args.image, flush=True)
    print("No host ports, real media folders or public MRR connections.", flush=True)
    attempted = False
    try:
        subprocess.run(["docker", "compose", "version"], check=True)
        subprocess.run(["docker", "info", "--format", "{{.ServerVersion}}"], check=True)
        if not args.no_pull:
            print(
                "Downloading tested application image (no application build)...",
                flush=True,
            )
            subprocess.run(["docker", "pull", args.image], check=True)
        else:
            subprocess.run(
                ["docker", "image", "inspect", args.image, "--format", "{{.Id}}"],
                check=True,
            )
        attempted = True
        start()
    except BaseException as exc:
        b.REPORT["result"] = "failed"
        b.REPORT["error"] = str(exc) or type(exc).__name__
        raise
    finally:
        if attempted:
            try:
                log.write_text(
                    b.run("ps", "-a").decode(errors="replace")
                    + "\n"
                    + b.run("logs", "--tail", "300").decode(errors="replace")
                )
                if b.REPORT.get("result") != "passed":
                    print(log.read_text()[-16000:], flush=True)
            except Exception as exc:
                log.write_text("Could not collect Docker logs: " + str(exc))
            if args.keep:
                print(
                    "Remove this test later with:\n"
                    + shlex.join(b.BASE + ["down", "-v", "--remove-orphans"]),
                    flush=True,
                )
            else:
                print(
                    "Removing this test's containers, networks and volumes...",
                    flush=True,
                )
                try:
                    b.run("down", "-v", "--remove-orphans", timeout=120)
                except Exception as exc:
                    b.REPORT["cleanup_error"] = str(exc)
                    print(
                        "Cleanup failed. Run:\n"
                        + shlex.join(b.BASE + ["down", "-v", "--remove-orphans"]),
                        flush=True,
                    )
                else:
                    override.unlink(missing_ok=True)
        else:
            override.unlink(missing_ok=True)
        report.write_text(json.dumps(b.REPORT, indent=2))
        print("\nRESULT: " + b.REPORT.get("result", "failed").upper(), flush=True)
        for name, result in b.REPORT["checks"].items():
            print(("PASS" if result["pass"] else "FAIL") + "  " + name, flush=True)
        print("Report: " + str(report), flush=True)
        if log.exists():
            print("Docker log: " + str(log), flush=True)


if __name__ == "__main__":
    main()
