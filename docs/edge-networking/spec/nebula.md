# Nebula overlay

The [lighthouse program](../../../programs/nebula-lighthouse/index.ts) owns an IPv4-only Hetzner VM, a dedicated firewall, a Primary IP, and a public DNS-only A record. One service provides discovery and relays authenticated traffic at `nebula.holdenitdown.net:4242/UDP`. The VM does not join a Hetzner private network or act as an internet exit. SSH accepts keys from explicit admin CIDRs.

The [peer program](../../../programs/nebula-peer/index.ts) declares one Deployment replica in each of Pantheon and Romulus. Each peer uses a distinct overlay address and a no-overlap rollout. The peers use pod-local TUN, no host network, and no router port forward. The overlay ACL permits ICMP between authenticated members of the `cluster-peer` group. The lighthouse also provides a relay fallback when a direct path fails.

Pantheon alone declares a DNS-only `ExternalName` Service. ExternalDNS uses its explicit IPv4 target to publish a private A record in Technitium through RFC 2136. The Service exposes no ports. Both clusters must resolve the record to the public IPv4 without a CNAME loop.

The [dynamic provider](../../../src/providers/nebula/identity.ts) issues native certificates with pinned `nebula-cert`. The protected CA key and lighthouse leaf key stay out of stack outputs. Encrypted stack outputs deliver distinct peer identities through `StackReference` and read-only Kubernetes Secret mounts. Output names do not enforce per-output access control.

Cloud-init contains no private material. Host-key-verified SSH installs the lighthouse leaf. systemd gives Nebula the private key through `LoadCredential=`. Certificate renewal requires an explicit input. Pulumi resource deletion does not revoke a certificate.

This phase excludes clients, proxies, default and subnet routes, Agent Gateway changes, and failover. The lighthouse and relay share one VM.
