"""An installation's recording of every installation's diagnostics: its days
downloaded and replayed line by line."""

import gzip
import json
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from datetime import UTC, datetime, timedelta
from pathlib import Path
from recording.summary import playback, summarize, transport, when


def fetch(host, path):
    with urllib.request.urlopen("http://" + host + path, timeout=120) as response:
        return response.read()


def recording(host, args):
    since = datetime.now(UTC) - timedelta(days=args.recording)
    files = [
        f
        for f in json.loads(fetch(host, "/api/recordings"))
        if f["name"][:10] >= since.strftime("%Y-%m-%d")
    ]
    if not files:
        print("No recording. Turn it on in Settings on this installation.")
        return
    lines = []
    for f in files:
        data = fetch(host, "/api/recordings/file?" + urllib.parse.urlencode({"name": f["name"]}))
        if args.save:
            Path(args.save).mkdir(parents=True, exist_ok=True)
            (Path(args.save) / f["name"]).write_bytes(data)
        text = gzip.decompress(data) if f["name"].endswith(".gz") else data
        lines += [json.loads(line) for line in text.splitlines() if line.strip()]
    start = since.timestamp() * 1000
    lines = [line for line in lines if line["t"] >= start]
    sites = replay(lines)
    if args.play:
        for site in sites.values():
            if args.play in site["plays"]:
                print(json.dumps(site["plays"][args.play], indent=2))
                return
        print("No play " + args.play)
        return
    print(
        f"Recording {when(lines[0]['t'])} to {when(lines[-1]['t'])}: "
        f"{len(files)} days, {len(lines)} lines, {len(sites)} installations\n"
    )
    names = {s["kubo_id"]: n for n, s in sites.items() if s["kubo_id"]}
    tcp_only = set()
    for name, site in sites.items():
        if summarize(name, site, names, start, lines[-1]["t"]):
            tcp_only.add(name)
    plays = [p for n, s in sites.items() if n not in tcp_only for p in s["plays"].values()]
    print(
        "== Every installation"
        + (f", leaving out {', '.join(sorted(tcp_only))}" if tcp_only else "")
        + " =="
    )
    playback(plays)


# Each installation's state through the recording: its documents merged line
# by line, with what the summary needs gathered along the way.
def replay(lines):
    sites = defaultdict(
        lambda: {
            "doc": {},
            "plays": {},
            "reads": {},
            "samples": [],
            "offline": [],
            "restarts": [],
            "versions": [],
            "transports": defaultdict(Counter),
            "kubo_id": None,
            "first": None,
            "last": None,
        }
    )
    for line in lines:
        site, t = sites[line["name"]], line["t"]
        site["first"] = site["first"] or t
        site["last"] = t
        if line.get("offline"):
            site["offline"].append([t, None])
            continue
        if line.get("online") and site["offline"] and site["offline"][-1][1] is None:
            site["offline"][-1][1] = t
        doc = site["doc"]
        if "uptime" in line and "uptime" in doc and line["uptime"] < doc["uptime"]:
            site["restarts"].append(t)
        for p in line.get("plays") or []:
            site["plays"][p["id"]] = {**p, "installation": line["name"]}
        for r in line.get("reads") or []:
            site["reads"][(r["started"], r["id"])] = r
        doc.update({k: v for k, v in line.items() if k not in ("plays", "reads", "t")})
        version = (doc.get("version") or {}).get("digest", "")[7:19]
        if version and (not site["versions"] or site["versions"][-1][1] != version):
            site["versions"].append((t, version))
        if "host" in line:
            site["samples"].append((t, line["host"]))
        if line.get("kubo"):
            site["kubo_id"] = line["kubo"].get("id")
            for p in line["kubo"].get("peers", []):
                site["transports"][p["peer"]][transport(p["address"])] += 1
    return sites
