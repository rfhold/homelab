import re

from pyinfra.operations import files, systemd


def ensure_entry(source: str, mount_point: str, fstype: str, options: str) -> None:
    blank = "[[:blank:]][[:blank:]]*"
    entry = files.line(
        name=f"Ensure {mount_point} in /etc/fstab",
        path="/etc/fstab",
        line=(
            rf"^[[:blank:]]*[^#[:blank:]][^[:blank:]]*{blank}"
            rf"{re.escape(mount_point)}{blank}{re.escape(fstype)}[[:blank:]].*$"
        ),
        replace=f"{source} {mount_point} {fstype} {options} 0 0",
        present=True,
        backup=True,
        _sudo=True,
    )

    systemd.daemon_reload(
        name=f"Reload systemd for {mount_point}",
        _sudo=True,
        _if=entry.did_change,
    )
