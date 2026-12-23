#!/usr/bin/env python3
"""Run storage acceptance on one Docker host without touching a real theater."""

import argparse
import json
from pathlib import Path
import subprocess
import sys
import uuid

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_IMAGE = "ghcr.io/legop3/rovertheater2:latest"
TESTS = [
    "network.test.mjs",
    "nas.test.mjs",
    "shared-library.test.mjs",
    "media-catalog.test.mjs",
    "storage-runtime.mjs",
]


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def storage(image, report_dir):
    name = "rt2-storage-test-" + uuid.uuid4().hex[:12]
    report = {"image": image, "container": name, "result": "failed"}
    created = False
    try:
        # No bind mounts, host network, privileges, published ports or
        # persistent volumes. Copy only the tests into this throwaway container.
        run(
            "docker",
            "create",
            "--name",
            name,
            "--network",
            "none",
            "--tmpfs",
            "/media:rw,mode=1777",
            "--env",
            "RT2_DISPOSABLE_STORAGE_TEST=1",
            "--entrypoint",
            "node",
            image,
            "--test",
            "--test-concurrency=1",
            *["/app/test/" + f for f in TESTS],
        )
        created = True
        run("docker", "cp", str(ROOT / "test"), name + ":/app/test")
        run("docker", "start", "-a", name, timeout=600)
        status = run(
            "docker",
            "inspect",
            "--format",
            "{{.State.ExitCode}}",
            name,
            capture_output=True,
            text=True,
        ).stdout.strip()
        report["exit_code"] = int(status)
        if status != "0":
            raise RuntimeError("Storage tests exited " + status)
        report["result"] = "passed"
    except BaseException as exc:
        report["error"] = str(exc) or type(exc).__name__
        raise
    finally:
        try:
            if created:
                log = subprocess.run(
                    ["docker", "logs", name],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    timeout=30,
                )
                (report_dir / "storage-runtime.log").write_bytes(log.stdout)
        finally:
            if created:
                cleanup = subprocess.run(["docker", "rm", "-f", "-v", name], timeout=60)
                if cleanup.returncode:
                    report["cleanup_error"] = "docker rm failed: " + name
                    report["result"] = "failed"
            (report_dir / "storage-runtime.json").write_text(json.dumps(report, indent=2))
            print("Storage runtime: " + report["result"].upper(), flush=True)
            if report.get("cleanup_error"):
                raise RuntimeError(report["cleanup_error"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", default=DEFAULT_IMAGE)
    parser.add_argument("--no-pull", action="store_true")
    parser.add_argument("--report-dir", type=Path, default=Path("storage-test-results"))
    args = parser.parse_args()
    reports = args.report_dir.resolve()
    reports.mkdir(parents=True, exist_ok=True)
    run("docker", "compose", "version")
    if not args.no_pull:
        run("docker", "pull", args.image)
    run("docker", "image", "inspect", args.image, "--format", "{{.Id}}")
    failed = []
    try:
        storage(args.image, reports)
    except Exception as exc:
        print("Storage runtime failed: " + str(exc), file=sys.stderr, flush=True)
        failed.append("storage-runtime")
    print("Reports: " + str(reports), flush=True)
    print("RESULT: " + ("FAILED (" + ", ".join(failed) + ")" if failed else "PASSED"), flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
