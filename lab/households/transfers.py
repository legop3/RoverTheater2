"""Upload caps, playing while a file arrives, connections between installations
and the recording of every installation's plays."""

import json
import time
from common import DIRECTORY, NODES, api, check, node, playing, say, theater, wait
from installations import CAP, LIBRARY, media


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
    # What B1 was copying, from whom, when the stream started.
    before = [
        {k: j.get(k) for k in ("name", "bytes", "total")}
        for j in api("b1", "status")["storageJobs"]
    ]
    say("b", "play Stream-A1 on Den")
    wait("Den plays Stream-A1", lambda: playing("b1", "Stream-A1"), timeout=120, every=0.5)
    first, whole = time.monotonic() - start, size * 8 / (CAP * 1000)
    during = count()
    # Where the time went: B1's record of the play and Kubo's reads of it.
    doc = api("b1", "diagnostics")
    play = next((p for p in doc["plays"] if p["title"] == "Stream-A1"), {})
    reads = sorted(
        (r for r in doc["reads"] or [] if r["cid"] == play.get("cid")), key=lambda r: r["started"]
    )
    base = reads[0]["started"] if reads else 0
    stopped = [
        {k: t.get(k) for k in ("name", "outcome", "stopped", "bytes")}
        for t in api("b1", "status")["recentTransfers"][:4]
    ]
    check(
        "first_frame_before_the_file_arrives",
        first < whole / 2 and during == cached,
        {
            "seconds": round(first, 1),
            "whole_transfer_seconds": round(whole, 1),
            "cached": [cached, during],
            "copying_before": before,
            "transfers_after": stopped,
            "play": {k: play.get(k) for k in ("prepareMs", "firstFrameMs", "from")},
            # Each read's start and end, in ms after the first one.
            "reads": [
                {
                    **{k: r[k] for k in ("range", "rootMs", "served", "waitMs", "maxWaitMs")},
                    "from": r["started"] - base,
                    "to": (r["ended"] or base) - base,
                }
                for r in reads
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
