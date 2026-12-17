"""Exercise cache reuse and invalidation without needing Docker."""
import tempfile
import unittest
from pathlib import Path
from fixture_cache import FixtureCache


class CacheTests(unittest.TestCase):
    def test_reuse_invalidate_corruption(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = FixtureCache(tmp)
            name = "clip.mp4"
            self.assertIsNone(cache.read(name, "recipe1"))
            cache.save(name, "recipe1", b"fixture")
            self.assertEqual(cache.read(name, "recipe1"), b"fixture")
            self.assertIsNone(cache.read(name, "recipe2"))
            cache.save(name, "recipe2", b"replacement")
            self.assertIsNone(cache.read(name, "recipe1"))
            self.assertEqual(cache.read(name, "recipe2"), b"replacement")
            self.assertEqual(len(list(Path(tmp).iterdir())), 1)
            with cache.path(name).open("ab") as f:
                f.write(b"corrupt")
            self.assertIsNone(cache.read(name, "recipe2"))

    def test_bad_metadata_and_unavailable_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = FixtureCache(tmp)
            cache.path("clip").write_bytes(b'{"recipe":"r","size":999999999999}\n')
            self.assertIsNone(cache.read("clip", "r"))
            blocked = Path(tmp) / "blocked"
            blocked.write_text("not a directory")
            unavailable = FixtureCache(blocked)
            unavailable.save("clip", "r", b"test")
            self.assertIsNone(unavailable.read("clip", "r"))


if __name__ == "__main__":
    unittest.main()
