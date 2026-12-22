"""Scoped no-replace publication on mounted filesystems.

Only hidden, journal-named staging files can be written or removed. A verified
stage may be published as a single ordinary filename. Directory file
descriptors keep all mutations on the selected filesystem, even on remount.
"""
import ctypes
import errno
import fcntl
import hashlib
import json
import os
import re
import secrets
import stat
import subprocess
import sys
import unicodedata

STREAM_FILE_LIMIT = 4096
TOKEN = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
# A folder's settings: numbered versions in the reserved namespace.
SETTINGS = re.compile(r"\.rovertheater2-folder-([0-9]{1,15})\.json")


def identity(s):
    return f"{s.st_dev}:{s.st_ino}"


# Any ordinary file name (an upload may be any file), or a folder settings version.
def publication_name(name):
    if SETTINGS.fullmatch(name or ""):
        return name
    if not name or name.startswith(".") or "/" in name or "\\" in name or any(ord(c) < 32 for c in name) or len(os.fsencode(name)) > 255:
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


def publication_folder(root, folder, create_from=None):
    parts = folder.split("/") if folder else []
    if any(not part or part.startswith(".") or chr(92) in part or
           any(ord(c) < 32 for c in part) for part in parts):
        raise ValueError("Invalid publication folder")
    fd = os.dup(root)
    try:
        for index, part in enumerate(parts):
            if create_from is not None and index >= create_from:
                folded = unicodedata.normalize("NFC", part).casefold()
                with os.scandir(fd) as entries:
                    if any(e.name != part and unicodedata.normalize("NFC", e.name).casefold() == folded for e in entries):
                        raise FileExistsError("Publication folder spelling conflicts with an existing name")
                try:
                    os.mkdir(part, 0o755, dir_fd=fd)
                    os.fsync(fd)
                except FileExistsError:
                    pass
            child = os.open(part, FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def publish_pending(root, fd, st, get):
    name = publication_name(get("name"))
    if st.st_size != int(get("size")):
        raise OSError("Pending size changed")
    digest = hashlib.sha256()
    with os.fdopen(os.dup(fd), "rb") as reader:
        while chunk := reader.read(1024 * 1024):
            digest.update(chunk)
    if digest.hexdigest() != get("digest"):
        raise OSError("Pending checksum mismatch")
    parent = publication_folder(root, get("folder", ""))
    try:
        if identity(os.fstat(parent)) != get("parentIdentity"):
            raise OSError("Publication folder changed")
        folded = unicodedata.normalize("NFC", name).casefold()
        with os.scandir(parent) as entries:
            for entry in entries:
                if unicodedata.normalize("NFC", entry.name).casefold() == folded and entry.name != name:
                    raise FileExistsError("Publication filename collision")
        try:
            # Link the exact verified descriptor. Retaining the private link
            # permits recovery after publication but before journal commit.
            os.link(f"/proc/self/fd/{fd}", name, dst_dir_fd=parent, follow_symlinks=True)
        except FileExistsError:
            existing = os.stat(name, dir_fd=parent, follow_symlinks=False)
            if identity(existing) != identity(st):
                raise
        settings = SETTINGS.fullmatch(name)
        if settings:
            # A new settings version replaces the older ones.
            with os.scandir(parent) as entries:
                older = [e.name for e in entries if (m := SETTINGS.fullmatch(e.name)) and int(m[1]) < int(settings[1])]
            for old in older:
                os.unlink(old, dir_fd=parent)
        os.fsync(parent)
        return {"identity": identity(st), "size": st.st_size, "hash": digest.hexdigest()}
    finally:
        os.close(parent)


# Rename without replacing an existing name. The NFS client has no atomic
# no-replace rename: a file moves by link, which fails on an existing name,
# then unlink; a folder moves by rename after its target is found absent, so
# a race can at worst replace a new empty folder.
def rename_noreplace(src, old, dest, new):
    try:
        exclusive_rename(src, old, dest, new)
    except FileExistsError:
        # A case-insensitive server (SMB) finds the new name of a case-only
        # rename: it is the same file, which rename() leaves as it is. Go
        # through a hidden name instead.
        if not os.path.samestat(os.stat(old, dir_fd=src, follow_symlinks=False),
                                os.stat(new, dir_fd=dest, follow_symlinks=False)):
            raise
        hidden = ".rovertheater2-rename-" + secrets.token_hex(8)
        exclusive_rename(src, old, src, hidden)
        try:
            exclusive_rename(src, hidden, dest, new)
        except OSError:
            exclusive_rename(src, hidden, src, old)
            raise


def exclusive_rename(src, old, dest, new):
    rename = getattr(ctypes.CDLL(None, use_errno=True), "renameat2", None)
    if rename is not None and rename(src, os.fsencode(old), dest, os.fsencode(new), 1) == 0:
        return
    err = ctypes.get_errno() if rename is not None else errno.EINVAL
    if err not in (errno.EINVAL, errno.ENOSYS):
        raise OSError(err, os.strerror(err), new)
    if stat.S_ISREG(os.stat(old, dir_fd=src, follow_symlinks=False).st_mode):
        os.link(old, new, src_dir_fd=src, dst_dir_fd=dest, follow_symlinks=False)
        os.unlink(old, dir_fd=src)
        return
    try:
        os.stat(new, dir_fd=dest, follow_symlinks=False)
        raise FileExistsError(errno.EEXIST, "A file or folder already has that name", new)
    except FileNotFoundError:
        os.rename(old, new, src_dir_fd=src, dst_dir_fd=dest)


def verify_entry(parent, old, before, expected):
    handle = os.open(old, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=parent)
    with os.fdopen(handle, "rb") as source:
        if not os.path.samestat(before, os.fstat(handle)):
            raise OSError("Source changed before rename")
        digest = hashlib.sha256()
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
        after = os.fstat(handle)
        if (digest.hexdigest() != expected or before.st_ctime_ns != after.st_ctime_ns or
                before.st_mtime_ns != after.st_mtime_ns):
            raise OSError("Source changed. Rescan before renaming.")


def rename_library_file(root, get):
    old, new = get("name"), get("newName")
    for name in (old, new):
        if not isinstance(name, str) or not name or name.startswith(".") or name.strip() != name or name.endswith(".") or "/" in name or chr(92) in name or any(ord(c) < 32 for c in name) or len(os.fsencode(name)) > 255:
            raise ValueError("Invalid library filename")
    parent = publication_folder(root, get("folder", ""))
    try:
        def revision():
            s = os.fstat(parent)
            return f"{s.st_dev}:{s.st_ino}:{s.st_ctime_ns}"
        if revision() != get("version"):
            raise OSError("Folder changed. Refresh before renaming.")
        before = os.stat(old, dir_fd=parent, follow_symlinks=False)
        if not stat.S_ISREG(before.st_mode):
            raise ValueError("Select a regular file")
        folded = unicodedata.normalize("NFC", new).casefold()
        with os.scandir(parent) as entries:
            if any(entry.name != old and unicodedata.normalize("NFC", entry.name).casefold() == folded for entry in entries):
                raise FileExistsError("A file or folder already has that name")
        expected = get("digest")
        if expected:
            verify_entry(parent, old, before, expected)
        if old != new:
            if revision() != get("version"):
                raise OSError("Folder changed. Refresh before renaming.")
            rename_noreplace(parent, old, parent, new)
            os.fsync(parent)
        return {"identity": identity(before), "size": before.st_size, "mtime": before.st_mtime_ns // 1000000, "name": new, "version": revision()}
    finally:
        os.close(parent)


def pending_operation(root, op, get, stream, length):
    """The application journal owns each token and records the verified offset."""
    token = get("token")
    if not TOKEN.fullmatch(token or ""):
        raise ValueError("Invalid pending file token")
    namespace = ".rovertheater2-pending"
    if op == "pending-create":
        try:
            os.mkdir(namespace, 0o700, dir_fd=root)
            os.fsync(root)
        except FileExistsError:
            pass
    directory = os.open(namespace, FLAGS, dir_fd=root)
    try:
        ds = os.fstat(directory)
        if ds.st_uid != os.getuid() or ds.st_mode & 0o077 or ds.st_dev != os.fstat(root).st_dev:
            raise PermissionError("Pending directory must be private and on the selected library")
        flags = os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK
        flags |= os.O_CREAT | os.O_EXCL | os.O_RDWR if op == "pending-create" else os.O_RDWR
        try:
            fd = os.open(token, flags, 0o600, dir_fd=directory)
        except FileExistsError:
            # A crash may leave the journal's exclusive empty file before its
            # identity is persisted. Never adopt data or an alias on retry.
            if op != "pending-create":
                raise
            fd = os.open(token, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        except FileNotFoundError:
            if op == "pending-clean":
                return {}
            raise
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid():
                raise PermissionError("Invalid pending file")
            if op == "pending-create":
                if st.st_nlink != 1 or st.st_size or st.st_mode & 0o077:
                    raise FileExistsError("Staging file already in use")
                os.fsync(fd)
                os.fsync(directory)
            elif identity(st) != get("fileIdentity"):
                raise OSError("Pending file identity changed")
            elif op == "pending-read":
                if int(get("size")) != st.st_size:
                    raise OSError("Pending file size changed")
                offset = int(get("offset", 0))
                count = int(get("count", st.st_size))
                if offset < 0 or count < 1 or offset + count > st.st_size:
                    raise ValueError("Invalid pending file range")
                os.lseek(fd, offset, os.SEEK_SET)
                stream(fd, count)
                return
            elif op == "pending-inspect" and get("stream"):
                # A stream file: small UTF-8 text naming exactly one http(s) link.
                os.lseek(fd, 0, os.SEEK_SET)
                data = os.read(fd, STREAM_FILE_LIMIT + 1)
                try:
                    urls = [x.strip() for x in data.decode("utf-8").splitlines() if x.strip() and not x.strip().startswith("#")]
                except UnicodeDecodeError:
                    urls = []
                if len(data) > STREAM_FILE_LIMIT or len(data) != st.st_size or len(urls) != 1 or not re.fullmatch(r"https?://\S+", urls[0], re.I):
                    raise ValueError("File is not a stream file")
                return {"identity": identity(st), "size": st.st_size, "hash": hashlib.sha256(data).hexdigest(), "media": {"stream": urls[0]}}
            elif op == "pending-inspect":
                metadata = subprocess.run([
                    "ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe",
                    "-format_whitelist", "mov,matroska,webm,avi,mpeg,mpegts,flv,asf,ogg,mp3,flac,wav,aac,mp4,m4a,3gp,3g2,mj2",
                    "-show_entries", "format=format_name,duration:stream=codec_type,codec_name",
                    "-of", "json", f"/proc/self/fd/{fd}"
                ], pass_fds=(fd,), timeout=20, capture_output=True)
                if metadata.returncode:
                    raise ValueError("File does not contain supported media")
                media = json.loads(metadata.stdout)
                if not any(x.get("codec_type") in ("audio", "video") for x in media.get("streams", [])):
                    raise ValueError("File does not contain supported media")
                digest = hashlib.sha256()
                os.lseek(fd, 0, os.SEEK_SET)
                while chunk := os.read(fd, 1024 * 1024):
                    digest.update(chunk)
                return {"identity": identity(st), "size": st.st_size, "hash": digest.hexdigest(), "media": media}
            elif op == "pending-publish":
                return publish_pending(root, fd, st, get)
            elif op == "pending-clean":
                os.unlink(token, dir_fd=directory)
                os.fsync(directory)
                return {}
            elif op == "pending-append":
                if st.st_nlink != 1:
                    raise OSError("Published pending file cannot be modified")
                offset = int(get("offset"))
                total = int(get("total"))
                reserve = int(get("minimum", "0"))
                digest = get("digest")
                if not (0 < length <= 8 * 1024 * 1024 and 0 <= offset <= st.st_size <= total
                        and offset + length <= total <= 2**53 - 1 and reserve >= 0
                        and re.fullmatch(r"[0-9a-f]{64}", digest or "")):
                    raise ValueError("Invalid upload chunk")
                # Bytes beyond the journaled offset were never acknowledged.
                # A crash between fsync and the journal commit can leave them here.
                if free(directory) < length + reserve:
                    raise OSError("Insufficient space in contribution library")
                os.ftruncate(fd, offset)
                os.lseek(fd, offset, os.SEEK_SET)
                h = hashlib.sha256()
                remaining = length
                try:
                    while remaining:
                        chunk = stream.read(min(remaining, 256 * 1024))
                        if not chunk:
                            raise OSError("Incomplete upload chunk")
                        h.update(chunk)
                        view = memoryview(chunk)
                        while view:
                            count = os.write(fd, view)
                            if not count:
                                raise OSError("Incomplete library write")
                            view = view[count:]
                        remaining -= len(chunk)
                    if h.hexdigest() != digest:
                        raise ValueError("Upload chunk checksum mismatch")
                    os.fsync(fd)
                except BaseException:
                    os.ftruncate(fd, offset)
                    os.fsync(fd)
                    raise
            elif op != "pending-stat":
                raise ValueError("Unknown pending file operation")
            return {"identity": identity(st), "size": os.fstat(fd).st_size}
        finally:
            os.close(fd)
    finally:
        os.close(directory)


def library_entry(root, relative):
    folder, _, name = relative.rpartition("/")
    if (not name or name.startswith(".") or relative.startswith("/") or name.strip() != name or
            name.endswith(".") or chr(92) in name or any(ord(c) < 32 for c in name) or
            len(os.fsencode(name)) > 255):
        raise ValueError("Invalid library entry")
    return publication_folder(root, folder), name


def trash_folder(root, create):
    name = ".rovertheater2-trash"
    if create:
        try:
            os.mkdir(name, 0o700, dir_fd=root)
            os.fsync(root)
        except FileExistsError:
            pass
    fd = os.open(name, FLAGS, dir_fd=root)
    info = os.fstat(fd)
    if info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_dev != os.fstat(root).st_dev:
        os.close(fd)
        raise PermissionError("Trash must be private and on the selected filesystem")
    return fd


def entry_revision(st):
    return f"{identity(st)}:{st.st_ctime_ns}"


def entry_info(parent, name):
    st = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if not (stat.S_ISREG(st.st_mode) or stat.S_ISDIR(st.st_mode)):
        raise ValueError("Select a regular file or folder")
    return {"item": identity(st), "revision": entry_revision(st), "size": st.st_size,
            "mtime": st.st_mtime_ns // 1000000, "directory": stat.S_ISDIR(st.st_mode)}


def relocate(root, op, get):
    # The journal owns the opaque trash token. No client-supplied path can
    # name an internal file, and no retry may overwrite a replacement.
    action, token = get("action"), get("token")
    if action not in ("trash", "restore", "move") or not TOKEN.fullmatch(token or ""):
        raise ValueError("Invalid library operation")
    if action == "restore":
        src, old = trash_folder(root, False), token
    else:
        src, old = library_entry(root, get("source"))
    try:
        if op == "library-plan":
            if get("version") != entry_revision(os.fstat(src)):
                raise OSError("Folder changed. Refresh before continuing.")
            item = entry_info(src, old)
            item["sourceParent"] = identity(os.fstat(src))
            if action == "move":
                target, _ = library_entry(root, get("destination"))
                try:
                    item["targetParent"] = identity(os.fstat(target))
                finally:
                    os.close(target)
            return item
        if action == "trash":
            dest, new = trash_folder(root, True), token
        else:
            dest, new = library_entry(root, get("destination"))
        try:
            if action != "restore" and identity(os.fstat(src)) != get("sourceParent"):
                raise OSError("Source folder changed")
            if action != "trash" and identity(os.fstat(dest)) != get("targetParent"):
                raise OSError("Target folder changed")
            try:
                before = entry_info(src, old)
            except FileNotFoundError:
                # Crash after rename and before SQLite commit.
                result = entry_info(dest, new)
                if result["item"] != get("item"):
                    raise OSError("Cannot confirm the previous move")
                return result
            if before["item"] != get("item") or before["revision"] != get("revision"):
                raise OSError("Source changed. Refresh before continuing.")
            folded = unicodedata.normalize("NFC", new).casefold()
            with os.scandir(dest) as entries:
                if any(unicodedata.normalize("NFC", e.name).casefold() == folded for e in entries):
                    raise FileExistsError("A file or folder already has that name")
            if get("digest") and action == "trash":
                verify_entry(src, old, os.stat(old, dir_fd=src, follow_symlinks=False), get("digest"))
            if entry_info(src, old) != before:
                raise OSError("Source changed during move")
            rename_noreplace(src, old, dest, new)
            os.fsync(dest)
            os.fsync(src)
            result = entry_info(dest, new)
            if result["item"] != before["item"]:
                raise OSError("Moved item identity changed. Inspect the destination.")
            return result
        finally:
            os.close(dest)
    finally:
        os.close(src)


def operation(fd, op, get, stream=None, length=None):
    root = check_root(fd, get("identity"))
    if op == "pub-info":
        return {"identity": identity(root), "device": root.st_dev, "free": free(fd),
                "writable": os.access(".", os.W_OK | os.X_OK, dir_fd=fd, effective_ids=True)}
    if op == "rename-library-file":
        return rename_library_file(fd, get)
    if not get("identity"):
        raise ValueError("Missing destination identity")
    if op in ("library-plan", "library-relocate"):
        return relocate(fd, op, get)
    if op == "pending-folder":
        parent = publication_folder(fd, get("folder", ""), int(get("createFrom")))
        try:
            return {"identity": identity(os.fstat(parent))}
        finally:
            os.close(parent)
    if op in ("pending-create", "pending-stat", "pending-append", "pending-read", "pending-inspect", "pending-publish", "pending-clean"):
        return pending_operation(fd, op, get, stream, length)
    raise ValueError("Unknown publication operation")


def local_main():
    # Explicit /media mounts are read-only in the default Compose deployment.
    # A deliberately writable mount uses this same descriptor-scoped adapter.
    op, folder, raw = sys.argv[1:4]
    media = os.environ.get("RT2_MEDIA", "/media")
    if folder != media and not folder.startswith(media + "/"):
        raise ValueError("Contribution folder must be under /media")
    parts = folder[len(media):].split("/")[1:]
    if any(x in ("", ".", "..") or x.startswith(".") for x in parts):
        raise ValueError("Invalid contribution folder")
    fd = os.open(media, FLAGS)
    try:
        for part in parts:
            child = os.open(part, FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
        params = json.loads(raw)
        if op == "pending-read":
            def send(handle, size):
                while size:
                    chunk = os.read(handle, min(size, 1024 * 1024))
                    if not chunk:
                        raise OSError("Pending file truncated")
                    sys.stdout.buffer.write(chunk)
                    size -= len(chunk)
            operation(fd, op, params.get, send)
        else:
            print(json.dumps(operation(fd, op, params.get, sys.stdin.buffer, int(params.get("length", 0)))))
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        local_main()
    except (OSError, ValueError, TypeError) as e:
        print(json.dumps({"error": str(e), "code": "EEXIST" if isinstance(e, FileExistsError) else "FAILED"}),
              file=sys.stderr if sys.argv[1:2] == ["pending-read"] else sys.stdout)
        sys.exit(1)
