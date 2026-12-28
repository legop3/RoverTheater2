#!/usr/bin/env python3
"""Households lab: two real MRR servers and three installations.

Household A is MRR instance A with installations A1 and A2 on one LAN behind
router A, which forwards WAN port 4100 to A1's peer port. Household B is MRR
instance B with installation B1 behind router B, which forwards nothing.
Nobody can dial A2 or B1: they connect through A1, which relays for both. Both MRR servers run
the image the real instances run and list each other through a directory
served inside the lab. Every check follows the households table in PLAN.md 1.1.

--desktop shows the theaters' mpv windows on the logged-in desktop (UID 1000)
instead of virtual displays, and --hold keeps the lab running to watch it.
"""

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import uuid
from pathlib import Path

LAB = Path(__file__).resolve().parent
ROOT = LAB.parent.parent
MRR_IMAGE = "ghcr.io/legop3/multiroombarover:latest"
MRR = {"a": ("11.77.0.11", "Household A"), "b": ("11.77.0.12", "Household B")}
ROOMS = {k: "http://" + ip + ":8080" for k, (ip, _) in MRR.items()}
ADMIN = ("lab", "lab-password-" + uuid.uuid4().hex[:12])
# installation: (household, LAN address, theater name)
NODES = {
    "a1": ("a", "10.77.1.2", "Lounge"),
    "a2": ("a", "10.77.1.3", "Kitchen"),
    "b1": ("b", "10.77.2.2", "Den"),
}
ROUTERS = {
    "a": ("11.77.0.10", "10.77.1.0/24", "10.77.1.1", "10.77.1.2"),
    "b": ("11.77.0.20", "10.77.2.0/24", "10.77.2.1", "10.77.2.2"),
}
VIEWER, DIRECTORY = "11.77.0.101", "11.77.0.100"
REPORT = {"checks": {}, "events": []}
BASE = []


def compose(*args, data=None, timeout=180):
    proc = subprocess.run(BASE + list(args), input=data, capture_output=True, timeout=timeout)
    if proc.returncode:
        raise RuntimeError(
            " ".join(args[:3]) + ": " + (proc.stdout + proc.stderr).decode(errors="replace")[-3000:]
        )
    return proc.stdout


def node(service, *args, data=None, timeout=120):
    return compose("exec", "-T", service, *args, data=data, timeout=timeout)


def wait(label, fn, timeout=180, every=2):
    end, last = time.monotonic() + timeout, None
    while time.monotonic() < end:
        try:
            value = fn()
            if value:
                return value
        except (
            RuntimeError,
            ValueError,
            KeyError,
            IndexError,
            TypeError,
            subprocess.TimeoutExpired,
        ) as exc:
            last = str(exc)[-500:]
        time.sleep(every)
    raise RuntimeError(label + " timed out" + ("; last error: " + last if last else ""))


def check(label, condition, detail=None):
    REPORT["checks"][label] = {"pass": bool(condition), "detail": detail}
    print(("PASS " if condition else "FAIL ") + label, flush=True)
    if not condition:
        raise AssertionError(label + ": " + json.dumps(detail, default=str)[:2000])


def api(n, resource, data=None, method="PUT"):
    args = ["curl", "--fail-with-body", "-sS", "--max-time", "20"]
    if data is not None:
        args += ["-X", method, "-H", "Content-Type: application/json", "--data-binary", "@-"]
    raw = node(
        "theater-" + n,
        *args,
        "http://127.0.0.1:8080/api/" + resource,
        data=None if data is None else json.dumps(data).encode(),
    )
    return json.loads(raw)


def viewer(path, room="a", data=None):
    args = ["curl", "-fsS", "--max-time", "15"]
    if data is not None:
        args += ["--data-binary", "@-"]
    index = "0" if room == "a" else "1"
    return json.loads(
        node(
            "viewer",
            *args,
            "http://127.0.0.1:8099/" + path + ("&" if "?" in path else "?") + "room=" + index,
            data=None if data is None else json.dumps(data).encode(),
        )
    )


def say(room, text):
    REPORT["events"].append({"at": time.time(), "room": room, "say": text})
    start = len(viewer("messages", room))
    viewer("say", room, {"text": text})
    return start


def replies(room, since, pattern=None):
    rows = [
        m
        for m in viewer("messages?since=" + str(since), room)
        if m.get("bot") and not m.get("hidden")
    ]
    return [m for m in rows if pattern is None or re.search(pattern, m.get("text", ""))]


def theater(n):
    return api(n, "status")["theaters"][0]


def playing(n, title):
    t = theater(n)
    return (
        t
        if title in (t.get("current") or "")
        and str(t.get("state", "")).startswith("playing")
        and (t.get("position") or 0) > 0.5
        else None
    )


def topology(args, directory):
    services, volumes = {}, {}

    def volume(name):
        volumes[name] = {}
        return name

    def mount(name, target, ro=False):
        return {"type": "volume", "source": name, "target": target, "read_only": ro}

    listing = json.dumps([{"url": url} for url in ROOMS.values()])
    services["directory"] = {
        "image": args.image,
        "networks": {"wan": {"ipv4_address": DIRECTORY}},
        # The inter-instance directory; a POST is an internet host that counts what it receives.
        "entrypoint": [
            "node",
            "-e",
            "require('http').createServer((q,s)=>{let n=0;q.on('data',c=>n+=c.length);"
            "q.on('end',()=>s.writeHead(200,{'Content-Type':'application/json'})"
            ".end(q.method==='POST'?String(n):process.env.LISTING))}).listen(8080)",
        ],
        "command": [],
        "environment": {"LISTING": listing},
        "healthcheck": {"disable": True},
    }
    for k, (ip, _) in MRR.items():
        services["mrr-" + k] = {
            "image": MRR_IMAGE,
            "networks": {"wan": {"ipv4_address": ip}},
            "volumes": [mount(volume("mrr-data-" + k), "/data")],
        }
    rooms = [
        {"url": ROOMS[k], "nickname": "Viewer " + k.upper(), "user": ADMIN[0], "password": ADMIN[1]}
        for k in ("a", "b")
    ]
    script = (LAB / "viewer.mjs").read_text().replace("$", "$$")
    services["viewer"] = {
        "image": args.image,
        "networks": {"wan": {"ipv4_address": VIEWER}},
        "entrypoint": ["node", "--input-type=module", "-e", script],
        "command": [],
        "environment": {"LAB_ROOMS": json.dumps(rooms)},
        "healthcheck": {"disable": True},
    }
    for k, (wan, lan, gateway, forward) in ROUTERS.items():
        services["router-" + k] = {
            "build": str(LAB / "router"),
            "cap_add": ["NET_ADMIN"],
            "sysctls": {"net.ipv4.ip_forward": "1"},
            "command": ["sh", "/lab/router.sh", k, lan, forward, wan],
            "networks": {"wan": {"ipv4_address": wan}, "lan-" + k: {"ipv4_address": gateway}},
        }
    for n, (k, address, _) in NODES.items():
        gateway = ROUTERS[k][2]
        services["home-" + n] = {
            "build": str(LAB / "router"),
            "cap_add": ["NET_ADMIN"],
            "depends_on": ["router-" + k],
            "command": [
                "sh",
                "-ec",
                "ip route replace 11.77.0.0/24 via " + gateway + "; exec sleep infinity",
            ],
            "networks": {"lan-" + k: {"ipv4_address": address}},
        }
        discovery = volume("discovery-" + n)
        theater = {
            "image": args.image,
            "init": True,
            "network_mode": "service:home-" + n,
            "depends_on": ["home-" + n],
            "command": ["node", "server/main.mjs"],
            "volumes": [
                mount(volume("data-" + n), "/data"),
                mount(volume("media-" + n), "/media"),
                mount(discovery, "/run/rt-discovery", True),
            ],
        }
        if args.desktop:
            # The real desktop, exactly as the shipping stack mounts it.
            theater["volumes"].append(
                {
                    "type": "bind",
                    "source": "/run/user",
                    "target": "/run/rt-host-users",
                    "read_only": True,
                }
            )
            theater["security_opt"] = ["label=disable"]
            if Path("/dev/dri").exists():
                theater["devices"] = ["/dev/dri:/dev/dri"]
                theater["device_cgroup_rules"] = ["c 226:* rmw"]
        else:
            x11, session = volume("x11-" + n), volume("session-" + n)
            services["display-" + n] = {
                "build": str(LAB / "virtual-desktop"),
                "network_mode": "none",
                "init": True,
                "volumes": [mount(x11, "/tmp/.X11-unix"), mount(session, "/session")],
            }
            theater["depends_on"].append("display-" + n)
            theater["volumes"] += [
                mount(x11, "/tmp/.X11-unix", True),
                mount(session, "/run/rt-session", True),
            ]
        services["theater-" + n] = theater
        services["discovery-" + n] = {
            "image": args.image,
            "network_mode": "service:home-" + n,
            "depends_on": ["home-" + n],
            "cap_drop": ["ALL"],
            "read_only": True,
            "healthcheck": {"disable": True},
            "entrypoint": ["python3", "/app/server/lan-discovery.py"],
            "command": [],
            "volumes": [mount(discovery, "/run/rt-discovery")],
        }
        # The upload cap; the storage network waits for it.
        services["bandwidth-" + n] = {
            "image": args.image,
            "user": "0:0",
            "cap_drop": ["ALL"],
            "cap_add": ["NET_ADMIN", "DAC_OVERRIDE"],
            "network_mode": "service:home-" + n,
            "depends_on": ["theater-" + n],
            "entrypoint": ["/bin/sh", "/app/server/shaper.sh"],
            "command": [],
            "healthcheck": {"disable": True},
            "volumes": [mount("data-" + n, "/data")],
        }
    networks = {
        "wan": {
            "internal": True,
            "ipam": {"config": [{"subnet": "11.77.0.0/24", "gateway": "11.77.0.254"}]},
        }
    }
    for k, net in (("a", "10.77.1"), ("b", "10.77.2")):
        networks["lan-" + k] = {
            "internal": True,
            "ipam": {"config": [{"subnet": net + ".0/24", "gateway": net + ".254"}]},
        }
    path = directory / "compose.json"
    path.write_text(
        json.dumps(
            {
                "name": directory.name,
                "services": services,
                "networks": networks,
                "volumes": volumes,
            },
            indent=2,
        )
    )
    return path


SEED = """
const c = require('./src/configuration');
const db = c.getConfigurationDatabase();
const [publicUrl, name, directory, username, password] = process.argv.slice(1);
const active = db.getActiveConfigurationRecord();
const value = structuredClone(active.config);
value.publicUrl = publicUrl;
value.interInstance = { ...value.interInstance, enabled: true, directoryUrls: [directory],
  pollIntervalMs: 5000, profile: { ...value.interInstance.profile, name } };
db.updateConfiguration({ value, expectedRevision: active.revision, actor: 'lab', source: 'lab' });
require('bcrypt').hash(password, 10).then((passwordHash) =>
  db.createAdministrator({ username, passwordHash, discordId: '', role: 'lockdown' }, 'lab'));
"""


def start_mrr():
    compose("up", "-d", "--pull", "missing", "directory", "mrr-a", "mrr-b", timeout=600)
    for k in MRR:
        health = lambda k=k: node(
            "directory", "curl", "-fsS", "--max-time", "5", ROOMS[k] + "/health"
        )
        wait("MRR " + k + " health", health, timeout=120)
        node(
            "mrr-" + k,
            "node",
            "-e",
            SEED,
            ROOMS[k],
            MRR[k][1],
            "http://" + DIRECTORY + ":8080/",
            *ADMIN,
        )
    compose("restart", "mrr-a", "mrr-b", timeout=120)
    for k in MRR:
        info = lambda k=k: json.loads(
            node(
                "directory",
                "curl",
                "-fsS",
                "--max-time",
                "5",
                ROOMS[k] + "/api/inter-instance/info",
            )
        )["instance"]
        wait("MRR " + k + " profile", lambda k=k: info(k)["name"] == MRR[k][1], timeout=120)
    compose("up", "-d", "--no-build", "--pull", "never", "viewer", timeout=120)
    opened = wait(
        "both rooms open",
        lambda: (
            all(r["connected"] and r["mode"] == "open" for r in viewer("ready")) and viewer("ready")
        ),
        timeout=90,
    )
    check("real_mrr_rooms_open", True, opened)
    known = wait(
        "each instance lists the other",
        lambda: (
            [
                [
                    x["url"]
                    for x in (viewer("session", k) or {})
                    .get("interInstances", {})
                    .get("instances", [])
                ]
                for k in ("a", "b")
            ]
            if all(
                len((viewer("session", k) or {}).get("interInstances", {}).get("instances", []))
                == 1
                for k in ("a", "b")
            )
            else None
        ),
        timeout=120,
    )
    check("session_inter_instances_list_the_other", known == [[ROOMS["b"]], [ROOMS["a"]]], known)


CAP = 1000  # kbps, each installation's internet upload cap
CLIPS = {"Harbor.mp4": (90, 300), "Garden.mp4": (60, 450)}


# Each installation's library: a folder on its media volume.
LIBRARY = "/media/library"


def media(n, name, seconds, frequency, quality=5):
    # /media belongs to root in the image; the lab's library is a plain folder in it.
    compose(
        "exec",
        "-T",
        "-u",
        "0",
        "theater-" + n,
        "install",
        "-d",
        "-o",
        "node",
        "-g",
        "node",
        LIBRARY,
    )
    node(
        "theater-" + n,
        "ffmpeg",
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=320x180:rate=24",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=" + str(frequency) + ":sample_rate=48000",
        "-t",
        str(seconds),
        "-c:v",
        "mpeg4",
        "-q:v",
        str(quality),
        "-threads",
        "1",
        "-c:a",
        "aac",
        "-b:a",
        "64k",
        "-fflags",
        "+bitexact",
        "-flags:v",
        "+bitexact",
        "-flags:a",
        "+bitexact",
        "-map_metadata",
        "-1",
        LIBRARY + "/" + name,
        timeout=150,
    )
    return node("theater-" + n, "sha256sum", LIBRARY + "/" + name).decode().split()[0]


def start_installations(args):
    for k in ROUTERS:
        compose("up", "-d", "--build", "router-" + k, timeout=600)
        wait("router " + k, lambda k=k: node("router-" + k, "test", "-f", "/tmp/ready") == b"")
    compose("up", "-d", *["home-" + n for n in NODES], timeout=300)
    if not args.desktop:
        compose("up", "-d", "--build", *["display-" + n for n in NODES], timeout=600)
    compose(
        "up",
        "-d",
        "--no-build",
        "--pull",
        "never",
        *[s + "-" + n for n in NODES for s in ("theater", "discovery", "bandwidth")],
        timeout=300,
    )
    for n in NODES:
        wait("operator API " + n, lambda n=n: api(n, "health"), timeout=120)
    hashes = {}
    for n in NODES:
        for name, (seconds, frequency) in CLIPS.items():
            hashes.setdefault(name, set()).add(media(n, name, seconds, frequency))
    media("a1", "Only-A1.mp4", 20, 600)
    check(
        "same_clip_bytes_in_every_household",
        all(len(v) == 1 for v in hashes.values()),
        {k: sorted(v) for k, v in hashes.items()},
    )
    for n, (k, _, name) in NODES.items():
        c = api(n, "config")
        c["mrrUrl"] = ROOMS[k]
        c["roots"] = [{"id": "library", "path": LIBRARY, "mount": "", "enabled": True}]
        c["network"].update(
            enabled=True,
            name=n.upper(),
            uploadKbps=CAP,
            publicAddress=ROUTERS["a"][0] + ":4100" if n == "a1" else "",
        )
        c["cache"]["maxBytes"] = 500_000_000
        c["theaters"] = [
            {
                "id": "lab-" + n,
                "name": name,
                "autoplay": False,
                "autoplayAudio": False,
                "autoplayModes": ["open", "turns"],
                "requestModes": ["open", "turns"],
                "screenName": "",
                "screen": 0,
                "fullscreen": False,
                # On a real desktop the test tones stay silent.
                "audioDevice": "" if args.desktop else "pulse/lab",
                "volume": 0 if args.desktop else 100,
            }
        ]
        api(n, "config", c)
    for n in NODES:
        wait(
            "theater " + n + " in an open room",
            lambda n=n: (t := theater(n))["mrr"]["connected"] and t["mrr"]["mode"] == "open" and t,
            timeout=180,
        )
        wait(
            "library " + n,
            lambda n=n: all(api(n, "library?q=" + name.split(".")[0])["items"] for name in CLIPS),
            timeout=120,
        )


def entries(n):
    return api(n, "status")["theaterDirectory"]["entries"]


def check_upload_cap():
    # Only internet-bound traffic is capped. A1 sends 1 MB to a host on the lab's internet.
    wait("A1's upload cap installed", lambda: api("a1", "status")["network"]["shaped"], timeout=120)
    size = 1_000_000
    received, seconds = (
        node(
            "theater-a1",
            "curl",
            "-fsS",
            "--max-time",
            "60",
            "-H",
            "Expect:",
            "-w",
            " %{time_total}",
            "--data-binary",
            "@-",
            "http://" + DIRECTORY + ":8080/",
            data=bytes(size),
            timeout=90,
        )
        .decode()
        .split()
    )
    kbps = size * 8 / float(seconds) / 1000
    check(
        "upload_cap_limits_internet_traffic",
        int(received) == size and kbps <= CAP * 1.1,
        {"kbps": round(kbps), "cap": CAP, "seconds": float(seconds)},
    )


def check_play_while_downloading():
    # A file only A1 has plays on B1 before it has arrived, over A1's capped upload.
    # A sequential transfer reaches a byte at offset * 8 / cap seconds; a seek far
    # ahead must arrive sooner. The whole file then becomes a cache copy.
    media("a1", "Stream-A1.mp4", 120, 900, quality=12)
    size = int(node("theater-a1", "stat", "-c", "%s", LIBRARY + "/Stream-A1.mp4"))
    wait("B lists Stream-A1", lambda: api("b1", "library?q=Stream-A1")["items"], timeout=240)
    count = lambda: api("b1", "status")["network"]["localCount"]
    cached, start = count(), time.monotonic()
    say("b", "play Stream-A1 on Den")
    wait("Den plays Stream-A1", lambda: playing("b1", "Stream-A1"), timeout=120, every=0.5)
    first, whole = time.monotonic() - start, size * 8 / (CAP * 1000)
    during = count()
    # Where the time went: B1's record of the play and Kubo's reads of it.
    doc = api("b1", "diagnostics")
    play = next((p for p in doc["plays"] if p["title"] == "Stream-A1"), {})
    check(
        "first_frame_before_the_file_arrives",
        first < whole / 2 and during == cached,
        {
            "seconds": round(first, 1),
            "whole_transfer_seconds": round(whole, 1),
            "cached": [cached, during],
            "play": {k: play.get(k) for k in ("prepareMs", "firstFrameMs", "from")},
            "reads": [
                {k: r[k] for k in ("range", "rootMs", "served", "waitMs", "maxWaitMs")}
                for r in doc["reads"] or []
                if r["cid"] == play.get("cid")
            ],
        },
    )
    say("b", "seek 1:00 on Den")
    wait(
        "Den plays from 1:00",
        lambda: (playing("b1", "Stream-A1") or {}).get("position", 0) >= 60,
        timeout=120,
        every=0.5,
    )
    reached, sequential = time.monotonic() - start, whole / 2
    check(
        "seek_past_the_received_part",
        reached < sequential * 0.8,
        {"seconds": round(reached, 1), "sequential_seconds": round(sequential, 1)},
    )
    # Once it stops playing, B1 copies the rest of it to its cache.
    say("b", "skip on Den")
    wait("Stream-A1 becomes a cache copy", lambda: count() > cached, timeout=180)


def check_connections():
    # A1 and A2 connect on their LAN, B1 dials the address A1's operator gave,
    # and A2 and B1, which nobody can dial, connect through A1.
    status = {n: api(n, "status") for n in NODES}
    a1 = status["a1"]["network"]["repository"]["peer"]
    b1 = status["b1"]["network"]["repository"]["peer"]
    remotes = [
        x["Remote"] for x in status["a2"]["network"]["repository"]["connections"] if x["Peer"] == a1
    ]
    check(
        "lan_installations_connect_on_the_lan",
        any(r.startswith("/ip4/10.77.1.2/") for r in remotes),
        remotes,
    )
    peers = lambda n: {p["name"]: p for p in api(n, "status")["network"]["peers"] if p["online"]}
    check(
        "an_open_port_connects_another_household",
        peers("b1").get("A1", {}).get("connected"),
        peers("b1"),
    )
    found = wait(
        "A2 and B1 connect through A1",
        lambda: (
            peers("a2").get("B1", {}).get("connected")
            and peers("b1").get("A2", {}).get("connected")
            and [
                x["Remote"]
                for x in api("a2", "status")["network"]["repository"]["connections"]
                if x["Peer"] == b1
            ]
        ),
        timeout=240,
    )
    check("unreachable_installations_connect_through_one_that_is_reachable", True, found)
    # Kitchen plays a file only B1 has, over that connection.
    media("b1", "Only-B1.mp4", 20, 500)
    node(
        "theater-b1",
        "curl",
        "-fsS",
        "-H",
        "Content-Type: application/json",
        "--data",
        "{}",
        "http://127.0.0.1:8080/api/rescan",
    )
    wait(
        "A2 lists Only-B1",
        lambda: any(x["name"] == "Only-B1.mp4" for x in api("a2", "library?q=Only-B1")["items"]),
        timeout=300,
    )
    say("a", "play Only-B1 on Kitchen")
    wait("Kitchen plays Only-B1", lambda: playing("a2", "Only-B1"), timeout=120, every=0.5)
    check("a_file_crosses_between_unreachable_installations", True, theater("a2"))
    say("a", "skip on Kitchen")
    # A2 reads every installation's diagnostics, B1's through A1's relay.
    own = sorted(api(n, "diagnostics")["name"] for n in NODES)
    docs = wait(
        "A2 reads every installation's diagnostics",
        lambda: (
            (d := api("a2", "diagnostics/all"))
            and sorted(x.get("name") for x in d if "host" in x and "kubo" in x) == own
            and d
        ),
        timeout=180,
        every=10,
    )
    check(
        "every_installation_reads_every_installations_diagnostics",
        True,
        [{"name": x["name"], "peers": len(x["kubo"]["peers"])} for x in docs],
    )
    # A2 records every installation's diagnostics: the plays across households
    # are in it with their first frames, and B1's Kubo reads of Stream-A1.
    c = api("a2", "config")
    c["diagnostics"]["record"] = True
    api("a2", "config", c)

    def recorded():
        days = api("a2", "recordings")
        raw = node(
            "theater-a2",
            "curl",
            "-fsS",
            "http://127.0.0.1:8080/api/recordings/file?name=" + days[-1]["name"],
        )
        lines = [json.loads(x) for x in raw.decode().splitlines()]
        plays = {p["title"]: p for x in lines for p in x.get("plays", [])}
        reads = [r for x in lines if x["name"] == "B1" for r in x.get("reads", [])]
        kitchen, den = plays.get("Only-B1"), plays.get("Stream-A1")
        return (
            sorted({x["name"] for x in lines}) == own
            and kitchen
            and kitchen["ended"]
            and den
            and den["ended"]
            and any(r["served"] > 0 for r in reads)
            and {
                "names": sorted({x["name"] for x in lines}),
                "Only-B1": [kitchen["from"], kitchen["firstFrameMs"], kitchen["ended"]["reason"]],
                "Stream-A1": [den["from"], den["firstFrameMs"], den["ended"]["reason"]],
                "B1 reads": len(reads),
            }
        )

    found = wait(
        "A2's recording has every installation and both plays", recorded, timeout=240, every=15
    )
    check("one_installation_records_every_installations_plays", True, found)


def check_households():
    names = wait(
        "every installation sees all three theaters",
        lambda: (
            all(len(entries(n)) == 3 for n in NODES)
            and {n: sorted(e["name"] for e in entries(n)) for n in NODES}
        ),
        timeout=120,
    )
    check("directory_sees_both_households", True, names)

    def bots():
        users = viewer("session", "a")["users"]
        return sorted(
            u.get("nickname") or ""
            for u in users
            if not str(u.get("nickname", "")).startswith("Viewer")
        )

    seen = wait(
        "three theater connections in room A", lambda: len(bots()) == 3 and bots(), timeout=60
    )
    check("every_installation_is_named_Theater_in_chat", set(seen) == {"Theater"}, seen)

    status = api("b1", "status")["theaterDirectory"]
    rooms = {r["url"]: (r["household"], r["home"]) for r in status["rooms"]}
    check(
        "status_names_households_by_instance",
        rooms.get(ROOMS["a"]) == ("Household A", False)
        and rooms.get(ROOMS["b"]) == ("Household B", True),
        rooms,
    )

    since = say("a", "theaters")
    time.sleep(8)
    got = replies("a", since, "Lounge|Kitchen|Den")
    check(
        "theaters_lists_this_household_once",
        len(got) == 1
        and "Lounge" in got[0]["text"]
        and "Kitchen" in got[0]["text"]
        and "Den" not in got[0]["text"],
        [m["text"] for m in got],
    )
    since = say("a", "theaters all")
    time.sleep(8)
    got = replies("a", since, "Lounge|Kitchen|Den")
    check(
        "theaters_all_lists_every_household",
        len(got) == 1 and "Den" in got[0]["text"],
        [m["text"] for m in got],
    )

    say("a", "play Harbor on Kitchen")
    wait("Kitchen plays Harbor", lambda: playing("a2", "Harbor"), timeout=120)
    check("a_theater_is_targeted_by_name", playing("a2", "Harbor") and not playing("a1", "Harbor"))

    say("a", "all play Garden")
    group = wait(
        "household group plays",
        lambda: next(
            (
                g
                for g in api("a1", "status")["theaterDirectory"]["groups"]
                if sorted(m["name"] for m in g["members"]) == ["Kitchen", "Lounge"]
                and g["state"] == "playing"
                and playing("a1", "Garden")
                and playing("a2", "Garden")
            ),
            None,
        ),
        timeout=180,
    )
    check("all_is_this_households_theaters", not playing("b1", "Garden"), group)

    # Another household's theater: its own room votes.
    since_b = len(viewer("messages", "b"))
    since = say("a", "play Harbor on Den at " + ROOMS["b"].split("//")[1])
    prompt = wait(
        "vote prompt in household B",
        lambda: next(
            (
                re.search(r"yes ([a-f0-9]{8})", m["text"]).group(1)
                for m in replies("b", since_b, r"Accept\? yes")
            ),
            None,
        ),
        timeout=60,
    )
    say("b", "yes " + prompt)
    wait("Den plays Harbor after the vote", lambda: playing("b1", "Harbor"), timeout=120)
    check(
        "another_households_theater_plays_after_its_vote",
        True,
        [m["text"] for m in replies("a", since)],
    )

    # A sync group across households, after household B's vote.
    since_b = len(viewer("messages", "b"))
    say("a", "play Garden on Lounge and Den at " + ROOMS["b"].split("//")[1])
    prompt = wait(
        "group vote prompt in household B",
        lambda: next(
            (
                re.search(r"yes ([a-f0-9]{8})", m["text"]).group(1)
                for m in replies("b", since_b, r"Accept\? yes")
            ),
            None,
        ),
        timeout=60,
    )
    say("b", "yes " + prompt)
    group = wait(
        "group across households plays",
        lambda: next(
            (
                g
                for g in api("a1", "status")["theaterDirectory"]["groups"]
                if sorted(m["name"] for m in g["members"]) == ["Den", "Lounge"]
                and g["state"] == "playing"
                and playing("a1", "Garden")
                and playing("b1", "Garden")
            ),
            None,
        ),
        timeout=240,
    )
    a, b = theater("a1"), theater("b1")
    check(
        "sync_group_spans_households_after_a_vote",
        "Garden" in (b.get("current") or "")
        and abs((a.get("position") or 0) - (b.get("position") or 0)) < 2,
        {"group": group, "positions": [a.get("position"), b.get("position")]},
    )

    since = say("a", "update")
    time.sleep(45)
    got = [m["text"] for m in replies("a", since, "^(Lounge|Kitchen|Den): ")]
    check(
        "update_answers_only_from_this_household",
        got and not any(t.startswith("Den") for t in got),
        got,
    )

    # Everything is shared with the storage network on, nothing with it off.
    # The library lists only what can be reached now.
    rows = wait(
        "B can play A1's own file", lambda: api("b1", "library?q=Only-A1")["items"], timeout=240
    )
    check("network_on_shares_everything", True, rows)
    away = api("b1", "library/elsewhere?path=")["items"]
    check(
        "file_manager_shows_where_a_file_is",
        any(x["name"] == "Only-A1.mp4" and x["where"].startswith("A1 · ") for x in away),
        away,
    )
    # B1's public page lists A1's file and downloads it through the network.
    public = json.loads(
        node(
            "theater-b1",
            "curl",
            "-fsS",
            "--max-time",
            "20",
            "http://127.0.0.1:8081/catalog?q=Only-A1",
        )
    )
    item = next(x for x in public["items"] if x["name"] == "Only-A1.mp4")
    fetched = (
        node(
            "theater-b1",
            "sh",
            "-c",
            "curl -fsS --max-time 120 http://127.0.0.1:8081/download/"
            + item["id"]
            + " | sha256sum",
            timeout=150,
        )
        .decode()
        .split()[0]
    )
    only_a1 = node("theater-a1", "sha256sum", LIBRARY + "/Only-A1.mp4").decode().split()[0]
    check(
        "public_page_downloads_another_installations_file", fetched == only_a1, [fetched, only_a1]
    )
    # Copy it into B1's library: it arrives whole, checked, under its own name.
    c = api("b1", "config")
    entry = next(x["item"] for x in away if x["name"] == "Only-A1.mp4")
    api(
        "b1",
        "library/operations",
        {
            "action": "copy",
            "root": c["roots"][0]["id"],
            "entry": entry,
            "destination": "Only-A1.mp4",
        },
        method="POST",
    )
    copied = wait(
        "B1 copies A1's file",
        lambda: node("theater-b1", "sha256sum", LIBRARY + "/Only-A1.mp4").decode().split()[0],
        timeout=240,
    )
    check("copy_to_this_installation_is_the_same_file", copied == only_a1, [copied, only_a1])
    wait(
        "B1 lists the copy as its own",
        lambda: (
            not any(
                x["name"] == "Only-A1.mp4" for x in api("b1", "library/elsewhere?path=")["items"]
            )
        ),
        timeout=120,
    )
    check_play_while_downloading()
    check_connections()
    # With A1's network off, a file added there never reaches B; on again, it does.
    c = api("a1", "config")
    c["network"]["enabled"] = False
    api("a1", "config", c)
    media("a1", "Late-A1.mp4", 15, 700)
    node(
        "theater-a1",
        "curl",
        "-fsS",
        "-H",
        "Content-Type: application/json",
        "--data",
        "{}",
        "http://127.0.0.1:8080/api/rescan",
    )
    wait("A1 lists its new file", lambda: api("a1", "library?q=Late-A1")["items"], timeout=120)
    time.sleep(90)
    rows = api("b1", "library?q=Late-A1")["items"]
    check("network_off_shares_nothing", not rows, rows)
    c["network"]["enabled"] = True
    api("a1", "config", c)
    rows = wait(
        "B sees A1's new file", lambda: api("b1", "library?q=Late-A1")["items"], timeout=300
    )
    check("network_on_again_shares_the_new_file", True, rows)

    c = api("a2", "config")
    c["network"]["name"] = "A1"
    api("a2", "config", c)
    error = wait(
        "duplicate name reported",
        lambda: (
            re.search("also named A1", api("a1", "status")["theaterDirectory"].get("error") or "")
            and api("a1", "status")["theaterDirectory"]["error"]
        ),
        timeout=90,
    )
    check("installation_names_are_unique_in_the_household", True, error)
    c["network"]["name"] = "A2"
    api("a2", "config", c)

    # Every send stayed within MRR's limit through the outbox.
    rooms = {
        n: [
            (r["url"], r["queued"], r["dropped"])
            for r in api(n, "status")["theaterDirectory"]["rooms"]
        ]
        for n in NODES
    }
    check(
        "no_message_dropped_at_the_send_limit",
        all(d == 0 for x in rooms.values() for _, _, d in x),
        rooms,
    )

    hidden = [m for m in viewer("messages", "a") if m.get("hidden") and m.get("bot")]
    senders = {m.get("socketId") for m in hidden}
    check(
        "hidden_messages_from_every_installation",
        len(senders) >= 3,
        {"messages": len(hidden), "senders": len(senders)},
    )


def main():
    global BASE
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "--image", help="theater image to test; built from this checkout when omitted"
    )
    parser.add_argument("--desktop", action="store_true", help="show mpv windows on this desktop")
    parser.add_argument(
        "--hold", type=int, default=0, help="seconds to keep the lab running after the checks"
    )
    parser.add_argument("--keep", action="store_true", help="leave the lab running")
    parser.add_argument("--results", default=str(ROOT / "operational-test-results"))
    args = parser.parse_args()
    project = "rt2-households-" + uuid.uuid4().hex[:8]
    directory = Path(args.results) / project
    directory.mkdir(parents=True)
    if not args.image:
        args.image = project + ":local"
        subprocess.run(["docker", "build", "-q", "-t", args.image, str(ROOT)], check=True)
    BASE = ["docker", "compose", "-p", project, "-f", str(topology(args, directory))]
    REPORT.update(project=project, image=args.image, desktop=args.desktop)
    passed = False
    try:
        start_mrr()
        start_installations(args)
        check_upload_cap()
        check_households()
        passed = True
        if args.hold:
            print("Holding for", args.hold, "seconds", flush=True)
            time.sleep(args.hold)
    except Exception as exc:
        REPORT["error"] = str(exc)[-4000:]
        # Each installation's latest problems, while the lab is still up.
        for n in NODES:
            try:
                REPORT.setdefault("problems", {})[n] = api(n, "diagnostics")["problems"][-15:]
            except Exception as e:
                REPORT.setdefault("problems", {})[n] = str(e)
        print("ERROR", REPORT["error"], file=sys.stderr, flush=True)
    finally:
        for service in ("mrr-a", "mrr-b", "theater-a1", "theater-a2", "theater-b1", "viewer"):
            try:
                (directory / (service + ".log")).write_bytes(
                    compose("logs", "--no-color", service, timeout=60)
                )
            except Exception:
                pass
        for k in ("a", "b"):
            try:
                (directory / ("chat-" + k + ".json")).write_text(
                    json.dumps(viewer("messages", k), indent=1)
                )
            except Exception:
                pass
        REPORT["passed"] = passed
        (directory / "report.json").write_text(json.dumps(REPORT, indent=2, default=str))
        if not args.keep:
            compose("down", "-v", "--remove-orphans", timeout=300)
            if args.image.endswith(":local") and args.image.startswith(project):
                subprocess.run(["docker", "image", "rm", "-f", args.image], capture_output=True)
        print("passed" if passed else "failed", directory / "report.json", flush=True)
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
