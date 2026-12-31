import argparse
import base64
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import signal
import ssl
import subprocess
import sys
import tarfile
import tempfile
from types import FrameType
from typing import BinaryIO, Iterator
import zlib


TARGETS = {
    "pantheon": ("openbao.holdenitdown.net", "unseal-romulus"),
    "romulus": ("openbao-romulus.holdenitdown.net", "unseal-pantheon"),
}
CHUNK = 65536
MAX_ESCROW = 16 * 1024 * 1024


class Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        self.print_usage(sys.stderr)
        self.exit(2, "Invalid backup arguments.\n")


def snapshot_blocks(response: http.client.HTTPResponse, sink: BinaryIO) -> Iterator[bytes]:
    check = zlib.decompressobj(16 + zlib.MAX_WBITS)
    while block := response.read(CHUNK):
        sink.write(block)
        while block:
            data = check.decompress(block, CHUNK)
            if check.unused_data:
                raise ValueError
            if data:
                yield data
            block = check.unconsumed_tail
    if not check.eof or response.length:
        raise ValueError


def snapshot(response: http.client.HTTPResponse, sink: BinaryIO) -> None:
    blocks = snapshot_blocks(response, sink)
    buffer = bytearray()

    def read(size: int) -> bytes:
        while len(buffer) < size:
            buffer.extend(next(blocks))
        data = bytes(buffer[:size])
        del buffer[:size]
        return data

    def padding(size: int) -> None:
        if any(read(-size % tarfile.BLOCKSIZE)):
            raise ValueError

    def header() -> tarfile.TarInfo:
        return tarfile.TarInfo.frombuf(read(tarfile.BLOCKSIZE), "ascii", "strict")

    sums = []
    state_size = None
    for name in ("meta.json", "state.bin", "SHA256SUMS", "SHA256SUMS.sealed"):
        member = header()
        if name == "state.bin" and member.type == tarfile.XHDTYPE:
            if not 0 < member.size <= 64:
                raise ValueError
            record = read(member.size)
            if record != f"{member.size} size={state_size}\n".encode("ascii"):
                raise ValueError
            padding(member.size)
            member = header()
            member.size = state_size
        if member.type != tarfile.REGTYPE or member.name != name or member.size <= 0:
            raise ValueError
        if name == "state.bin":
            if member.size != state_size:
                raise ValueError
            digest = hashlib.sha256()
            remaining = member.size
            while remaining:
                chunk = read(min(CHUNK, remaining))
                digest.update(chunk)
                remaining -= len(chunk)
            sums.append(f"{digest.hexdigest()}  state.bin\n".encode("ascii"))
        else:
            if member.size > CHUNK:
                raise ValueError
            data = read(member.size)
            if name == "meta.json":
                state_size = json.loads(data)["Size"]
                if type(state_size) is not int or state_size <= 0:
                    raise ValueError
                sums.append(f"{hashlib.sha256(data).hexdigest()}  meta.json\n".encode("ascii"))
            elif name == "SHA256SUMS" and sorted(data.splitlines(keepends=True)) != sorted(sums):
                raise ValueError
        padding(member.size)
    if any(read(2 * tarfile.BLOCKSIZE)) or any(buffer) or any(any(block) for block in blocks):
        raise ValueError


def escrow(response: http.client.HTTPResponse, sink: BinaryIO) -> None:
    payload = response.read(MAX_ESCROW + 1)
    if len(payload) > MAX_ESCROW or response.length:
        raise ValueError
    backup = json.loads(payload)["data"]["backup"]
    if not isinstance(backup, str) or not base64.b64decode(backup, validate=True):
        raise ValueError
    sink.write(backup.encode("ascii"))


def transfer(cluster: str, mode: str, token: str, sink: BinaryIO) -> None:
    host, key = TARGETS[cluster]
    path, stream = {
        "snapshot": ("/v1/sys/storage/raft/snapshot", snapshot),
        "escrow": (f"/v1/transit/backup/{key}", escrow),
    }[mode]
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_default_certs()
    connection = http.client.HTTPSConnection(host, context=context, timeout=120)
    try:
        connection.request("GET", path, headers={"X-Vault-Token": token})
        with connection.getresponse() as response:
            if response.status != 200:
                raise ValueError
            stream(response, sink)
    finally:
        connection.close()


def backup(cluster: str, mode: str, recipient: str, destination: Path) -> str:
    token = os.environ["BAO_TOKEN"]
    if not re.fullmatch(r"[!-~]+", token) or os.path.lexists(destination):
        raise ValueError
    if not re.fullmatch(r"age1[023456789acdefghjklmnpqrstuvwxyz]{58}", recipient):
        raise ValueError
    command = ["age", "--encrypt", "--recipient", recipient]
    env = {"PATH": os.environ["PATH"]}
    subprocess.run(
        command, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, check=True, timeout=15,
    )
    with tempfile.NamedTemporaryFile(dir=destination.parent) as output:
        with subprocess.Popen(
            command, env=env, stdin=subprocess.PIPE, stdout=output, stderr=subprocess.DEVNULL,
        ) as process:
            try:
                transfer(cluster, mode, token, process.stdin)
                process.stdin.close()
                if process.wait(timeout=60):
                    raise ValueError
            except BaseException:
                process.kill()
                raise
        os.fsync(output.fileno())
        output.seek(0)
        if output.readline(64) != b"age-encryption.org/v1\n":
            raise ValueError
        output.seek(0)
        digest = hashlib.sha256()
        while block := output.read(CHUNK):
            digest.update(block)
        os.link(output.name, destination)
        return digest.hexdigest()


def main() -> int:
    parser = Parser(description="Encrypt one OpenBao backup using a short-lived BAO_TOKEN.",
                    allow_abbrev=False)
    parser.add_argument("cluster", choices=TARGETS)
    parser.add_argument("mode", choices=("snapshot", "escrow"))
    parser.add_argument("--recipient", required=True, help="Offline age X25519 public key")
    parser.add_argument("--destination", type=Path, required=True, help="Unused file in a trusted directory")
    args = parser.parse_args()
    try:
        digest = backup(args.cluster, args.mode, args.recipient, args.destination)
    except (Exception, KeyboardInterrupt):
        print("Backup failed. Check arguments, token, age, source and destination.", file=sys.stderr)
        return 1
    print(f"Ciphertext SHA-256: {digest}")
    return 0


def interrupt(signum: int, frame: FrameType | None) -> None:
    raise KeyboardInterrupt


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGHUP, interrupt)
    sys.exit(main())
