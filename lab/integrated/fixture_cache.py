"""Bounded, optional host-side cache of synthetic acceptance media only."""
import hashlib
import json
import os
from pathlib import Path
import tempfile

# The generated clips are much smaller than this. A corrupted cache must
# not allocate arbitrary amounts of memory or disk.
MAX_BYTES = 128 * 1024 * 1024


class FixtureCache:
    def __init__(self, directory):
        self.directory = Path(directory)

    def path(self, name):
        if Path(name).name != name or name in ("", ".", ".."):
            raise ValueError("Invalid fixture name")
        return self.directory / (name + ".fixture")

    def read(self, name, recipe):
        try:
            with self.path(name).open("rb") as stream:
                meta = json.loads(stream.readline(4096))
                if (not isinstance(meta, dict) or meta.get("recipe") != recipe
                        or type(meta.get("size")) is not int
                        or not 0 < meta["size"] <= MAX_BYTES):
                    return None
                data = stream.read(meta["size"] + 1)
                if (len(data) == meta["size"]
                        and hashlib.sha256(data).hexdigest() == meta.get("sha256")):
                    return data
        except (OSError, ValueError):
            pass
        return None

    def save(self, name, recipe, data):
        if not 0 < len(data) <= MAX_BYTES:
            return
        target = self.path(name)
        temp = None
        try:
            self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=self.directory, delete=False) as stream:
                temp = Path(stream.name)
                meta = {"recipe": recipe, "size": len(data),
                        "sha256": hashlib.sha256(data).hexdigest()}
                stream.write(json.dumps(meta).encode() + b"\n")
                stream.write(data)
            # One file per fixture: changing recipes replaces old bytes.
            # A partially written entry is never published to another run.
            os.replace(temp, target)
        except OSError:
            # Cache failure is not a runtime test failure. Fresh media remains
            # in the disposable installation for this run.
            pass
        finally:
            if temp is not None:
                try:
                    temp.unlink(missing_ok=True)
                except OSError:
                    pass
