import contextlib
import errno
import hashlib
import io
import json
import os
from pathlib import Path
import plistlib
import tempfile
import unittest
from unittest.mock import MagicMock, patch
from uuid import uuid4

import drive


SYNC = ["sync", "--endpoint", "https://s3.example.org", "--bucket", "test-backups"]
BODY = b"age-encryption.org/v1\nsynthetic"
FILE = "20261001T120000Z-" + hashlib.sha256(BODY).hexdigest() + ".age"


class DriveTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.logs = io.StringIO()
        stack.enter_context(contextlib.redirect_stdout(self.logs))
        stack.enter_context(contextlib.redirect_stderr(self.logs))
        home = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.root = home / "Dev drive"
        self.root.mkdir()
        self.target = self.root / "homelab-backups" / "critical" / FILE
        self.uid = str(uuid4())
        self.mounts = [(self.uid, str(self.root), self.root.stat().st_dev)]
        self.enroll = ["enroll", "dev", str(self.root)]
        self.drives = {"dev": (self.uid, ["critical"], 4096)}
        stack.enter_context(patch.object(drive, "registry", return_value=self.drives))
        stack.enter_context(patch.object(drive, "mounted", return_value=self.mounts))
        real_stat = os.stat
        stack.enter_context(patch.object(os, "stat", side_effect=lambda path, **kw:
                                         MagicMock(st_dev=-1) if path == ".." else real_stat(path, **kw)))
        self.item = {"Key": "critical/" + FILE, "Size": len(BODY)}
        self.ls = stack.enter_context(patch.object(drive.subprocess, "check_output"))
        self.ls.return_value = json.dumps({"Contents": [self.item]})
        self.fetch = stack.enter_context(patch.object(drive.subprocess, "Popen"))
        self.proc = self.fetch.return_value.__enter__.return_value
        self.proc.stdout = io.BytesIO(BODY)
        self.proc.wait.return_value = 0

    def test_require_approval_uuid_path_marker_and_unique_mount(self):
        with self.assertRaises(SystemExit):
            drive.main(["enroll", "other", str(self.root)])
        self.assertEqual(drive.main(["enroll", "dev", "/other"]), 1)
        self.assertEqual(drive.main(SYNC), 1)
        self.mounts.append(self.mounts[0])
        self.assertEqual(drive.main(self.enroll), 1)
        self.mounts.pop()
        self.mounts.clear()
        self.assertEqual(drive.main(self.enroll), 1)
        self.assertEqual(drive.main(SYNC), 0)
        self.ls.assert_not_called()
        self.assertEqual(list(self.root.iterdir()), [])

    def test_list_and_enroll(self):
        self.assertEqual(drive.main(self.enroll), 0)
        self.mounts.append((str(uuid4()), "/never-opened", 0))
        self.assertEqual(drive.main(["list"]), 0)
        self.assertIn(self.uid, self.logs.getvalue())
        self.assertIn("unregistered", self.logs.getvalue())
        self.assertEqual(drive.main(self.enroll), 1)
        (self.root / drive.MARKER).write_text("other")
        self.assertEqual(drive.main(SYNC), 1)
        self.ls.assert_not_called()

    def test_integrity_and_no_overwrite(self):
        self.assertEqual(drive.main(self.enroll), 0)
        self.assertEqual(drive.main(SYNC), 0, self.logs.getvalue())
        self.assertEqual(self.target.read_bytes(), BODY)
        self.assertIn("age_hours", self.logs.getvalue())
        self.assertIn("list-objects-v2", self.ls.call_args.args[0])
        self.assertIn("s3://test-backups/critical/" + FILE, self.fetch.call_args.args[0])
        self.assertEqual(drive.main(SYNC), 0)
        self.target.write_bytes(b"damaged")
        self.assertEqual(drive.main(SYNC), 1)
        self.assertEqual(self.target.read_bytes(), b"damaged")
        self.fetch.assert_called_once()

    def test_partial_and_bad_hash_retry(self):
        drive.main(self.enroll)
        for body in (BODY[:8], b"x" * len(BODY)):
            self.proc.stdout = io.BytesIO(body)
            self.assertEqual(drive.main(SYNC), 1)
            self.assertFalse(self.target.exists())
            self.assertFalse(list(self.target.parent.glob("*.partial")))
        self.proc.stdout = io.BytesIO(BODY)
        self.assertEqual(drive.main(SYNC), 0)
        self.assertEqual(self.target.read_bytes(), BODY)

    def test_reader_credentials(self):
        drive.main(self.enroll)
        with patch.dict(os.environ, {"AWS_ACCESS_KEY_ID": "ambient", "AWS_PROFILE": "admin"}):
            self.assertEqual(drive.main(SYNC), 0)
        for command in (self.ls, self.fetch):
            env = command.call_args.kwargs["env"]
            self.assertNotIn("AWS_ACCESS_KEY_ID", env)
            self.assertEqual(env["AWS_PROFILE"], "homelab-backup-read")

    def test_exfat_copy_fallback(self):
        drive.main(self.enroll)
        with patch.object(drive.ctypes, "CDLL") as lib, patch.object(drive.ctypes, "get_errno", return_value=errno.ENOTSUP):
            lib.return_value.renameatx_np.return_value = -1
            lib.return_value.renameat2.return_value = -1
            self.assertEqual(drive.main(SYNC), 0)
        self.assertEqual(self.target.read_bytes(), BODY)
        self.assertFalse(list(self.target.parent.glob("*.partial")))
        fd = os.open(self.target.parent, drive.DIRECTORY)
        try:
            with self.assertRaises(FileExistsError):
                drive.publish_copy(fd, FILE, FILE)
            with self.assertRaises(ValueError):
                drive.publish_copy(fd, FILE, "bad.age")
            self.assertFalse((self.target.parent / "bad.age").exists())
        finally:
            os.close(fd)

    def test_freshness(self):
        drive.main(self.enroll)
        with patch.dict(drive.MAX_AGE, {"critical": 12}):
            for year, message in (("2000", "stale backup"), ("2099", "future timestamp")):
                self.item["Key"] = "critical/" + year + FILE[4:]
                self.ls.return_value = json.dumps({"Contents": [self.item]})
                self.assertEqual(drive.main(SYNC), 1)
                self.assertIn(message, self.logs.getvalue())

    def test_unplug_and_mount_swap(self):
        self.mounts[0] = (self.uid, str(self.root), -1)
        self.assertEqual(drive.main(self.enroll), 1)
        self.mounts[0] = (self.uid, str(self.root), self.root.stat().st_dev)
        drive.main(self.enroll)

        def swap(*args, **kwargs):
            self.root.rename(self.root.parent / "detached")
            self.root.mkdir()
            return self.ls.return_value

        self.ls.side_effect = swap
        self.assertEqual(drive.main(SYNC), 0)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_reused_device_number(self):
        drive.mounted.side_effect = [self.mounts, [(str(uuid4()), *self.mounts[0][1:])]]
        self.assertEqual(drive.main(self.enroll), 1)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_symlinks_rejected(self):
        link = self.root.parent / "link"
        link.symlink_to(self.root)
        with self.assertRaises(OSError):
            with drive.pinned(str(link), self.root.stat().st_dev):
                self.fail()
        drive.main(self.enroll)
        (self.root / "homelab-backups").symlink_to(self.root.parent)
        self.assertEqual(drive.main(SYNC), 1)
        self.assertFalse((self.root.parent / "critical").exists())

    def test_low_space_and_malformed_key(self):
        drive.main(self.enroll)
        with patch.object(drive, "free", return_value=4097):
            self.assertEqual(drive.main(SYNC), 1)
            self.assertIn("low space", self.logs.getvalue())
        self.item["Key"] = "critical/../" + FILE
        self.ls.return_value = json.dumps({"Contents": [self.item]})
        self.assertEqual(drive.main(SYNC), 1)
        self.fetch.assert_not_called()

    def test_other_drive_runs_after_failure(self):
        other = self.root.parent / "other"
        other.mkdir()
        uid = str(uuid4())
        self.mounts.append((uid, str(other), other.stat().st_dev))
        self.drives["other"] = (uid, ["critical"], 0)
        self.assertEqual(drive.main(["enroll", "other", str(other)]), 0)
        self.assertEqual(drive.main(SYNC), 1)
        self.assertEqual((other / self.target.relative_to(self.root)).read_bytes(), BODY)

    def test_https(self):
        with self.assertRaises(SystemExit):
            drive.main(["sync", "--endpoint", "http://example.org", "--bucket", "test"])
        self.ls.assert_not_called()


class PlatformTests(unittest.TestCase):
    @patch.object(drive.sys, "platform", "linux")
    @patch.object(drive.subprocess, "check_output")
    def test_findmnt(self, run):
        uid = str(uuid4())
        row = {"fstype": "exfat", "target": "/mnt/Dev", "partuuid": uid.upper(),
               "fsroot": "/", "maj:min": "8:1"}
        run.return_value = json.dumps({"filesystems": [dict(row, partuuid="aabbccdd-01"), row, dict(row, fsroot="/sub")]})
        with patch.object(os, "makedev", return_value=123, create=True):
            self.assertEqual(list(drive.mounted()), [(uid, "/mnt/Dev", 123)])

    @patch.object(drive.sys, "platform", "darwin")
    @patch.object(drive.subprocess, "check_output")
    def test_diskutil(self, run):
        uid = str(uuid4())
        part = {"MountPoint": "/Volumes/Dev", "DeviceIdentifier": "disk9s1"}
        info = dict(part, DiskUUID=uid.upper(), FilesystemType="exfat", DeviceNode="/dev/disk9s1")
        run.side_effect = [plistlib.dumps({"AllDisksAndPartitions": [{"Partitions": [part]}]}),
                           plistlib.dumps(info), plistlib.dumps(info)]
        with patch.object(os, "stat", return_value=MagicMock(st_dev=123)):
            self.assertEqual(list(drive.mounted()), [(uid, "/Volumes/Dev", 123)])

    def test_exclusive_publish(self):
        with tempfile.TemporaryDirectory() as path:
            root = Path(path)
            (root / "first").write_bytes(BODY)
            (root / "second").write_bytes(b"keep")
            fd = os.open(path, drive.DIRECTORY)
            try:
                with self.assertRaises(FileExistsError):
                    drive.publish(fd, "first", "second")
                self.assertEqual((root / "second").read_bytes(), b"keep")
            finally:
                os.close(fd)
