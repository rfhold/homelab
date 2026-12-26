# Nebula overlay

The [lighthouse program](../../../programs/nebula-lighthouse/index.ts) owns an IPv4-only Hetzner VM, a dedicated firewall, a Primary IP, and a public DNS-only A record. One service provides discovery and relays authenticated traffic at `nebula.holdenitdown.net:4242/UDP`. The VM does not join a Hetzner private network or act as an internet exit. SSH accepts keys from explicit admin CIDRs.

The [peer program](../../../programs/nebula-peer/index.ts) declares one Deployment replica in each of Pantheon and Romulus. Each peer uses a distinct overlay address and a no-overlap rollout. The peers use pod-local TUN, no host network, and no router port forward. Cluster peers may exchange only ICMP with each other. The lighthouse also provides a relay fallback when a direct path fails.

Each peer has a fixed UDP address on the home network, so devices at home reach it directly instead of through the relay. `homeAddress` in the stack configuration sets it: `172.16.3.69` for Pantheon and `172.16.5.51` for Romulus. The peer listens on port 4242 behind a MetalLB Service at that address and advertises it to the lighthouse. Take the address from a pool in that cluster. Devices must not route it through Nebula, or a tunnel would run through itself; Pantheon's address lies inside its routed network, so the Nebula Edge apps leave it out of their routes. The address is private and has no router port forward, so devices away from home still use other paths or the relay.

Pantheon alone declares a DNS-only `ExternalName` Service. ExternalDNS uses its explicit IPv4 target to publish a private A record in Technitium through RFC 2136. The Service exposes no ports. Both clusters must resolve the record to the public IPv4 without a CNAME loop.

The [dynamic provider](../../../src/providers/nebula/identity.ts) issues native certificates with pinned `nebula-cert`. The protected CA key and lighthouse leaf key stay out of stack outputs. Encrypted stack outputs deliver distinct peer identities through `StackReference` and read-only Kubernetes Secret mounts. Output names do not enforce per-output access control.

Cloud-init contains no private material. Host-key-verified SSH installs the lighthouse leaf. systemd gives Nebula the private key through `LoadCredential=`. Certificate renewal requires an explicit input. Pulumi resource deletion does not revoke a certificate.

Each peer is also a gateway to its own site's private networks. [`nebula-config.ts`](../../../src/components/nebula-config.ts) owns the route and service lists. Certificates authorize the routes, and each gateway's Nebula firewall enforces device access before pod-local NAT hides the device address behind the pod.

| Certificate group | Access |
| --- | --- |
| `services` | ICMP to the peers, plus the listed DNS, web, Git SSH, and Plex addresses and ports |
| `admin` | ICMP to the peers, plus every protocol on each routed network |

The firewall matches addresses and ports, not hostnames. A `services` device can reach the sign-in page of any site behind a permitted web address, including administrative sites.

Pantheon can also publish one port of a device as a private HTTPS site. Each `deviceSites` entry gives a hostname on the default gateway, which forwards through the peer pod to that device over Nebula. The peer's outbound firewall names the device certificate, and the device must accept the port from `pantheon`. TLS ends at the gateway. Anyone who can reach the gateway can reach the site, so the application must authenticate its users.

Each device generates its own private key. The issuer signs only its public key, so Pulumi state holds no device private key. Devices send only the routed networks through Nebula; other internet traffic stays direct.

Router WireGuard stays enabled as break-glass access that depends on neither cluster nor the lighthouse VM. The router management network is not routed through Nebula. The Plex port forward stays until its remote users have enrolled devices. This phase excludes gateway failover, default routes, and Agent Gateway changes. The lighthouse and relay share one VM.
