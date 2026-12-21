#!/usr/bin/env python3
"""Field test: two installations on one real MRR server, over real internet.

Covers the PLAN 1.8 checks the labs cannot prove: GPU decoding on real Intel
hardware, a home connection behind NAT or VPN, and a library and sync group
shared between two installations.

Run on two machines, laptop first:

  laptop:  python3 lab/field.py laptop
  desktop: python3 lab/field.py desktop

Each role starts the stock Compose stack from the published image under the
project name rt2field, sets up one theater and samples its own installation.
The desktop role drives the test through room chat; the laptop role follows
and stops when the desktop plays the "Field Finished" clip. Each writes
lab/field/results/<run>/<role>/. The laptop commits its results to a
field/<run> branch and pushes it.
"""

import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROJECT = "rt2field"
API = "http://127.0.0.1:8080"
ROOM = {"laptop": "https://rover.otter.land", "desktop": "http://192.168.0.86:8080"}
THEATER = {"laptop": "Wren", "desktop": "Kestrel"}
MEDIA = Path.home() / "rt2-field"
# Clips each role makes: file name, seconds, ffmpeg video arguments.
CLIPS = {
    "laptop": [
        ("Meadow GPU H264.mp4", 45, ["-vf", "scale=1920:1080", "-c:v", "libx264", "-preset", "veryfast", "-b:v", "8M"]),
        ("Meadow GPU HEVC.mp4", 45, ["-vf", "scale=1920:1080", "-c:v", "libx265", "-preset", "ultrafast", "-b:v", "6M", "-x265-params", "log-level=error", "-tag:v", "hvc1"]),
        ("Meadow Transfer.mp4", 120, ["-vf", "scale=1280:720", "-c:v", "libx264", "-preset", "veryfast", "-b:v", "3M"]),
    ],
    "desktop": [
        ("Harbor Transfer.mp4", 120, ["-vf", "scale=1280:720", "-c:v", "libx264", "-preset", "veryfast", "-b:v", "3M"]),
        ("Harbor Group.mp4", 240, ["-vf", "scale=1280:720", "-c:v", "libx264", "-preset", "veryfast", "-b:v", "2M"]),
        ("Field Finished.mp4", 20, ["-vf", "scale=640:360", "-c:v", "libx264", "-preset", "veryfast", "-b:v", "500k"]),
    ],
}
FINISHED = "Field Finished"
VIEWER = r"""
const { io } = require('/app/node_modules/socket.io-client');
const [url, nick] = process.argv.slice(1);
const out = (x) => process.stdout.write(JSON.stringify({ t: Date.now(), ...x }) + '\n');
const s = io(url, { transports: ['websocket', 'polling'], query: { role: 'spectator' } });
const ack = (e, d) => new Promise((ok, no) => s.timeout(8000).emit(e, d, (err, r = {}) => err || r.error ? no(err || Error(r.error)) : ok(r)));
s.on('connect', async () => {
  try {
    await ack('nickname:set', { nickname: nick });
    await ack('session:setRole', { role: 'spectator' });
    s.emit('session:resync');
    out({ event: 'connected' });
  } catch (e) { out({ event: 'handshake-error', error: e.message }); }
});
s.on('connect_error', (e) => out({ event: 'connect-error', error: e.message }));
s.on('chat:message', (m) => { if (!m.hidden) out({ event: 'chat', from: m.nickname, text: String(m.text) }); });
let buffer = '';
process.stdin.on('data', (d) => {
  buffer += d;
  for (let i; (i = buffer.indexOf('\n')) >= 0;) {
    const text = buffer.slice(0, i); buffer = buffer.slice(i + 1);
    if (text) s.timeout(8000).emit('chat:send', { text, bot: false, hidden: false },
      (e, r) => out({ event: 'sent', text, error: e?.message || r?.error || null }));
  }
});
process.stdin.on('end', () => process.exit(0));
"""


def log(*parts):
    print(time.strftime("%H:%M:%S"), *parts, flush=True)


def compose(*args, capture=False, check=True, **kwargs):
    command = ["docker", "compose", "-p", PROJECT, "-f", str(ROOT / "compose.yaml"), *args]
    if capture:
        kwargs["stdout"] = subprocess.PIPE
    result = subprocess.run(command, cwd=ROOT, check=check, text=True, **kwargs)
    return result.stdout if capture else result


def api(path, body=None, method=None):
    request = urllib.request.Request(API + path, method=method or ("PUT" if body is not None else "GET"),
                                     data=None if body is None else json.dumps(body).encode(),
                                     headers={"content-type": "application/json"})
    with urllib.request.urlopen(request, timeout=15) as response:
        return json.loads(response.read())


def wait(what, check, timeout, interval=2):
    log("Waiting:", what)
    end = time.time() + timeout
    while time.time() < end:
        try:
            value = check()
            if value:
                return value
        except (OSError, urllib.error.URLError, ValueError, KeyError):
            pass
        time.sleep(interval)
    raise SystemExit("Timed out: " + what)


def facts(role):
    """What this machine is, for the report."""
    def run(*command):
        try:
            return subprocess.run(command, capture_output=True, text=True, timeout=20).stdout.strip()
        except (OSError, subprocess.TimeoutExpired):
            return None
    image = run("docker", "image", "inspect", "--format", "{{index .RepoDigests 0}}",
                "ghcr.io/legop3/rovertheater2:latest")
    return {
        "role": role,
        "uid": os.getuid(),
        "kernel": run("uname", "-r"),
        "os": run("sh", "-c", ". /etc/os-release && echo $PRETTY_NAME"),
        "cpu": run("sh", "-c", "grep -m1 'model name' /proc/cpuinfo | cut -d: -f2"),
        "gpu": run("sh", "-c", "lspci -nn | grep -Ei 'vga|display|3d'"),
        "dri": run("sh", "-c", "ls -l /dev/dri; getfacl -p /dev/dri/renderD* 2>/dev/null"),
        "session": os.environ.get("XDG_SESSION_TYPE"),
        "desktop": os.environ.get("XDG_CURRENT_DESKTOP"),
        "clock": run("chronyc", "tracking"),
        "image": image,
        "revision": run("git", "-C", str(ROOT), "rev-parse", "HEAD"),
    }


def make_clips(role):
    """Write this role's test clips to ~/rt2-field with ffmpeg from the image.
    Each role uses its own pattern and tone, so no clip shares content with the other machine's.
    4:2:0 chroma, because GPU decoders do not take the 4:4:4 that libx264 picks for RGB patterns."""
    pattern, tone = {"laptop": ("testsrc2", 660), "desktop": ("testsrc", 440)}[role]
    MEDIA.mkdir(exist_ok=True)
    for name, seconds, video in CLIPS[role]:
        target = MEDIA / name
        if target.exists():
            continue
        log("Making", name)
        partial = target.with_suffix(".part")
        with partial.open("wb") as out:
            compose("run", "--rm", "-T", "--no-deps", "--entrypoint", "ffmpeg", "theater",
                    "-loglevel", "error", "-f", "lavfi", "-i", f"{pattern}=size=1920x1080:rate=30:duration={seconds}",
                    "-f", "lavfi", "-i", f"sine=frequency={tone}:duration={seconds}",
                    *video, "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k", "-movflags", "frag_keyframe+empty_moov",
                    "-f", "mp4", "pipe:1", stdout=out)
        partial.rename(target)


def configure(role):
    """One theater on this role's room, the network on, ~/rt2-field as a library."""
    config = api("/api/config")
    theater = dict(config["theaters"][0])
    theater.update(name=THEATER[role], enabled=True, autoplay=False,
                   fullscreen=True, volume=40)
    config["theaters"] = [theater]
    config["mrrUrl"] = ROOM[role]
    config["network"]["enabled"] = True
    config["network"]["name"] = "field-" + role
    mount = MEDIA
    while not os.path.ismount(mount):
        mount = mount.parent
    root = {"id": "field-media", "remote": {"protocol": "host", "folder": str(MEDIA), "mount": str(mount)},
            "mount": "Field " + role.title(), "writable": False, "enabled": True}
    config["roots"] = [r for r in config["roots"] if r.get("id") != root["id"]] + [root]
    api("/api/config", config)
    api("/api/rescan", {}, "POST")


class Sampler(threading.Thread):
    """Twice a second: theater position, decoding and network state."""

    def __init__(self, path):
        super().__init__(daemon=True)
        self.file = path.open("a")
        self.latest = None
        self.stop = threading.Event()

    def run(self):
        last_cpu = None
        while not self.stop.is_set():
            t = time.time()
            try:
                status = api("/api/status")
            except (OSError, urllib.error.URLError, ValueError) as error:
                self.file.write(json.dumps({"t": t, "error": str(error)}) + "\n")
                time.sleep(0.5)
                continue
            with open("/proc/stat") as f:
                cpu = [int(x) for x in f.readline().split()[1:]]
            busy = None
            if last_cpu:
                delta = [a - b for a, b in zip(cpu, last_cpu)]
                busy = round(100 * (1 - (delta[3] + delta[4]) / max(1, sum(delta))), 1)
            last_cpu = cpu
            network = status.get("network", {})
            sample = {
                "t": t,
                "cpu": busy,
                "theaters": [{k: x.get(k) for k in ("name", "state", "current", "position", "duration", "decoding",
                                                     "synchronization", "preparing", "error")} |
                             {"vo": (x.get("videoOutput") or {}).get("current-vo"),
                              "screen": (x.get("statusScreen") or {}).get("state"),
                              "speed": (x.get("statusScreen") or {}).get("speed"),
                              "mrr": (x.get("mrr") or {}).get("connected")}
                             for x in status.get("theaters", [])],
                "connectivity": network.get("connectivity"),
                "peers": network.get("peerCount"),
                "catalog": network.get("catalogCount"),
                "transfers": status.get("recentTransfers"),
                "directory": [{k: e.get(k) for k in ("name", "installation", "room", "state", "current")}
                              for e in (status.get("theaterDirectory") or {}).get("entries", [])],
                "groups": (status.get("theaterDirectory") or {}).get("groups"),
            }
            self.latest = sample
            self.file.write(json.dumps(sample) + "\n")
            self.file.flush()
            time.sleep(max(0, 0.5 - (time.time() - t)))


class Viewer:
    """A spectator in the room, run with the image's node and socket.io client."""

    def __init__(self, room, path):
        self.lines = []
        self.file = path.open("a")
        self.process = subprocess.Popen(
            ["docker", "compose", "-p", PROJECT, "-f", str(ROOT / "compose.yaml"), "exec", "-T", "theater",
             "node", "-e", VIEWER, room, "RT2 field"], cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            text=True, bufsize=1)
        threading.Thread(target=self.read, daemon=True).start()
        wait("viewer connected", lambda: any(x["event"] == "connected" for x in self.lines), 60)

    def read(self):
        for line in self.process.stdout:
            try:
                item = json.loads(line)
            except ValueError:
                continue
            self.lines.append(item)
            self.file.write(json.dumps(item) + "\n")
            self.file.flush()
            if item["event"] == "chat":
                log("  chat", item["from"] + ":", item["text"][:160])

    def say(self, text, seconds=0):
        log("Say:", text)
        start = time.time()
        self.process.stdin.write(text + "\n")
        self.process.stdin.flush()
        time.sleep(seconds)
        return start

    def replies(self, since):
        return [x for x in self.lines if x["event"] == "chat" and x["t"] / 1000 >= since]


def theater(sampler, name):
    for x in (sampler.latest or {}).get("theaters", []):
        if x["name"] == name:
            return x


def playing(sampler, name, title):
    def check():
        x = theater(sampler, name)
        return x and x["state"] == "playing" and title.lower() in str(x["current"]).lower()
    return check


def directory_entry(sampler, name):
    return next((e for e in (sampler.latest or {}).get("directory", []) if e["name"] == name), None)


def drive(viewer, sampler, steps):
    """Desktop role: the scripted session. Each step records its own timings."""
    remote = THEATER["laptop"]

    def step(name, action):
        log("Step:", name)
        entry = {"name": name, "start": time.time()}
        try:
            entry.update(action() or {})
            entry["result"] = "done"
        except SystemExit as error:
            entry.update(result="timeout", error=str(error))
        entry["seconds"] = round(time.time() - entry["start"], 1)
        steps.append(entry)
        log("  ", entry["result"], entry["seconds"], "s")

    def theaters():
        since = viewer.say("theaters", 15)
        return {"replies": [x["text"] for x in viewer.replies(since)]}

    def remote_play(title, seconds, timeout):
        def action():
            since = viewer.say(f"play {title} on {remote}")
            wait(f"{remote} plays {title}", lambda: (directory_entry(sampler, remote) or {}).get("state") == "playing"
                 and title.lower() in str(directory_entry(sampler, remote).get("current")).lower(), timeout, 1)
            started = time.time() - since
            time.sleep(seconds)
            return {"startSeconds": round(started, 1), "replies": [x["text"] for x in viewer.replies(since)]}
        return action

    def local_play(title, seconds, timeout):
        def action():
            since = viewer.say(f"play {title} on {THEATER['desktop']}")
            wait(f"Kestrel plays {title}", playing(sampler, THEATER["desktop"], title), timeout, 1)
            started = time.time() - since
            time.sleep(seconds)
            return {"startSeconds": round(started, 1), "replies": [x["text"] for x in viewer.replies(since)]}
        return action

    def group():
        since = viewer.say(f"play harbor group on {THEATER['desktop']} and {remote}")
        wait("group playing on both", lambda: playing(sampler, THEATER["desktop"], "harbor group")() and
             (directory_entry(sampler, remote) or {}).get("state") == "playing", 600, 1)
        marks = {"playing": time.time()}
        time.sleep(60)
        for command, pause in (("pause on kestrel", 15), ("resume on kestrel", 30), ("seek 2:00 on wren", 30),
                               ("pause on wren", 10), ("resume on wren", 30)):
            marks[command] = viewer.say(command, pause)
        return {"marks": marks, "replies": [x["text"] for x in viewer.replies(since)]}

    def finish():
        since = viewer.say(f"play field finished on {THEATER['desktop']} and {remote}", 30)
        viewer.say(f"skip on {THEATER['desktop']}", 2)
        return {"replies": [x["text"] for x in viewer.replies(since)]}

    def peers():
        # Media moves only once the installations connect, directly or through a relay.
        def connected():
            c = (sampler.latest or {}).get("connectivity") or {}
            return c.get("connected") and c
        c = wait("peer connection to the laptop", connected, 600)
        return {"direct": c.get("direct"), "relayed": c.get("relayed")}

    step("both theaters listed", lambda: wait(f"{remote} in the theater directory",
                                              lambda: directory_entry(sampler, remote), 1800) and time.sleep(20))
    step("installations connected", peers)
    step("theaters command", theaters)
    step("gpu h264 on laptop", remote_play("meadow gpu h264", 40, 300))
    step("gpu hevc on laptop", remote_play("meadow gpu hevc", 40, 300))
    step("desktop file on laptop", remote_play("harbor transfer", 60, 900))
    step("laptop file on desktop", local_play("meadow transfer", 60, 900))
    step("group across installations", group)
    step("finish", finish)


def push(role, directory, run):
    """Laptop role: commit the results to field/<run> and push, leaving the checkout as it was."""
    branch = "field/" + run
    def git(*args):
        subprocess.run(["git", "-C", str(ROOT), *args], check=True)
    index = ROOT / ".git" / "field-index"
    env = dict(os.environ, GIT_INDEX_FILE=str(index))
    def plumb(*args):
        return subprocess.run(["git", "-C", str(ROOT), *args], check=True, env=env,
                              capture_output=True, text=True).stdout.strip()
    # Build the commit on a private index so the working branch is untouched.
    # A repeated run name adds a commit to the branch it already pushed.
    fetched = subprocess.run(["git", "-C", str(ROOT), "fetch", "-q", "origin", branch], capture_output=True)
    parent = "FETCH_HEAD" if fetched.returncode == 0 else "HEAD"
    plumb("read-tree", parent)
    plumb("add", "-f", str(directory.relative_to(ROOT)))
    tree = plumb("write-tree")
    commit = plumb("commit-tree", tree, "-p", parent, "-m", f"Field results from the {role}, run {run}")
    index.unlink()
    git("push", "origin", f"{commit}:refs/heads/{branch}")
    log("Pushed", branch)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("role", choices=["laptop", "desktop"])
    parser.add_argument("--run", default=time.strftime("%Y-%m-%d"), help="Run name shared by both machines")
    parser.add_argument("--keep", action="store_true", help="Leave the stack running afterwards")
    parser.add_argument("--no-push", action="store_true", help="Laptop: keep the results local")
    args = parser.parse_args()
    if os.getuid() != 1000:
        raise SystemExit("Run as the desktop user with UID 1000; the player only reaches that session.")
    if not shutil.which("docker"):
        raise SystemExit("Docker is required.")

    directory = ROOT / "lab" / "field" / "results" / args.run / args.role
    directory.mkdir(parents=True, exist_ok=True)
    report = {"facts": None, "steps": [], "started": time.time()}
    log("Results:", directory)

    compose("pull")
    make_clips(args.role)
    compose("up", "-d")
    wait("operator API", lambda: api("/api/health")["ok"], 180)
    report["facts"] = facts(args.role)
    configure(args.role)
    sampler = Sampler(directory / "samples.jsonl")
    sampler.start()
    me = THEATER[args.role]
    wait(f"{me} connected to the room",
         lambda: any(x["name"] == me and x["mrr"] for x in
                     (sampler.latest or {}).get("theaters", [])), 300)

    def save():
        report["finished"] = time.time()
        report["final"] = sampler.latest
        (directory / "report.json").write_text(json.dumps(report, indent=2) + "\n")

    stopped = threading.Event()
    signal.signal(signal.SIGINT, lambda *_: stopped.set())
    try:
        if args.role == "desktop":
            viewer = Viewer(ROOM["desktop"], directory / "chat.jsonl")
            drive(viewer, sampler, report["steps"])
            viewer.process.stdin.close()
        else:
            log("Following the desktop's script. Ctrl-C stops early.")
            deadline = time.time() + 3 * 3600
            while not stopped.is_set() and time.time() < deadline:
                x = theater(sampler, me)
                if x and x["state"] == "playing" and FINISHED.lower() in str(x["current"]).lower():
                    log("Finished clip seen")
                    time.sleep(5)
                    break
                time.sleep(1)
    finally:
        sampler.stop.set()
        sampler.join(5)
        logs = compose("logs", "--no-color", "--timestamps", capture=True, check=False)
        (directory / "compose.log").write_text(logs or "")
        save()
        if not args.keep:
            compose("down", check=False)
    if args.role == "laptop" and not args.no_push:
        push(args.role, directory, args.run)
    log("Done:", directory)


if __name__ == "__main__":
    main()
