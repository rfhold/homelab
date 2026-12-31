import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import runpy
import sys
import tempfile
from datetime import datetime, timedelta, timezone


BUCKET = "portable-backups"
SITES = ("pantheon", "romulus")
INPUTS = Path("/run/backup")


def storage():
    import boto3
    from botocore.config import Config

    client = boto3.client(
        "s3", endpoint_url="https://s3.pantheon.holdenitdown.net", region_name="us-east-1",
        aws_access_key_id=(INPUTS / "access").read_text().strip(),
        aws_secret_access_key=(INPUTS / "secret").read_text().strip(),
        config=Config(s3={"addressing_style": "path"}, retries={"max_attempts": 2},
                      request_checksum_calculation="when_required", response_checksum_validation="when_required"),
    )

    def prepare(request, **kwargs) -> None:
        if "Expect" in request.headers:
            del request.headers["Expect"]

    client.meta.events.register("before-send.s3.PutObject", prepare)
    return client


def verify(client, key: str) -> None:
    response = client.get_object(Bucket=BUCKET, Key=key)
    with response["Body"] as stream:
        digest = hashlib.sha256()
        for chunk in iter(lambda: stream.read(65536), b""):
            digest.update(chunk)
    if not key.endswith("-" + digest.hexdigest() + ".age"):
        raise ValueError


def check(client, site: str, now: datetime) -> None:
    prefix = f"openbao-{site}/"
    pattern = re.compile(re.escape(prefix) + r"(\d{8}T\d{6}Z)-[a-f0-9]{64}\.age")
    pages = client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=prefix)
    key = max(item["Key"] for page in pages for item in page.get("Contents", [])
              if pattern.fullmatch(item["Key"]))
    stamp = datetime.strptime(pattern.fullmatch(key)[1], "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
    offset = timedelta(minutes=15 if site == "romulus" else 0)
    deadline = now - offset - timedelta(minutes=20)
    expected = deadline.replace(hour=deadline.hour // 6 * 6, minute=0, second=0, microsecond=0) + offset
    if not expected <= stamp <= now + timedelta(minutes=5):
        raise ValueError
    verify(client, key)
    print("Verified", key, flush=True)


def capture(client, site: str) -> None:
    source = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/openbao-backup.py"))
    token = (INPUTS / "token").read_text().strip()
    conn = http.client.HTTPSConnection(source["TARGETS"][site][0], timeout=30)
    try:
        conn.request("POST", "/v1/auth/token/renew-self", body=b"{}", headers={"X-Vault-Token": token})
        with conn.getresponse() as response:
            if response.status != 200 or json.load(response)["auth"]["lease_duration"] < 86400:
                raise ValueError
    finally:
        conn.close()
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "snapshot.age"
        os.environ["BAO_TOKEN"] = token
        try:
            digest = source["backup"](site, "snapshot", (INPUTS / "recipient").read_text().strip(), path)
        finally:
            del os.environ["BAO_TOKEN"]
        key = f"openbao-{site}/{stamp}-{digest}.age"
        with path.open("rb") as data:
            client.put_object(Bucket=BUCKET, Key=key, Body=data, IfNoneMatch="*")
        verify(client, key)
        print("Published", key)


if __name__ == "__main__":
    try:
        mode, = sys.argv[1:]
        if mode in SITES:
            capture(storage(), mode)
        elif mode in ("verify-pantheon", "verify-romulus"):
            check(storage(), mode.split("-")[1], datetime.now(timezone.utc))
        else:
            raise ValueError
    except Exception as error:
        sys.exit("Snapshot operation failed: " + type(error).__name__)
