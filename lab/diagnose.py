"""Print diagnostics: python3 lab/diagnose.py <host[:port]> [--json] [--all] [--network]

With --network, also every other online installation's, read through this one.
With --recording DAYS, a summary of the installation's recording of every
installation's diagnostics (Settings: record every installation's diagnostics);
--play ID prints one recorded play whole, --save DIR keeps the downloaded days."""

import argparse
import json
import urllib.parse
import urllib.request
from recording.days import recording
from recording.summary import when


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


if __name__ == "__main__":
    main()
