"""Scoped no-replace publication on mounted filesystems.

Only hidden, journal-named staging files can be written or removed. A verified
stage may be published as a single ordinary media filename. Directory file
descriptors keep all mutations on the selected filesystem, even on remount.
"""
import ctypes
import errno
import hashlib
import json
import os
import re
import stat
import sys

MEDIA = set("mp4 mkv webm avi mov m4v mpg mpeg ts flv wmv ogv mp3 flac wav ogg opus m4a aac".split())
TOKEN = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


def identity(s):
    return f"{s.st_dev}:{s.st_ino}"


def stage_name(token):
    if not TOKEN.fullmatch(token or ""):
        raise ValueError("Invalid publication token")
    return ".rovertheater2-publication-" + token + ".part"


def media_name(name):
    if not name or name.startswith(".") or "/" in name or "\\" in name or any(ord(c) < 32 for c in name) or len(os.fsencode(name)) > 255 or name.rsplit(".", 1)[-1].lower() not in MEDIA or "." not in name:
        raise ValueError("Invalid contribution filename")
    return name


def check_root(fd, expected):
    s = os.fstat(fd)
    if expected and identity(s) != expected:
        raise OSError("Contribution destination folder or drive changed")
    return s


def free(fd):
    d = os.fstatvfs(fd)
    return d.f_bavail * d.f_frsize


def inspect_file(fd, name, with_hash=False, private=False):
    try:
        handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=fd)
    except FileNotFoundError:
        return None
    try:
        s = os.fstat(handle)
        if not stat.S_ISREG(s.st_mode) or (private and s.st_uid != os.getuid()):
            raise PermissionError("Not an owned regular publication file")
        data = {"identity": identity(s), "size": s.st_size, "allocated": s.st_blocks * 512,
                "mtime": s.st_mtime_ns // 1000000}
        if with_hash:
            h = hashlib.sha256()
            while True:
                chunk = os.read(handle, 1024 * 1024)
                if not chunk:
                    break
                h.update(chunk)
            after = os.fstat(handle)
            if (s.st_size, s.st_mtime_ns, s.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns):
                raise OSError("Publication file changed while verifying")
            data["hash"] = h.hexdigest()
        return data
    finally:
        os.close(handle)


def no_replace(fd, source, dest):
    # Linux renameat2 is atomic and explicitly forbids replacement. Some
    # filesystems only support hard links; that is also atomic/no-replace.
    # Never fall back to a check followed by an ordinary rename or copy.
    libc = ctypes.CDLL(None, use_errno=True)
    rename = getattr(libc, "renameat2", None)
    if rename is not None:
        if rename(fd, os.fsencode(source), fd, os.fsencode(dest), 1) == 0:
            return
        err = ctypes.get_errno()
        if err not in (errno.ENOSYS, errno.EINVAL, errno.EOPNOTSUPP):
            raise OSError(err, os.strerror(err), dest)
    try:
        os.link(source, dest, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
    except OSError as e:
        if e.errno in (errno.EOPNOTSUPP, errno.EPERM, errno.ENOSYS, errno.EXDEV):
            raise OSError("Destination filesystem cannot publish atomically without overwriting") from e
        raise


def operation(fd, op, get, stream=None, length=None):
    root = check_root(fd, get("identity"))
    if op == "pub-info":
        return {"identity": identity(root), "device": root.st_dev, "free": free(fd),
                "writable": os.access(".", os.W_OK | os.X_OK, dir_fd=fd, effective_ids=True)}
    if not get("identity"):
        raise ValueError("Missing destination identity")
    stage = stage_name(get("token"))
    if op == "pub-stat":
        name = media_name(get("name")) if get("name") else stage
        return inspect_file(fd, name, get("hash") == "1", name == stage)
    if op == "pub-stage":
        if length is None or length <= 0 or length > 2**53 - 1:
            raise ValueError("Invalid publication size")
        minimum = int(get("minimum", "0"))
        expected = get("digest")
        if minimum < 0 or not re.fullmatch(r"[a-f0-9]{64}", expected or ""):
            raise ValueError("Invalid publication reservation")
        if free(fd) < length + minimum:
            raise OSError("Insufficient destination free space")
        handle = os.open(stage, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=fd)
        h = hashlib.sha256()
        with os.fdopen(handle, "wb") as out:
            remaining = length
            while remaining:
                chunk = stream.read(min(1024 * 1024, remaining))
                if not chunk:
                    raise OSError("Incomplete contribution transfer")
                if free(fd) < len(chunk) + minimum:
                    raise OSError("Destination physical reserve reached")
                out.write(chunk)
                h.update(chunk)
                remaining -= len(chunk)
            out.flush()
            os.fsync(out.fileno())
        if h.hexdigest() != expected:
            raise OSError("Contribution checksum mismatch")
        os.fsync(fd)
        return inspect_file(fd, stage, False, True)
    if op == "pub-commit":
        dest = media_name(get("name"))
        s = inspect_file(fd, stage, True, True)
        if not s or s["identity"] != get("stageIdentity") or s["hash"] != get("digest") or s["size"] != int(get("size", "-1")):
            raise OSError("Publication staging changed")
        no_replace(fd, stage, dest)
        os.fsync(fd)
        return inspect_file(fd, dest, False)
    if op == "pub-clean":
        s = inspect_file(fd, stage, False, True)
        if s:
            expected = get("stageIdentity")
            if expected and s["identity"] != expected:
                raise OSError("Publication staging identity changed")
            os.unlink(stage, dir_fd=fd)
            os.fsync(fd)
        return {}
    raise ValueError("Unknown publication operation")


def local_main():
    # Explicit /media mounts are read-only in the default Compose deployment.
    # A deliberately writable mount uses this same descriptor-scoped adapter.
    op, folder, raw = sys.argv[1:4]
    if folder != "/media" and not folder.startswith("/media/"):
        raise ValueError("Contribution folder must be under /media")
    parts = folder.split("/")[2:]
    if any(x in ("", ".", "..") or x.startswith(".") for x in parts):
        raise ValueError("Invalid contribution folder")
    fd = os.open("/media", FLAGS)
    try:
        for part in parts:
            child = os.open(part, FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
        params = json.loads(raw)
        print(json.dumps(operation(fd, op, params.get, sys.stdin.buffer, int(params.get("length", 0)))))
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        local_main()
    except (OSError, ValueError, TypeError) as e:
        print(json.dumps({"error": str(e), "code": "EEXIST" if isinstance(e, FileExistsError) else "FAILED"}))
        sys.exit(1)
