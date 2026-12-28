#!/usr/bin/env python3
"""Households lab: two real MRR servers and three installations.

Household A is MRR instance A with installations A1 and A2 on one LAN behind
router A, which forwards WAN port 4100 to A1's peer port. Household B is MRR
instance B with installation B1 behind router B, which forwards nothing.
Nobody can dial A2 or B1: they connect through A1, which relays for both. Both MRR servers run
the image the real instances run and list each other through a directory
served inside the lab. Every check follows the households table in PLAN.md 1.1.

--desktop shows the theaters' mpv windows on the logged-in desktop (UID 1000)
instead of virtual displays, and --hold keeps the lab running to watch it.
"""

import argparse
import json
import subprocess
import sys
import time
import uuid
from pathlib import Path
from chat import check_households, check_outbox
from common import BASE, NODES, REPORT, ROOT, api, compose, viewer
from installations import start_installations
from mrr import start_mrr
from sharing import check_sharing
from topology import topology
from transfers import check_upload_cap


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "--image", help="theater image to test; built from this checkout when omitted"
    )
    parser.add_argument("--desktop", action="store_true", help="show mpv windows on this desktop")
    parser.add_argument(
        "--hold", type=int, default=0, help="seconds to keep the lab running after the checks"
    )
    parser.add_argument("--keep", action="store_true", help="leave the lab running")
    parser.add_argument("--results", default=str(ROOT / "operational-test-results"))
    args = parser.parse_args()
    project = "rt2-households-" + uuid.uuid4().hex[:8]
    directory = Path(args.results) / project
    directory.mkdir(parents=True)
    if not args.image:
        args.image = project + ":local"
        subprocess.run(["docker", "build", "-q", "-t", args.image, str(ROOT)], check=True)
    BASE[:] = ["docker", "compose", "-p", project, "-f", str(topology(args, directory))]
    REPORT.update(project=project, image=args.image, desktop=args.desktop)
    passed = False
    try:
        start_mrr()
        start_installations(args)
        check_upload_cap()
        check_households()
        check_sharing()
        check_outbox()
        passed = True
        if args.hold:
            print("Holding for", args.hold, "seconds", flush=True)
            time.sleep(args.hold)
    except Exception as exc:
        REPORT["error"] = str(exc)[-4000:]
        # Each installation's latest problems, while the lab is still up.
        for n in NODES:
            try:
                REPORT.setdefault("problems", {})[n] = api(n, "diagnostics")["problems"][-15:]
            except Exception as e:
                REPORT.setdefault("problems", {})[n] = str(e)
        print("ERROR", REPORT["error"], file=sys.stderr, flush=True)
    finally:
        for service in ("mrr-a", "mrr-b", "theater-a1", "theater-a2", "theater-b1", "viewer"):
            try:
                (directory / (service + ".log")).write_bytes(
                    compose("logs", "--no-color", service, timeout=60)
                )
            except Exception:
                pass
        for k in ("a", "b"):
            try:
                (directory / ("chat-" + k + ".json")).write_text(
                    json.dumps(viewer("messages", k), indent=1)
                )
            except Exception:
                pass
        REPORT["passed"] = passed
        (directory / "report.json").write_text(json.dumps(REPORT, indent=2, default=str))
        if not args.keep:
            compose("down", "-v", "--remove-orphans", timeout=300)
            if args.image.endswith(":local") and args.image.startswith(project):
                subprocess.run(["docker", "image", "rm", "-f", args.image], capture_output=True)
        print("passed" if passed else "failed", directory / "report.json", flush=True)
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
