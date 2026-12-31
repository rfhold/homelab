# Tracked Secrets Implementation

This document describes the settled tracked target. It does not prove that OpenBao is deployed, initialized, unsealed, configured, or used by a live Pulumi stack. Concurrent source cleanup may not yet be visible in every file.

## OpenBao Program

[`src/helm-charts.ts`](../../src/helm-charts.ts) pins the official OpenBao chart to `0.27.2`. [`src/components/openbao.ts`](../../src/components/openbao.ts) supports two explicit storage topologies while keeping injector, CSI, audit storage, chart-owned ingress, and chart-owned Gateway routes disabled. Its Kubernetes auth feature defaults to disabled; when enabled, `server.authDelegator.enabled` makes the pinned chart bind the OpenBao server ServiceAccount to `system:auth-delegator` for TokenReview:

| Mode | Tracked behavior |
| --- | --- |
| `standalone` | Supported one-server file storage topology; no tracked OpenBao stack currently selects it |
| `raft` | Three configurable HA replicas with integrated Raft, pod-name node IDs, active and standby Services, active-only UI routing, a chart-managed disruption budget, and one retained PVC per ordinal |

[`programs/openbao/Pulumi.pantheon.yaml`](../../programs/openbao/Pulumi.pantheon.yaml) selects three-member Raft on Pantheon with `10Gi` `database` volumes. The Pantheon HTTPRoute uses the Gateway's `https-0` listener for client-facing TLS termination. Its backend API connection remains HTTP. OpenBao manages mutual TLS on its separate server-to-server cluster channel. Romulus has a separate peer configuration.

The chart-generated StatefulSet carries `pulumi.com/skipAwait: "true"` because a manually sealed or uninitialized OpenBao pod intentionally fails readiness. Pulumi still creates and tracks the StatefulSet, but update completion does not establish pod readiness; the guarded bootstrap and verification procedure owns that transition.

[`programs/openbao/index.ts`](../../programs/openbao/index.ts) validates topology and route configuration, creates the selected namespace and optional HTTPRoute, and exports service, storage, topology, mount-name, OIDC, Kubernetes-auth, and operator-runbook outputs. Its durable Tekton-facing contract includes `openbaoUrl`, `openbaoKubernetesApiManagementEnabled`, `openbaoKubernetesAuthMountPath`, `openbaoKubernetesAdminPolicyName`, `openbaoKvApiManagementEnabled`, and `openbaoKvMountPath`. Authentik registration and OpenBao API management default to disabled and are enabled for Pantheon. Any enabled OpenBao API management fails program evaluation unless `VAULT_TOKEN` is non-empty after trimming. OIDC API management also requires registration and an `oidc-client-secret-version` integer greater than zero. The explicit environment guard prevents the provider from silently falling back to `~/.vault-token`. One shared `openbao-pulumi-admin` policy resource serves both the human OIDC administrator and the Kubernetes-authenticated CI identity.

## Authentik OIDC

[`programs/authentik/index.ts`](../../programs/authentik/index.ts) owns the Authentik platform and shared flows. The Pantheon composition in [`programs/openbao/index.ts`](../../programs/openbao/index.ts) owns `AuthentikOIDCApp("openbao-oidc")`, the component's random client secret, OAuth2 provider and application, a policy binding to a lookup of the existing group named exactly `cyber`, and a dedicated OpenBao OIDC signing key. It does not create or mutate the group.

[`src/components/authentik-oidc-app.ts`](../../src/components/authentik-oidc-app.ts) supplies confidential-client behavior, strict redirect matching, and an optional Authentik certificate-pair UUID as the OAuth2 provider signing key. The OpenBao registration uses only the canonical UI callback and localhost CLI callback, and its application uses policy engine mode `all`. When registration is enabled, [`programs/openbao/index.ts`](../../programs/openbao/index.ts) creates a dedicated RSA-4096 `tls.PrivateKey`, a self-signed certificate with only `digital_signature` usage and 87600-hour validity, and an Authentik `CertificateKeyPair` named `OpenBao OIDC Signing Key`. The pair's UUID flows to the existing OAuth2 provider so Authentik is configured for RS256 signing. The private key is passed to Authentik as a Pulumi secret and neither key nor certificate body is exported. The Pantheon stack exports the client ID, secret, issuer and discovery URLs, and both redirect URIs. These statements describe tracked source; dated reconciliation and login evidence is recorded separately in [`verification.md`](verification.md).

The OpenBao program uses `@pulumi/vault@7.11.0` as a Vault-compatible client. Each stack with API management uses one explicit `vault.Provider`. Pantheon targets `https://openbao.holdenitdown.net`. Romulus targets `https://openbao-romulus.holdenitdown.net` for peer Transit and recovery policies. The provider skips child tokens and reads `VAULT_TOKEN` at preview or apply time. Pantheon reuses its provider for OIDC, Transit and Kubernetes API resources. `vault.jwt.AuthBackend` owns the `oidc` mount and configuration, sets `operator` as the default role, uses the stack-owned issuer, client ID, and write-only secret input, binds the issuer, and takes its write-only version from `oidc-client-secret-version`. `vault.jwt.AuthBackendRole` retains `operator` with `sub`, the exact UI and CLI callbacks, and only `default`; automatic default-policy attachment is disabled so the explicit list is authoritative.

Two non-default human roles use the same Authentik application-level `cyber` authorization. Role `admin` supports UI and CLI callbacks and issues service tokens with TTL, maximum TTL, and explicit maximum TTL all set to 1800 seconds. Its only policy is the shared `openbao-pulumi-admin`, with no automatic `default`; the broad configuration surface can persist or expand privilege beyond token expiry despite the policy's explicit denies. Role `ssh` supports only the CLI callback and issues service tokens with TTL, maximum TTL, and explicit maximum TTL all fixed at 28800 seconds. Its only policy, `homelab-ssh-client-sign`, grants `update` on exact signing path `homelab-ssh-client/sign/homelab`, `read` on `auth/token/lookup-self`, and `update` on `auth/token/revoke-self`, with no automatic `default` or broader token and SSH paths. The eight-hour cached token increases the exposure window if its local cache is compromised; self-revocation lets the helper end that exposure early. Consumer-owned SSH certificates remain limited to 15 minutes, and the platform does not declare the `homelab-ssh-client` mount or `homelab` signing role. An authorized `openbao/pantheon` apply updated the policy and `ssh` role in place, with exactly two resources updated, 37 unchanged, and no replacement or deletion; sanitized live readback of this delta remains pending.

The OIDC API resources depend on the OpenBao deployment and completed Authentik registration. No provider token is stored in Pulumi config or exported, and the OIDC client secret remains a Pulumi secret. Any Authentik client-secret rotation or replacement must increment the version in the same change; retaining the version cannot reliably propagate a changed write-only input.

## Kubernetes CI Administration

[`programs/openbao/Pulumi.pantheon.yaml`](../../programs/openbao/Pulumi.pantheon.yaml) is the only stack that enables `kubernetes-api-management-enabled`. The OpenBao program owns `auth/kubernetes` and configures its API host as `https://kubernetes.default.svc:443` with `disableLocalCaJwt: false`. It omits both reviewer-JWT fields and the CA field so the OpenBao Kubernetes auth plugin uses the server pod's mounted ServiceAccount token and CA. The chart-owned `system:auth-delegator` binding authorizes that server identity to submit TokenReview requests. No static ServiceAccount token Secret or reviewer JWT is declared.

The OpenBao program also owns policy `openbao-pulumi-admin` but creates no `pipelines-as-code` ServiceAccount and no role for Tekton's identity. [`programs/tekton/Pulumi.pantheon.yaml`](../../programs/tekton/Pulumi.pantheon.yaml) alone enables the otherwise-false `openbao-administration-attachment-enabled` gate and references stack `openbao/pantheon`. [`programs/tekton/index.ts`](../../programs/tekton/index.ts) consumes the OpenBao administration and KV outputs, rejects a disabled or incomplete producer contract, and requires a non-empty runtime `VAULT_TOKEN` only when attachment is enabled. Its explicit provider uses the exported canonical address with `skipChildToken: true` and no token argument.

The Tekton program creates ServiceAccount `pipelines-as-code/openbao-pulumi-admin-v1` with `automountServiceAccountToken: false`. Role `openbao-pulumi-admin-v1` binds only that name, namespace, and the versioned non-URL audience `openbao-pulumi-admin-v1`. It sets both the role TTL and maximum TTL to 1800 seconds and issues fixed-TTL batch tokens, which are non-renewable and do not support an explicit maximum TTL. Automatic `default` attachment is disabled, and the only assigned policy is the exported `openbao-pulumi-admin`. Tekton exports the enabled state, ServiceAccount identity, role name, and audience. OpenBao must be reconciled before Tekton.

`openbao-pulumi-admin` grants `create`, `read`, `update`, `delete`, `list`, `patch`, and `sudo` broadly across OpenBao. This general administrator scope supports Pulumi management of mounts, auth methods and roles, ACL policies, secrets engines, and their configuration. Explicit denies cover `sys/raw`, `sys/init`, `sys/seal`, exact and descendant paths for both `sys/rekey` and `sys/rekey-recovery-key`, `sys/generate-root`, `sys/rotate`, the `sys/storage/raft` prefix and every descendant, and `sys/step-down`. The Raft deny excludes membership, snapshots, bootstrap, restore, promote and demote operations, join operations, and autopilot and configuration APIs. This is not least privilege. The allowed non-Raft configuration surface can persist privilege after the issuing token expires, so only trusted, reviewed pipelines may use the identity. This source establishes only the platform identity and role attachment. Individual repository PipelineRuns must still select the ServiceAccount, project its dedicated-audience token, and log in. The source does not create `openbao-pulumi-credentials` or any other static credential Secret.

Tracked source alone is not evidence of OpenBao compatibility, live API ownership, or absence of pre-existing API objects. The dated [verification record](verification.md) separately establishes completed OIDC API and signing-key reconciliation, RS256 metadata, and successful member UI and CLI login while retaining the unresolved token-policy and non-member checks.

## Kuri Release Identities

Pantheon enables `kv-api-management-enabled`. The OpenBao program declares `vault.Mount("openbao-kv")` at exported path `kv`, type `kv`, with version `2`. It declares no KV payload resource. A compatible live mount requires import before the first reconciliation, so Pulumi can adopt it without replacement.

The current Tekton attachment gate now validates the exported KV enabled state and mount path. Under that gate, Tekton creates `kuri-tauri-build-v1` and `kuri-forgejo-release-v1` ServiceAccounts in `pipelines-as-code`. Both disable automatic token mounts. Tekton preserves the broad `openbao-pulumi-admin-v1` identity and the component-owned `android-keystore` Secret.

Tekton owns policies and Kubernetes auth roles with names that match each task identity. The build policy reads only `kv/data/ci/kuri/android-signing`. The publication policy reads only `kv/data/ci/kuri/forgejo-release` and `kv/data/ci/esp-wifi-cam/firmware-signing`. Both policies also read `auth/token/lookup-self` for sanitized login validation. They grant no list, metadata, other sibling-secret, write, delete, renewal, or revocation capability.

Each role binds its exact ServiceAccount, `pipelines-as-code` namespace, and matching role-name audience. Each role attaches one policy, suppresses `default`, and issues batch tokens with 900-second TTL and maximum TTL. The exported contracts identify each ServiceAccount, role, audience, policy, token settings, KV v2 API path, logical secret path, and expected fields. The operator runbook owns payload import and rotation; Pulumi state never receives those values.

## Shared Release Identities

The approved shared model adds two identities through the same attachment gate in [`programs/tekton/index.ts`](../../programs/tekton/index.ts).

| ServiceAccount, role, policy, and audience | Exact secret-data read path |
| --- | --- |
| `tauri-release-build-v1` | `kv/data/ci/signing/android/release` |
| `forgejo-release-v1` | `kv/data/ci/forgejo/release` |

Both ServiceAccounts use namespace `pipelines-as-code` and disable automatic token mounts. Each role binds only its exact ServiceAccount, namespace, and audience. It attaches one policy, suppresses `default`, and issues non-renewable batch tokens with 900-second TTL and maximum TTL. Each policy also grants `read` on `auth/token/lookup-self`, with no other permissions.

The shared publisher cannot read the ESP firmware private key. Legacy Kuri identities, old secret paths, ESP firmware access, and legacy outputs remain unchanged. A later consumer migration requires separate approval.

The program exports `tauriReleaseBuildOpenBaoContract`, `forgejoReleaseOpenBaoContract`, and `releaseTrustedSignersContract`. The legacy `kuriTauriBuildOpenBaoContract`, `kuriForgejoReleaseOpenBaoContract`, and `espWifiCamFirmwareSigningOpenBaoContract` remain separate.

Pulumi owns no shared secret payloads. The [shared bootstrap runbook](../operations/shared-release-secret-bootstrap.md) defines guarded operator copy, import, and validation boundaries. The [legacy runbook](../operations/kuri-release-secret-bootstrap.md) remains necessary for Kuri and ESP consumers.

The optional plain `tekton:release-trusted-signers` configuration supplies only a public armored key. Tekton owns Secret `pipelines-as-code/release-trusted-signers` with key `signing-key.asc`; this trust resource contains no private key contract.

The optional plain `tekton:android-signing-cert-sha256-by-repository` map selects exact enrolled PAC repositories. Each matching repository receives only its own `ANDROID_SIGNING_CERT_SHA256`; the global provider receives none. The legacy Kuri fingerprint configuration and parameter remain unchanged.

These contracts do not establish deployment or bootstrap success. Live readback, identity isolation, payload validation, trust checks, and release canaries remain unverified until separately authorized operations complete.

## Pulumi And Tekton

Pulumi remains the tracked mechanism that creates Kubernetes `Secret` resources for workloads. OpenBao injector and CSI delivery are disabled, and no External Secrets Operator integration is present in this scope.

[`programs/tekton/index.ts`](../../programs/tekton/index.ts) requires the Pulumi passphrase and backend URL from the environment and reads object-storage credentials from the Romulus object-storage stack. [`src/components/tekton.ts`](../../src/components/tekton.ts) writes those values to the `pulumi-credentials` Kubernetes Secret used by Pipelines as Code.

Tekton's OpenBao resource provider authenticates from runtime `VAULT_TOKEN`. The [Tekton stack](../../programs/tekton/Pulumi.pantheon.yaml) selects `hashivault://pulumi` for its own state. The [delivery profiles](../../programs/tekton/delivery.ts) select individual backend fields from `pulumi-credentials` and the [runner](../../delivery/pulumi.ts) uses an in-memory session for Transit. The infrastructure program still requires the passphrase to populate the legacy Secret.

## Transit And Canary

The settled tracked target extends `openbao/pantheon` with Transit mount `transit`, key `pulumi`, policy `pulumi-transit`, and a `cyber` CLI OIDC role. The policy grants only encrypt and decrypt updates for key `pulumi`. The no-infrastructure [`programs/openbao-secrets-canary/`](../../programs/openbao-secrets-canary/) program has one required secret input and one secret export. Its `canary` stack was initialized directly with `hashivault://pulumi` and created no provider-managed infrastructure.

The canary verifies only that Pulumi can use Pantheon Transit as its secrets provider. It provides no backup, restoration, failover, or DR evidence.

## Reciprocal Transit

The [peer configuration](../../programs/openbao/peer.ts) separates three phases. `bootstrap` retains manual Shamir unseal. `escrow` adds the protected peer key and separate policies. `auto` also selects the other site's Transit service. Both [Romulus](../../programs/openbao/Pulumi.romulus.yaml) and [Pantheon](../../programs/openbao/Pulumi.pantheon.yaml) select `auto`. Each depends on a reachable peer, its Transit key and a valid renewable token in `openbao-transit-seal`. Keep the encrypted key backups accessible without either cluster. The original shares now authorize recovery operations.

The [operator utility](../../scripts/openbao-backup.py) streams snapshots or key backups to age. Each site [schedules](../../programs/openbao/schedule.ts) encrypted Raft snapshots every six hours. Pantheon reads both sites' uploads independently. Operators manage escrow, periodic credentials and offline restore tests. See [portable backups](../operations/portable-backups.md) and the [recovery procedure](../operations/openbao-recovery.md).

An authorized 2026-08-13 Pantheon apply removed the obsolete snapshot policy, snapshot Kubernetes role, Kubernetes auth configuration and backend, and chart TokenReview delegation binding without replacement while preserving Transit, OIDC, route, storage, and canary behavior. That remains historical evidence. Current source reintroduces platform-owned `auth/kubernetes` and TokenReview solely for the separately gated broad CI administrator identity; it does not restore snapshot, backup, or DR behavior. A previously published image artifact and two historical commits may remain in external and Git history, but the repository has no active maintenance contract for that artifact.

Operators retired the legacy Romulus deployment on 2026-08-13. Check any retained stack record before use. The independent peer does not replicate Pantheon application data.
