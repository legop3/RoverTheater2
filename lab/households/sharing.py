"""Sharing over the storage network: the public page, copies, and the network
switched off and on."""

import json
import re
import time
from common import api, check, node, playing, say, wait
from installations import LIBRARY, media
from transfers import check_connections, check_play_while_downloading


def check_sharing():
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
    check_copies_beside_a_stream()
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


def check_copies_beside_a_stream():
    # While a stream from A1 has a minute buffered, B1 copies another file in
    # the background over the same capped uplink, and the stream does not stall.
    media("a1", "Long-A1.mp4", 300, 700, quality=24)
    wait("B lists Long-A1", lambda: api("b1", "library?q=Long-A1")["items"], timeout=240)
    say("b", "play Long-A1 on Den")
    wait("Den plays Long-A1", lambda: playing("b1", "Long-A1"), timeout=120, every=0.5)
    wait(
        "Den has a minute buffered",
        lambda: not api("b1", "status")["copiesWait"],
        timeout=180,
        every=2,
    )
    media("a1", "Beside-A1.mp4", 40, 800)

    def copying():
        if not playing("b1", "Long-A1"):
            raise RuntimeError("Long-A1 stopped before a copy ran beside it")
        jobs = api("b1", "status")["storageJobs"]
        return [j for j in jobs if j["kind"] == "keep" and j["bytes"] > 0]

    jobs = wait("B1 copies beside the stream", copying, timeout=240, every=2)
    time.sleep(30)
    status = api("b1", "status")
    play = next(p for p in api("b1", "diagnostics")["plays"] if p["title"] == "Long-A1")
    check(
        "copies_run_while_a_stream_has_buffered",
        # The stream started short of buffer and reported it: copies paused.
        play["stallCount"] == 0 and playing("b1", "Long-A1") and status["bufferPauses"] >= 1,
        {
            "copies": [j["name"] for j in jobs],
            "stalls": play["stallCount"],
            "bufferPauses": status["bufferPauses"],
            "copiesWait": status["copiesWait"],
        },
    )
    say("b", "skip on Den")
