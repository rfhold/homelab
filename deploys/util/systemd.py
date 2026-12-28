def mount_unit(mount_point: str) -> str:
    return mount_point.strip("/").replace("-", "\\x2d").replace("/", "-") + ".mount"
