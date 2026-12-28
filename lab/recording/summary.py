"""What a replayed recording says: per installation, its online time, host,
connections and plays."""

import ipaddress
import re
import statistics
from collections import Counter, defaultdict
from datetime import datetime


def when(ms):
    return datetime.fromtimestamp(ms / 1000).strftime("%m-%d %H:%M:%S") if ms else "-"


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
