# Nebula rollout and maintenance

This procedure describes the [desired overlay](../spec/nebula.md), not live state. Obtain approval for each live inspection, preview, apply, test mutation, and legacy shutdown.

## Preflight

- Confirm the backend, Hetzner project and location, both Kubernetes contexts, and public DNS authority. The program assumes Cloudflare owns the public zone. Stop before public DNS changes if that assumption is false.
- Set `addresses` to a canonical overlay `cidr` and distinct `lighthouse`, `pantheon`, and `romulus` addresses. Check overlap with cluster, LAN, and VPN ranges. Store `adminCidrs` and `adminSshPublicKey` as Pulumi secrets to keep them out of tracked plaintext configuration.
- Set `nebulaCertPath` to the pinned `nebula-cert` binary on the Pulumi runner. The provider checks the v1.12.0 release binary for macOS universal or Linux amd64. The VM archive and peer image use the same release.
- Verify `/dev/net/tun` device access and `NET_ADMIN` admission in both clusters. A host-path mount does not prove that the runtime permits access to the device. Stop if the pod needs a broader privilege exception.
- Verify permissions for the trusted deploy identity and decryption of secret stack outputs. Do not print secret outputs. Protect stack state and Kubernetes Secrets.

## Rollout

1. Preview the `nebula-lighthouse/hetzner` stack without `sshHostKey` and `publicZoneId`. Confirm that the preview leaves the legacy VPN untouched. With approval, apply to create the VM, firewall, Primary IP, and credentials. The service and DNS record do not exist yet.
2. Check cloud-init completion and verify the OpenSSH host public key through the trusted Hetzner console. Set `sshHostKey` to that public key line. Set `SSH_AUTH_SOCK` to an agent that offers the admin key. For GnuPG, use `gpgconf --list-dirs agent-ssh-socket` to find that socket. Alternatively, supply `adminSshPrivateKey` as a Pulumi secret. Leave `publicZoneId` unset for this apply. The installer checks that the new process owns UDP 4242 before it discards the prior identity bundle. Confirm systemd service health. Verify that an approved reboot preserves the identity.
3. With separate token and DNS approval, set `publicZoneId` to the verified zone ID. Supply the Cloudflare **Create additional tokens** credential through `CLOUDFLARE_API_TOKEN`. Pulumi creates a user-owned DNS token scoped to that zone and uses it for the DNS-only A record. Pulumi keeps the generated token in encrypted state and does not export it. Preview both changes. Apply with approval. Confirm the public DNS answer.
4. Set each peer's `lighthouseStack` to the fully qualified lighthouse stack name. Preview and apply Pantheon first. Confirm the private A record, ExternalDNS TXT ownership, and both cluster DNS answers. Apply Romulus after both resolvers return the correct address.
5. From each pod's network namespace, check `nebula0`, authenticated ICMP to the other peer, and public HTTPS egress. Temporarily prevent direct peer UDP for a controlled relay test. Preserve UDP to Hetzner and restore the test restriction after the check. Record each observed egress IP; two pods do not prove two separate WAN links.

A peer update can delete the Deployment before it creates the replacement. Before you apply one, make sure the Pulumi runner does not reach that cluster's API through the same peer. Disconnect Nebula on the runner and use the local network or WireGuard.

## Enroll a device

1. Generate the key pair on the device. Mobile Nebula shows its public key when you add a site; on a computer, use `nebula-cert keygen`. Never copy the private key off the device.
2. Add `name`, an unused overlay `address`, `access` (`services` or `admin`), and the PEM `publicKey` to `devices` in the lighthouse stack. Preview must add only that leaf. Apply with approval.
3. Install the CA and the certificate from the `deviceCertificates` output. Add the lighthouse as host, static map entry, and relay. Add one unsafe route per gateway network through that peer's overlay address, and set both Technitium addresses as resolvers.
4. Test away from home: DNS, one site in each cluster, and one address the device must not reach.

### Devices that serve the clusters

Cluster nodes use addresses inside the routed networks. A device on the home LAN that accepts their connections, such as Vulkan, must answer over the LAN, or its replies enter the tunnel and are lost. Before connecting such a device, add a policy routing table that holds each routed network through the LAN gateway, and select it for traffic from the LAN subnet and from the container bridge:

```bash
nmcli con modify "$CONNECTION" \
  ipv4.routes "172.16.3.0/24 172.16.1.1 table=1000, 172.16.4.0/24 172.16.1.1 table=1000, 172.16.5.50/32 172.16.1.1 table=1000, 192.168.100.50/32 172.16.1.1 table=1000, 192.168.100.51/32 172.16.1.1 table=1000" \
  ipv4.routing-rules "priority 5000 from 172.16.1.0/24 table 1000, priority 5001 from 0.0.0.0/0 iif docker0 table 1000"
nmcli device reapply "$INTERFACE"
```

This replaces existing static routes and rules on the connection. Connections that start on the device still use the tunnel; containers on `docker0` use the LAN. Update the table whenever the gateway routes in `nebula-config.ts` change. Connect, then test a request from a cluster node.

Removing a device from `devices` does not revoke its certificate. For a lost device, distribute its fingerprint through the Nebula blocklist on both peers and the lighthouse.

## Renew or recover

Increment only the intended `lighthouseRenewal`, `pantheonRenewal`, or `romulusRenewal` value. Confirm that preview replaces only that leaf and updates its consumers. Apply the issuer stack first, then the affected peer stack. A change to gateway routes also replaces that peer's leaf. Verify the new fingerprint and connectivity. Replacement does not revoke a compromised certificate; distribute its fingerprint through Nebula's blocklist. Root rotation requires a separate rollout with overlapping trust.

Server replacement interrupts discovery and relay. A Primary IP cannot attach to two VMs at once. Verify the replacement host key before provisioning it. Do not disable SSH host verification.

Cloud-init ignores Hetzner vendor data, which contains a deprecated password directive. The Hetzner datasource still supplies network metadata. If you replace the original VM to pick up this change before identity installation, unset the original `sshHostKey` for the replacement apply. Verify the new key through the Hetzner console before you set it.

## Retire the VPN

After both peers and the relay pass, obtain explicit approval to power off the exact legacy VM. Preserve its disk, IP, and Pulumi stack. Repeat the overlay checks. If an unexpected dependency surfaces, obtain approval to power the old VM back on. Hetzner still bills for a powered-off VM; deletion requires separate approval.
