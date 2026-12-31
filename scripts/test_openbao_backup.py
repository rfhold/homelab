import contextlib
import gzip
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import ssl
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import MagicMock, patch


spec = importlib.util.spec_from_file_location("backup", Path(__file__).with_name("openbao-backup.py"))
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)
RECIPIENT = "age1" + "q" * 58
TOKEN = "synthetic-token"
CIPHERTEXT = b"age-encryption.org/v1\nsynthetic-ciphertext"
ESCROW = b'{"data":{"backup":"c2VjcmV0"}}'
STATE = b"synthetic snapshot" * 20000
META = json.dumps({"Size": len(STATE), "Index": 12, "Term": 1, "Version": 1}).encode()
SUMS = [
    f"{hashlib.sha256(data).hexdigest()}  {name}\n".encode()
    for name, data in (("meta.json", META), ("state.bin", STATE))
]
MEMBERS = [
    ("meta.json", META),
    ("state.bin", STATE),
    ("SHA256SUMS", b"".join(SUMS)),
    ("SHA256SUMS.sealed", b"synthetic sealed checksum"),
]


def archive(members: list[tuple[str, bytes]]) -> bytes:
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w") as tar:
        for name, data in members:
            member = tarfile.TarInfo(name)
            member.size = len(data)
            tar.addfile(member, io.BytesIO(data))
    return gzip.compress(output.getvalue())


SNAPSHOT = archive(MEMBERS)


@unittest.skipUnless(shutil.which("age") and shutil.which("age-keygen"), "requires age")
class AgeRoundTrip(unittest.TestCase):
    def test_offline_encryption(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            identity = Path(directory) / "identity"
            help_text = subprocess.run(["age-keygen", "--help"], capture_output=True)
            options = ["-pq=false"] if b"-pq" in help_text.stdout + help_text.stderr else []
            subprocess.run(["age-keygen", *options, "-o", identity], capture_output=True, check=True)
            recipient = subprocess.check_output(["age-keygen", "-y", identity], text=True).strip()
            with patch.dict(os.environ, {"BAO_TOKEN": TOKEN, "PATH": os.environ["PATH"]}, clear=True), \
                    patch.object(backup.http.client, "HTTPSConnection") as connection:
                response = connection.return_value.getresponse.return_value.__enter__.return_value
                response.status = 200
                response.length = 0
                for mode, payload, expected in (("snapshot", SNAPSHOT, SNAPSHOT), ("escrow", ESCROW, b"c2VjcmV0")):
                    destination = Path(directory) / f"{mode}.age"
                    response.read.side_effect = io.BytesIO(payload).read
                    digest = backup.backup("pantheon", mode, recipient, destination)
                    self.assertEqual(digest, hashlib.sha256(destination.read_bytes()).hexdigest())
                    self.assertEqual(subprocess.check_output(["age", "-d", "-i", identity, destination]), expected)


class BackupTests(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.destination = Path(directory.name) / "backup.age"
        self.enterContext(patch.dict(os.environ, {
            "PATH": "/synthetic", "BAO_TOKEN": TOKEN,
            "HTTPS_PROXY": "https://proxy.invalid", "BAO_ADDR": "https://other.invalid",
        }, clear=True))
        self.https = self.enterContext(patch.object(backup.http.client, "HTTPSConnection"))
        self.connection = self.https.return_value
        self.response = self.connection.getresponse.return_value.__enter__.return_value
        self.response.status = 200
        self.response.length = 0
        self.response.read.side_effect = io.BytesIO(SNAPSHOT).read
        self.validate = self.enterContext(patch.object(subprocess, "run"))
        self.popen = self.enterContext(patch.object(subprocess, "Popen"))
        self.process = self.popen.return_value.__enter__.return_value
        self.process.wait.return_value = 0
        self.process.stdin = MagicMock()
        self.process.stdin.close.side_effect = self.finish

    def finish(self) -> None:
        os.write(self.popen.call_args.kwargs["stdout"].fileno(), CIPHERTEXT)

    def invoke(self, cluster: str = "pantheon", mode: str = "snapshot",
               recipient: str = RECIPIENT) -> int:
        argv = ["backup", cluster, mode, "--recipient", recipient,
                "--destination", str(self.destination)]
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch("sys.argv", argv), contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            try:
                result = backup.main()
            except SystemExit as error:
                result = error.code
        if result:
            self.assertEqual(stdout.getvalue(), "")
            self.assertNotIn(TOKEN, stderr.getvalue())
            self.assertNotIn("c2VjcmV0", stderr.getvalue())
        else:
            self.assertEqual(stderr.getvalue(), "")
            self.assertEqual(stdout.getvalue(), f"Ciphertext SHA-256: {hashlib.sha256(CIPHERTEXT).hexdigest()}\n")
        return result

    def assert_clean(self) -> None:
        self.assertEqual(list(self.destination.parent.iterdir()), [])

    def test_snapshot(self) -> None:
        self.assertEqual(self.invoke(), 0)
        self.assertEqual(self.https.call_args.args, ("openbao.holdenitdown.net",))
        context = self.https.call_args.kwargs["context"]
        self.assertTrue(context.check_hostname)
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
        self.connection.request.assert_called_once_with(
            "GET", "/v1/sys/storage/raft/snapshot", headers={"X-Vault-Token": TOKEN},
        )
        for call in (self.validate.call_args, self.popen.call_args):
            self.assertEqual(call.args[0], ["age", "--encrypt", "--recipient", RECIPIENT])
            self.assertEqual(call.kwargs["env"], {"PATH": "/synthetic"})
            self.assertEqual(call.kwargs["stderr"], subprocess.DEVNULL)
        self.process.stdin.write.assert_called_once_with(SNAPSHOT)
        self.assertEqual(self.destination.read_bytes(), CIPHERTEXT)
        self.assertEqual(self.destination.stat().st_mode & 0o777, 0o600)
        self.assertEqual(list(self.destination.parent.iterdir()), [self.destination])

    def test_escrow(self) -> None:
        for cluster, host, key in (
            ("pantheon", "openbao.holdenitdown.net", "unseal-romulus"),
            ("romulus", "openbao-romulus.holdenitdown.net", "unseal-pantheon"),
        ):
            with self.subTest(cluster=cluster):
                self.response.read.side_effect = io.BytesIO(ESCROW).read
                self.assertEqual(self.invoke(cluster, "escrow"), 0)
                self.assertEqual(self.https.call_args.args, (host,))
                self.connection.request.assert_called_with(
                    "GET", f"/v1/transit/backup/{key}", headers={"X-Vault-Token": TOKEN},
                )
                self.process.stdin.write.assert_called_with(b"c2VjcmV0")
                self.destination.unlink()

    def test_invalid_inputs(self) -> None:
        self.assertEqual(self.invoke(cluster=TOKEN), 2)
        self.assertEqual(self.invoke(mode="pulumi"), 2)
        self.assertEqual(self.invoke(recipient=TOKEN), 1)
        self.validate.assert_not_called()
        self.validate.side_effect = subprocess.CalledProcessError(1, TOKEN)
        self.assertEqual(self.invoke(), 1)
        self.validate.assert_called_once()
        del os.environ["BAO_TOKEN"]
        self.assertEqual(self.invoke(), 1)
        self.https.assert_not_called()
        self.assert_clean()

    def test_redirect_and_denial(self) -> None:
        for status in (307, 403):
            self.response.status = status
            self.assertEqual(self.invoke(), 1)
            self.response.read.assert_not_called()
            self.assert_clean()
        self.assertEqual(self.connection.request.call_count, 2)
        self.assertEqual(self.connection.close.call_count, 2)

    def test_invalid_or_partial_response(self) -> None:
        for mode, body in (("snapshot", SNAPSHOT[:-1]), ("snapshot", b"<html>"),
                           ("escrow", b'{"data":{}}'), ("escrow", b'{"data":{"backup":"!"}}')):
            self.response.read.side_effect = io.BytesIO(body).read
            self.assertEqual(self.invoke(mode=mode), 1)
            self.assert_clean()
        self.response.read.side_effect = [SNAPSHOT, OSError(TOKEN)]
        self.assertEqual(self.invoke(), 1)
        self.process.kill.assert_called()
        self.assert_clean()

    def test_invalid_raft_archive(self) -> None:
        for body in (
            gzip.compress(b"not a Raft snapshot"),
            archive(MEMBERS[:-1]),
            archive(MEMBERS[:-1] + [("SHA256SUMS.sealed", b"")]),
            archive(MEMBERS + [MEMBERS[0]]),
            archive(MEMBERS[:1] + [("state.bin", b"x" * len(STATE))] + MEMBERS[2:]),
            archive([("meta.json", META + b"\n")] + MEMBERS[1:]),
            archive(MEMBERS[:2] + [("SHA256SUMS", SUMS[0] * 2)] + MEMBERS[3:]),
            archive(MEMBERS[:2] + [("SHA256SUMS", SUMS[1])] + MEMBERS[3:]),
            archive(MEMBERS[:1] + [("../state.bin", STATE)] + MEMBERS[2:]),
            SNAPSHOT + gzip.compress(b"other"),
        ):
            self.response.read.side_effect = io.BytesIO(body).read
            self.assertEqual(self.invoke(), 1)
            self.assert_clean()

    def test_fragmented_snapshot_reversed_manifest(self) -> None:
        body = archive(MEMBERS[:2] + [("SHA256SUMS", b"".join(reversed(SUMS)))] + MEMBERS[3:])
        source = io.BytesIO(body)
        self.response.read.side_effect = lambda size: source.read(min(size, 13))
        self.assertEqual(self.invoke(), 0)
        self.assertEqual(b"".join(call.args[0] for call in self.process.stdin.write.call_args_list), body)

    def test_age_failure(self) -> None:
        self.process.wait.return_value = 1
        self.assertEqual(self.invoke(), 1)
        self.assert_clean()

    def test_interrupted(self) -> None:
        self.response.read.side_effect = KeyboardInterrupt
        self.assertEqual(self.invoke(), 1)
        self.process.kill.assert_called_once()
        self.connection.close.assert_called_once()
        self.assert_clean()

    def test_no_clobber(self) -> None:
        self.process.wait.side_effect = lambda **kwargs: self.destination.touch() or 0
        self.assertEqual(self.invoke(), 1)
        self.assertEqual(self.destination.read_bytes(), b"")
        self.assertEqual(self.invoke(), 1)
        self.https.assert_called_once()
        self.assertEqual(list(self.destination.parent.iterdir()), [self.destination])


if __name__ == "__main__":
    unittest.main()
