import io

from pyinfra.context import host
from pyinfra.operations import apt, files, server, python, systemd
from pyinfra.facts.server import LinuxName
from pyinfra.facts.systemd import SystemdStatus


def configure():
    apt.packages(
        name="Install download tools",
        _sudo=True,
        packages=["ca-certificates", "curl"],
    )

    apt.packages(
        name="Add packages for Storage",
        _sudo=True,
        packages=[
            "nfs-common",
            "open-iscsi",
            "cryptsetup",
            "dmsetup",
        ],
    )

    server.modprobe(
        name="Load iscsi_tcp module",
        _sudo=True,
        module="iscsi_tcp",
    )

    server.modprobe(
        name="Load dm_crypt module",
        _sudo=True,
        module="dm_crypt",
    )

    multipath_services = [
        "multipathd.socket",
        "multipathd",
    ]

    for service in multipath_services:
        systemd.service(
            name="Disable {}".format(service),
            _sudo=True,
            service=service,
            enabled=False,
            running=False,
        )

    sysctl_options = {
        "fs.inotify.max_user_instances": 1024,
        "fs.inotify.max_user_watches": 32768,
        "fs.inotify.max_queued_events": 32768,
        "net.ipv4.ip_forward": 1,
        "net.ipv6.conf.all.forwarding": 1,
        "fs.file-max": 65536,
    }

    sysctl_file = (
        "/etc/sysctl.d/99-k3s.conf"
        if host.get_fact(LinuxName) == "Debian"
        else "/etc/sysctl.conf"
    )

    for key, value in sysctl_options.items():
        server.sysctl(
            name="Set sysctl option {}".format(key),
            _sudo=True,
            key=key,
            value=value,
            persist=True,
            persist_file=sysctl_file,
        )

    status = host.get_fact(SystemdStatus)

    if status.get("ufw.service") is not None:

        def disable_ufw():
            ufw_status = server.shell(
                name="Check UFW status",
                commands=["ufw status"],
                _sudo=True,
            )

            if "Status: inactive" not in ufw_status.stdout:
                server.shell(
                    name="Disable UFW",
                    commands=["ufw disable"],
                    _sudo=True,
                )

        python.call(
            name="Disable UFW if active",
            function=disable_ufw,
        )

    kvm_config = host.data.get("kvm", None)
    if kvm_config and kvm_config.get("enabled"):
        kvm_module = kvm_config.get("module", "kvm_intel")
        modules_content = "kvm\n{}\n".format(kvm_module)

        files.put(
            name="Configure KVM kernel modules to load at boot",
            _sudo=True,
            src=io.StringIO(modules_content),
            dest="/etc/modules-load.d/kvm.conf",
            mode="0644",
            user="root",
            group="root",
        )

        server.modprobe(
            name="Load kvm module",
            _sudo=True,
            module="kvm",
        )

        server.modprobe(
            name="Load {} module".format(kvm_module),
            _sudo=True,
            module=kvm_module,
        )

        server.shell(
            name="Add k3s user to kvm group for /dev/kvm access",
            _sudo=True,
            commands=["usermod -aG kvm k3s 2>/dev/null || true"],
        )
