import shlex

from pyinfra.context import host
from pyinfra.operations import server

zfs_config = host.data.get("zfs_config")
if not zfs_config:
    exit("No zfs_config found in host data - check inventory.py")

for pool_name, pool_config in zfs_config.get("pools", {}).items():
    pool = shlex.quote(pool_name)
    devices = " ".join(
        shlex.quote(device)
        for device in pool_config["devices"]
        if device.startswith("/")
    )

    server.shell(
        name=f"Import ZFS pool {pool_name}",
        commands=[
            f"zpool list -H {pool} >/dev/null 2>&1 || "
            f"{{ for device in {devices}; do "
            'test -b "$device" || { echo "missing $device" >&2; exit 1; }; '
            f"done; zpool import -d /dev/disk/by-id {pool}; }}",
            f'test "$(zpool list -H -o health {pool})" = ONLINE',
        ],
        _sudo=True,
    )
