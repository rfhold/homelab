# Edge Networking

Specifications define intended routing, DNS, and certificate contracts. Tracked source implementation and unresolved live verification are documented separately.

| Document | Covers |
| --- | --- |
| [`implementation.md`](implementation.md) | Source-backed gateway, DNS, certificate, ExternalDNS, and tunnel configuration |
| [`verification.md`](verification.md) | Unverified route, certificate, DNS replication, and public-tunnel state |
| [`spec/gateway-api.md`](spec/gateway-api.md) | kgateway ownership, versions, CRDs, and default Gateways |
| [`spec/dns.md`](spec/dns.md) | Technitium topology, catalog replication, RFC 2136, and TSIG boundaries |
| [`spec/nebula.md`](spec/nebula.md) | Nebula lighthouse, cluster peers, DNS bootstrap, and identity boundaries |
| [`spec/routes.md`](spec/routes.md) | Standalone Agent Gateway routes, model inventory, and private configuration API; audio ownership, proxy routes, aliases, and certificates |
| [`operations/technitium-secondary-recovery.md`](operations/technitium-secondary-recovery.md) | Guarded diagnosis and recovery for the Pantheon DNS secondary |
| [`operations/nebula.md`](operations/nebula.md) | Nebula rollout, identity renewal, and legacy VPN retirement |
| [`operations/git-public-redirect.md`](operations/git-public-redirect.md) | Cloudflare HTTPS redirects to GitHub mirrors with internal Forgejo access |
