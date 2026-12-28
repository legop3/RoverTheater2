"""Folders and drives on this computer, for the folder picker."""

import os
import subprocess
from mounting.system import GID, HOST, UID, components, mountinfo, ordinary


def browse(value):
    parts = components(value)
    if not ordinary(parts):
        raise PermissionError("Select a non-system folder")
    folder = os.path.join(HOST, *parts)
    entries = []
    for e in os.scandir(folder):
        target = parts + [e.name]
        if e.is_dir(follow_symlinks=False) and ordinary(target):
            entries.append({"name": e.name, "path": "/" + "/".join(target)})
    s = os.statvfs(folder)
    prefix = HOST.rstrip("/")
    drives = set()
    for m in mountinfo():
        relative = m["point"][len(prefix) :] if m["point"].startswith(prefix + "/") else None
        if relative and ordinary(components(relative)):
            drives.add(relative)
    # The drive holding the folder: the longest mount point above it.
    here = "/" + "/".join(parts)
    drive = max(
        (d for d in drives | {"/"} if d == "/" or here == d or here.startswith(d + "/")),
        key=len,
    )
    # Whether the theater's user may write here.
    writable = (
        bool(parts)
        and subprocess.run(
            ["setpriv", "--reuid", str(UID), "--regid", str(GID), "--clear-groups"]
            + ["test", "-w", folder],
            timeout=10,
        ).returncode
        == 0
    )
    return {
        "path": here,
        "mount": drive,
        "entries": sorted(entries, key=lambda x: x["name"].lower()),
        "drives": sorted(drives),
        "free": s.f_bavail * s.f_frsize,
        "capacity": s.f_blocks * s.f_frsize,
        "writable": writable,
        "selectable": bool(parts),
    }


# Kernel mounts outlive this process, on the host too: remove every mount under
