from pyinfra.context import host
from pyinfra.operations import apt, files, server, systemd

from deploys.util.systemd import mount_unit


mergerfs_config = host.data.get("mergerfs_config")
if not mergerfs_config:
    exit("No mergerfs_config found in host data")

apt.packages(
    name="Install mergerfs package",
    packages=["mergerfs"],
    _sudo=True,
)

pools = mergerfs_config.get("pools", [])
if not pools:
    exit("No pools configured in mergerfs_config")

for pool in pools:
    pool_name = pool["name"]
    sources = pool["sources"]
    mount_point = pool["mount_point"]
    options = pool.get("options", "defaults")

    required_mounts = [*sources]
    if pool.get("parent_mount"):
        required_mounts.append(pool["parent_mount"])

    server.shell(
        name=f"Check the mounts under {pool_name}",
        commands=[f"mountpoint {path}" for path in required_mounts],
        _sudo=True,
    )

    files.directory(
        name=f"Ensure mount point {mount_point} exists",
        path=mount_point,
        present=True,
        _sudo=True,
    )

    unit = mount_unit(mount_point)
    unit_file = files.template(
        name=f"Configure {unit}",
        src="deploys/mergerfs/templates/mergerfs.mount.j2",
        dest=f"/etc/systemd/system/{unit}",
        user="root",
        group="root",
        mode="644",
        pool_name=pool_name,
        sources=sources,
        mount_point=mount_point,
        options=options,
        after_zfs=bool(host.data.get("zfs_config")),
        _sudo=True,
    )

    systemd.daemon_reload(
        name=f"Reload systemd for {unit}",
        _sudo=True,
        _if=unit_file.did_change,
    )

    systemd.service(
        name=f"Mount {pool_name} at {mount_point}",
        service=unit,
        running=True,
        enabled=True,
        _sudo=True,
    )
