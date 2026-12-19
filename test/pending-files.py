"""Exercise the mounted and host library chunk writer on disposable storage."""
import hashlib
import io
import os
from pathlib import Path
import sys
import tempfile
import unittest
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))
from publication_fs import FLAGS, identity, operation


class PendingFiles(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.fd = os.open(tmp.name, FLAGS)
        self.addCleanup(os.close, self.fd)
        self.params = {"identity": identity(os.fstat(self.fd)), "token": str(uuid.uuid4())}

    def call(self, op, data=b"", **kwargs):
        params = {**self.params, **kwargs}
        return operation(self.fd, op, params.get, io.BytesIO(data), len(data))

    def test_interrupted_chunk_retries_from_journaled_offset(self):
        result = self.call("pending-create")
        self.params.update(fileIdentity=result["identity"], total=6)
        digest = lambda value: hashlib.sha256(value).hexdigest()
        self.call("pending-append", b"one", offset=0, digest=digest(b"one"))
        with self.assertRaisesRegex(ValueError, "checksum"):
            self.call("pending-append", b"bad", offset=3, digest=digest(b"two"))
        self.assertEqual(self.call("pending-stat")["size"], 3)
        self.call("pending-append", b"two", offset=3, digest=digest(b"two"))
        # Simulate a process exit after data fsync and before the journal commits.
        self.call("pending-append", b"two", offset=3, digest=digest(b"two"))
        file = self.root / ".rovertheater2-pending" / self.params["token"]
        self.assertEqual(file.read_bytes(), b"onetwo")
        with self.assertRaisesRegex(OSError, "identity changed"):
            self.call("pending-append", b"bad", offset=0, digest=digest(b"bad"), fileIdentity="changed")
        self.assertEqual(file.read_bytes(), b"onetwo")

    def test_no_replace_publication_and_restart_cleanup(self):
        result = self.call("pending-create")
        self.params.update(fileIdentity=result["identity"], total=4)
        digest = hashlib.sha256(b"film").hexdigest()
        self.call("pending-append", b"film", offset=0, digest=digest)
        folder = self.root / "Films"
        folder.mkdir()
        self.params.update(folder="Films", name="Movie.mp4", parentIdentity=identity(folder.stat()),
                           size=4, digest=digest)
        final = folder / "Movie.mp4"
        final.write_bytes(b"original")
        with self.assertRaises(FileExistsError):
            self.call("pending-publish")
        self.assertEqual(final.read_bytes(), b"original")
        final.rename(folder / "Another.mp4")
        self.call("pending-publish")
        self.call("pending-publish")
        with self.assertRaisesRegex(OSError, "cannot be modified"):
            self.call("pending-append", b"film", offset=0, digest=digest)
        self.call("pending-clean")
        self.assertEqual(final.read_bytes(), b"film")
        self.assertEqual(list((self.root / ".rovertheater2-pending").iterdir()), [])

    def test_rename_requires_current_listing_and_preserves_conflicting_original(self):
        first = self.root / "First.mp4"
        other = self.root / "Second.mp4"
        first.write_bytes(b"first media")
        other.write_bytes(b"second media")
        def version():
            st = os.fstat(self.fd)
            return f"{st.st_dev}:{st.st_ino}:{st.st_ctime_ns}"
        stale = version()
        (self.root / "External change").mkdir()
        with self.assertRaisesRegex(OSError, "changed"):
            self.call("rename-library-file", folder="", name=first.name, newName="Moved.mp4", version=stale)
        with self.assertRaises(FileExistsError):
            self.call("rename-library-file", folder="", name=first.name, newName=other.name, version=version())
        self.assertEqual(other.read_bytes(), b"second media")
        original = first.stat()
        with self.assertRaisesRegex(OSError, "Source changed"):
            self.call("rename-library-file", folder="", name=first.name, newName="Moved.mp4",
                      version=version(), digest="0" * 64)
        self.call("rename-library-file", folder="", name=first.name, newName="Moved.mp4",
                  version=version(), digest=hashlib.sha256(first.read_bytes()).hexdigest())
        moved = self.root / "Moved.mp4"
        self.assertEqual(moved.read_bytes(), b"first media")
        self.assertEqual(moved.stat().st_ino, original.st_ino)
        self.assertFalse(first.exists())

    def test_refuses_symlink_or_shared_directory(self):
        private = self.root / ".rovertheater2-pending"
        other = self.root / "Ordinary"
        other.mkdir()
        private.symlink_to(other, target_is_directory=True)
        with self.assertRaises(OSError):
            self.call("pending-create")
        self.assertEqual(list(other.iterdir()), [])
        private.unlink()
        private.mkdir()
        private.chmod(0o755)
        with self.assertRaises(PermissionError):
            self.call("pending-create")
        self.assertEqual(list(private.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
