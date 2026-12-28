from pyinfra.context import host
from pyinfra.operations import apt, files, server

from deploys.util import fstab

DEFAULT_OPTIONS = "defaults,nofail,x-systemd.device-timeout=30s"

disk_mounts = host.data.get("disk_mounts")
if not disk_mounts:
    exit("No disk_mounts found in host data")

if any(mount.get("fstype", "xfs") == "xfs" for mount in disk_mounts):
    apt.packages(
        name="Install XFS tools",
        packages=["xfsprogs"],
        _sudo=True,
    )

for mount_config in disk_mounts:
    uuid = mount_config["uuid"]
    mount_point = mount_config["mount"]
    fstype = mount_config.get("fstype", "xfs")
    options = mount_config.get("options", DEFAULT_OPTIONS)

    files.directory(
        name=f"Ensure mount point {mount_point} exists",
        path=mount_point,
        present=True,
        _sudo=True,
    )

    fstab.ensure_entry(f"/dev/disk/by-uuid/{uuid}", mount_point, fstype, options)

    server.mount(
        name=f"Mount {mount_point}",
        path=mount_point,
        mounted=True,
        _sudo=True,
    )
