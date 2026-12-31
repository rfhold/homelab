"""Rehearse reciprocal Transit migration and recovery on disposable loopback Raft nodes."""

import base64
import hashlib
import http.client
import io
import json
import runpy
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import traceback
from contextlib import ExitStack
from pathlib import Path


def interrupt(*_) -> None:
    raise RuntimeError("interrupted")


class Node:
    def __init__(self, directory, name, binary, ports):
        self.name = name
        self.binary = binary
        self.directory = directory / name
        self.directory.mkdir()
        (self.directory / "raft").mkdir()
        self.port = next(ports)
        self.address = f"http://127.0.0.1:{self.port}"
        self.cluster = f"127.0.0.1:{next(ports)}"
        self.process = None
        self.root = None

    def stop(self) -> None:
        if self.process is None:
            return
        self.process.terminate()
        try:
            self.process.wait(timeout=4)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        self.process = None

    def start(self, provider=None, token=None, key=None) -> None:
        if self.process:
            raise RuntimeError("already running")
        config = {
            "disable_mlock": True,
            "api_addr": self.address,
            "cluster_addr": f"https://{self.cluster}",
            "listener": {"tcp": {
                "address": f"127.0.0.1:{self.port}",
                "cluster_address": self.cluster,
                "tls_disable": True,
            }},
            "storage": {"raft": {"path": str(self.directory / "raft"), "node_id": self.name}},
        }
        env = {"HOME": str(self.directory), "TMPDIR": str(self.directory)}
        if provider:
            config["seal"] = {"transit": {
                "address": provider.address,
                "key_name": key or f"unseal-{self.name}",
                "mount_path": "transit/",
            }}
            env["VAULT_TRANSIT_SEAL_TOKEN"] = token
        path = self.directory / "server.json"
        path.write_text(json.dumps(config))
        self.process = subprocess.Popen(
            [self.binary, "server", f"-config={path}"], cwd=self.directory, env=env,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        self.wait("reachable")

    def call(self, path, body=None, token=None, method=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=20)
        headers = {"X-Vault-Token": token} if token else {}
        if body is not None and not isinstance(body, bytes):
            body = json.dumps(body)
            headers["Content-Type"] = "application/json"
        try:
            conn.request(method or ("GET" if body is None else "POST"), "/v1/" + path, body, headers)
            response = conn.getresponse()
            raw = response.read()
            if path == "sys/health":
                return json.loads(raw) if response.status == 200 else {}
            if not 200 <= response.status < 300:
                raise RuntimeError(f"{self.name}: {path} HTTP {response.status}")
            if path == "sys/storage/raft/snapshot":
                return raw
            return json.loads(raw) if raw else {}
        except TimeoutError:
            raise RuntimeError(f"{self.name}: {path} timeout") from None
        finally:
            conn.close()

    def wait(self, state, cluster_id=None) -> None:
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise RuntimeError(f"{self.name}: server exited")
            try:
                health = self.call("sys/health")
                if state == "reachable" or (health and (not cluster_id or health.get("cluster_id") == cluster_id)):
                    return
            except (ConnectionError, TimeoutError):
                pass
            time.sleep(0.2)
        raise RuntimeError(f"{self.name}: timeout waiting for {state}")

    def initialize(self, auto=False) -> None:
        prefix = "recovery" if auto else "secret"
        result = self.call("sys/init", {prefix + "_shares": 1, prefix + "_threshold": 1}, method="PUT")
        self.root = result["root_token"]
        if not auto:
            self.share = result["keys_base64"][0]
            self.call("sys/unseal", {"key": self.share}, method="PUT")
        self.wait("active")

    def transit(self, consumer, backup=None) -> str:
        key = f"unseal-{consumer.name}"
        self.call("sys/mounts/transit", {"type": "transit"}, self.root)
        if backup:
            self.call(f"transit/restore/{key}", {"backup": backup}, self.root)
        else:
            self.call(f"transit/keys/{key}", {
                "exportable": True, "allow_plaintext_backup": True,
            }, self.root)
        policy = "\n".join(
            f'path "transit/{action}/{key}" {{ capabilities = ["update"] }}'
            for action in ("encrypt", "decrypt")
        )
        policy += '\npath "auth/token/lookup-self" { capabilities = ["read"] }'
        policy += '\npath "auth/token/renew-self" { capabilities = ["update"] }'
        self.call("sys/policies/acl/seal", {"policy": policy}, self.root)
        token = self.call("auth/token/create-orphan", {
            "policies": ["seal"], "period": "1h", "no_default_policy": True,
        }, self.root)["auth"]["client_token"]
        info = self.call("auth/token/lookup-self", token=token)["data"]
        if info["policies"] != ["seal"] or not info["orphan"] or info["period"] != 3600:
            raise RuntimeError("unexpected seal token properties")
        renewed = self.call("auth/token/renew-self", {}, token)["auth"]
        if not renewed["renewable"] or renewed["lease_duration"] <= 0:
            raise RuntimeError("seal token renewal failed")
        print(f"{self.name}: seal token lookup and renewal passed", flush=True)
        return token

    def migrate(self, provider, token) -> None:
        self.stop()
        self.start(provider, token)
        self.call("sys/unseal", {"key": self.share, "migrate": True}, method="PUT")
        self.wait("active")
        if self.call("sys/seal-status")["type"] != "transit":
            raise RuntimeError("unexpected seal")

    def verify(self, source=None) -> None:
        source = source or self
        result = self.call("transit/decrypt/probe", {"ciphertext": source.ciphertext}, source.root)
        if hashlib.sha256(base64.b64decode(result["data"]["plaintext"])).digest() != source.digest:
            raise RuntimeError("challenge mismatch")


def snapshot(host: Node) -> bytes:
    data = host.call("sys/storage/raft/snapshot", token=host.root)
    stream = io.BytesIO(data)
    stream.length = 0
    validate = runpy.run_path(str(Path(__file__).with_name("openbao-backup.py")))["snapshot"]
    validate(stream, io.BytesIO())
    return data


def drill(node) -> None:
    a, b = node("pantheon"), node("romulus")
    for host in (a, b):
        host.start()
        host.initialize()
    for host, peer in ((a, b), (b, a)):
        peer.token = host.transit(peer)
        peer.backup = host.call(f"transit/backup/unseal-{peer.name}", token=host.root)["data"]["backup"]
        host.call("transit/keys/probe", {}, host.root)
        challenge = secrets.token_bytes(32)
        host.digest = hashlib.sha256(challenge).digest()
        host.ciphertext = host.call("transit/encrypt/probe", {
            "plaintext": base64.b64encode(challenge).decode(),
        }, host.root)["data"]["ciphertext"]
    original = node("shamir-clone")
    original.start()
    original.initialize()
    original.call("sys/storage/raft/snapshot-force", snapshot(a), original.root)
    deadline = time.monotonic() + 20
    while not original.call("sys/seal-status")["sealed"]:
        if time.monotonic() > deadline:
            raise RuntimeError("restore did not seal clone")
        time.sleep(0.2)
    original.call("sys/unseal", {"key": a.share}, method="PUT")
    original.wait("active", a.call("sys/health")["cluster_id"])
    original.verify(a)
    original.stop()
    print("Shamir snapshot restore passed", flush=True)
    for host, peer in ((a, b), (b, a)):
        host.migrate(peer, host.token)
        host.verify()
        print(f"{host.name}: Shamir to Transit passed", flush=True)

    for host in (a, b):
        host.cluster_id = host.call("sys/health")["cluster_id"]
        host.snapshot = snapshot(host)
    for first, second in ((a, b), (b, a)):
        first.stop()
        second.stop()
        rescue = node("rescue-" + first.name)
        rescue.start()
        rescue.initialize()
        temporary = rescue.transit(first, first.backup)
        first.start(rescue, temporary)
        first.wait("active")
        first.verify()
        second.start(first, second.token)
        second.wait("active")
        second.verify()
        first.stop()
        rescue.stop()
        first.start(second, first.token)
        first.wait("active")
        first.verify()
        print(f"{first.name} first: cold start and return to peer passed", flush=True)

        first.stop()
        second.stop()
        rescue.start()
        rescue.call("sys/unseal", {"key": rescue.share}, method="PUT")
        rescue.wait("active")
        clones = []
        provider = rescue
        for source in (first, second):
            clone = node(f"clone-{first.name}-{source.name}")
            token = temporary if source is first else source.token
            clone.start(provider, token, f"unseal-{source.name}")
            clone.initialize(auto=True)
            clone.call("sys/storage/raft/snapshot-force", source.snapshot, clone.root)
            clone.wait("active", source.cluster_id)
            clone.verify(source)
            clones.append(clone)
            provider = clone
        rescue.stop()
        for clone, source, peer in ((clones[0], first, clones[1]), (clones[1], second, clones[0])):
            clone.stop()
            clone.start(peer, source.token, f"unseal-{source.name}")
            clone.wait("active", source.cluster_id)
            clone.verify(source)
        for clone in clones:
            clone.stop()
        print(f"{first.name} first: both snapshot restores and restarts passed", flush=True)


def main() -> None:
    if len(sys.argv) != 1:
        raise RuntimeError("no arguments accepted")
    binary = shutil.which("bao")
    if not binary:
        raise RuntimeError("bao missing from PATH")
    version = subprocess.check_output([binary, "version"], env={}, stderr=subprocess.DEVNULL, timeout=5)
    print(version.decode().split(" (")[0], flush=True)
    signals = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGALRM)
    for sig in signals:
        signal.signal(sig, interrupt)
    signal.alarm(180)
    with tempfile.TemporaryDirectory(prefix="openbao-drill-") as directory, ExitStack() as stack:
        with ExitStack() as reserved:
            sockets = [reserved.enter_context(socket.socket()) for _ in range(18)]
            for sock in sockets:
                sock.bind(("127.0.0.1", 0))
            ports = iter([sock.getsockname()[1] for sock in sockets])

        def node(name) -> Node:
            server = Node(Path(directory), name, binary, ports)
            stack.callback(server.stop)
            return server

        try:
            drill(node)
        finally:
            signal.alarm(0)
            for sig in signals:
                signal.signal(sig, signal.SIG_IGN)


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as error:
        sys.exit(str(error))
    except Exception as error:
        line = traceback.extract_tb(error.__traceback__)[-1].lineno
        sys.exit(f"drill failed: {type(error).__name__} at line {line}")
