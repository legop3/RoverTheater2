"""Mounting one library by its protocol, and stopping its mount."""

import os
import subprocess
import time
from mounting.system import (
    GID,
    HOST,
    PRIVATE,
    TARGET,
    UID,
    applied,
    components,
    mounted_at,
    ordinary,
    run,
    unmount,
)


def stop(mount_id):
    entry = applied.pop(mount_id, None)
    process = entry and entry.get("process")
    if process and process.poll() is None:
        process.terminate()
        try:
            process.wait(10)
        except subprocess.TimeoutExpired:
            process.kill()
    path = os.path.join(TARGET, mount_id)
    unmount(path)
    try:
        os.rmdir(path)
    except OSError:
        pass


def mount(mount_id, spec):
    path = os.path.join(TARGET, mount_id)
    os.makedirs(path, exist_ok=True)
    kind, process = spec.get("type"), None
    if mounted_at(path):
        raise OSError("Something is already mounted there")
    if kind == "bind":
        parts = components(spec.get("source"))
        if not parts or not ordinary(parts):
            raise PermissionError("Select a non-system folder on this computer")
        run(["mount", "--bind", os.path.join(HOST, *parts), path])
        run(["mount", "-o", "remount,bind,nosuid,nodev", path])
    elif kind == "nfs":
        run(
            [
                "mount",
                "-t",
                "nfs",
                "-o",
                ",".join(
                    spec.get("options", [])
                    + ["nolock", "soft", "timeo=150", "retrans=3", "nosuid", "nodev"]
                ),
                spec["source"],
                path,
            ],
            timeout=60,
        )
    elif kind == "cifs":
        env = {"PATH": os.environ["PATH"], "PASSWD": str(spec.get("password", ""))}
        # Everything belongs to the theater's user. actimeo=0: always ask the
        # server, which is case-insensitive, so a cached name never stands in
        # for a renamed file, and changes from elsewhere show at once.
        run(
            [
                "mount",
                "-t",
                "cifs",
                "-o",
                ",".join(
                    spec.get("options", [])
                    + [
                        "uid=%d" % UID,
                        "gid=%d" % GID,
                        "forceuid",
                        "forcegid",
                        "file_mode=0600",
                        "dir_mode=0700",
                        "actimeo=0",
                        "soft",
                        "nosuid",
                        "nodev",
                    ]
                ),
                spec["source"],
                path,
            ],
            timeout=60,
            env=env,
        )
    elif kind == "rclone":
        env = {"PATH": os.environ["PATH"], "HOME": PRIVATE, **spec.get("env", {})}
        folder = os.path.join(PRIVATE, mount_id)
        os.makedirs(folder, exist_ok=True)
        hosts = spec.get("knownHosts")
        if hosts:
            known = os.path.join(folder, "known_hosts")
            with open(known, "w") as f:
                f.write(str(hosts) + "\n")
            env["RCLONE_CONFIG_RT2_KNOWN_HOSTS_FILE"] = known
        remote = str(spec.get("path", ""))
        process = subprocess.Popen(
            [
                "rclone",
                "mount",
                "rt2:" + remote,
                path,
                "--config",
                "/dev/null",
                "--read-only",
                "--allow-other",
                "--uid",
                str(UID),
                "--gid",
                str(GID),
                "--dir-cache-time",
                "30s",
                "--contimeout",
                "8s",
                "--timeout",
                "30s",
            ],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )
        deadline = time.time() + 20
        while not mounted_at(path):
            if process.poll() is not None:
                raise OSError(process.stderr.read()[-500:].strip() or "rclone mount stopped")
            if time.time() > deadline:
                process.kill()
                raise OSError("The storage did not answer")
            time.sleep(0.2)
    else:
        raise ValueError("Unknown mount kind")
    return process
