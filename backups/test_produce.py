import argparse
import io
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

import produce

AGE = shutil.which("age")
KEYGEN = shutil.which("age-keygen")


class ProducerTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.data = self.root / "data"
        self.data.mkdir()
        for name in ("rsa_key.pem", "sends/item", "attachments/item"):
            path = self.data / name
            path.parent.mkdir(exist_ok=True)
            path.write_bytes(b"synthetic")
        self.args = argparse.Namespace(
            dataset=produce.VAULTWARDEN, data=self.data, inputs=self.root,
            bucket="test-bucket", endpoint="https://storage.invalid:9000", region="us-east-1",
        )
        self.inputs = self.root / self.args.dataset
        self.inputs.mkdir()
        for name in ("aws", "pgpass", "postgres-ca.pem", "token"):
            (self.inputs / name).write_text("synthetic")
            (self.inputs / name).chmod(0o600)
        (self.inputs / "aws").write_text(
            "[default]\naws_access_key_id=synthetic\naws_secret_access_key=dedicated\n"
        )
        (self.inputs / "recipient").write_text("age1" + "a" * 58)
        (self.inputs / "postgres.json").write_text(json.dumps({
            "host": "db.invalid", "port": 5432, "user": "backup", "database": "vaultwarden",
        }))
        (self.inputs / "restore.json").write_text(json.dumps({
            "domain": "example.invalid", "applicationVersion": "1.2.3",
            "postgresVersion": "17", "configuration": {"smtp": "disabled"},
        }))
        (self.inputs / "restore.json").chmod(0o600)
        self.tool("age", """
assert 'PGPASSFILE' not in os.environ
sys.stdout.buffer.write(b'age-encryption.org/v1\\n' + sys.stdin.buffer.read())
""")
        self.tool("pg_dump", """
assert os.environ['PGSSLMODE'] == 'verify-full'
assert os.environ['PGDATABASE'] == 'vaultwarden'
assert 'PGPASSFILE' in os.environ
sys.stdout.buffer.write(b'PGDMPsynthetic')
""")
        self.enterContext(patch.dict(os.environ, {
            "PATH": str(self.root), "BAO_TOKEN": "ambient", "AWS_SECRET_ACCESS_KEY": "ambient",
        }))
        self.enterContext(patch("builtins.input", return_value=produce.VAULTWARDEN))
        self.enterContext(patch.object(sys.stdin, "isatty", return_value=True))
        self.run_mock = self.enterContext(patch("produce.subprocess.run", side_effect=self.aws))
        self.corrupt = False

    def tool(self, name: str, body: str) -> None:
        tool = self.root / name
        tool.write_text(f"#!{sys.executable} -IB\n" + """
import os, sys
assert not {'BAO_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'AWS_SHARED_CREDENTIALS_FILE'} & os.environ.keys()
""" + body)
        tool.chmod(0o700)

    def aws(self, command: list[str], **options: object) -> None:
        self.assertEqual(command[:6], [
            "aws", "--endpoint-url", self.args.endpoint, "--region", self.args.region, "s3api",
        ])
        self.assertEqual(command[7:9], ["--bucket", self.args.bucket])
        self.assertTrue(options["check"])
        self.assertEqual(options["env"]["AWS_SHARED_CREDENTIALS_FILE"], os.devnull)
        self.assertEqual(options["env"]["AWS_SECRET_ACCESS_KEY"], "dedicated")
        for name in ("BAO_TOKEN", "PGPASSFILE"):
            self.assertNotIn(name, options["env"])
        if command[6] == "put-object":
            self.assertEqual(command[11:14], ["--if-none-match", "*", "--body"])
            self.upload = Path(command[-1]).read_bytes()
            self.key = command[10]
        else:
            self.assertEqual(command[6], "get-object")
            self.assertEqual(command[10], self.key)
            Path(command[-1]).write_bytes(b"corrupt" if self.corrupt else self.upload)

    def test_archive_and_readback(self) -> None:
        key = produce.produce(self.args)
        self.assertEqual(key, self.key)
        self.assertRegex(key, r"^vaultwarden-romulus/\d{8}T\d{6}Z-[a-f0-9]{64}\.age$")
        self.assertEqual(self.run_mock.call_count, 2)
        with zipfile.ZipFile(io.BytesIO(self.upload.split(b"\n", 1)[1])) as archive:
            self.assertEqual(archive.read("database.dump"), b"PGDMPsynthetic")
            for name in ("rsa_key.pem", "sends/item", "attachments/item"):
                self.assertEqual(archive.read(f"data/{name}"), b"synthetic")
            restore = json.loads(archive.read("restore.json"))
            self.assertEqual(restore["applicationVersion"], "1.2.3")
            self.assertEqual(restore["configuration"], {"smtp": "disabled"})

    def test_mismatch(self) -> None:
        self.corrupt = True
        with self.assertRaises(ValueError):
            produce.produce(self.args)

    def test_hybrid_recipient(self) -> None:
        (self.inputs / "recipient").write_text("age1pq1" + "a" * 1952)
        self.assertEqual(produce.produce(self.args), self.key)
        self.args.dataset = "openbao-pantheon"
        self.args.data = None
        self.inputs.rename(self.root / self.args.dataset)
        with self.assertRaises(ValueError):
            produce.produce(self.args)

    @unittest.skipUnless(AGE and KEYGEN, "requires age and age-keygen")
    def test_real_encryption(self) -> None:
        identity = self.root / "identity"
        (self.root / "age").unlink()
        (self.root / "age").symlink_to(AGE)
        with subprocess.Popen([KEYGEN, "-o", identity], stderr=subprocess.DEVNULL) as keygen:
            self.assertEqual(keygen.wait(), 0)
        with subprocess.Popen([KEYGEN, "-y", identity], stdout=subprocess.PIPE) as derive:
            recipient = derive.communicate()[0]
            self.assertEqual(derive.returncode, 0)
        (self.inputs / "recipient").write_bytes(recipient)
        produce.produce(self.args)
        self.assertNotIn(b"PGDMPsynthetic", self.upload)
        with subprocess.Popen([AGE, "-d", "-i", identity], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as age:
            payload = age.communicate(self.upload)[0]
            self.assertEqual(age.returncode, 0)
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            self.assertEqual(archive.read("database.dump"), b"PGDMPsynthetic")
            self.assertEqual(archive.read("data/attachments/item"), b"synthetic")

    def test_conditional_put_failure(self) -> None:
        self.run_mock.side_effect = subprocess.CalledProcessError(1, "aws")
        with self.assertRaises(subprocess.CalledProcessError):
            produce.produce(self.args)
        self.run_mock.assert_called_once()
        self.assertEqual(self.run_mock.call_args.args[0][11:13], ["--if-none-match", "*"])

    def test_missing_dedicated_credential(self) -> None:
        (self.inputs / "aws").write_text("[default]\naws_access_key_id=synthetic\n")
        with self.assertRaises(ValueError):
            produce.produce(self.args)
        self.run_mock.assert_not_called()

    def test_no_upload_after_dump_failure(self) -> None:
        self.tool("pg_dump", "sys.stdout.buffer.write(b'PGDMPpartial')\nsys.exit(1)")
        with self.assertRaises(ValueError):
            produce.produce(self.args)
        self.run_mock.assert_not_called()

    def test_no_upload_after_age_failure(self) -> None:
        self.tool("age", "sys.stdin.buffer.read()\nsys.exit(1)")
        with self.assertRaises(ValueError):
            produce.produce(self.args)
        self.run_mock.assert_not_called()

    def test_symlink_rejected(self) -> None:
        (self.data / "link").symlink_to(self.inputs)
        with self.assertRaises(ValueError):
            produce.produce(self.args)
        self.run_mock.assert_not_called()

    def test_requires_operator(self) -> None:
        with patch.object(sys.stdin, "isatty", return_value=False), self.assertRaises(ValueError):
            produce.produce(self.args)
        with patch("builtins.input", return_value="no"), self.assertRaises(ValueError):
            produce.produce(self.args)
        self.run_mock.assert_not_called()

    def test_invalid_inputs(self) -> None:
        for endpoint in ("http://storage.invalid", "https://user@storage.invalid", "https://host/path"):
            with self.assertRaises(ValueError):
                produce.validate_destination(endpoint, self.args.bucket)
        (self.inputs / "aws").chmod(0o644)
        with self.assertRaises(ValueError):
            produce.produce(self.args)
        self.run_mock.assert_not_called()

    def test_openbao_subprocess_contract(self) -> None:
        self.run_mock.side_effect = subprocess.CalledProcessError(1, "helper")
        self.args.data = None
        for dataset in produce.DATASETS[:-1]:
            self.args.dataset = dataset
            self.inputs = self.inputs.rename(self.root / dataset)
            with self.assertRaises(subprocess.CalledProcessError):
                produce.produce(self.args)
            command = self.run_mock.call_args.args[0]
            kind, cluster = dataset.split("-")
            self.assertEqual(command[2:5], [
                str(produce.BAO), cluster, "escrow" if kind == "escrow" else "snapshot",
            ])
            self.assertEqual(self.run_mock.call_args.kwargs["env"], {
                "PATH": str(self.root), "BAO_TOKEN": "synthetic",
            })
        self.assertEqual(self.run_mock.call_count, 4)
