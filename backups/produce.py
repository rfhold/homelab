import argparse
import configparser
import hashlib
import json
import os
from datetime import datetime, timezone
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit
import zipfile


BAO = Path(__file__).resolve().parents[1] / "scripts/openbao-backup.py"
VAULTWARDEN = "vaultwarden-romulus"
DATASETS = [
    f"{kind}-{cluster}"
    for kind in ("openbao", "escrow")
    for cluster in ("pantheon", "romulus")
] + [VAULTWARDEN]


class Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        self.print_usage(sys.stderr)
        self.exit(2, "Invalid backup arguments.\n")


def environment() -> dict[str, str]:
    return {"PATH": os.environ["PATH"]}


def private_file(path: Path) -> str:
    info = path.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or not info.st_size:
        raise ValueError
    return str(path.resolve(strict=True))


def validate_destination(endpoint: str, bucket: str) -> None:
    url = urlsplit(endpoint)
    if (not re.fullmatch(r"https://[a-zA-Z0-9.-]+(:[0-9]+)?/?", endpoint)
            or not url.hostname or url.port == 0
            or not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", bucket)
            or ".." in bucket):
        raise ValueError


def digest(path: Path) -> str:
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def aws_environment(path: Path) -> dict[str, str]:
    credentials = configparser.ConfigParser(interpolation=None)
    with open(private_file(path)) as source:
        credentials.read_file(source)
    profile = credentials["default"]
    required = {"aws_access_key_id", "aws_secret_access_key"}
    if (not required <= set(profile) <= required | {"aws_session_token"}
            or not all(profile.values())):
        raise ValueError
    return {
        **environment(),
        **{name.upper(): value for name, value in profile.items()},
        "AWS_CONFIG_FILE": os.devnull,
        "AWS_SHARED_CREDENTIALS_FILE": os.devnull,
        "AWS_EC2_METADATA_DISABLED": "true",
        "BOTO_CONFIG": os.devnull,
        "AWS_PAGER": "",
    }


def publish(args: argparse.Namespace, env: dict[str, str], ciphertext: Path, stamp: str) -> str:
    with ciphertext.open("rb") as source:
        if source.readline(64) != b"age-encryption.org/v1\n" or not source.read(1):
            raise ValueError
    checksum = digest(ciphertext)
    key = f"{args.dataset}/{stamp}-{checksum}.age"

    def aws(operation: str, *options: str) -> None:
        subprocess.run(
            ["aws", "--endpoint-url", args.endpoint, "--region", args.region,
             "s3api", operation, "--bucket", args.bucket, "--key", key, *options],
            env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, check=True, timeout=3600,
        )

    aws("put-object", "--if-none-match", "*", "--body", str(ciphertext))
    retrieved = ciphertext.with_name("retrieved.age")
    aws("get-object", str(retrieved))
    if digest(retrieved) != checksum:
        raise ValueError
    return key


def openbao(dataset: str, inputs: Path, recipient: str, output: Path) -> None:
    kind, cluster = dataset.split("-")
    token = Path(private_file(inputs / "token")).read_text().strip()
    subprocess.run(
        [sys.executable, "-IB", str(BAO), cluster, "snapshot" if kind == "openbao" else "escrow",
         "--recipient", recipient, "--destination", str(output)],
        env={**environment(), "BAO_TOKEN": token}, stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=1800,
    )


def database(archive: zipfile.ZipFile, inputs: Path, settings: dict) -> None:
    env = {
        **environment(),
        "PGHOST": settings["host"],
        "PGPORT": str(settings["port"]),
        "PGDATABASE": settings["database"],
        "PGUSER": settings["user"],
        "PGPASSFILE": private_file(inputs / "pgpass"),
        "PGSSLMODE": "verify-full",
        "PGSSLROOTCERT": str((inputs / "postgres-ca.pem").resolve(strict=True)),
        "PGCONNECT_TIMEOUT": "15",
    }
    with subprocess.Popen(
        ["pg_dump", "--no-password", "--format=custom"], env=env, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    ) as process:
        try:
            with archive.open("database.dump", "w", force_zip64=True) as dump:
                if process.stdout.read(5) != b"PGDMP":
                    raise ValueError
                dump.write(b"PGDMP")
                shutil.copyfileobj(process.stdout, dump)
            if process.wait(timeout=60):
                raise ValueError
        except BaseException:
            process.kill()
            raise


def add_data(archive: zipfile.ZipFile, directory: Path, prefix: str = "data") -> None:
    archive.write(directory, prefix)
    for entry in directory.iterdir():
        mode = entry.lstat().st_mode
        name = f"{prefix}/{entry.name}"
        if stat.S_ISDIR(mode):
            add_data(archive, entry, name)
        elif stat.S_ISREG(mode):
            archive.write(entry, name)
        else:
            raise ValueError


def vaultwarden(inputs: Path, recipient: str, output: Path, data: Path, stamp: str) -> None:
    settings = json.loads((inputs / "postgres.json").read_bytes())
    restore = json.loads(Path(private_file(inputs / "restore.json")).read_bytes())
    for field in ("applicationVersion", "postgresVersion", "domain"):
        if not isinstance(restore[field], str) or not restore[field].strip():
            raise ValueError
    if not isinstance(restore["configuration"], dict) or not restore["configuration"]:
        raise ValueError
    if not re.fullmatch(r"[a-zA-Z0-9.-]+", settings["host"]) or not 1 <= settings["port"] <= 65535:
        raise ValueError
    for field in ("database", "user"):
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", settings[field]):
            raise ValueError
    if data is None or data.is_symlink() or not data.is_dir():
        raise ValueError
    if output.is_relative_to(data.resolve()) or inputs.resolve().is_relative_to(data.resolve()):
        raise ValueError
    key = data / "rsa_key.pem"
    if not stat.S_ISREG(key.lstat().st_mode) or not key.stat().st_size:
        raise ValueError
    if not sys.stdin.isatty() or input(
        "Confirm all Romulus Vaultwarden writers are stopped and will stay stopped "
        "until exit, and /data is mounted read-only. Type vaultwarden-romulus: "
    ) != VAULTWARDEN:
        raise ValueError
    with output.open("xb") as sink, subprocess.Popen(
        ["age", "--encrypt", "--recipient", recipient], env=environment(),
        stdin=subprocess.PIPE, stdout=sink, stderr=subprocess.DEVNULL,
    ) as process:
        try:
            with zipfile.ZipFile(process.stdin, "w") as archive:
                archive.writestr("restore.json", json.dumps({
                    **restore, "dataset": VAULTWARDEN, "startedAt": stamp,
                    "database": settings["database"], "format": "pg_dump custom",
                }))
                database(archive, inputs, settings)
                add_data(archive, data)
            process.stdin.close()
            if process.wait(timeout=60):
                raise ValueError
        except BaseException:
            process.kill()
            raise


def produce(args: argparse.Namespace) -> str:
    validate_destination(args.endpoint, args.bucket)
    inputs = args.inputs.resolve(strict=True) / args.dataset
    recipient = (inputs / "recipient").read_text().strip()
    if not (re.fullmatch(r"age1[023456789acdefghjklmnpqrstuvwxyz]{58}", recipient)
            or (args.dataset == VAULTWARDEN
                and re.fullmatch(r"age1pq1[023456789acdefghjklmnpqrstuvwxyz]{1952}", recipient))):
        raise ValueError
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", args.region):
        raise ValueError
    env = aws_environment(inputs / "aws")
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    with tempfile.TemporaryDirectory() as directory:
        output = Path(directory).resolve() / "backup.age"
        if args.dataset == VAULTWARDEN:
            vaultwarden(inputs, recipient, output, args.data, stamp)
        elif args.data is not None:
            raise ValueError
        else:
            openbao(args.dataset, inputs, recipient, output)
        return publish(args, env, output, stamp)


def main() -> int:
    parser = Parser(description="Create and verify one encrypted backup.", allow_abbrev=False)
    parser.add_argument("dataset", choices=DATASETS)
    parser.add_argument("--inputs", required=True, type=Path)
    parser.add_argument("--endpoint", required=True)
    parser.add_argument("--bucket", required=True)
    parser.add_argument("--region", required=True)
    parser.add_argument("--data", type=Path, help="Read-only Vaultwarden /data mount")
    args = parser.parse_args()
    try:
        print(produce(args))
    except (Exception, KeyboardInterrupt):
        print("Backup failed or upload unverified. Check inputs, source and destination.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
