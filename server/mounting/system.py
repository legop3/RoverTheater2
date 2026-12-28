"""Where mounts go, what is mounted now, and the commands that mount and unmount."""

import os
import re
import subprocess
import threading


TARGET = os.environ.get("RT2_MOUNTS", "/libraries")
SOCKET = os.environ.get("RT2_MOUNTS_SOCKET", "/run/rt-mounts/mounts.sock")
HOST = os.environ.get("RT2_HOST_ROOT", "/host")
PRIVATE = "/run/rt-mounts-private"
# The theater's user owns every file it sees.
UID, GID = 1000, 1000
SYSTEM = set(
    "bin boot dev etc lib lib32 lib64 libx32 lost+found proc root sbin sys usr var run".split()
)
lock = threading.Lock()
wanted = {}  # id -> spec
applied = {}  # id -> {"spec", "process"}
state = {}  # id -> {"state", "error"}
retry_at = {}  # id -> time
wake = threading.Event()


def run(args, timeout=30, env=None):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout, env=env)
    if result.returncode:
        raise OSError(
            (result.stderr or result.stdout).strip()[-500:] or "exit %d" % result.returncode
        )


# A host folder's path components.
def components(value):
    return [x for x in str(value).split("/") if x not in ("", ".", "..")]


def ordinary(parts):
    if any(x.startswith(".") for x in parts):
        return False
    if parts and parts[0] in SYSTEM:
        # The usual desktop removable-drive locations are exceptions.
        return parts[:2] in (["run", "media"], ["var", "mnt"])
    return True


def mountinfo():
    rows = []
    with open("/proc/self/mountinfo", encoding="utf-8") as f:
        for line in f:
            left, right = line.rstrip("\n").split(" - ", 1)
            fields = left.split()
            point = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), fields[4])
            rows.append({"point": point, "device": fields[2], "type": right.split()[0]})
    return rows


def mounted_at(path):
    return [m for m in mountinfo() if m["point"] == path]


# Unmount without ever waiting on a dead server: a FUSE mount whose process is
# gone is aborted first, and umount runs lazily with a time limit.
def unmount(path):
    for m in reversed(mounted_at(path)):
        if m["type"].startswith("fuse"):
            minor = m["device"].split(":")[1]
            try:
                with open("/sys/fs/fuse/connections/%s/abort" % minor, "w") as f:
                    f.write("1")
            except OSError:
                pass
        try:
            run(["umount", "-l", path], timeout=15)
        except (OSError, subprocess.TimeoutExpired):
            pass
