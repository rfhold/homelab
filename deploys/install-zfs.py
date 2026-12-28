import io

from pyinfra.context import host
from pyinfra.facts.server import LinuxName
from pyinfra.operations import apt, files, server

zfs_config = host.data.get("zfs_config") or {}
arc_max_gib = zfs_config.get("arc_max_gib")
packages = ["zfsutils-linux", "nfs-kernel-server"]

if host.get_fact(LinuxName) == "Debian":
    server.shell(
        name="Enable the Debian contrib component",
        commands=[
            "[ ! -f /etc/apt/sources.list ] || sed -i -E "
            r"'/^deb(-src)? (\[[^]]*\] )?http/{/ contrib/!s/ main/ main contrib/}' "
            "/etc/apt/sources.list",
            "[ ! -f /etc/apt/sources.list.d/debian.sources ] || sed -i -E "
            "'/^Components:/{/ contrib/!s/ main/ main contrib/}' "
            "/etc/apt/sources.list.d/debian.sources",
        ],
        _sudo=True,
    )

    packages = ["linux-headers-amd64", "zfs-dkms", "zfs-zed", *packages]

if arc_max_gib:
    arc_max_bytes = arc_max_gib * 1024**3

    files.put(
        name=f"Limit the ZFS ARC to {arc_max_gib} GiB",
        src=io.StringIO(f"options zfs zfs_arc_max={arc_max_bytes}\n"),
        dest="/etc/modprobe.d/zfs.conf",
        user="root",
        group="root",
        mode="0644",
        _sudo=True,
    )

apt.packages(
    name="Install ZFS utilities and kernel modules",
    packages=packages,
    update=True,
    _sudo=True,
    _env={"DEBIAN_FRONTEND": "noninteractive"},
)

server.shell(
    name="Load the ZFS kernel module",
    commands=["modprobe zfs"],
    _sudo=True,
)

if arc_max_gib:
    server.shell(
        name="Apply the ZFS ARC limit",
        commands=[f"echo {arc_max_bytes} > /sys/module/zfs/parameters/zfs_arc_max"],
        _sudo=True,
    )
