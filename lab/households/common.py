"""The lab's addresses and the helpers every check uses: Compose, the
installations' APIs, the rooms' chat and the report."""

import json
import re
import subprocess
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


def entries(n):
    return api(n, "status")["theaterDirectory"]["entries"]
