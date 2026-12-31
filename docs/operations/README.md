# Operations

See [OpenBao recovery](openbao-recovery.md) for snapshot, Transit migration and independent startup procedures.
See [portable backups](portable-backups.md) for encrypted uploads, drive enrollment and Vaultwarden recovery.

Runbooks describe guarded procedures and required authorization. They do not prove that a procedure has run or that a live system is healthy.

| Document                                                                                                                           | Covers                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| [`openbao.md`](openbao.md)                                                                                                         | Pantheon bootstrap, OIDC, Transit, quorum maintenance, and legacy-Romulus safety boundaries            |
| [`nats-accounts.md`](nats-accounts.md) | Platform NATS accounts, credential handoff, and migration gates |
| [`kuri-release-secret-bootstrap.md`](kuri-release-secret-bootstrap.md)                                                             | Kuri and ESP release secret import, rotation, and recovery                                               |
| [`shared-release-secret-bootstrap.md`](shared-release-secret-bootstrap.md) | Additive shared release secret copy, import, trust, fingerprints, and identity verification |
| [`firefox-install.md`](firefox-install.md) | Versionless Firefox install URLs and package promotion |
| [`forgejo-repositories.md`](forgejo-repositories.md) | Forgejo repository adoption and GitHub push mirrors |
| [`speech-service-extraction.md`](speech-service-extraction.md)                                                                     | WhisperX and Kokoro ownership cutover, retained-cache boundary, and rollback                           |
| [`../edge-networking/operations/technitium-secondary-recovery.md`](../edge-networking/operations/technitium-secondary-recovery.md) | Pantheon Technitium secondary diagnosis, persisted-config recovery, cluster rejoin, and catalog resync |
