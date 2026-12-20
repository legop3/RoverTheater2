"""Mount lookup regression tests, including Btrfs-style device mismatches."""
import importlib.util
import os
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server'))

with tempfile.TemporaryDirectory() as root:
    os.environ["RT2_HOST_ROOT"] = root
    spec = importlib.util.spec_from_file_location("host_storage", Path(__file__).resolve().parents[1] / "server/host-storage.py")
    storage = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(storage)

    class MountIdentityTests(unittest.TestCase):
        def test_real_descriptor(self):
            fd = storage.directory([])
            try:
                self.assertEqual(storage.fd_mount_id(fd), storage.fd_mount_id(storage.ROOT_FD))
                self.assertEqual(storage.mount_for([], fd), "/")
            finally:
                os.close(fd)

        def test_btrfs_subvolume_device_number_is_not_mount_identity(self):
            table = [
                "41 20 0:72 /@ /host rw - btrfs /dev/sda2 rw\n",
                "42 41 0:73 /@home /host/home rw - btrfs /dev/sda2 rw\n",
            ]
            mounts = storage.visible_mounts(table, "/host", 41)
            self.assertEqual(mounts, [("/", 41, "btrfs"), ("/home", 42, "btrfs")])
            # The kernel mount ID still identifies the mount when st_dev is
            # different from the device number recorded in mountinfo.
            with patch.object(storage, "fd_mount_id", return_value=42), \
                 patch.object(storage, "mount_points", return_value=mounts), \
                 patch.object(storage.os, "fstat", side_effect=AssertionError("st_dev must not be used")):
                self.assertEqual(storage.mount_for(["home", "user", "Videos"], 123), "/home")

        def test_unusable_mount_name_is_skipped(self):
            table = [
                "41 20 0:72 /@ /host rw - btrfs /dev/sda2 rw\n",
                "43 41 0:80 / /host/run/media/user/odd\\134name rw - vfat /dev/sdb1 rw\n",
                "44 41 0:81 / /host/mnt/tab\\011name rw - ext4 /dev/sdc1 rw\n",
                "42 41 0:73 /@home /host/home rw - btrfs /dev/sda2 rw\n",
            ]
            mounts = storage.visible_mounts(table, "/host", 41)
            self.assertEqual(mounts, [("/", 41, "btrfs"), ("/home", 42, "btrfs")])

        def test_stacked_mounts_and_detached_descriptor(self):
            mounts = [("/", 41, "btrfs"), ("/mnt/disk", 51, "ext4"), ("/mnt/disk", 52, "xfs")]
            with patch.object(storage, "mount_points", return_value=mounts):
                with patch.object(storage, "fd_mount_id", return_value=52):
                    self.assertEqual(storage.mount_for(["mnt", "disk", "media"], 123), "/mnt/disk")
                with patch.object(storage, "fd_mount_id", return_value=99):
                    with self.assertRaisesRegex(OSError, "Drive changed"):
                        storage.mount_for(["mnt", "disk", "media"], 123)
                with patch.object(storage, "fd_mount_id", return_value=41):
                    self.assertEqual(storage.mount_for(["mnt", "disk", "media"], 123), "/")

        def test_missing_drive_rejected_by_expected_mount(self):
            os.mkdir(os.path.join(root, "Storage"))
            with self.assertRaisesRegex(OSError, "not mounted"):
                storage.open_base("/Storage", "/Storage")
            fd, _, mount = storage.open_base("/Storage", "/")
            os.close(fd)
            self.assertEqual(mount, "/")

    if __name__ == "__main__":
        try:
            unittest.main()
        finally:
            os.close(storage.ROOT_FD)
