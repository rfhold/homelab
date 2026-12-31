from datetime import datetime, timezone
import hashlib
import io
import unittest
from unittest.mock import Mock, patch
import scheduled


class ScheduleTest(unittest.TestCase):
    def test_each_site_requires_its_own_interval_after_grace(self) -> None:
        for site, minute in [("pantheon", 20), ("romulus", 35)]:
            client = Mock()
            key = f"openbao-{site}/20261230T181500Z-{'a' * 64}.age"
            client.get_paginator.return_value.paginate.return_value = [{"Contents": [{"Key": key}]}]
            with patch("scheduled.verify") as verify, patch("builtins.print"):
                scheduled.check(client, site, datetime(2026, 12, 31, 0, minute - 1, tzinfo=timezone.utc))
                verify.assert_called_once_with(client, key)
                with self.assertRaises(ValueError):
                    scheduled.check(client, site, datetime(2026, 12, 31, 0, minute, tzinfo=timezone.utc))

    def test_readback(self) -> None:
        client = Mock()
        now = datetime(2026, 12, 31, 12, tzinfo=timezone.utc)
        digest = hashlib.sha256(b"test").hexdigest()
        for stamp, body, valid in [
            ("061500", b"test", True), ("061459", b"test", False),
            ("120501", b"test", False), ("120000", b"corrupt", False),
        ]:
            key = f"openbao-romulus/20261231T{stamp}Z-{digest}.age"
            client.get_paginator.return_value.paginate.return_value = [
                {"Contents": [{"Key": "openbao-romulus/invalid"}]}, {"Contents": [{"Key": key}]},
            ]
            client.get_object.return_value = {"Body": io.BytesIO(body)}
            with patch("builtins.print"):
                if valid:
                    scheduled.check(client, "romulus", now)
                    client.get_object.assert_called_once_with(Bucket="portable-backups", Key=key)
                else:
                    with self.assertRaises(ValueError):
                        scheduled.check(client, "romulus", now)
        client.get_paginator.return_value.paginate.return_value = [{}]
        with self.assertRaises(ValueError):
            scheduled.check(client, "romulus", now)
        client.delete_object.assert_not_called()
