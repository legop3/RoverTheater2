"""Print an installation's diagnostics: python3 lab/diagnose.py <host[:port]> [--json] [--all]"""

import argparse
import json
import urllib.request
from datetime import datetime


def when(ms):
    return datetime.fromtimestamp(ms / 1000).strftime("%m-%d %H:%M:%S") if ms else "-"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host")
    parser.add_argument("--json", action="store_true", help="print the raw diagnostics")
    parser.add_argument(
        "--all", action="store_true", help="every problem and chat line, not the latest 30"
    )
    args = parser.parse_args()
    host = args.host if ":" in args.host else args.host + ":8080"
    with urllib.request.urlopen("http://" + host + "/api/diagnostics", timeout=20) as response:
        d = json.load(response)
    if args.json:
        print(json.dumps(d, indent=2))
        return
    limit = None if args.all else 30
    s = d["status"]
    version = (d.get("version") or {}).get("digest", "unknown").replace("sha256:", "")[:12]
    print(
        f"{host}  version {version}  up {d['uptime'] // 3600}h{d['uptime'] % 3600 // 60:02d}m  "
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
    print(f"\nProblems ({len(d['problems'])}), newest first:")
    for p in d["problems"][:limit]:
        print(f"  {when(p['last'])}  {p['count']:>4}x  {p['area']}\n      {p['message'][:600]}")
    print(f"\nChat ({len(d['chat'])}), newest first:")
    for c in d["chat"][:limit]:
        line = c.get("text") if "text" in c else "  -> " + c.get("reply", "").replace("\n", " / ")
        print(f"  {when(c['at'])}  {c.get('from') or ''}  {line[:300]}")


if __name__ == "__main__":
    main()
