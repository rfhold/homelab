# Tekton Delivery

## Homelab app delivery

After each stack's cutover, app pipelines publish images and report their digests. Homelab owns Pulumi execution and pin commits.
Keep the shared v1 interfaces available for producers during the transition. Keep unrelated client releases separate.

| Producer | Main | Stable `vX.Y.Z` tag |
| --- | --- | --- |
| Artifacts, Claude Proxy, FTP to Immich | prod | None |
| Codex Proxy | prod | None |
| Recall, Silverfish | prod | None |
| Faktory, Homelab MCP, Re-search, Smarthome MCP, Waltr | preview | prod |
| Screenroom | preview | None |
| BeamSpeak | `beamspeak-server/pantheon` | `beamspeak/prod` |

Use [the catalog](../../../delivery/catalog.ts) for exact producer names, repositories, platforms and stack identities.
Require one successful push PipelineRun with a string result named `published-images`.
Use compact JSON with unique keys. Map every catalog key to its full `cr.holdenitdown.net/rfhold/<name>@sha256:<digest>` reference.
For example, Smarthome MCP supplies only `image`. Artifacts supplies `image`, `workerImage` and `postgresImage` together.
Require the commit alias on main and the version alias on stable tags. Verify platform configs against the Git revision.
Only the current main commit or highest stable tag qualifies. Skip unsupported events. Reject stale, conflicting or incomplete releases.

Private BeamSpeak uses the same verified image for the accounts and server Deployments and their `backup-accounts` and `backup-server` CronJobs. Automatic releases may change only those image references. A backup job alone cannot satisfy the required workload image check.

Public BeamSpeak requires a trusted signature on the current main commit and a healthy private rollout of that revision and digest. Copy the verified dual-platform index to GHCR under the commit SHA only, preserve the digest and verify anonymous pulls. The full-stack preview may update `container-preflight` and replace the `install` command only for the same image digest change. Reject changes to the host, DNS, firewall, credentials or command scripts. The preflight must verify backup restore before installation.
Keep public Hetzner state, DNS and data independent from the private LAN and Nebula server.

Each release can change one pin file and deploy one stack. Check the staged path and validate the pin before pushing. Shared profiles use the existing PaC writer. Isolated profiles require a server-side path and content check.
Serialize operations per stack. Recheck source and Homelab revisions before apply. Never force a push.
Automatic updates permit only verified package or image changes and their approved telemetry fields.
Preview the entire selected stack for every release and manual operation. Run `pulumi up` against the same stack, configuration and pins. Do not use resource targets, exclusions or Pulumi plan files. Block automatic releases if the preview contains any unrelated change. Update Screenroom’s telemetry version in place.
Manual `preview` and `up` require separate authorization for the exact stack and Homelab revision.
Neither operation can change pins. Deny arbitrary arguments, replacements, deletes, refresh, import and state edits.
Keep deployment credentials outside app namespaces. Require a separate approval before profile activation or first deployment.

## Application secrets providers

Profiles default to the current passphrase. Shared Pantheon application profiles with a registered image route can select `secretsProvider: hashivault://pulumi`. Public `beamspeak/prod` uses a dedicated Pantheon runner with `cluster: none`, no kubeconfig and separate GHCR promotion and Hetzner deployment credentials. Reject a mismatched stack file, an unexpected runner, an absent wrapped key or mixed credentials. Exclude bootstrap stacks and shared default accounts. For opted-in releases, publish pins only after a successful full preview. Verify freshness again before the update.

Bind each dedicated runner to its own Kubernetes authentication role and audience. Request only `pulumi-transit` with a nonrenewable batch token for at most 45 minutes. Expose the projected JWT only to the login step. Consume the token once from memory. Use the canonical Pantheon HTTPS address. Select individual backend fields from `pulumi-credentials`. Omit the passphrase. Mask literal session tokens and their standard Base64 encodings in Pulumi diagnostics and update logs.

`artifacts/prod`, `re-search/preview` and `re-search/prod` switch from `default` to dedicated runners at opt-in. Each runner reuses the stack's secret `nats-credentials` Stash. Require exactly one `same` step for that Stash in the full preview. The application validates the retained output. These Tasks omit the NATS login, projected NATS identity and credential input. Preserve the [shared NATS roles](#nats-account-credentials) for other workflows.

Only `homelab-mcp/preview` reuses the administrator session for Transit. Keep its `openbao-pulumi-admin-v1` ServiceAccount, role, audience, sole `openbao-pulumi-admin` policy and 30-minute maximum lease. Set `VAULT_ADDR` to `https://openbao.holdenitdown.net`. Supply the same session as `BAO_TOKEN` and `VAULT_TOKEN` to Pulumi. Grant no additional policies.

All opted-in runners share the same Transit key. A runner with another stack's ciphertext can request decryption. Protect backend access and treat executable repository code as trusted. Separate roles allow independent revocation of future logins. Existing batch tokens can remain valid until expiry.

## Deployer RBAC

Shared profiles use the existing Tekton grants in `pipelines-as-code`. Isolated profiles require removal of the shared binding subjects first.
Verify all prior consumers first. The new namespace roles must use distinct OpenBao audiences and leave legacy v1 role contracts intact.
Manual applies must match the reviewed preview fingerprint, target, profile and Homelab revision.

The shared Tekton deployer credentials MUST authorize deployment workflows to get, list, watch, create, update, patch, and delete both `batch/v1` Jobs and CronJobs. CronJob support MUST NOT broaden unrelated API-group permissions.

The shared Tekton deployer credentials MUST authorize deployment workflows to get, list, watch, create, update, patch, and delete namespaced `cert-manager.io` Certificates. They MUST authorize only get and list access to cluster-scoped `cert-manager.io` ClusterIssuers.

The shared Tekton deployer credentials MUST authorize get, list, create, and patch on `policy/v1` PodDisruptionBudgets across namespaces. This allows Pulumi to create missing budgets and patch existing ones without granting update or delete.

The shared Tekton deployer credentials MUST authorize get, list, watch, create, update, patch, and delete on namespaced `postgresql.cnpg.io/v1` ImageCatalogs. This rule MUST NOT grant access to cluster-scoped ClusterImageCatalogs.

## PAC Repository Enrollment

When the Pantheon Tekton stack is rendered, its Pipelines as Code repository configuration MUST include `rfhold/kokoro-server`, `rfhold/whisperx-server`, `rfhold/smarthome-mcp`, and `rfhold/esp-wifi-cam`. It MUST NOT retain the replaced `rfhold/kokoro` or `rfhold/whisperx` names. Enrollment does not change provider-wide webhook behavior or PAC global provider configuration.

When the plain `tekton:kuri-android-signing-cert-sha256` configuration value is set, only the exact `rfhold/kuri` PAC `Repository` MUST receive it as `KURI_ANDROID_SIGNING_CERT_SHA256`. The global provider resource and all other repository resources MUST NOT receive this parameter.

The optional plain `tekton:android-signing-cert-sha256-by-repository` configuration MUST map exact enrolled repository names to Android certificate SHA-256 fingerprints. Each matching PAC `Repository` MUST receive only its own `ANDROID_SIGNING_CERT_SHA256` value. The global provider resource MUST NOT receive this parameter. Unenrolled map keys MUST fail validation. Each fingerprint MUST contain exactly 64 hexadecimal characters without separators. The legacy Kuri configuration and parameter MUST remain unchanged.

## Shared Release Trust

The Tekton program MUST own Secret `pipelines-as-code/release-trusted-signers` with key `signing-key.asc` when optional plain configuration `tekton:release-trusted-signers` supplies a public armored key. The configuration MUST contain no private key material. Consumers MUST use this shared trust contract explicitly; this addition MUST NOT change legacy consumer trust or credentials.

## OpenBao Administration Attachment

The Tekton OpenBao administration attachment MUST default to disabled and MUST be enabled only for `tekton/pantheon`. When enabled, Tekton MUST reference the `openbao/pantheon` stack and consume its canonical URL, Kubernetes-auth enabled state, auth mount path, and administrator policy name. Program evaluation MUST reject a disabled or incomplete producer contract and MUST require a non-empty runtime `VAULT_TOKEN` so the Vault-compatible provider cannot fall back to `~/.vault-token`.

The Tekton stack MUST own ServiceAccount `pipelines-as-code/openbao-pulumi-admin-v1` with automatic token mounting disabled and OpenBao Kubernetes auth role `openbao-pulumi-admin-v1`. The role MUST bind only that ServiceAccount, namespace, and audience `openbao-pulumi-admin-v1`, attach only the exported `openbao-pulumi-admin` policy with no automatic `default` policy, and issue non-renewable batch tokens with 1800-second TTL and maximum TTL. Tekton MUST export the enabled state, ServiceAccount identity, role name, and audience as durable consumer contracts.

The `openbao/pantheon` stack MUST be reconciled before `tekton/pantheon`. This platform source establishes only the identity and OpenBao role attachment. Each repository PipelineRun remains responsible for selecting the ServiceAccount, projecting a token for the exact audience, and logging in. Neither stack MUST create a static token Secret or persist a reviewer JWT.

## OpenBao Kubernetes Login StepAction

The shared `pipelines-as-code/openbao-kubernetes-login` StepAction MUST log in only to `https://openbao.holdenitdown.net/v1/auth/kubernetes/login`. Its parameters MUST be limited to the non-secret OpenBao role, the one expected policy, a maximum accepted lease of no more than 3600 seconds, and the JWT and session volume names required by StepAction admission. The volume-name parameters MUST default to `openbao-ci-jwt` and `openbao-ci-session`. It MUST accept only non-renewable batch tokens whose lease is within the requested bound and whose token policy list contains exactly the expected policy.

The StepAction MUST run in the same Task pod as the later Pulumi step. By default, the consuming Task MUST provide a projected ServiceAccount token with the repository role's exact audience as read-only volume `openbao-ci-jwt` at `/var/run/secrets/openbao-ci/jwt` and a memory-backed `emptyDir` as writable volume `openbao-ci-session` at `/var/run/secrets/openbao-ci/session`. A consumer MAY select different Task volume names through the two volume-name parameters, but the projected JWT and session storage types and all in-container mount and token paths remain fixed. The StepAction reads only `/var/run/secrets/openbao-ci/jwt/token` and atomically writes the OpenBao token to `/var/run/secrets/openbao-ci/session/token` with mode `0400`; the later step reads that fixed file from the same pod.

The JWT, login response, and issued token MUST remain in those pod-local memory-backed mounts and MUST NOT be printed or transferred through Tekton Results, a workspace, a Kubernetes Secret, or any RWX or cross-pod handoff. The StepAction MUST emit no Results. The consuming Task owns the projected audience, Task volume names, and memory `emptyDir` definitions but cannot redirect the fixed in-container credential mount or token paths.

## Firefox Extension Release

Pantheon PaC MUST enroll `rfhold/browser-use`. Its unsigned CI MUST NOT use OpenBao.

The shared `firefox-release-sign-v1` account, role, audience, and policy MUST use the same OpenBao contract as the shared release build accounts. The policy MUST read only `kv/data/ci/signing/firefox/release` and token self-lookup. Pulumi MUST NOT own or store the `jwt-issuer` and `jwt-secret` payload.

The Firefox release consumer MUST validate a signed annotated Firefox tag, its exact revision and `main` ancestry, and its agreement with the extension version. It MUST import the shared Task by immutable Homelab commit. The Task MUST use Mozilla's unlisted channel and output only the signed XPI and its SHA-256 in the output workspace. It MUST NOT publish to Forgejo or write Git refs. See [Firefox release operations](../operations/firefox-release.md).

## Versioned Shared Service Deployment Tasks

The additive `service-build-v1`, `service-manifest-v1`, `service-promote-v1`, and `service-pulumi-up-v1` Tasks MUST preserve all legacy Task interfaces. Consumers MUST wait for a separately approved platform installation before execution. Source registration does not prove cluster availability.

The eight-service migration MUST build every deployable image from main. All independent image/platform builds MUST run concurrently. Every image MUST support native amd64 and arm64 builds, except Faktory visual-renderer, whose joined index MUST declare only amd64. Six services MUST deploy main commit images to preview and stable version aliases to prod. Codex and Claude proxies MUST retain main-to-prod only.

Deployment paths MUST NOT run functional, unit, integration, or runtime smoke test jobs. Compile steps, asset builds, security scans, metadata checks, and signature checks MUST remain. Maintained CI steps MUST use `general-ci:latest` with `Always`; third-party tools MUST retain their current versions. Application images, build-base images, and dependencies MUST remain unchanged.

### Pipelines as Code Imports

Each service consumer PipelineRun MUST import exactly its referenced shared Tasks from Homelab `raw/branch/main` through `pipelinesascode.tekton.dev/task`. Changes to a shared Task MUST preserve compatibility with consumers of that version. Pipelines as Code inlines the definitions at resolution time. Cluster installation remains a separate operation.

### Native Build Contract

`service-build-v1` MUST accept an untagged repository, full lowercase 40-character revision, architecture, native builder address, context, Dockerfile, explicit non-test target, expected user, and revision argument name. The argument name MUST be `REVISION` or `OCI_REVISION`. The architecture MUST be `amd64` or `arm64`. The expected user MUST be `65532:65532`, `10001:10001`, or `node`.

The Task MUST publish by digest through BuildKit metadata. It MUST verify actual Linux architecture, revision label, and user before the `<SHA>-<arch>` alias. Its Results MUST expose the immutable image and actual platform. A retry MUST accept a verified current architecture alias, including one that appears during its build; conflicting metadata MUST fail. Optional Git credentials MUST enter BuildKit only through Secret-backed workspace files and secret mounts.

### Commit Index Contract

`service-manifest-v1` MUST accept explicit immutable platform sources, repository, full revision, and expected user. It MUST verify structured config metadata and exact declared platforms. Baseline Linux ARM64 MUST accept an absent variant or `v8`; AMD64 MUST require an absent variant. Verification MUST reject other variants. New index descriptors MUST omit the equivalent ARM64 `v8` variant; promotion MUST preserve immutable source bytes and identity. It MUST verify descriptor media types, sizes, and digests. It MUST publish a valid joined OCI index as `repository:<SHA>` and return its immutable image. It MUST NOT resolve mutable architecture aliases. The sole single-platform exception MUST use an explicit amd64 source array.

### Stable Promotion Contract

`service-promote-v1` MUST accept one through six image entries, full revision, and stable `vX.Y.Z` version. Every entry MUST declare a unique Pulumi config key, unique repository, exact platform policy, and expected user. The Task MUST resolve every commit index once. It MUST verify all sources and precheck every destination before the first copy. Copies MUST use the original immutable source snapshot and preserve its digest.

Only a structured registry 404 with a nonempty errors array containing exclusively `MANIFEST_UNKNOWN` or `NAME_UNKNOWN` codes MUST permit tag creation. Required source manifests MUST still fail when absent. Authentication, network, unknown 404, and conflicting destination errors MUST fail. Same-digest destinations MUST remain idempotent. The Task MUST verify every destination after publication and return an immutable image map. It MUST NOT rebuild images or create application `latest` aliases.

Multi-repository publication cannot provide atomicity. A restart MUST accept identical completed destinations and finish absent destinations after the full precheck. Operators MUST use registry immutable-tag protection or exclusive writers to prevent external concurrent tag replacement. OCI Distribution offers no conditional tag-create operation; Task prechecks alone cannot enforce that race boundary.

### Pulumi Contract

`service-pulumi-up-v1` MUST accept a workspace-relative source directory, stack, and immutable image-config map with one through six keys. It MUST guard Bun `1.3.5` and Pulumi `v3.253.0`. It MUST install dependencies with the frozen lockfile, then invoke `pulumi up --yes --skip-preview` directly. It MUST NOT run a separate preview.

The Task MUST distinguish Pulumi version check and update failures. It MUST stream `pulumi up` stdout and stderr to the Task logs without disabling Pulumi's default secret redaction. It MUST keep version checks and dependency installation output out of the logs and MUST NOT write Pulumi streams to Results or workspaces.

The Task MUST use fixed kubeconfig and Pulumi Secret references. Optional Authentik and Grafana references MUST use explicit enable flags and optional Kubernetes references. Disabled flags MUST remove those credentials before subprocess execution. Grafana MUST retain `GRAFANA_URL` and translate `GRAFANA_TOKEN` to `GRAFANA_AUTH`. Arbitrary script, environment, and secret expansion MUST NOT form part of this interface.

Only the homelab preview consumer MUST enable OpenBao. Its TaskRun MUST select `openbao-pulumi-admin-v1` through PipelineRun `taskRunSpecs`. Before login, the Task MUST require that ServiceAccount and the `preview` stack. It MUST reference the current login StepAction with fixed role, exact policy, audience, and memory-backed session storage. Standard consumers MUST leave OpenBao disabled and retain their non-admin identity.

The Task MUST clear inherited `BAO_*` and `VAULT_*` values. It MUST guard the fixed session token file and expose the token only to the Pulumi subprocess. It MUST delete the token and memory-backed CLI homes on exit. It MUST NOT persist, copy, or output the source JWT or token. This interface MUST NOT provision privileges, ServiceAccounts, or policies.

All untrusted parameter values MUST enter executable scripts through environment variables. JSON inputs MUST contain bounded data, not shell fragments. Local parameter, Result, workspace, and credential details appear in the [implementation reference](../implementation.md#shared-service-deployment-v1-api).

## NATS account credentials

The NATS program MUST own account identities, quotas, claims, and credential generations.
Tekton MUST consume only the NATS application credential output.
It MUST validate repository and environment bindings before OpenBao exposure.
Each pipeline role MUST read exactly one credential path with no default policy.
Each role MUST bind the current shared `default` ServiceAccount in `pipelines-as-code`.
CI MUST retain its current shared deployment credentials and Repository placement.
The projected-token audience MUST equal `openbao-nats-v1`; batch-token lifetime MUST NOT exceed 600 seconds.

`service-pulumi-up-v1` MUST default `nats-enabled` to `false`.
When enabled, it MUST accept only `preview` or `prod` stacks and a configured `nats-repository`.
It MUST hold credentials from OpenBao in memory.
It MUST reject revoked credentials and excess session policies.
It MUST supply `PULUMI_NATS_CREDENTIALS` only to the Pulumi subprocess environment.
Application Pulumi MUST mark that value secret.
Dependency installation MUST NOT receive that credential environment variable.
It MUST clear inherited credential contents and the legacy `PULUMI_NATS_CREDENTIALS_FILE` variable.
When disabled, it MUST supply neither credential variable.
It MUST NOT transfer credentials through arguments, Results, logs, or workspaces.
These optional parameters MUST preserve legacy consumers.

NATS provisioning MUST NOT create isolated repository namespaces or separate CI deployment identities.
CI remains trusted platform infrastructure; OpenBao role selection does not establish tenant isolation.

## Tauri Prerelease Build Task

The shared `pipelines-as-code/tauri-release-build` Task MUST accept source and output workspaces plus an application-relative path, SemVer version without a leading `v`, Android versionCode, caller-supplied builder image (normally `tauri-release-ci:latest`, with explicit overrides preserved), expected signing-certificate SHA-256 fingerprint, and OpenBao role, exact policy, and KV v2 signing-secret API path. The OpenBao role is also the projected ServiceAccount token audience. The signing secret MUST provide `keystore-base64`, `store-password`, `key-alias`, and `key-password` fields under the KV v2 `data.data` object.

The Task MUST invoke `openbao-kubernetes-login` by StepAction reference in the same Task pod. It MUST store the projected JWT, OpenBao token, KV response, decoded keystore, Tauri version override, and APK verification output only in pod-local memory. It MUST NOT place credentials in parameters, Results, logs, source, or output workspaces.

The Task MUST accept `artifact-prefix` with compatibility default `kuri`. The prefix MUST match `^[a-z][a-z0-9]*(-[a-z0-9]+)*$` and contain at most 63 characters. The Task MUST validate it before any build. Waltr consumers MUST explicitly pass `waltr`.

The Task MUST install dependencies from the application's frozen pnpm lockfile. It MUST build one Linux x86_64 AppImage and one universal release APK. It MUST align and sign the APK, then verify its signature and expected certificate fingerprint. The output workspace MUST contain only `PREFIX-VERSION-linux-amd64.AppImage` and `PREFIX-VERSION-android-universal.apk`, where `PREFIX` equals `artifact-prefix`. The Task MUST reject unsafe paths, malformed versions, invalid version codes, unexpected artifact counts, and signing-contract failures.

## Shared Release OpenBao Identities

Tekton MUST add identities `tauri-release-build-v1` and `forgejo-release-v1` in `pipelines-as-code`. Each ServiceAccount MUST disable automatic token mounts. Each role, policy, and audience MUST exactly match its ServiceAccount name. Each role MUST bind only its exact ServiceAccount and namespace, attach only its task policy, and suppress `default`. Both roles MUST issue non-renewable batch tokens with 900-second TTL and maximum TTL.

Policy `tauri-release-build-v1` MUST grant only `read` on `kv/data/ci/signing/android/release` and `auth/token/lookup-self`. Policy `forgejo-release-v1` MUST grant only `read` on `kv/data/ci/forgejo/release` and `auth/token/lookup-self`. The shared publisher MUST NOT read the ESP firmware private key.

The shared identities MUST supplement the legacy Kuri identities. Legacy roles, paths, outputs, and ESP firmware access MUST remain unchanged. Consumer migration requires a separate change. The shared Tasks MUST retain explicit OpenBao role, policy, and path parameters.

## Publication OpenBao Identity

The current `pipelines-as-code/kuri-forgejo-release-v1` publication identity MUST serve both Kuri Forgejo releases and ESP firmware releases. Its ServiceAccount, role, audience, and policy MUST remain `kuri-forgejo-release-v1`. Tekton MUST NOT create a separate ServiceAccount, role, or policy for ESP firmware signing.

The identity MUST retain non-renewable batch tokens with a 900-second TTL and maximum TTL. Its KV v2 secret-data permissions MUST allow `read` on exactly `<kv-mount>/data/ci/kuri/forgejo-release` and `<kv-mount>/data/ci/esp-wifi-cam/firmware-signing`. The firmware-signing secret MUST provide one `private-key-base64` field containing the base64-encoded private key under the KV v2 `data.data` object. Tekton MUST export the firmware-signing path and field as a distinct ESP consumer contract that references this publication identity.

## Forgejo Release Upsert Task

The shared `pipelines-as-code/forgejo-release-upsert` Task MUST accept an input workspace, HTTPS Forgejo base URL, repository owner and name, tag, target commitish, title, workspace-relative body file, prerelease and draft booleans, up to 20 workspace-relative asset paths, and OpenBao role, exact policy, and KV v2 token-secret API path. The OpenBao role is also the projected ServiceAccount token audience. The token secret MUST provide a whitespace-free `token` field under the KV v2 `data.data` object.

The Task MUST invoke `openbao-kubernetes-login` by StepAction reference in the same Task pod and keep the projected JWT, OpenBao token, KV response, API payloads, and API responses in pod-local memory. It MUST validate path containment, regular files, body and asset bounds, duplicate asset basenames, booleans, identifiers, and HTTP response contracts. It MUST URL-encode API path and query values and MUST report failed HTTP status codes without printing response bodies.

The Task MUST get a release by tag, create it when absent, or patch it when present. For every requested asset it MUST delete all existing same-name assets before uploading the replacement. Its sole Result MUST contain the numeric release ID. The existing `forgejo-release` Task remains a separate compatibility interface for current consumers.
