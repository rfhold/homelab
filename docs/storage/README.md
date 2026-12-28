# Storage

Storage specifications define intended Ceph behavior. Tracked Pulumi source establishes repository configuration, while history preserves point-in-time evidence without representing current health.

| Document | Covers |
| --- | --- |
| [`implementation.md`](implementation.md) | Source-verified Pantheon Ceph placement, OSD memory, and block storage configuration |
| [`spec/block-storage.md`](spec/block-storage.md) | Intended Ceph RBD storage for Pantheon stateful workloads |
| [`spec/control-daemon-placement.md`](spec/control-daemon-placement.md) | Intended monitor and manager separation |
| [`spec/osd-memory.md`](spec/osd-memory.md) | Intended Pantheon OSD memory request, limit, and Ceph target |
| [`spec/osd-rollout-safety.md`](spec/osd-rollout-safety.md) | Intended one-at-a-time OSD rollout safeguards |
| [`spec/beamspeak-backup.md`](spec/beamspeak-backup.md) | Intended nightly copies of BeamSpeak's stores |
| [`operations/osd-memory-rollout.md`](operations/osd-memory-rollout.md) | Guarded procedure for introducing OSD memory controls |
| [`operations/beamspeak-backup.md`](operations/beamspeak-backup.md) | Setup, suspension, and restore of the BeamSpeak backup job |
| [`history/2026-07-26-apollo-memory-incident.md`](history/2026-07-26-apollo-memory-incident.md) | Historical Apollo memory incident and recovery evidence |
| [`verification.md`](verification.md) | Live Ceph state that remains unverified |
