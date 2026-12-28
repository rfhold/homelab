# PyInfra Inventory File
# Defines a 3-node cluster
romulus = [
    (
        "sol.holdenitdown.net",
        {
            "k3s_cluster": {
                "name": "romulus",
                "node_role": "cluster-init",
                "api_host": "romulus.holdenitdown.net",
                "api_port": 6443,
                "labels": {
                    "rholden.dev/vlan-access": "4",
                },
                "token": "1$2$bVdg-w3YgXtxvFp_Wpop1U4A1f6kiWG96UORsdwgX5s=$Z0FBQUFBQm9GTzE3dy14ZGtvaEtET2QxaXdMZE1GT2wtUmVOUGlnQUJrMVNiVUJrcHc4d25kWGV6QnlZREVUTlRZVTVLUm1NUGpGY1lkaERoUHRDNEI2Qmo0cGdadVlSS2pXMzFOWWdPOWhNUXBwNXZrTnpKaEtqUjBZbFVZY2RJYUk3T3AtcUVMaVU=",
                "etcd_s3_snapshots": {
                    "enabled": True,
                    "secret_name": "etcd-s3-config",
                },
                "etcd_snapshots": {
                    "schedule_cron": "0 */6 * * *",
                    "retention": 5,
                    "compress": True,
                },
            },
            "alloy": {
                "telemetry_host": "telemetry.holdenitdown.net",
                "unix_exporter_enabled": False,
                "log_collection_enabled": False,
                "smartctl_exporter_enabled": True,
                "smartctl": {
                    "interval": "60s",
                    "rescan_interval": "10m",
                    "device_exclude": "^(loop|ram|sr)",
                },
            },
        },
    ),
    (
        "aurora.holdenitdown.net",
        {
            "k3s_cluster": {
                "name": "romulus",
                "node_role": "server",
                "api_host": "romulus.holdenitdown.net",
                "api_port": 6443,
                "labels": {
                    "rholden.dev/vlan-access": "5",
                },
                "token": "1$2$bVdg-w3YgXtxvFp_Wpop1U4A1f6kiWG96UORsdwgX5s=$Z0FBQUFBQm9GTzE3dy14ZGtvaEtET2QxaXdMZE1GT2wtUmVOUGlnQUJrMVNiVUJrcHc4d25kWGV6QnlZREVUTlRZVTVLUm1NUGpGY1lkaERoUHRDNEI2Qmo0cGdadVlSS2pXMzFOWWdPOWhNUXBwNXZrTnpKaEtqUjBZbFVZY2RJYUk3T3AtcUVMaVU=",
            },
            "alloy": {
                "telemetry_host": "telemetry.holdenitdown.net",
                "unix_exporter_enabled": False,
                "log_collection_enabled": False,
                "smartctl_exporter_enabled": True,
                "smartctl": {
                    "interval": "60s",
                    "rescan_interval": "10m",
                    "device_exclude": "^(loop|ram|sr)",
                },
            },
        },
    ),
    (
        "luna.holdenitdown.net",
        {
            "k3s_cluster": {
                "name": "romulus",
                "node_role": "server",
                "api_host": "romulus.holdenitdown.net",
                "api_port": 6443,
                "labels": {
                    "rholden.dev/vlan-access": "100",
                },
                "token": "1$2$bVdg-w3YgXtxvFp_Wpop1U4A1f6kiWG96UORsdwgX5s=$Z0FBQUFBQm9GTzE3dy14ZGtvaEtET2QxaXdMZE1GT2wtUmVOUGlnQUJrMVNiVUJrcHc4d25kWGV6QnlZREVUTlRZVTVLUm1NUGpGY1lkaERoUHRDNEI2Qmo0cGdadVlSS2pXMzFOWWdPOWhNUXBwNXZrTnpKaEtqUjBZbFVZY2RJYUk3T3AtcUVMaVU=",
            },
            "alloy": {
                "telemetry_host": "telemetry.holdenitdown.net",
                "unix_exporter_enabled": False,
                "log_collection_enabled": False,
                "smartctl_exporter_enabled": True,
                "smartctl": {
                    "interval": "60s",
                    "rescan_interval": "10m",
                    "device_exclude": "^(loop|ram|sr)",
                },
            },
        },
    ),
    (
        "terra.holdenitdown.net",
        {
            "k3s_cluster": {
                "name": "romulus",
                "node_role": "agent",
                "api_host": "romulus.holdenitdown.net",
                "api_port": 6443,
                "labels": {
                    "rholden.dev/vlan-access": "4",
                },
                "token": "1$2$bVdg-w3YgXtxvFp_Wpop1U4A1f6kiWG96UORsdwgX5s=$Z0FBQUFBQm9GTzE3dy14ZGtvaEtET2QxaXdMZE1GT2wtUmVOUGlnQUJrMVNiVUJrcHc4d25kWGV6QnlZREVUTlRZVTVLUm1NUGpGY1lkaERoUHRDNEI2Qmo0cGdadVlSS2pXMzFOWWdPOWhNUXBwNXZrTnpKaEtqUjBZbFVZY2RJYUk3T3AtcUVMaVU=",
            },
            "alloy": {
                "telemetry_host": "telemetry.holdenitdown.net",
                "unix_exporter_enabled": False,
                "log_collection_enabled": False,
                "smartctl_exporter_enabled": True,
                "smartctl": {
                    "interval": "60s",
                    "rescan_interval": "10m",
                    "device_exclude": "^(loop|ram|sr)",
                },
            },
        },
    ),
    (
        "polaris.holdenitdown.net",
        {
            "k3s_cluster": {
                "name": "romulus",
                "node_role": "agent",
                "api_host": "romulus.holdenitdown.net",
                "api_port": 6443,
                "labels": {
                    "rholden.dev/vlan-access": "4",
                },
                "token": "1$2$bVdg-w3YgXtxvFp_Wpop1U4A1f6kiWG96UORsdwgX5s=$Z0FBQUFBQm9GTzE3dy14ZGtvaEtET2QxaXdMZE1GT2wtUmVOUGlnQUJrMVNiVUJrcHc4d25kWGV6QnlZREVUTlRZVTVLUm1NUGpGY1lkaERoUHRDNEI2Qmo0cGdadVlSS2pXMzFOWWdPOWhNUXBwNXZrTnpKaEtqUjBZbFVZY2RJYUk3T3AtcUVMaVU=",
            },
            "alloy": {
                "telemetry_host": "telemetry.holdenitdown.net",
                "unix_exporter_enabled": False,
                "log_collection_enabled": False,
                "smartctl_exporter_enabled": True,
                "smartctl": {
                    "interval": "60s",
                    "rescan_interval": "10m",
                    "device_exclude": "^(loop|ram|sr)",
                },
            },
        },
    ),
]

pantheon = [
    (
        "apollo.holdenitdown.net",
        {
            "k3s_cluster": {
                "name": "pantheon",
                "node_role": "cluster-init",
                "api_host": "pantheon.holdenitdown.net",
                "api_port": 6443,
                "labels": {
                    "rholden.dev/vlan-access": "3",
                    "rholden.dev/cpu": "intel",
                    "kvm.node.kubernetes.io/enabled": "true",
                },
                "token": "1$2$RorsdcIvajXbasff9ST-yXn8us3Mmern6Trc0Smg70k=$Z0FBQUFBQm92enhpVUZhejE5TkZ1elBTOXRvUkJvcUlVSnJoV3BDbXZleElub0VtcHlLQ2J4Y1I5cEgxWE5seElMbVMyX01wdExkU3VPZEk0a0o0MmhNcWlOYXBqUEpkcjk2Z1RPZ0lTY1RYd1lCVnJXTEdVSFlCMlppdmpLYU00TE9IbUNiUUtkSXRNZEJzSmd3VGIyMi1CUGVfaGNOd2wtYlRZbUUtOUg5REF2c0hOZ1gtWHJRPQ==",
                "etcd_s3_snapshots": {
                    "enabled": True,
                    "secret_name": "etcd-s3-config",
                },
                "etcd_snapshots": {
                    "schedule_cron": "0 */6 * * *",
                    "retention": 5,
                    "compress": True,
                },
            },
            "alloy": {
                "telemetry_host": "telemetry.holdenitdown.net",
                "unix_exporter_enabled": False,
                "log_collection_enabled": False,
                "smartctl_exporter_enabled": True,
                "smartctl": {
                    "interval": "60s",
                    "rescan_interval": "10m",
                    "device_exclude": "^(loop|ram|sr)",
                },
            },
            "kvm": {
                "enabled": True,
                "module": "kvm_intel",
            },
        },
    ),
    (
        "athena.holdenitdown.net",
        {
            "k3s_cluster": {
                "name": "pantheon",
                "node_role": "server",
                "api_host": "pantheon.holdenitdown.net",
                "api_port": 6443,
                "labels": {
                    "rholden.dev/vlan-access": "3",
                    "rholden.dev/gpu": "cuda",
                },
                "token": "1$2$RorsdcIvajXbasff9ST-yXn8us3Mmern6Trc0Smg70k=$Z0FBQUFBQm92enhpVUZhejE5TkZ1elBTOXRvUkJvcUlVSnJoV3BDbXZleElub0VtcHlLQ2J4Y1I5cEgxWE5seElMbVMyX01wdExkU3VPZEk0a0o0MmhNcWlOYXBqUEpkcjk2Z1RPZ0lTY1RYd1lCVnJXTEdVSFlCMlppdmpLYU00TE9IbUNiUUtkSXRNZEJzSmd3VGIyMi1CUGVfaGNOd2wtYlRZbUUtOUg5REF2c0hOZ1gtWHJRPQ==",
            },
            "alloy": {
                "telemetry_host": "telemetry.holdenitdown.net",
                "unix_exporter_enabled": False,
                "log_collection_enabled": False,
                "smartctl_exporter_enabled": True,
                "smartctl": {
                    "interval": "60s",
                    "rescan_interval": "10m",
                    "device_exclude": "^(loop|ram|sr)",
                },
            },
        },
    ),
    (
        "artemis.holdenitdown.net",
        {
            "k3s_cluster": {
                "name": "pantheon",
                "node_role": "server",
                "api_host": "pantheon.holdenitdown.net",
                "api_port": 6443,
                "labels": {
                    "rholden.dev/vlan-access": "3",
                },
                "shutdown_timing": {
                    "shutdownGracePeriod": "5m",
                    "shutdownGracePeriodCriticalPods": "1m",
                    "timeoutStopSec": "6min",
                },
                "token": "1$2$RorsdcIvajXbasff9ST-yXn8us3Mmern6Trc0Smg70k=$Z0FBQUFBQm92enhpVUZhejE5TkZ1elBTOXRvUkJvcUlVSnJoV3BDbXZleElub0VtcHlLQ2J4Y1I5cEgxWE5seElMbVMyX01wdExkU3VPZEk0a0o0MmhNcWlOYXBqUEpkcjk2Z1RPZ0lTY1RYd1lCVnJXTEdVSFlCMlppdmpLYU00TE9IbUNiUUtkSXRNZEJzSmd3VGIyMi1CUGVfaGNOd2wtYlRZbUUtOUg5REF2c0hOZ1gtWHJRPQ==",
            },
            "alloy": {
                "telemetry_host": "telemetry.holdenitdown.net",
                "unix_exporter_enabled": False,
                "log_collection_enabled": False,
                "smartctl_exporter_enabled": True,
                "smartctl": {
                    "interval": "60s",
                    "rescan_interval": "10m",
                    "device_exclude": "^(loop|ram|sr)",
                },
            },
        },
    ),
    (
        "mars.holdenitdown.net",
        {
            "k3s_cluster": {
                "name": "pantheon",
                "node_role": "agent",
                "api_host": "pantheon.holdenitdown.net",
                "api_port": 6443,
                "labels": {
                    "rholden.dev/vlan-access": "3",
                    "rholden.dev/gpu": "cuda",
                    "rholden.dev/cpu": "arm",
                },
                "taints": [
                    {
                        "key": "workload-type",
                        "value": "gpu-inference",
                        "effect": "NoSchedule",
                    }
                ],
                "token": "1$2$RorsdcIvajXbasff9ST-yXn8us3Mmern6Trc0Smg70k=$Z0FBQUFBQm92enhpVUZhejE5TkZ1elBTOXRvUkJvcUlVSnJoV3BDbXZleElub0VtcHlLQ2J4Y1I5cEgxWE5seElMbVMyX01wdExkU3VPZEk0a0o0MmhNcWlOYXBqUEpkcjk2Z1RPZ0lTY1RYd1lCVnJXTEdVSFlCMlppdmpLYU00TE9IbUNiUUtkSXRNZEJzSmd3VGIyMi1CUGVfaGNOd2wtYlRZbUUtOUg5REF2c0hOZ1gtWHJRPQ==",
            },
            "zfs_config": {
                "pools": {
                    "nvme-pool": {
                        "devices": [
                            "/dev/disk/by-id/nvme-SOLIDIGM_SSDPFKKW020X7_SSC7N448911107B6Y",
                            "/dev/disk/by-id/nvme-SOLIDIGM_SSDPFKKW020X7_SSC7N449310707E5T",
                            "mirror",
                            "/dev/disk/by-id/nvme-SOLIDIGM_SSDPFKKW020X7_SDC7N43671050783F",
                            "/dev/disk/by-id/nvme-SOLIDIGM_SSDPFKKW020X7_SDC7N458710907D4F",
                        ],
                        "type": "mirror",
                        "ashift": 12,
                    }
                },
                "datasets": {
                    "nvme-pool/export": {
                        "mountpoint": "/export/",
                        "sharenfs": "rw,all_squash,anonuid=0,anongid=0",
                        "compression": "on",
                    },
                    "nvme-pool/export/models": {
                        "mountpoint": "/export/models",
                        "sharenfs": "rw,all_squash,anonuid=0,anongid=0",
                        "quota": "1T",
                        "compression": "on",
                    },
                },
            },
            "alloy": {
                "telemetry_host": "telemetry.holdenitdown.net",
                "unix_exporter_enabled": False,
                "log_collection_enabled": False,
                "smartctl_exporter_enabled": True,
                "smartctl": {
                    "interval": "60s",
                    "rescan_interval": "10m",
                    "device_exclude": "^(loop|ram|sr)",
                },
            },
        },
    ),
    (
        "jupiter.holdenitdown.net",
        {
            "k3s_cluster": {
                "name": "pantheon",
                "node_role": "agent",
                "api_host": "pantheon.holdenitdown.net",
                "api_port": 6443,
                "labels": {
                    "rholden.dev/vlan-access": "3",
                },
                "system_reserved": {
                    "cpu": "1",
                    "memory": "28Gi",
                },
                "token": "1$2$RorsdcIvajXbasff9ST-yXn8us3Mmern6Trc0Smg70k=$Z0FBQUFBQm92enhpVUZhejE5TkZ1elBTOXRvUkJvcUlVSnJoV3BDbXZleElub0VtcHlLQ2J4Y1I5cEgxWE5seElMbVMyX01wdExkU3VPZEk0a0o0MmhNcWlOYXBqUEpkcjk2Z1RPZ0lTY1RYd1lCVnJXTEdVSFlCMlppdmpLYU00TE9IbUNiUUtkSXRNZEJzSmd3VGIyMi1CUGVfaGNOd2wtYlRZbUUtOUg5REF2c0hOZ1gtWHJRPQ==",
            },
            "zfs_config": {
                "arc_max_gib": 16,
                "pools": {
                    "ssd-pool1": {
                        "devices": [
                            "/dev/disk/by-id/ata-Samsung_SSD_870_QVO_8TB_S5VUNJ0X901317Z",
                            "/dev/disk/by-id/ata-Samsung_SSD_870_QVO_8TB_S5VUNJ0X901248B",
                            "/dev/disk/by-id/ata-Samsung_SSD_870_QVO_8TB_S5VUNJ0X901353X",
                        ],
                        "type": "raidz1",
                        "ashift": 12,
                    },
                    "nvme-pool1": {
                        "devices": [
                            "/dev/disk/by-id/nvme-SOLIDIGM_SSDPFKKW020X7_SDC7N43751060782C_1",
                            "/dev/disk/by-id/nvme-Samsung_SSD_980_PRO_2TB_S6B0NL0W301539K",
                        ],
                        "type": "mirror",
                        "ashift": 12,
                    },
                },
                "datasets": {
                    "ssd-pool1/export": {
                        "mountpoint": "/export/",
                        "sharenfs": "rw,all_squash,anonuid=0,anongid=0",
                        "compression": "on",
                    },
                    "ssd-pool1/export/backup": {
                        "mountpoint": "/export/backup",
                        "sharenfs": "rw,all_squash,anonuid=0,anongid=0",
                        "quota": "2T",
                        "compression": "on",
                    },
                    "ssd-pool1/export/downloads": {
                        "mountpoint": "/export//downloads",
                        "sharenfs": "rw,all_squash,anonuid=0,anongid=0",
                        "quota": "2T",
                        "compression": "on",
                    },
                    "ssd-pool1/export/nvr": {
                        "mountpoint": "/export/nvr",
                        "sharenfs": "rw,all_squash,anonuid=0,anongid=0",
                        "quota": "1T",
                        "compression": "on",
                    },
                    "ssd-pool1/export/books": {
                        "mountpoint": "/export//books",
                        "sharenfs": "rw,all_squash,anonuid=0,anongid=0",
                        "quota": "32G",
                        "compression": "on",
                    },
                    "ssd-pool1/export/cloud": {
                        "mountpoint": "/export//cloud",
                        "sharenfs": "rw,all_squash,anonuid=0,anongid=0",
                        "quota": "512G",
                        "compression": "on",
                    },
                    "ssd-pool1/export/longhorn-backup": {
                        "mountpoint": "/export//longhorn-backup",
                        "sharenfs": "rw,all_squash,anonuid=0,anongid=0",
                        "quota": "1T",
                        "compression": "on",
                    },
                },
            },
            "snapraid_config": {
                "parity_disks": [
                    {
                        "name": "parity",
                        "path": "/mnt/hdd0/snapraid.parity",
                        "uuid": "7039a8ac-e596-4179-837f-4b6a2cac1451",
                        "mount_point": "/mnt/hdd0",
                    },
                    {
                        "name": "2-parity",
                        "path": "/mnt/hdd10/snapraid.parity",
                        "uuid": "9de9504f-7810-4cc4-9c04-386713de537a",
                        "mount_point": "/mnt/hdd10",
                    },
                ],
                "content_files": [
                    "/mnt/hdd0/snapraid.content",
                    "/mnt/hdd10/snapraid.content",
                    "/mnt/hdd1/snapraid.content",
                    "/mnt/hdd11/snapraid.content",
                ],
                "data_disks": [
                    {
                        "name": "d1",
                        "path": "/mnt/hdd1/",
                        "uuid": "775ffcaa-5f04-4dbd-a571-e93e3500fee3",
                    },
                    {
                        "name": "d2",
                        "path": "/mnt/hdd2/",
                        "uuid": "6dfc5a20-006e-4241-8887-b9d03d3b6ea7",
                    },
                    {
                        "name": "d3",
                        "path": "/mnt/hdd3/",
                        "uuid": "a01b4608-fb3c-498c-8aaa-d89767777c4d",
                    },
                    {
                        "name": "d4",
                        "path": "/mnt/hdd11/",
                        "uuid": "303469d1-b592-4f3b-b508-4f5461303c94",
                    },
                    {
                        "name": "d5",
                        "path": "/mnt/hdd12/",
                        "uuid": "fd8f72f3-f7c7-492d-9e30-1df15694a4c8",
                    },
                    {
                        "name": "d6",
                        "path": "/mnt/hdd13/",
                        "uuid": "487fef50-af60-4d03-9d08-a6b26a6e3165",
                    },
                    {
                        "name": "d7",
                        "path": "/mnt/hdd4/",
                        "uuid": "ffb277e5-0ed9-45c4-b71f-abc54c8dda7d",
                    },
                    {
                        "name": "d8",
                        "path": "/mnt/hdd14/",
                        "uuid": "c0768af6-352f-482e-bc0a-940d11374102",
                    },
                ],
                "schedule": {
                    "timezone": "America/New_York",
                    "sync": {"enabled": True, "time": "06:00", "frequency": "daily"},
                    "scrub": {
                        "enabled": True,
                        "day": "sunday",
                        "time": "08:00",
                        "percentage": 8,
                        "frequency": "weekly",
                    },
                    "smart": {"enabled": True, "time": "05:30", "frequency": "daily"},
                },
            },
            "mergerfs_config": {
                "pools": [
                    {
                        "name": "movies",
                        "sources": ["/mnt/hdd1", "/mnt/hdd2", "/mnt/hdd3", "/mnt/hdd4"],
                        "mount_point": "/export/movies",
                        "parent_mount": "/export",
                        "options": "cache.files=off,dropcacheonclose=false,category.create=mfs",
                    },
                    {
                        "name": "series",
                        "sources": [
                            "/mnt/hdd11",
                            "/mnt/hdd12",
                            "/mnt/hdd13",
                            "/mnt/hdd14",
                        ],
                        "mount_point": "/export/series",
                        "parent_mount": "/export",
                        "options": "cache.files=off,dropcacheonclose=false,category.create=mfs",
                    },
                ],
                "nfs_export": {
                    "enabled": True,
                    "exports": [
                        {
                            "mount_point": "/export/movies",
                            "options": "mountpoint,fsid=2,rw,sync,no_subtree_check,all_squash,anonuid=0,anongid=0",
                        },
                        {
                            "mount_point": "/export/series",
                            "options": "mountpoint,fsid=1,rw,sync,no_subtree_check,all_squash,anonuid=0,anongid=0",
                        },
                    ],
                },
            },
            "disk_mounts": [
                {
                    "uuid": "7039a8ac-e596-4179-837f-4b6a2cac1451",
                    "mount": "/mnt/hdd0",
                    "fstype": "xfs",
                },
                {
                    "uuid": "775ffcaa-5f04-4dbd-a571-e93e3500fee3",
                    "mount": "/mnt/hdd1",
                    "fstype": "xfs",
                },
                {
                    "uuid": "6dfc5a20-006e-4241-8887-b9d03d3b6ea7",
                    "mount": "/mnt/hdd2",
                    "fstype": "xfs",
                },
                {
                    "uuid": "a01b4608-fb3c-498c-8aaa-d89767777c4d",
                    "mount": "/mnt/hdd3",
                    "fstype": "xfs",
                },
                {
                    "uuid": "9de9504f-7810-4cc4-9c04-386713de537a",
                    "mount": "/mnt/hdd10",
                    "fstype": "xfs",
                },
                {
                    "uuid": "303469d1-b592-4f3b-b508-4f5461303c94",
                    "mount": "/mnt/hdd11",
                    "fstype": "xfs",
                },
                {
                    "uuid": "fd8f72f3-f7c7-492d-9e30-1df15694a4c8",
                    "mount": "/mnt/hdd12",
                    "fstype": "xfs",
                },
                {
                    "uuid": "487fef50-af60-4d03-9d08-a6b26a6e3165",
                    "mount": "/mnt/hdd13",
                    "fstype": "xfs",
                },
                {
                    "uuid": "c0768af6-352f-482e-bc0a-940d11374102",
                    "mount": "/mnt/hdd14",
                    "fstype": "xfs",
                },
                {
                    "uuid": "ffb277e5-0ed9-45c4-b71f-abc54c8dda7d",
                    "mount": "/mnt/hdd4",
                    "fstype": "xfs",
                },
            ],
            "alloy": {
                "telemetry_host": "telemetry.holdenitdown.net",
                "unix_exporter_enabled": False,
                "smartctl_exporter_enabled": True,
                "smartctl": {
                    "interval": "60s",
                    "rescan_interval": "10m",
                    "device_exclude": "^(loop|ram|sr)",
                },
            },
        },
    ),
]

nas = [
    ("jupiter.holdenitdown.net"),
]

voice = [
    (
        "phobos.holdenitdown.net",
        {"alloy": {"telemetry_host": "telemetry.holdenitdown.net"}},
    ),
    (
        "deimos.holdenitdown.net",
        {"alloy": {"telemetry_host": "telemetry.holdenitdown.net"}},
    ),
]

cosmos = [
    (
        "vulkan.holdenitdown.net",
        {
            "cosmosctl": {
                "user": "rfhold",
                "home": "/home/rfhold",
                "unit": "cosmosctl.service",
                "repository": "ssh://git@git.holdenitdown.net/rfhold/cosmosctl.git",
                "branch": "main",
            },
            "vllm": {
                "gpu_vendor": "1002",
                "gpu_device": "1586",
                "unit": "vllm-qwen3-embedding.service",
                "container_name": "qwen3-embedding",
                "service_description": "vLLM Qwen3 embedding service",
                "image": "rocm/vllm-dev:rocm7.2.1_navi_ubuntu24.04_py3.12_pytorch_2.9_vllm_0.16.0@sha256:b5de46c4bee72a3a22937f74e4f138bc1cdcdc7c23fc8533fe8d6c9c0a955e6a",
                "model_cache_dir": "/var/lib/vllm/models/qwen3-embedding",
                "model": "Qwen/Qwen3-Embedding-0.6B",
                "served_model_name": "Qwen/Qwen3-Embedding-0.6B",
                "cosmos_labels": ["cosmos"],
                "dtype": "bfloat16",
                "max_model_len": 32768,
                "gpu_memory_utilization": 0.1,
                "max_num_seqs": 4,
                "max_num_batched_tokens": 32768,
                "port": 8001,
            },
            "llama_cpp": {
                "gpu_vendor": "1002",
                "gpu_device": "1586",
                "unit": "llama-cpp-qwen4-35b-a3b.service",
                "container_name": "qwen4-35b-a3b",
                "service_description": "llama.cpp Qwen4-35B-A3B inference service",
                "image": "ghcr.io/ggml-org/llama.cpp:server-vulkan@sha256:0f0000123b6eb05945e00759b07f89f245b6b20395e60b3bd919267d2440d416",
                "model_cache_dir": "/var/lib/llama-cpp/models/qwen4-35b-a3b",
                "model_file": "/models/Qwen4-35B-A3B-Q8_0-00001-of-00002.gguf",
                "lock_model_memory": True,
                "alias": "qwen4-35b-a3b",
                "cosmos_labels": ["cosmos"],
                "context_size": 262144,
                "devices": ["Vulkan0"],
                "gpu_layers": 999,
                "split_mode": "none",
                "tensor_split": [1],
                "fit": "off",
                "fit_target": [2048],
                "parallel_requests": 1,
                "port": 8000,
                "extra_args": [
                    "--mmproj", "/models/mmproj-F16.gguf",
                    "--cache-type-k", "q8_0", "--cache-type-v", "q8_0",
                    "--override-tensor", "per_layer_token_embd=CPU",
                    "--lazy-mode", "off", "--load-mode", "mlock",
                ],
            },
            "llama_cpp_services": [
                {
                    "unit": "llama-cpp-qwen3-5-9b.service",
                    "container_name": "qwen3-5-9b",
                    "service_description": "llama.cpp Qwen3.5 9B inference service",
                    "image": "ghcr.io/ggml-org/llama.cpp:server-vulkan@sha256:a644fb651975d9dea49140302577a3b945993fd5efd3400bf89c7d525d03c103",
                    "model_cache_dir": "/var/lib/llama-cpp/models/qwen3-5-9b",
                    "hf_repo": "HauhauCS/Qwen3.5-9B-Uncensored-HauhauCS-Aggressive",
                    "hf_file": "Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-Q8_0.gguf",
                    "alias": "qwen3.5-9b-hauhaucs-aggressive",
                    "cosmos_labels": ["cosmos"],
                    "gpu_vendor": "1002",
                    "gpu_device": "744c",
                    "gpu_optional": True,
                    "context_size": 262144,
                    "devices": ["Vulkan0"],
                    "gpu_layers": 999,
                    "split_mode": "none",
                    "tensor_split": [1],
                    "fit": "off",
                    "fit_target": [2048],
                    "parallel_requests": 1,
                    "port": 8002,
                    "extra_args": [
                        "--cache-type-k", "q8_0", "--cache-type-v", "q8_0",
                        "--jinja", "--reasoning", "on", "--chat-template-kwargs",
                        '{"enable_thinking":false}', "--reasoning-format", "deepseek",
                        "--temp", "0.6", "--top-p", "0.95", "--top-k", "20",
                        "--min-p", "0", "--presence-penalty", "0", "--repeat-penalty", "1",
                    ],
                },
            ],
            "alloy": {
                "telemetry_host": "telemetry.holdenitdown.net",
                "rocm_metrics_exporter_enabled": True,
                "rocm_metrics_exporter": {
                    "image": "rocm/device-metrics-exporter:v1.5.1",
                    "port": 5000,
                    "container_port": 5000,
                    "devices": ["/dev/kfd", "/dev/dri"],
                    "docker_args": [
                        "--privileged",
                        "--mount",
                        "type=bind,source=/sys,target=/sys,readonly",
                    ],
                    "metrics_allowlist": ["gpu_.*", "up"],
                },
            },
        },
    ),
]

alloy = [
    ("sol.holdenitdown.net"),
    ("aurora.holdenitdown.net"),
    ("luna.holdenitdown.net"),
    ("terra.holdenitdown.net"),
    ("polaris.holdenitdown.net"),
    ("apollo.holdenitdown.net"),
    ("athena.holdenitdown.net"),
    ("artemis.holdenitdown.net"),
    ("mars.holdenitdown.net"),
    ("jupiter.holdenitdown.net"),
    ("phobos.holdenitdown.net"),
    ("deimos.holdenitdown.net"),
    ("vulkan.holdenitdown.net"),
]
