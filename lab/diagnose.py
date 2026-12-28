"""Print diagnostics: python3 lab/diagnose.py <host[:port]> [--json] [--all] [--network]

With --network, also every other online installation's, read through this one.
With --recording DAYS, a summary of the installation's recording of every
installation's diagnostics (Settings: record every installation's diagnostics);
--play ID prints one recorded play whole, --save DIR keeps the downloaded days."""

import argparse
import gzip
import ipaddress
import json
import re
import statistics
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from datetime import UTC, datetime, timedelta
from pathlib import Path


def when(ms):
    return datetime.fromtimestamp(ms / 1000).strftime("%m-%d %H:%M:%S") if ms else "-"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host")
    parser.add_argument("--json", action="store_true", help="print the raw diagnostics")
    parser.add_argument(
        "--all",
        action="store_true",
        help="every problem and chat line, not the latest 30",
    )
    parser.add_argument(
        "--network",
        action="store_true",
        help="every online installation, read through this one",
    )
    parser.add_argument("--recording", type=float, metavar="DAYS", help="summarize the recording")
    parser.add_argument("--play", help="with --recording: print one play whole, by its id")
    parser.add_argument("--save", metavar="DIR", help="with --recording: keep the days here")
    args = parser.parse_args()
    host = args.host if ":" in args.host else args.host + ":8080"
    if args.recording:
        return recording(host, args)
    path = "/api/diagnostics/all" if args.network else "/api/diagnostics"
    with urllib.request.urlopen("http://" + host + path, timeout=60) as response:
        docs = json.load(response)
    if args.json:
        print(json.dumps(docs, indent=2))
        return
    for d in docs if args.network else [docs]:
        if "error" in d:
            print(f"{d.get('name')}: could not be read: {d['error']}\n")
        else:
            show(d, None if args.all else 30)


def show(d, limit):
    s = d["status"]
    version = (d.get("version") or {}).get("digest", "unknown").replace("sha256:", "")[:12]
    print(
        f"{d.get('name')}  version {version}  up {d['uptime'] // 3600}h{d['uptime'] % 3600 // 60:02d}m  "
        f"{s.get('library', {}).get('available', 0)} files  updates: {s.get('updates', {}).get('state', '-')}"
    )
    for t in s.get("theaters", []):
        print(
            f"  theater {t.get('name')}: {t.get('state')}  {t.get('current') or ''}  "
            f"mrr {'connected' if t.get('mrr', {}).get('connected') else 'DISCONNECTED'}"
        )
    for r in s.get("library", {}).get("roots", []):
        print(
            f"  library {r.get('path')}: {'online' if r.get('online') else 'OFFLINE'}  {r.get('count', '')} files  {r.get('error') or ''}"
        )
    h = d.get("host") or {}
    mem, swap = h.get("memory") or {}, h.get("swap") or {}
    gb = lambda b: f"{(b or 0) / 1e9:.1f}"
    print(
        f"  host load {h.get('load')}  memory {gb(mem.get('available'))}/{gb(mem.get('total'))} GB free"
        f"  swap {gb((swap.get('total') or 0) - (swap.get('free') or 0))}/{gb(swap.get('total'))} GB used"
    )
    for p in (d.get("kubo") or {}).get("peers", []):
        print(
            f"  peer {p['peer'][-6:]} {p['address']}  {p['latency']}  sent {gb(p.get('sent'))} GB"
        )
    print(f"\nProblems ({len(d['problems'])}), newest first:")
    for p in d["problems"][:limit]:
        print(f"  {when(p['last'])}  {p['count']:>4}x  {p['area']}\n      {p['message'][:600]}")
    print(f"\nChat ({len(d['chat'])}), newest first:")
    for c in d["chat"][:limit]:
        line = c.get("text") if "text" in c else "  -> " + c.get("reply", "").replace("\n", " / ")
        print(f"  {when(c['at'])}  {c.get('from') or ''}  {line[:300]}")
    print()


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
        for p in line.get("plays", []):
            site["plays"][p["id"]] = {**p, "installation": line["name"]}
        for r in line.get("reads", []):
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


# A connection's kind, and for a direct one whether it crosses the internet.
def transport(address):
    if "p2p-circuit" in address:
        return "relay"
    kind = "QUIC" if "quic" in address else "TCP"
    host = address.split("/")[2] if address.count("/") > 2 else ""
    try:
        return kind + (" on the LAN" if ipaddress.ip_address(host).is_private else "")
    except ValueError:
        return kind


def minutes(ms):
    if ms < 60000:
        return f"{ms / 1000:.0f}s"
    m = int(ms / 60000)
    return f"{m // 60}h{m % 60:02d}m" if m >= 60 else f"{m}m"


def summarize(name, site, names, start, end):
    print(f"== {name} ==")
    span = max(1, site["last"] - max(start, site["first"]))
    down = sum((b or end) - a for a, b in site["offline"])
    print(
        f"  online {100 * (1 - down / span):.1f}% of the recording, offline {len(site['offline'])} times "
        f"({minutes(down)}), restarts {len(site['restarts'])}, versions "
        + ", ".join(f"{v} from {when(t)}" for t, v in site["versions"])
    )
    host = [(t, h) for t, h in site["samples"] if h]
    if host:
        gb = lambda b: f"{(b or 0) / 1e9:.1f} GB"
        load = max(host, key=lambda x: (x[1].get("load") or [0])[0])
        free = min(host, key=lambda x: (x[1].get("memory") or {}).get("available") or 9e18)
        swap = max(host, key=lambda x: (x[1]["swap"]["total"] or 0) - (x[1]["swap"]["free"] or 0))
        pressure = lambda h: float(
            re.search(r"avg10=([\d.]+)", (h.get("pressure") or {}).get("memory") or "avg10=0")[1]
        )
        worst = max(host, key=lambda x: pressure(x[1]))
        print(
            f"  host: load max {load[1]['load'][0]} at {when(load[0])}, memory least free "
            f"{gb(free[1]['memory']['available'])} at {when(free[0])}, swap most used "
            f"{gb(swap[1]['swap']['total'] - swap[1]['swap']['free'])} at {when(swap[0])}, "
            f"memory pressure max {pressure(worst[1])}% at {when(worst[0])}"
        )
        busy = defaultdict(list)
        for _, h in host:
            for p in h.get("processes") or []:
                if p.get("cpu") is not None:
                    busy[p["name"]].append(p["cpu"])
        if busy:
            print(
                "  CPU (percent of a core, median / max): "
                + ", ".join(
                    f"{n} {statistics.median(v):.0f}/{max(v)}" for n, v in sorted(busy.items())
                )
            )
    links, internet = [], Counter()
    for peer, seen in site["transports"].items():
        kinds = ", ".join(f"{k} {100 * n // sum(seen.values())}%" for k, n in seen.most_common())
        links.append(f"{names.get(peer, peer[-6:])} {kinds}")
        internet.update(k for k in seen if k in ("QUIC", "TCP"))
    if links:
        print("  connections: " + "; ".join(links))
    # Direct connections over the internet, never by QUIC: UDP does not get through.
    tcp_only = "TCP" in internet and "QUIC" not in internet
    if tcp_only:
        print("  no QUIC over the internet: a VPN or blocked UDP; left out of the totals")
    playback(list(site["plays"].values()))
    reads = list(site["reads"].values())
    if reads:
        waits = [r["maxWaitMs"] for r in reads]
        print(
            f"  Kubo reads: {len(reads)}, {sum(r['slow'] for r in reads)} waited over a second, "
            f"longest wait {max(waits) / 1000:.1f} s, first block median "
            f"{statistics.median(r['rootMs'] for r in reads) / 1000:.1f} s, failed "
            f"{sum(1 for r in reads if r.get('error'))}"
        )
    recent = [p for p in site["doc"].get("problems", []) if p["last"] >= start]
    if recent:
        print(f"  problems in the recording ({len(recent)}), most repeated first:")
        for p in sorted(recent, key=lambda p: -p["count"])[:12]:
            print(f"    {p['count']:>4}x  {p['area']}: {p['message'][:200]}")
    print()
    return tcp_only


def source(p):
    f = p.get("from") or p.get("kind") or "unknown"
    return "Streaming from another installation" if f.startswith("Streaming from") else f


def playback(plays):
    if not plays:
        print("  no plays recorded\n")
        return
    ends = Counter((p.get("ended") or {}).get("reason", "playing") for p in plays)
    print(f"  plays: {len(plays)} (" + ", ".join(f"{k} {n}" for k, n in ends.most_common()) + ")")
    for src, group in sorted(group_by(plays, source).items(), key=lambda x: -len(x[1])):
        ff = sorted(p["firstFrameMs"] for p in group if p.get("firstFrameMs") is not None)
        hours = sum(play_ms(p) for p in group) / 3600e3
        stalls = sum(p.get("stallCount", 0) for p in group)
        stalled = sum(p.get("stallMs", 0) for p in group)
        line = f"    {src}: {len(group)} plays, {hours:.1f} h played"
        if ff:
            line += f", first frame median {ff[len(ff) // 2] / 1000:.1f} s, 90th {ff[int(len(ff) * 0.9)] / 1000:.1f} s"
        line += f", {stalls} stalls ({minutes(stalled)})"
        if hours:
            line += f", {stalls / hours:.1f} per hour"
        print(line)
    failed = Counter(
        (p["ended"].get("error") or "")[:160]
        for p in plays
        if (p.get("ended") or {}).get("reason") in ("failed", "not prepared", "open timed out")
    )
    if failed:
        print("  failures:")
        for text, n in failed.most_common(8):
            print(f"    {n:>4}x  {text}")
    worst = sorted((p for p in plays if p.get("stallMs")), key=lambda p: -p["stallMs"])[:6]
    if worst:
        print("  most stalled plays (--play ID for the whole record):")
    for p in worst:
        rate = f"{p['bitrate'] / 1e6:.1f} Mbps" if p.get("bitrate") else "bitrate unknown"
        print(
            f"    {p['id']}  {when(p['opened'])}  {p.get('installation', '')}/{p['theater']}  {p['title'][:60]}\n"
            f"      {p.get('from')}, {rate}, {p['stallCount']} stalls, {minutes(p['stallMs'])} stalled "
            f"of {minutes(play_ms(p))}"
        )
        for s in p.get("stalls", [])[:3]:
            print("      " + stall_line(s))
    print()


def play_ms(p):
    end = (p.get("ended") or {}).get("at")
    return max(0, (end or p["opened"]) - p["opened"])


def stall_line(s):
    text = f"stall at {s['at'] / 1000:.0f} s for {(s.get('ms') or 0) / 1000:.1f} s"
    n = s.get("snapshot")
    if not n:
        return text
    waiting = n.get("waiting") or []
    if waiting:
        w = max(waiting, key=lambda w: w["waitingMs"])
        text += f"; Kubo read waiting {w['waitingMs'] / 1000:.1f} s at byte {w['offset']}"
    links = ", ".join(
        f"{x['name']} in {x['in'] * 8 / 1e6:.2f} out {x['out'] * 8 / 1e6:.2f}"
        for x in n.get("links") or []
    )
    if links:
        text += f"; Mbps {links}"
    if n.get("transfers"):
        text += f"; {len(n['transfers'])} transfers"
    text += f"; wantlist {n.get('wantlist')}, load {(n.get('load') or [None])[0]}"
    return text


def group_by(items, key):
    out = defaultdict(list)
    for x in items:
        out[key(x)].append(x)
    return out


if __name__ == "__main__":
    main()
