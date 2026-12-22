"""SMB2/3 library operations. Credentials arrive only through the child environment."""
import hashlib
import json
import os
import re
import struct
import sys
import unicodedata

from samba import NTSTATUSError, ntstatus
from samba.samba3 import libsmb_samba_internal as smb, param
from samba.credentials import Credentials

MISSING = {ntstatus.NT_STATUS_OBJECT_NAME_NOT_FOUND, ntstatus.NT_STATUS_OBJECT_PATH_NOT_FOUND}
COLLISION = ntstatus.NT_STATUS_OBJECT_NAME_COLLISION
PENDING = ".rovertheater2-pending"
# A folder's settings: numbered versions in the reserved namespace.
SETTINGS = re.compile(r"\.rovertheater2-folder-([0-9]{1,15})\.json")


def components(text):
    if not text:
        return []
    parts = text.split("/")
    if any(not part or part in (".", "..") or part.endswith((" ", ".")) or
           re.search(r'[\\:*?"<>|\x00-\x1f]', part) or part.casefold().startswith(".rovertheater2-")
           for part in parts):
        raise ValueError("Invalid SMB folder")
    return parts


def joined(parent, name):
    return parent + "\\" + name if parent else name


class Library:
    def __init__(self, remote):
        lp = param.get_context()
        credentials = Credentials()
        credentials.guess(lp)
        credentials.set_username(remote["user"] or "guest")
        credentials.set_password(remote["password"])
        credentials.set_domain(remote["domain"] or "WORKGROUP")
        self.conn = smb.Conn(remote["host"], remote["share"], lp, creds=credentials)
        self.conn.settimeout(30000)
        self.root, self.identity = self.folder("", components(remote["folder"]))

    def open(self, name, directory=False, create=False, write=False, delete=False):
        options = smb.FILE_OPEN_REPARSE_POINT | (smb.FILE_DIRECTORY_FILE if directory else smb.FILE_NON_DIRECTORY_FILE)
        if write and not directory:
            options |= smb.FILE_WRITE_THROUGH
        access = 0x81 | (0x06 if write else 0) | (0x10000 if delete else 0)
        handle, info, _ = self.conn.create_ex(name, DesiredAccess=access,
            ShareAccess=3 if directory else 0, CreateOptions=options,
            CreateDisposition=smb.FILE_CREATE if create else smb.FILE_OPEN)
        if info["file_attributes"] & smb.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError("SMB reparse points are unavailable")
        file_id = self.conn.qfileinfo(handle, smb.FSCC_FILE_INTERNAL_INFORMATION)
        if not any(file_id):
            raise ValueError("File server did not return an identity")
        # Samba may synthesize directory creation times from mutable attributes.
        identity = file_id.hex() if directory else file_id.hex() + ":" + str(info["creation_time"])
        return handle, identity, info["end_of_file"]

    def folder(self, base, parts, create_from=None):
        # Retain non-delete-sharing handles on each ancestor until process exit.
        current = base
        if not parts:
            _, identity, _ = self.open(base, directory=True)
        for index, part in enumerate(parts):
            current = joined(current, part)
            if create_from is not None and index >= create_from:
                try:
                    self.conn.mkdir(current)
                except NTSTATUSError as error:
                    if error.args[0] != COLLISION:
                        raise
            _, identity, _ = self.open(current, directory=True)
        return current, identity

    def read(self, handle, offset, length):
        while length:
            data = self.conn.read(handle, offset, min(65536, length))
            if not data:
                raise ValueError("Truncated SMB file")
            yield data
            offset += len(data)
            length -= len(data)

    def entry(self, relative):
        parts = components(relative)
        if not parts:
            raise ValueError("Select an SMB item")
        name = parts.pop()
        parent, identity = self.folder(self.root, parts)
        return parent, identity, name

    def stat_entry(self, name, directory, expected=None):
        handle, identity, size = self.open(name, directory=directory)
        try:
            # SMB basic information contains write and change time as FILETIME.
            basic = self.conn.qfileinfo(handle, smb.FSCC_FILE_BASIC_INFORMATION)
            written, changed = struct.unpack_from("<QQ", basic, 16)
            if expected:
                digest = hashlib.sha256()
                for block in self.read(handle, 0, size):
                    digest.update(block)
                if digest.hexdigest() != expected:
                    raise ValueError("SMB source contents changed")
            return {"item": identity, "directory": directory, "size": size,
                    "revision": f"{identity}:{written}:{changed}:{size}",
                    "mtime": written // 10000 - 11644473600000}
        finally:
            self.conn.close(handle)

    def relocate(self, op, p):
        token, action = p["token"], p["action"]
        if not re.fullmatch("[0-9a-f-]{36}", token) or action not in ("move", "trash", "restore"):
            raise ValueError("Invalid SMB move")
        trash = [".rovertheater2-trash"]
        if action == "restore":
            parent, parent_id = self.folder(self.root, trash)
            old = token
        else:
            parent, parent_id, old = self.entry(p["source"])
        source = joined(parent, old)
        if op == "library-plan":
            result = self.stat_entry(source, p["directory"])
            result["sourceParent"] = parent_id
            if action == "move":
                _, result["targetParent"], _ = self.entry(p["destination"])
            return result
        if action != "restore" and parent_id != p["sourceParent"]:
            raise ValueError("SMB source folder changed")
        if action == "trash":
            target, _ = self.folder(self.root, trash, 0)
            name = token
        else:
            target, identity, name = self.entry(p["destination"])
            if identity != p["targetParent"]:
                raise ValueError("SMB destination folder changed")
        destination = joined(target, name)
        try:
            before = self.stat_entry(source, p["directory"], p.get("digest"))
        except NTSTATUSError as error:
            if error.args[0] not in MISSING:
                raise
        else:
            if before["revision"] != p["revision"] or before["item"] != p["item"]:
                raise ValueError("SMB source changed. Refresh the folder.")
            folded = unicodedata.normalize("NFC", name).casefold()
            # A rename within one folder may change only the case of its own name.
            own = old if target == parent else None
            if any(unicodedata.normalize("NFC", e["name"]).casefold() == folded and e["name"] != own
                   for e in self.conn.list(target)):
                raise FileExistsError("A file or folder already has that name")
            self.conn.rename(source, destination)
        result = self.stat_entry(destination, p["directory"])
        if result["item"] != p["item"]:
            raise ValueError("Cannot confirm SMB move. Inspect the destination.")
        return result

    def operation(self, op, p):
        if p.get("identity", self.identity) != self.identity:
            raise ValueError("Selected SMB library changed")
        if op in ("library-plan", "library-relocate"):
            return self.relocate(op, p)
        if op == "pub-info":
            self.open(self.root, directory=True, write=True)
            return {"identity": self.identity, "writable": True}
        if op == "pub-mkdir":
            parent, identity = self.folder(self.root, components(p["folder"]))
            if identity != p["parentIdentity"] or len(components(p["name"])) != 1:
                raise ValueError("Invalid parent or folder name")
            name = joined(parent, p["name"])
            self.conn.mkdir(name)
            _, created, _ = self.open(name, directory=True)
            return {"identity": created}
        if op == "pending-folder":
            _, identity = self.folder(self.root, components(p["folder"]), p["createFrom"])
            return {"identity": identity}
        if not re.fullmatch("[0-9a-f-]{36}", p["token"]):
            raise ValueError("Invalid staging token")
        create = op == "pending-create"
        private, _ = self.folder(self.root, [PENDING], 0 if create else None)
        stage = joined(private, p["token"])
        target = None
        if op == "pending-publish":
            parent, identity = self.folder(self.root, components(p["folder"]))
            if identity != p["parentIdentity"] or (not SETTINGS.fullmatch(p["name"]) and len(components(p["name"])) != 1):
                raise ValueError("Publication folder changed")
            target = joined(parent, p["name"])
        try:
            handle, identity, size = self.open(stage, create=create,
                write=create or op == "pending-append", delete=op == "pending-clean")
        except NTSTATUSError as error:
            if error.args[0] == COLLISION and create:
                handle, identity, size = self.open(stage)
                if size:
                    raise FileExistsError("Pending token already in use")
            elif error.args[0] in MISSING and op == "pending-clean":
                return {}
            elif error.args[0] in MISSING and target:
                # Recovery after the server committed the rename.
                handle, identity, size = self.open(target)
                stage = None
            else:
                raise
        if not create and p["fileIdentity"] != identity:
            if target and not stage:
                raise FileExistsError("Publication destination already exists")
            raise ValueError("Pending file changed")
        if op == "pending-append":
            offset, length = p["offset"], p["length"]
            if not 0 < length <= 8388608 or not 0 <= offset <= size <= p["total"] or offset + length > p["total"]:
                raise ValueError("Invalid upload offset")
            block = sys.stdin.buffer.read(length + 1)
            if len(block) != length or hashlib.sha256(block).hexdigest() != p["digest"]:
                raise ValueError("Upload chunk checksum mismatch")
            pos = 0
            while pos < length:
                written = self.conn.write(handle, block[pos:pos + 65536], offset + pos)
                if written <= 0:
                    raise ValueError("SMB write failed")
                pos += written
            size = struct.unpack_from("<Q", self.conn.qfileinfo(handle, smb.FSCC_FILE_STANDARD_INFORMATION), 8)[0]
            if size < offset + length:
                raise ValueError("Incomplete SMB write")
            size = offset + length
        elif op == "pending-read":
            if p["size"] != size or p["offset"] < 0 or p["count"] < 1 or p["offset"] + p["count"] > size:
                raise ValueError("Invalid preview range")
            for block in self.read(handle, p["offset"], p["count"]):
                sys.stdout.buffer.write(block)
        elif op == "pending-publish":
            digest = hashlib.sha256()
            for block in self.read(handle, 0, size):
                digest.update(block)
            if size != p["size"] or digest.hexdigest() != p["digest"]:
                raise ValueError("Pending media changed")
            if stage:
                def fold(text):
                    return unicodedata.normalize("NFC", text).casefold()
                if any(fold(x["name"]) == fold(p["name"]) for x in self.conn.list(parent)):
                    raise FileExistsError("Publication destination already exists")
                self.conn.close(handle)
                self.conn.rename(stage, target)
                handle, actual, length = self.open(target)
                if actual != identity or length != size:
                    raise ValueError("SMB publication identity changed")
            settings = SETTINGS.fullmatch(p["name"])
            if settings:
                # A new settings version replaces the older ones.
                for x in self.conn.list(parent):
                    m = SETTINGS.fullmatch(x["name"])
                    if m and int(m[1]) < int(settings[1]):
                        old, _, _ = self.open(joined(parent, x["name"]), delete=True)
                        self.conn.delete_on_close(old, True)
                        self.conn.close(old)
        elif op == "pending-clean":
            self.conn.delete_on_close(handle, True)
        elif op not in ("pending-create", "pending-stat"):
            raise ValueError("Unsupported SMB operation")
        self.conn.close(handle)
        return {"identity": identity, "size": size}


if __name__ == "__main__":
    try:
        op = sys.argv[1]
        value = Library(json.loads(os.environ.pop("RT2_SMB"))).operation(op, json.loads(sys.argv[2]))
        if op != "pending-read":
            print(json.dumps(value))
    except (NTSTATUSError, ValueError, OSError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(17 if isinstance(error, FileExistsError) or error.args[0] == COLLISION else 1)
