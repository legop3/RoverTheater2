"""Filesystem-only worker. The host mount is never present in the theater
or desktop containers. Requests are limited to media reads and private
managed objects; there is no shell, arbitrary write, or network listener.
"""
import ctypes
import datetime
import http.server
import json
import os
import re
import socketserver
import stat
import threading
from urllib.parse import urlsplit, parse_qs

ROOT = os.environ.get("RT2_HOST_ROOT", "/host")
SOCKET = os.environ.get("RT2_HOST_SOCKET", "/run/rt-storage/storage.sock")
FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
MEDIA = set("mp4 mkv webm avi mov m4v mpg mpeg ts flv wmv ogv mp3 flac wav ogg opus m4a aac".split())
SYSTEM = set("bin boot dev etc lib lib32 lib64 libx32 lost+found proc root sbin sys usr var run".split())
NS = re.compile(r"^\.rovertheater2-[0-9a-f-]{36}$")
LOCATION = re.compile(r"^[A-Za-z0-9_-]{1,80}-[a-f0-9]{16}$")
OBJECT = re.compile(r"^[A-Za-z0-9_.-]{1,160}\.blob(?:\.[a-f0-9-]{36}\.part)?$")
PROBE = re.compile(r"^probe-[a-f0-9-]{36}\.part$")
ROLES = {"cache", "replica", "contributions"}
ROOT_FD = os.open(ROOT, FLAGS)
UID = os.getuid()
libc = ctypes.CDLL(None, use_errno=True)
rename_noreplace = libc.renameat2
rename_noreplace.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
rename_noreplace.restype = ctypes.c_int


def components(value, absolute=False):
    if not isinstance(value, str) or len(value) > 4000 or "\\" in value or any(ord(c) < 32 for c in value):
        raise ValueError("Invalid filesystem path")
    if absolute != value.startswith("/"):
        raise ValueError("Invalid filesystem path")
    parts = [x for x in value.split("/") if x]
    if any(x in (".", "..") or len(os.fsencode(x)) > 255 for x in parts):
        raise ValueError("Invalid filesystem path")
    return parts


def ordinary(parts):
    if any(x.startswith(".") for x in parts):
        return False
    if parts and parts[0] in SYSTEM:
        # The usual desktop removable-drive locations are exceptions.
        return parts[:2] in (["run", "media"], ["var", "mnt"])
    return True


def directory(parts, start=ROOT_FD, create=False, private=False):
    # A new directory description has an independent enumeration offset.
    fd = os.open('.', FLAGS, dir_fd=start)
    try:
        for name in parts:
            if create:
                try:
                    os.mkdir(name, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(name, FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
            if private:
                s = os.fstat(fd)
                if s.st_uid != UID or s.st_mode & 0o022:
                    raise PermissionError("Managed directory must belong to the application user and not be writable by others")
        return fd
    except BaseException:
        os.close(fd)
        raise


def fd_mount_id(fd):
    # The kernel reports the mount actually traversed by this open descriptor.
    # st_dev is a filesystem/inode property, not a mount identifier (notably
    # Btrfs subvolumes can have different device numbers).
    with open(f"/proc/self/fdinfo/{fd}", encoding="utf-8") as f:
        for line in f:
            if line.startswith("mnt_id:"):
                return int(line.split()[1])
    raise OSError("Cannot identify the opened drive")


def visible_mounts(lines, root, root_id):
    result = []
    for line in lines:
        left, right = line.rstrip().split(" - ", 1)
        fields = left.split()
        mount_id = int(fields[0])
        mount = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), fields[4])
        if mount == root or mount.startswith(root + "/"):
            relative = mount[len(root):] or "/"
        elif mount_id == root_id and root.startswith(mount.rstrip("/") + "/"):
            # A test root (or a folder bind rooted within a mount) may live
            # inside the enclosing filesystem rather than at a mount point.
            relative = "/"
        else:
            continue
        if ordinary(components(relative, True)):
            result.append((relative, mount_id, right.split()[0]))
    return result


def mount_points():
    root_id = fd_mount_id(ROOT_FD)
    with open("/proc/self/mountinfo", encoding="utf-8") as f:
        return visible_mounts(f, ROOT, root_id)


def mount_for(parts, fd):
    name = "/" + "/".join(parts)
    mount_id = fd_mount_id(fd)
    for mount, current_id, _ in mount_points():
        if current_id == mount_id and (mount == "/" or name == mount or name.startswith(mount + "/")):
            return mount
    # Never invent a fallback mount for a detached or unexpected descriptor.
    raise OSError("Drive changed while opening folder")


def open_base(value, expected=None, browse=False):
    parts = components(value, True)
    if not ordinary(parts) or (not browse and not parts):
        raise PermissionError("Select a non-system media folder")
    fd = directory(parts)
    try:
        actual = mount_for(parts, fd)
        if expected is not None and expected != actual:
            raise OSError("Selected drive is not mounted at its original location")
        return fd, parts, actual
    except BaseException:
        os.close(fd)
        raise


def media_file(name):
    return not name.startswith(".") and name.rsplit(".", 1)[-1].lower() in MEDIA and "." in name


def managed(parts, file=False):
    if len(parts) < 1 or not NS.fullmatch(parts[0]):
        return False
    if len(parts) == 1:
        return not file
    if not LOCATION.fullmatch(parts[1]):
        return False
    if len(parts) == 2:
        return not file
    if len(parts) == 3:
        return bool(PROBE.fullmatch(parts[2])) if file else parts[2] in ROLES
    return len(parts) == 4 and file and parts[2] in ROLES and bool(OBJECT.fullmatch(parts[3]))


def managed_parent(base, parts):
    if not managed(parts, True):
        raise PermissionError("Only application-owned media objects can be changed")
    return directory(parts[:-1], base, private=True)


def file_stat(base, parts):
    if not parts:
        raise ValueError("Select a file")
    private = managed(parts, True)
    if not private and (not ordinary(parts) or not media_file(parts[-1])):
        raise PermissionError("Only media files can be read")
    parent = directory(parts[:-1], base, private=private)
    try:
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=parent)
        s = os.fstat(fd)
        if not stat.S_ISREG(s.st_mode) or (private and (s.st_uid != UID or s.st_nlink != 1)):
            os.close(fd)
            raise PermissionError("Not an ordinary media file")
        return fd, s
    finally:
        os.close(parent)


def item(name, s):
    return {"Name": name.rsplit("/", 1)[-1], "Path": name, "Size": s.st_size,
            "IsDir": stat.S_ISDIR(s.st_mode), "Device": s.st_dev, "Inode": s.st_ino,
            "ModTime": datetime.datetime.fromtimestamp(s.st_mtime_ns // 1000000 / 1000, datetime.timezone.utc).isoformat()}


def listing(base, parts, recursive, dirs_only, files_only):
    private = bool(parts and managed(parts))
    if parts and not private and not ordinary(parts):
        raise PermissionError("Invalid media folder")
    fd = directory(parts, base, private=private)
    rows = []
    def visit(current, prefix, depth):
        if depth > 64:
            raise ValueError("Folder nesting is too deep")
        with os.scandir(current) as entries:
            for e in entries:
                # Only the private namespace may enumerate managed files.
                if not private and e.name.startswith("."):
                    continue
                rel = prefix + e.name
                try:
                    s = e.stat(follow_symlinks=False)
                    if stat.S_ISDIR(s.st_mode):
                        if not files_only:
                            rows.append(item(rel, s))
                        if recursive:
                            child = directory([e.name], current, private=private)
                            try:
                                visit(child, rel + "/", depth + 1)
                            finally:
                                os.close(child)
                    elif stat.S_ISREG(s.st_mode) and not dirs_only and (private or media_file(e.name)):
                        rows.append(item(rel, s))
                except (FileNotFoundError, PermissionError):
                    continue
                if len(rows) > 100000:
                    raise ValueError("Folder listing exceeds 100,000 entries")
    try:
        visit(fd, "", 0)
        return rows
    finally:
        os.close(fd)


def capacity(fd):
    s = os.fstatvfs(fd)
    return {"total": s.f_blocks * s.f_frsize, "free": s.f_bavail * s.f_frsize,
            "device": os.fstat(fd).st_dev}


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    def log_message(self, *args):
        pass
    def setup(self):
        self.request.settimeout(60)
        super().setup()
    def send_json(self, status, result):
        data = json.dumps(result).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.handle_request()
    def do_POST(self):
        self.handle_request()

    def handle_request(self):
        base = None
        started = False
        try:
            q = parse_qs(urlsplit(self.path).query, keep_blank_values=True)
            def get(key, default=None):
                return q.get(key, [default])[0]
            op = get("op")
            if urlsplit(self.path).path != "/storage" or op not in {"browse", "list", "stat", "about", "read", "mkdir", "write", "rename", "delete"}:
                raise ValueError("Unknown filesystem operation")
            write = op in {"mkdir", "write", "rename", "delete"}
            if self.command != ("POST" if write else "GET"):
                raise ValueError("Invalid method")
            base, base_parts, mount = open_base(get("base", "/"), get("mount"), op == "browse")
            parts = components(get("relative", ""))
            if op == "browse":
                data = capacity(base)
                entries = []
                for row in listing(base, [], False, True, False):
                    target = base_parts + [row["Name"]]
                    # Show /run/media and /var/mnt as drive shortcuts, not
                    # the system directories containing them.
                    if not ordinary(target):
                        continue
                    try:
                        fd = directory([row["Name"]], base)
                        os.close(fd)
                    except OSError:
                        continue
                    entries.append({"name": row["Name"], "path": "/" + "/".join(target)})
                drives = [p for p, _, _ in mount_points() if p != "/"]
                result = {"path": "/" + "/".join(base_parts), "mount": mount,
                          "entries": sorted(entries, key=lambda x: x["name"].lower()),
                          "drives": sorted(set(drives)), "free": data["free"], "capacity": data["total"],
                          "writable": bool(base_parts) and os.access(".", os.W_OK | os.X_OK, dir_fd=base, effective_ids=True),
                          "selectable": bool(base_parts)}
            elif op == "about":
                result = capacity(base)
            elif op == "list":
                result = listing(base, parts, get("recursive") == "1", get("dirs") == "1", get("files") == "1")
            elif op in ("read", "stat"):
                fd, s = file_stat(base, parts)
                try:
                    if op == "stat":
                        result = item(parts[-1], s)
                    else:
                        if get("size") is not None and (s.st_size != int(get("size")) or s.st_mtime_ns // 1000000 != int(get("mtime"))):
                            raise OSError("Original changed; rescan the media folder")
                        offset = int(get("offset", "0"))
                        count = min(s.st_size - offset, int(get("count", str(s.st_size))))
                        if offset < 0 or count < 0:
                            raise ValueError("Invalid byte range")
                        os.lseek(fd, offset, os.SEEK_SET)
                        self.send_response(200)
                        self.send_header("Content-Length", str(count))
                        self.end_headers()
                        started = True
                        while count:
                            chunk = os.read(fd, min(1024 * 1024, count))
                            if not chunk:
                                raise OSError("Media changed during read")
                            self.wfile.write(chunk)
                            count -= len(chunk)
                        return
                finally:
                    os.close(fd)
            elif op == "mkdir":
                if not managed(parts):
                    raise PermissionError("Only managed directories can be created")
                fd = directory(parts, base, create=True, private=True)
                os.close(fd)
                result = {}
            else:
                parent = managed_parent(base, parts)
                name = parts[-1]
                try:
                    if op == "write":
                        if not name.endswith(".part"):
                            raise PermissionError("Write requires a temporary object")
                        remaining = int(self.headers.get("Content-Length", "-1"))
                        if remaining < 0 or remaining > 2**53 - 1:
                            raise ValueError("Invalid content length")
                        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=parent)
                        try:
                            with os.fdopen(fd, "wb") as out:
                                while remaining:
                                    chunk = self.rfile.read(min(remaining, 1024 * 1024))
                                    if not chunk:
                                        raise OSError("Incomplete upload")
                                    out.write(chunk)
                                    remaining -= len(chunk)
                                out.flush()
                                os.fsync(out.fileno())
                        except BaseException:
                            os.unlink(name, dir_fd=parent)
                            raise
                    else:
                        s = os.stat(name, dir_fd=parent, follow_symlinks=False)
                        if not stat.S_ISREG(s.st_mode) or s.st_uid != UID or s.st_nlink != 1:
                            raise PermissionError("Not an owned managed file")
                        if op == "delete":
                            os.unlink(name, dir_fd=parent)
                        else:
                            dest = components(get("dest", ""))
                            if not managed(dest, True) or dest[:-1] != parts[:-1] or not name.endswith(".part") or not dest[-1].endswith(".blob") or not name.startswith(dest[-1] + "."):
                                raise PermissionError("Invalid object publication")
                            # Atomic no-overwrite rename: never replace an existing file.
                            if rename_noreplace(parent, os.fsencode(name), parent, os.fsencode(dest[-1]), 1):
                                error = ctypes.get_errno()
                                raise OSError(error, os.strerror(error))
                    result = {}
                finally:
                    os.close(parent)
            self.send_json(200, result)
        except (OSError, ValueError, TypeError) as e:
            if not started:
                self.send_json(404 if isinstance(e, FileNotFoundError) else 400, {"error": str(e)})
        finally:
            if base is not None:
                os.close(base)


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    slots = threading.BoundedSemaphore(32)
    def process_request(self, request, address):
        if not self.slots.acquire(False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, address)
        except BaseException:
            self.slots.release()
            raise
    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()


if __name__ == "__main__":
    os.umask(0o077)
    try:
        os.unlink(SOCKET)
    except FileNotFoundError:
        pass
    with Server(SOCKET, Handler) as server:
        os.chmod(SOCKET, 0o600)
        server.serve_forever()
