import argparse
import ctypes
import errno
import hashlib
import json
import os
import plistlib
import re
import stat
import subprocess
import sys
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Iterator
from urllib.parse import urlsplit
from uuid import UUID, uuid4


REGISTRY = Path(__file__).with_name("drives.json")
MARKER = ".homelab-drive"
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
CREATE = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
STAMP = "%Y%m%dT%H%M%SZ"
MAX_AGE = {"openbao-pantheon": 12, "openbao-romulus": 12, "vaultwarden-romulus": 168}
ERRORS = (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError)


def require(condition: object, message: str) -> None:
    if not condition:
        raise ValueError(message)


def registry() -> dict:
    data = json.loads(REGISTRY.read_bytes())
    drives = {}
    seen = set()
    for name, config in data["drives"].items():
        uid = str(UUID(config["partitionUuid"]))
        datasets = data["profiles"][config["profile"]]
        reserve = config["reserveGiB"]
        require(uid not in seen and re.fullmatch("[a-z0-9-]+", name), "invalid drive registry")
        require(type(reserve) is int and reserve >= 0, "invalid reserve")
        require(isinstance(datasets, list) and datasets and all(
            re.fullmatch("[a-z0-9][a-z0-9-]*", d) for d in datasets
        ), "invalid profile")
        drives[name] = (uid, datasets, reserve << 30)
        seen.add(uid)
    return drives


def mounted() -> Iterator[tuple[str, str, int]]:
    if sys.platform == "darwin":
        def diskutil(action: str, *args: str) -> dict:
            return plistlib.loads(subprocess.check_output(["diskutil", action, "-plist", *args]))

        for disk in diskutil("list")["AllDisksAndPartitions"]:
            for part in disk.get("Partitions", []):
                if not part.get("MountPoint"):
                    continue
                info = diskutil("info", part["DeviceIdentifier"])
                if info.get("FilesystemType") == "exfat" and info.get("MountPoint") and info.get("DiskUUID"):
                    mount = info["MountPoint"]
                    device = os.stat(mount, follow_symlinks=False).st_dev
                    check = diskutil("info", mount)
                    require(check.get("DiskUUID") == info["DiskUUID"] and check.get("MountPoint") == mount,
                            "mount changed")
                    yield str(UUID(info["DiskUUID"])), mount, device
    elif sys.platform.startswith("linux"):
        rows = subprocess.check_output([
            "findmnt", "--json", "--list", "--output", "TARGET,FSTYPE,PARTUUID,FSROOT,MAJ:MIN"
        ])
        for row in json.loads(rows)["filesystems"]:
            if row["fstype"] == "exfat" and row["fsroot"] == "/" and row.get("partuuid"):
                major, minor = map(int, row["maj:min"].split(":"))
                try:
                    uid = str(UUID(row["partuuid"]))
                except ValueError:
                    continue
                yield uid, row["target"], os.makedev(major, minor)
    else:
        raise ValueError("unsupported host")


@contextmanager
def pinned(path: str, device: int) -> Iterator[int]:
    require(path.startswith("/") and ".." not in Path(path).parts and path != "/", "invalid mount")
    fd = os.open("/", DIRECTORY)
    try:
        for part in Path(path).parts[1:]:
            child = os.open(part, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        require(os.fstat(fd).st_dev == device != os.stat("..", dir_fd=fd).st_dev, "mount changed")
        yield fd
    finally:
        os.close(fd)


@contextmanager
def folder(parent: int, name: str) -> Iterator[int]:
    try:
        os.mkdir(name, 0o700, dir_fd=parent)
    except FileExistsError:
        pass
    fd = os.open(name, DIRECTORY, dir_fd=parent)
    try:
        require(os.fstat(fd).st_dev == os.fstat(parent).st_dev, "unexpected nested mount")
        yield fd
    finally:
        os.close(fd)


def regular(root: int, name: str) -> int:
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=root)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_dev != os.fstat(root).st_dev or info.st_nlink != 1:
        os.close(fd)
        raise ValueError("unsafe file")
    return fd


def marker(root: int, name: str, uid: str, enroll: bool) -> None:
    expected = f"homelab-v1 {name} {uid}\n".encode()
    if enroll:
        with os.fdopen(os.open(MARKER, CREATE, 0o600, dir_fd=root), "wb") as output:
            output.write(expected)
            output.flush()
            os.fsync(output.fileno())
    with os.fdopen(regular(root, MARKER), "rb") as source:
        require(source.read(len(expected) + 1) == expected, "wrong marker")


def publish(folder_fd: int, temp: str, final: str) -> None:
    libc = ctypes.CDLL(None, use_errno=True)
    mac = sys.platform == "darwin"
    rename = getattr(libc, "renameatx_np" if mac else "renameat2", None)
    require(rename, "exclusive rename unavailable")
    rename_excl, rename_noreplace = 4, 1
    if rename(folder_fd, temp.encode(), folder_fd, final.encode(), rename_excl if mac else rename_noreplace):
        code = ctypes.get_errno()
        if code not in (errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS):
            raise OSError(code, "exclusive rename failed")
        publish_copy(folder_fd, temp, final)


def publish_copy(fd: int, temp: str, final: str) -> None:
    with os.fdopen(regular(fd, temp), "rb") as source:
        with os.fdopen(os.open(final, CREATE, 0o600, dir_fd=fd), "wb") as output:
            try:
                while block := source.read(1024 * 1024):
                    output.write(block)
                output.flush()
                os.fsync(output.fileno())
                with os.fdopen(regular(fd, final), "rb") as check:
                    require(os.path.samestat(os.fstat(output.fileno()), os.fstat(check.fileno())), "file changed")
                    require(hashlib.file_digest(check, "sha256").hexdigest() == final[17:-4], "copy hash mismatch")
            except BaseException:
                if os.path.samestat(os.fstat(output.fileno()), os.stat(final, dir_fd=fd, follow_symlinks=False)):
                    os.unlink(final, dir_fd=fd)
                raise
        if os.path.samestat(os.fstat(source.fileno()), os.stat(temp, dir_fd=fd, follow_symlinks=False)):
            os.unlink(temp, dir_fd=fd)


def free(fd: int) -> int:
    stats = os.fstatvfs(fd)
    return stats.f_bavail * stats.f_frsize


def reader_env() -> dict[str, str]:
    return {"PATH": os.environ["PATH"], "HOME": os.environ["HOME"],
            "AWS_PROFILE": "homelab-backup-read", "AWS_EC2_METADATA_DISABLED": "true",
            "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS": "true", "BOTO_CONFIG": os.devnull}


@contextmanager
def staging(fd: int, name: str) -> Iterator[int]:
    temp = f".{uuid4()}.partial"
    handle = os.open(temp, CREATE, 0o600, dir_fd=fd)
    try:
        yield handle
        os.fsync(handle)
        with os.fdopen(regular(fd, temp), "rb") as source:
            require(os.path.samestat(os.fstat(handle), os.fstat(source.fileno())), "temporary file changed")
            require(hashlib.file_digest(source, "sha256").hexdigest() == name[17:-4], "download hash mismatch")
        publish(fd, temp, name)
    except BaseException:
        if os.path.samestat(os.fstat(handle), os.stat(temp, dir_fd=fd, follow_symlinks=False)):
            os.unlink(temp, dir_fd=fd)
        raise
    finally:
        os.close(handle)


def copy(fd: int, aws: list[str], bucket: str, key: str, size: int, reserve: int) -> None:
    name = key.split("/")[1]
    digest = name[17:-4]
    try:
        existing = regular(fd, name)
    except FileNotFoundError:
        pass
    else:
        with os.fdopen(existing, "rb") as source:
            require(os.fstat(source.fileno()).st_size == size and
                    hashlib.file_digest(source, "sha256").hexdigest() == digest, "existing hash mismatch")
        return
    block = os.fstatvfs(fd).f_frsize
    require(free(fd) >= reserve + 2 * ((size + block - 1) // block) * block, "low space")
    with staging(fd, name) as handle, os.fdopen(handle, "wb", closefd=False) as output:
        command = [*aws, "s3", "cp", f"s3://{bucket}/{key}", "-", "--only-show-errors"]
        with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=reader_env()) as proc:
            remaining = size
            while chunk := proc.stdout.read(1024 * 1024):
                if remaining == size:
                    require(chunk.startswith(b"age-encryption.org/v1\n"), "unexpected backup format")
                remaining -= len(chunk)
                require(remaining >= 0, "unexpected size")
                require(free(fd) >= reserve + len(chunk), "low space")
                output.write(chunk)
            require(proc.wait() == 0 and remaining == 0, "incomplete download")


def sync(root: int, name: str, datasets: list[str], reserve: int, args: argparse.Namespace) -> bool:
    aws = ["aws", "--endpoint-url", args.endpoint, "--no-cli-pager"]
    ok = True
    with folder(root, "homelab-backups") as base:
        for dataset in datasets:
            latest = None
            try:
                listing = subprocess.check_output([
                    *aws, "s3api", "list-objects-v2", "--bucket", args.bucket,
                    "--prefix", dataset + "/", "--output", "json"
                ], stderr=subprocess.DEVNULL, env=reader_env(), timeout=120)
                with folder(base, dataset) as fd:
                    for item in sorted(json.loads(listing).get("Contents", []),
                                       key=lambda obj: obj["Key"], reverse=True):
                        key, size = item["Key"], item["Size"]
                        require(re.fullmatch(dataset + r"/\d{8}T\d{6}Z-[0-9a-f]{64}\.age", key)
                                and type(size) is int and size > 0, "unexpected object")
                        when = datetime.strptime(key.split("/")[1][:16], STAMP).replace(tzinfo=UTC)
                        require(when <= datetime.now(UTC) + timedelta(minutes=5), "future timestamp")
                        copy(fd, aws, args.bucket, key, size, reserve)
                        latest = latest or when
                    require(latest, "no backups")
                    if dataset in MAX_AGE:
                        require(datetime.now(UTC) - latest <= timedelta(hours=MAX_AGE[dataset]), "stale backup")
            except ERRORS as error:
                print(name, dataset, error if type(error) is ValueError else type(error).__name__, file=sys.stderr)
                ok = False
            if latest:
                print(name, dataset, "latest", latest.strftime(STAMP),
                      "age_hours", round((datetime.now(UTC) - latest).total_seconds() / 3600, 1))
    available = free(root)
    print(name, "free_bytes", available, "reserve_bytes", reserve)
    require(available > reserve, "low space")
    return ok


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(required=True, dest="action")
    commands.add_parser("list")
    enroll = commands.add_parser("enroll")
    enroll.add_argument("name")
    enroll.add_argument("mount")
    pull = commands.add_parser("sync")
    pull.add_argument("--endpoint", required=True)
    pull.add_argument("--bucket", required=True)
    args = parser.parse_args(argv)
    if args.action == "sync":
        url = urlsplit(args.endpoint)
        if (url.scheme != "https" or not url.hostname or url.username is not None or url.query
                or url.fragment or not re.fullmatch("[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", args.bucket)):
            parser.error("expected HTTPS endpoint and bucket name")
    drives = registry()
    mounts = list(mounted())
    if args.action == "list":
        approved = {uid for uid, _, _ in drives.values()}
        for uid, path, _ in mounts:
            if uid not in approved:
                print("unregistered", uid, path)
    if args.action == "enroll" and args.name not in drives:
        parser.error("unknown drive")
    ok = True
    for name, (uid, datasets, reserve) in drives.items():
        if args.action == "enroll" and name != args.name:
            continue
        matches = [(path, dev) for part, path, dev in mounts if part == uid]
        if not matches and args.action != "enroll":
            print(name, uid, "absent")
            continue
        try:
            require(len(matches) == 1, "missing or ambiguous mount")
            path, device = matches[0]
            enrolling = args.action == "enroll"
            require(not enrolling or args.mount == path, "wrong mount path")
            with pinned(path, device) as root:
                require([m for m in mounted() if m[0] == uid] == [(uid, path, device)], "mount changed")
                print(name, uid, path)
                marker(root, name, uid, enrolling)
                print(name, "enrolled")
                if args.action == "sync":
                    ok &= sync(root, name, datasets, reserve, args)
        except ERRORS as error:
            print(name, error, file=sys.stderr)
            ok = False
    return int(not ok)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except ERRORS as error:
        sys.exit(type(error).__name__)
