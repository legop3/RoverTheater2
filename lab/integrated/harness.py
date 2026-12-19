# Shared harness for the integrated labs: one disposable Compose project, bounded commands and recorded checks.
import json
from pathlib import Path
import subprocess
import time
import uuid

PROJECT = "rt2-app-" + uuid.uuid4().hex[:10]
BASE = ["docker", "compose", "-p", PROJECT, "-f", str(Path(__file__).resolve().parent / "compose.yaml")]
REPORT = {"project": PROJECT, "checks": {}, "observations": {}}


# Run a Compose command with bounded time and captured output.
def run(*args, data=None, timeout=120):
    proc = subprocess.run(BASE + list(args), input=data, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, timeout=timeout)
    if proc.returncode:
        raise RuntimeError(f"{' '.join(args)}: {(proc.stdout + proc.stderr).decode(errors='replace')[-3000:]}")
    return proc.stdout


# Execute a command inside a named lab service.
def node(service, *args, data=None, timeout=120):
    return run("exec", "-T", service, *args, data=data, timeout=timeout)


# Decode exactly one JSON value from command output.
def one(raw):
    return json.loads(raw)


# Poll a runtime observation until it is truthy or the deadline passes.
def wait(label, fn, timeout=180):
    end = time.monotonic() + timeout
    last = None
    while time.monotonic() < end:
        try:
            value = fn()
            if value:
                return value
        except (RuntimeError, ValueError, subprocess.TimeoutExpired) as exc:
            last = str(exc)
        time.sleep(2)
    raise RuntimeError(f"{label} timed out; last error: {last}")


# Record an explicit acceptance assertion and its supporting detail.
def check(label, condition, detail=None):
    REPORT["checks"][label] = {"pass": bool(condition), "detail": detail}
    print(json.dumps({label: REPORT["checks"][label]}), flush=True)
    if not condition:
        raise AssertionError(label)
