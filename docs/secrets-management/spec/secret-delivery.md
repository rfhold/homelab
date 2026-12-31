# Secret Delivery

## Purpose

This specification governs Pulumi and Tekton secret delivery, including Kuri's task-local OpenBao access.

## Requirements

### Requirement: Pulumi Workload Delivery Boundary

Pulumi MUST remain the mechanism that renders Kubernetes `Secret` resources for workloads. A workload MAY source its value through an approved OpenBao workflow, but direct pod-side OpenBao injection is outside the first-rollout contract.

#### Scenario: A workload consumes a Kubernetes Secret

- Given an approved value is held in OpenBao
- When a Pulumi program reconciles the workload
- Then Pulumi materializes the Kubernetes Secret expected by that workload without committing the value to source

#### Scenario: Direct injection is proposed

- Given a proposal uses External Secrets Operator, CSI, or an injector sidecar
- When it is evaluated against the first-rollout boundary
- Then it is deferred to a separate specification and approval

### Requirement: Transit Secrets Provider

OpenBao MUST expose Transit at mount `transit` with key `pulumi`. The `openbao/pantheon` stack MUST remain the sole Pulumi owner for the mount, key, `pulumi-transit` policy, and `cyber` CLI OIDC role. The role MUST receive only the required Transit encrypt and decrypt operations for that key.

Before creation or import, an authorized inventory MUST inspect each mount, key, auth method, policy, and role. Operators MUST stop on unmanaged ownership, incompatible configuration, or ambiguous identity. An exact current object MUST use a checkpoint-backed import under separate state-mutation authorization.

#### Scenario: A stack changes providers

- Given OpenBao is initialized and unsealed and the `transit/pulumi` key exists
- When an authorized Pulumi operator uses Transit
- Then its token can encrypt and decrypt through that key without unrelated OpenBao access

### Requirement: Isolated Secrets-Provider Canary

The `openbao-secrets-canary` stack MUST use `hashivault://pulumi`. The stack MUST own no cloud, Kubernetes, Authentik, S3, or OpenBao resource. It MUST store one non-displayed secret value only to test checkpoint encryption and decryption.

The canary MUST read `VAULT_SERVER_URL` and `VAULT_SERVER_TOKEN` from the trusted runtime environment. The token MUST NOT enter stack configuration, source, checkpoint output, or evidence. A no-change preview MAY verify that Pantheon Transit can decrypt the canary configuration without displaying its value.

The canary proves only the Pantheon Transit provider path. Recovery requires a separate [isolated restore](../../operations/openbao-recovery.md).

#### Scenario: The canary uses Transit

- Given Transit and a least-privilege runtime token are available
- When an operator receives separate state-mutation authorization
- Then the canary uses `hashivault://pulumi` and its secret remains undisclosed

### Requirement: Active stack encryption

Active Homelab stacks MUST use the shared Pantheon `hashivault://pulumi` provider. Retired, empty and suspended stacks retain their existing providers until separately approved. Preserve old passphrases for historical state. A runner with access to the shared key can decrypt other stacks' wrapped keys if it obtains their ciphertext. Restrict checkpoint access accordingly.

#### Scenario: An operator migrates a stack

- Given writers are paused and encrypted copies of the prior checkpoint and configuration are available
- When the operator changes providers
- Then the configuration and checkpoint MUST agree on the wrapped key, managed resources MUST match and the full preview MUST preserve the baseline before writers resume

#### Scenario: The managed site differs from the Transit site

- Given `openbao/romulus` manages the Romulus API while Pantheon protects its state
- When Pulumi reconciles the stack
- Then the secrets provider MUST use Pantheon credentials and the resource provider MUST use separate Romulus credentials

### Requirement: Current Tekton Credential Prerequisites

The Tekton infrastructure program MUST receive a non-empty `PULUMI_CONFIG_PASSPHRASE` and `PULUMI_BACKEND_URL` while it provisions the legacy pipeline Secret. [Transit application runners](../../deployment/spec/tekton.md#application-secrets-providers) MUST omit the passphrase. Tekton MUST NOT receive an OpenBao root token.

#### Scenario: Required environment is absent

- Given `PULUMI_CONFIG_PASSPHRASE` or `PULUMI_BACKEND_URL` is empty
- When a Tekton update is prepared
- Then the operator stops before applying the resulting credential Secret

### Requirement: Kuri Release Secret Delivery

The `openbao/pantheon` stack MUST own a KV v2 mount at `kv`. Pulumi MUST manage only the mount configuration. Pulumi MUST NOT manage, read, export, or persist any Kuri secret payload.

An authorized operator MUST import Android signing material at logical path `ci/kuri/android-signing`. The payload MUST contain only `keystore-base64`, `store-password`, `key-alias`, and `key-password`. The operator MUST import the Forgejo token at logical path `ci/kuri/forgejo-release` under field `token`. That token MUST grant only required release publication operations on `rfhold/kuri` and `rfhold/esp-wifi-cam`. The operator MUST import the ESP firmware signing key at logical path `ci/esp-wifi-cam/firmware-signing` under field `private-key-base64`.

The `tekton/pantheon` stack MUST consume the OpenBao URL, Kubernetes auth path, and KV mount path through the current attachment gate. It MUST own separate build and publication identities. Each identity MUST use one exact ServiceAccount, namespace, audience, role, and policy. Each role MUST issue non-renewable batch tokens with no `default` policy and a 900-second TTL and maximum TTL.

Build policy `kuri-tauri-build-v1` MUST grant only `read` on `kv/data/ci/kuri/android-signing` plus `read` on `auth/token/lookup-self`. Publication policy `kuri-forgejo-release-v1` MUST grant only `read` on `kv/data/ci/kuri/forgejo-release`, `read` on `kv/data/ci/esp-wifi-cam/firmware-signing`, and `read` on `auth/token/lookup-self`. Neither policy MUST grant list, metadata, other sibling-secret, write, delete, token-renewal, or token-revocation capabilities.

The current `pipelines-as-code/android-keystore` Kubernetes Secret MUST remain for finance and cuthulu compatibility. Kuri MUST NOT use that compatibility Secret under this contract.

#### Scenario: A Kuri build reads signing material

- Given a task uses `pipelines-as-code/kuri-tauri-build-v1` and projects audience `kuri-tauri-build-v1`
- When it authenticates to role `kuri-tauri-build-v1`
- Then its batch token can read only the Android signing payload and its own token metadata

#### Scenario: A publication task reads release material

- Given a task uses `pipelines-as-code/kuri-forgejo-release-v1` and projects audience `kuri-forgejo-release-v1`
- When it authenticates to role `kuri-forgejo-release-v1`
- Then its batch token can read only the Forgejo publication payload, ESP firmware signing payload, and its own token metadata

### Requirement: Shared Release Secret Delivery

The shared release model MUST supplement the legacy Kuri and ESP contracts. Legacy identities, secret paths, outputs, and firmware access MUST remain unchanged. Consumer migration requires separate approval.

An authorized operator MUST import shared Android material at logical path `ci/signing/android/release` within mount `kv`. The payload MUST contain only `keystore-base64`, `store-password`, `key-alias`, and `key-password`. The operator MUST import the shared Forgejo token at logical path `ci/forgejo/release` under field `token`. Its repository scope MUST match the approved shared consumers. Neither Pulumi nor repository source MUST contain these payloads.

The Tekton program MUST own ServiceAccounts, roles, policies, and audiences `tauri-release-build-v1` and `forgejo-release-v1`. Each ServiceAccount MUST disable automatic token mounts. Each role MUST bind only its exact ServiceAccount and namespace. It MUST attach only its task policy, suppress `default`, and issue non-renewable batch tokens with 900-second TTL and maximum TTL.

Build policy `tauri-release-build-v1` MUST grant only `read` on `kv/data/ci/signing/android/release` and `auth/token/lookup-self`. Publication policy `forgejo-release-v1` MUST grant only `read` on `kv/data/ci/forgejo/release` and `auth/token/lookup-self`. The shared policies MUST NOT grant ESP firmware access, legacy-path access, list, metadata, write, delete, renewal, or revocation capabilities.

The optional plain `tekton:release-trusted-signers` configuration MUST contain only a public armored key. Tekton MUST materialize that key as `pipelines-as-code/release-trusted-signers`, key `signing-key.asc`. This public trust contract MUST NOT carry private keys or credentials.

The optional plain `tekton:android-signing-cert-sha256-by-repository` map MUST use exact enrolled repository names. Each matching PAC `Repository` MUST receive its own fingerprint as `ANDROID_SIGNING_CERT_SHA256`. The global provider resource and unrelated repositories MUST NOT receive that value. Legacy `KURI_ANDROID_SIGNING_CERT_SHA256` behavior MUST remain unchanged.

#### Scenario: A shared publisher authenticates

- Given a task selects `pipelines-as-code/forgejo-release-v1` and projects audience `forgejo-release-v1`
- When it authenticates to role `forgejo-release-v1`
- Then its batch token can read only the shared Forgejo payload and its own token metadata
- And the ESP firmware secret path reports `deny`

### Requirement: Secret Handling

Root tokens, unseal or recovery material, OIDC client secrets, Transit automation tokens, Pulumi secret values, and Kubernetes Secret data MUST NOT appear in repository files, command transcripts, screenshots, or operational evidence.

#### Scenario: An operator records bootstrap evidence

- Given bootstrap or migration succeeds
- When evidence is written
- Then it contains status, identifiers, timestamps, and sanitized outcomes only

### Requirement: Pipeline Grafana Credentials

The Tekton Pulumi program MUST use Grafana administrator credentials only as provider inputs to provision a dedicated Admin service account for pipeline automation. It MUST deliver a non-expiring service-account token through the `pipelines-as-code/grafana-credentials` Kubernetes Secret with `GRAFANA_URL` and `GRAFANA_TOKEN` keys, and MUST NOT materialize the Grafana administrator username or password in that Secret.

#### Scenario: Grafana pipeline credentials reconcile

- Given the Grafana runtime stack exports its API URL and administrator credentials
- When the Tekton stack reconciles
- Then it provisions the dedicated pipeline service account and writes only its URL and token contract to the pipeline Secret

#### Scenario: A pipeline uses Grafana credentials

- Given a PipelineRun needs Grafana API access
- When its task is defined
- Then the task explicitly references the approved Secret keys rather than receiving Grafana credentials globally

## References

- [`programs/openbao-secrets-canary/index.ts`](../../../programs/openbao-secrets-canary/index.ts)
- [`programs/tekton/index.ts`](../../../programs/tekton/index.ts)
- [`src/components/tekton.ts`](../../../src/components/tekton.ts)
- [OpenBao operations](../../operations/openbao.md)
- [Legacy Kuri and ESP release secret bootstrap](../../operations/kuri-release-secret-bootstrap.md)
- [Shared release secret bootstrap](../../operations/shared-release-secret-bootstrap.md)
- [Unresolved migration state](../verification.md)
