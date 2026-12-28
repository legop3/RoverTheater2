"""The checkout, the registry, and running a lab with its log."""

import hashlib
import os
from pathlib import Path
import subprocess
import time


ROOT = Path(__file__).resolve().parents[2]
REGISTRY = "ghcr.io/legop3/rovertheater2"


def output(*command):
    return subprocess.check_output(command, cwd=ROOT)


def run_lab(command, log):
    # subprocess.run kills the child on Ctrl-C, interrupting its Compose
    # teardown. Forward one interrupt and wait for the lab's finally block.
    with subprocess.Popen(
        command, cwd=ROOT, stdout=log, stderr=log, start_new_session=True
    ) as child:
        try:
            started = time.monotonic()
            while True:
                try:
                    code = child.wait(timeout=30)
                    break
                except subprocess.TimeoutExpired:
                    with open(log.name, "rb") as snapshot:
                        snapshot.seek(max(0, os.fstat(snapshot.fileno()).st_size - 32768))
                        tail = snapshot.read().decode(errors="replace").splitlines()
                    message = next(
                        (line for line in reversed(tail) if line.strip()), "Waiting for output"
                    )
                    print(
                        f"  {Path(log.name).stem} · {int(time.monotonic() - started)} s · {message[:150]}",
                        flush=True,
                    )
        except KeyboardInterrupt:
            if child.poll() is None:
                child.terminate()
            print("Waiting for disposable lab cleanup...", flush=True)
            child.wait()
            raise
        if code:
            raise subprocess.CalledProcessError(code, command)


def source_identity():
    # HEAD, the diff from it and untracked files: a change during the run shows.
    digest = hashlib.sha256(output("git", "diff", "HEAD", "--binary"))
    for name in output("git", "ls-files", "-o", "--exclude-standard", "-z").split(b"\0"):
        if name and (ROOT / name.decode()).is_file():
            digest.update(name + (ROOT / name.decode()).read_bytes())
    return {
        "revision": output("git", "rev-parse", "HEAD").decode().strip(),
        "worktree_sha256": digest.hexdigest(),
    }
