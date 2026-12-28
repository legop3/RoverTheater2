"""Theaters across households in chat: the directory, votes, sync groups,
replies and the outbox."""

import re
import time
from common import NODES, ROOMS, api, check, entries, playing, replies, say, theater, viewer, wait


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


def check_outbox():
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
