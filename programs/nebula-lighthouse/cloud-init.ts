import { stringify } from "yaml";
import { nebulaPort, validateSshCidrs } from "../../src/components/nebula-config";

const installer = `#!/bin/sh
set -eu
umask 077
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work"
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --max-time 120 \\
  --output nebula.tar.gz https://github.com/slackhq/nebula/releases/download/v1.12.0/nebula-linux-amd64.tar.gz
printf '%s\\n' '44bf6ae565cf7e5391ca49e8c5f9e3b825755c385eacf79a1f0d28a0b7d3fe51  nebula.tar.gz' | sha256sum --check --status
tar -xzf nebula.tar.gz nebula
install -m 0755 nebula /usr/local/bin/nebula
install -d -m 0700 /etc/nebula
systemctl daemon-reload
nft --check --file /etc/nftables.conf
systemctl enable nftables
systemctl restart nftables
`;

const unit = `[Unit]
Description=Nebula lighthouse and relay
Wants=network-online.target
After=network-online.target nftables.service

[Service]
Type=exec
DynamicUser=yes
LoadCredential=host.key:/etc/nebula/current/host.key
ExecStart=/usr/local/bin/nebula -config /etc/nebula/current/config.yml
Restart=on-failure
RestartSec=3
NoNewPrivileges=yes
CapabilityBoundingSet=
PrivateDevices=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK

[Install]
WantedBy=multi-user.target
`;

export function renderCloudInit(adminCidrs: readonly string[], adminPublicKey: string): string {
  validateSshCidrs(adminCidrs);
  if (!/^(ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa) [A-Za-z0-9+/=]+(?: [^\r\n]*)?$/.test(adminPublicKey)) {
    throw new Error("Expected an OpenSSH public key for the nebula-admin account");
  }
  const firewall = `#!/usr/sbin/nft -f
flush ruleset
table inet nebula_host {
  chain input {
    type filter hook input priority filter; policy drop;
    ct state invalid drop
    ct state established,related accept
    iifname "lo" accept
    ip protocol icmp accept
    ip6 nexthdr ipv6-icmp accept
    udp sport 67 udp dport 68 accept
    ip saddr { ${adminCidrs.join(", ")} } tcp dport 22 accept
    meta nfproto ipv4 udp dport ${nebulaPort} accept
  }
  chain forward {
    type filter hook forward priority filter; policy drop;
  }
  chain output {
    type filter hook output priority filter; policy drop;
    ct state invalid drop
    ct state established,related accept
    oifname "lo" accept
    ip protocol icmp accept
    ip6 nexthdr ipv6-icmp accept
    meta nfproto ipv4 udp sport 68 udp dport 67 accept
    meta nfproto ipv4 udp dport { 53, 123 } accept
    meta nfproto ipv4 tcp dport { 53, 80, 443 } accept
    meta nfproto ipv4 udp sport ${nebulaPort} accept
  }
}
`;
  return `#cloud-config\n${stringify({
    vendor_data: { enabled: false },
    disable_root: true,
    ssh_pwauth: false,
    users: [{
      name: "nebula-admin", shell: "/bin/bash", lock_passwd: true, sudo: "ALL=(ALL) NOPASSWD:ALL",
      ssh_authorized_keys: [adminPublicKey],
    }],
    packages: ["ca-certificates", "curl", "iproute2", "nftables", "python3", "sudo"],
    write_files: [
      { path: "/etc/nftables.conf", permissions: "0644", content: firewall, defer: true },
      { path: "/etc/ssh/sshd_config.d/00-nebula.conf", permissions: "0644", content: "PermitRootLogin no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\n" },
      { path: "/etc/systemd/system/nebula.service", permissions: "0644", content: unit },
      { path: "/usr/local/sbin/install-nebula", permissions: "0755", content: installer },
    ],
    runcmd: [["sh", "-ec", "/usr/sbin/sshd -t && systemctl reload ssh && /usr/local/sbin/install-nebula"]],
  })}`;
}
