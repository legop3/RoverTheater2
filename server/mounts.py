"""The mount helper (PLAN.md 2.1, 2.4): the only process that mounts.

It mounts every network library, host folder and the cache location, when
they are not plain container folders, under TARGET. TARGET is a shared bind,
so the theater container sees each mount live at /media/mounts/<id> and
reads, writes and publishes there as in any folder.

The theater asks over a private Unix socket:
  PUT /mounts   {"mounts": [{id, type, ...}]}  the mounts it wants; answers the state
  GET /mounts   the state: {id: {state: mounted | mounting | error, error}}
  GET /browse?path=/x  folders and drives on this computer, for the folder picker

The theater's adapters describe each mount. This helper accepts only the mount
kinds and options listed here and forces ownership and nosuid/nodev itself.
It removes its mounts when it stops, and at start what an earlier run left.
"""

import http.server
import json
import os
import re
import signal
import socketserver
import subprocess
import threading
import time
from urllib.parse import parse_qs, urlsplit

TARGET = os.environ.get("RT2_MOUNTS", "/libraries")
SOCKET = os.environ.get("RT2_MOUNTS_SOCKET", "/run/rt-mounts/mounts.sock")
HOST = os.environ.get("RT2_HOST_ROOT", "/host")
PRIVATE = "/run/rt-mounts-private"
# The theater's user owns every file it sees.
UID, GID = 1000, 1000
ID = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
SYSTEM = set(
    "bin boot dev etc lib lib32 lib64 libx32 lost+found proc root sbin sys usr var run".split()
)
TOKEN = re.compile(r"^[A-Za-z0-9_.@:+/-]*$")
# Mount options the theater may ask for, by kind.
OPTIONS = {
    "nfs": {"vers", "port", "mountport"},
    "cifs": {"username", "domain", "guest", "vers"},
}
RCLONE_TYPES = {"webdav", "sftp", "ftp"}
RCLONE_KEY = re.compile(r"^RCLONE_CONFIG_RT2_[A-Z_]{1,40}$")
FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC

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


# Host folders: absolute, ordinary (not system or hidden) and without symbolic
# links on the way, checked by opening each component.
def components(value):
    if (
        not isinstance(value, str)
        or not value.startswith("/")
        or len(value) > 4000
        or "\\" in value
        or any(ord(c) < 32 for c in value)
    ):
        raise ValueError("Invalid folder path")
    parts = [x for x in value.split("/") if x]
    if any(x in (".", "..") or len(os.fsencode(x)) > 255 for x in parts):
        raise ValueError("Invalid folder path")
    return parts


def ordinary(parts):
    if any(x.startswith(".") for x in parts):
        return False
    if parts and parts[0] in SYSTEM:
        # The usual desktop removable-drive locations are exceptions.
        return parts[:2] in (["run", "media"], ["var", "mnt"])
    return True


def open_folder(parts):
    fd = os.open(HOST, FLAGS)
    try:
        for name in parts:
            child = os.open(name, FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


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


def options(kind, spec):
    allowed, out = OPTIONS[kind], []
    for item in spec.get("options", []):
        name, _, value = str(item).partition("=")
        if name not in allowed or not TOKEN.fullmatch(value) or "," in value:
            raise ValueError("Mount option not allowed: " + name)
        out.append(item)
    return out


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
        fd = open_folder(parts)
        try:
            run(["mount", "--bind", "/proc/%d/fd/%d" % (os.getpid(), fd), path])
        finally:
            os.close(fd)
        run(["mount", "-o", "remount,bind,nosuid,nodev", path])
    elif kind == "nfs":
        source = spec.get("source", "")
        if not re.fullmatch(r"[A-Za-z0-9.-]+:/[^,\s]*", source):
            raise ValueError("Invalid NFS source")
        run(
            [
                "mount",
                "-t",
                "nfs",
                "-o",
                ",".join(
                    options("nfs", spec)
                    + ["nolock", "soft", "timeo=150", "retrans=3", "nosuid", "nodev"]
                ),
                source,
                path,
            ],
            timeout=60,
        )
    elif kind == "cifs":
        source = spec.get("source", "")
        if not re.fullmatch(r"//[A-Za-z0-9.-]+/[^,\s]+", source):
            raise ValueError("Invalid SMB source")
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
                    options("cifs", spec)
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
                source,
                path,
            ],
            timeout=60,
            env=env,
        )
    elif kind == "rclone":
        env = {"PATH": os.environ["PATH"], "HOME": PRIVATE}
        for key, value in spec.get("env", {}).items():
            if not RCLONE_KEY.fullmatch(key) or not isinstance(value, str) or "\n" in value:
                raise ValueError("Invalid rclone setting")
            env[key] = value
        if env.get("RCLONE_CONFIG_RT2_TYPE") not in RCLONE_TYPES:
            raise ValueError("Invalid rclone storage kind")
        folder = os.path.join(PRIVATE, mount_id)
        os.makedirs(folder, exist_ok=True)
        hosts = spec.get("knownHosts")
        if hosts:
            known = os.path.join(folder, "known_hosts")
            with open(known, "w") as f:
                f.write(str(hosts) + "\n")
            env["RCLONE_CONFIG_RT2_KNOWN_HOSTS_FILE"] = known
        remote = str(spec.get("path", ""))
        if "\n" in remote or remote.startswith("/") or ".." in remote.split("/"):
            raise ValueError("Invalid folder")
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


# Keep the mounts matching what the theater wants. A failed mount is tried
# again after 30 seconds; a mount whose process stopped is mounted again.
def reconcile():
    with lock:
        want = dict(wanted)
    for mount_id in list(applied):
        entry = applied[mount_id]
        dead = entry.get("process") and entry["process"].poll() is not None
        gone = not mounted_at(os.path.join(TARGET, mount_id))
        if want.get(mount_id) != entry["spec"] or dead or gone:
            stop(mount_id)
            if mount_id in want and (dead or gone):
                state[mount_id] = {"state": "error", "error": "The mount stopped; mounting again"}
    for mount_id, spec in want.items():
        if mount_id in applied or retry_at.get(mount_id, 0) > time.time():
            continue
        state[mount_id] = {"state": "mounting", "error": None}
        try:
            applied[mount_id] = {"spec": spec, "process": mount(mount_id, spec)}
            state[mount_id] = {"state": "mounted", "error": None}
            retry_at.pop(mount_id, None)
        except Exception as e:
            unmount(os.path.join(TARGET, mount_id))
            state[mount_id] = {"state": "error", "error": str(e) or e.__class__.__name__}
            retry_at[mount_id] = time.time() + 30
    for mount_id in list(state):
        if mount_id not in want:
            state.pop(mount_id, None)
            retry_at.pop(mount_id, None)


def loop():
    while True:
        try:
            reconcile()
        except Exception:
            pass
        wake.wait(5)
        wake.clear()


def browse(value):
    parts = components(value)
    if not ordinary(parts):
        raise PermissionError("Select a non-system folder")
    fd = open_folder(parts)
    try:
        entries = []
        with os.scandir(fd) as found:
            for e in found:
                target = parts + [e.name]
                try:
                    if e.is_dir(follow_symlinks=False) and ordinary(target):
                        os.close(os.open(e.name, FLAGS, dir_fd=fd))
                        entries.append({"name": e.name, "path": "/" + "/".join(target)})
                except OSError:
                    continue
        s = os.fstatvfs(fd)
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
                [
                    "setpriv",
                    "--reuid",
                    str(UID),
                    "--regid",
                    str(GID),
                    "--clear-groups",
                    "test",
                    "-w",
                    "/proc/self/fd/%d" % fd,
                ],
                pass_fds=(fd,),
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
    finally:
        os.close(fd)


# Kernel mounts outlive this process, on the host too: remove every mount under
# TARGET at start (an earlier run's) and when stopping.
def clear():
    for m in sorted(mountinfo(), key=lambda m: -len(m["point"])):
        if m["point"].startswith(TARGET.rstrip("/") + "/"):
            unmount(m["point"])
    for name in os.listdir(TARGET):
        try:
            os.rmdir(os.path.join(TARGET, name))
        except OSError:
            pass


def valid(spec):
    if not isinstance(spec, dict) or not ID.fullmatch(str(spec.get("id", ""))):
        raise ValueError("Invalid mount")
    return {k: v for k, v in spec.items() if k != "id"}


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, *args):
        pass

    def reply(self, status, result):
        data = json.dumps(result).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urlsplit(self.path)
        try:
            if url.path == "/mounts":
                return self.reply(200, state)
            if url.path == "/browse":
                return self.reply(200, browse(parse_qs(url.query).get("path", ["/"])[0]))
            self.reply(404, {"error": "Not found"})
        except Exception as e:
            self.reply(400, {"error": str(e)})

    def do_PUT(self):
        try:
            if urlsplit(self.path).path != "/mounts":
                return self.reply(404, {"error": "Not found"})
            size = int(self.headers.get("Content-Length", "0"))
            if size > 1 << 20:
                raise ValueError("Too large")
            body = json.loads(self.rfile.read(size))
            want = {spec["id"]: valid(spec) for spec in body.get("mounts", [])}
            with lock:
                wanted.clear()
                wanted.update(want)
            wake.set()
            self.reply(200, state)
        except Exception as e:
            self.reply(400, {"error": str(e)})


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


if __name__ == "__main__":
    os.makedirs(TARGET, exist_ok=True)
    os.makedirs(PRIVATE, exist_ok=True)
    os.chmod(PRIVATE, 0o700)
    try:
        run(["mount", "-t", "fusectl", "none", "/sys/fs/fuse/connections"])
    except OSError:
        pass
    clear()
    signal.signal(signal.SIGTERM, lambda *_: (clear(), os._exit(0)))
    threading.Thread(target=loop, daemon=True).start()
    try:
        os.unlink(SOCKET)
    except FileNotFoundError:
        pass
    with Server(SOCKET, Handler) as server:
        os.chmod(SOCKET, 0o666)
        server.serve_forever()
