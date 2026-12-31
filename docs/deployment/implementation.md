# Tracked Deployment Implementation

## App delivery

[Tekton profile resources](../../programs/tekton/delivery.ts) default to an empty list in the [Tekton program](../../programs/tekton/index.ts).
Each configured target gets RBAC, request and state ConfigMaps, a two-minute dispatcher CronJob and selected Tekton Tasks. Shared profiles prefix resource names in `pipelines-as-code`. Isolated profiles use a dedicated namespace.
The [dispatcher](../../delivery/controller.ts) checks manual requests first. Automatic profiles also read PaC PipelineRuns.
The [event checks](../../delivery/events.ts) compare producer metadata and results with Git refs.
The [runner](../../delivery/run.ts) verifies [registry artifacts](../../delivery/registry.ts), [updates pins](../../delivery/git.ts) and invokes the [Pulumi guard](../../delivery/pulumi.ts).
The ordinary [main workflow](../../.tekton/push-main.yaml) does not deploy pin commits.

The [catalog](../../delivery/catalog.ts) includes manual infrastructure targets, the media submodule and the three Whispers projects.
It excludes Screenroom production, Inbox, retired servers and unowned historical records. Codex Proxy uses only `codex-proxy/prod`. Legacy Jupiter stacks and Tekton administration remain on hold.

Keep `sourcebot/romulus` on hold. The application and Redis stay scaled to zero, and CloudNativePG keeps `sourcebot-db` hibernated. Preserve the three claims. The retained program describes the running service. Reconcile pending operations before any approved restart. Disabling the program would remove resources.

Homelab MCP seeds `homelab-mcp-grafana-auth` once from the pipeline Grafana credential. Both stacks reuse their encrypted Stash and check its origin before configuring the provider. Changing the environment cannot rotate the retained credential. During rotation keep the old token valid until both stacks have a verified replacement.

Inbox retains its repository registration for NATS. `retiredRepositories` removes incoming hooks and loads pipeline definitions from the default branch, where Inbox has no workflows. This prevents old tagged definitions from deploying either environment. Keep both Inbox stacks for recovery.
The optional [dot CronJob](../../programs/tekton/dot-plugin-scheduler.yaml) suppresses the webhook response. It retains the hourly schedule.
See [app delivery operations](operations/app-delivery.md) for prerequisites and recovery.

This document summarizes repository source. It is not evidence that a build ran, an image exists in a registry, or a rendered resource matches a live cluster.

## Native release candidates

The [native CI stack](../../programs/native-ci/index.ts) runs in `native-ci` on Pantheon. Every two minutes the [tag verifier](../../programs/native-ci/tags.sh) checks signed annotated tags against the Tekton release keys and each repository's main history. The [dispatcher](../../programs/native-ci/dispatch.ts) creates a PipelineRun for each `vX.Y.Z-rc.N-PLATFORM` tag. The RC number is the build number. Keep the PipelineRun while its tag exists: removal permits redispatch.

For BeamSpeak, `just native-rc X.Y.Z-rc.N` signs all six platform tags and `vX.Y.Z-rc.N` at one revision. The version tag requests a GitHub prerelease. The public set contains Android, macOS, Arch, both Windows architectures and both Debian architectures. The iOS package stays in the private catalog. Existing platform-only releases stay on Forgejo.

The `beamspeak-github-v1` Task needs the `token` field at `ci/beamspeak/github-release` in the configured OpenBao KV mount. Restrict the GitHub token to Contents read/write on `rfhold/beamspeak`. The signed version tag must reach GitHub unchanged. The Task reads public Forgejo downloads and checks each digest against the five public build results. On GitHub, Debian filenames use `.` in place of `~`. Private iOS build status does not delay public packages.

Inspect a failed mirror and its draft before authorizing a retry. After reconciliation, removing only the `beamspeak-X-Y-Z-rc-N-github` PipelineRun allows the next scan to resume a matching draft. Never remove the platform runs to retry a mirror.

### Register an app

1. In `rfhold/<slug>`, add a JSON `.build.yaml` with `version: 1`, `application: <slug>` and a `platforms` map. Follow the Screenroom mobile recipes or BeamSpeak desktop recipes. Each `just ci PLATFORM` recipe writes unsigned files to `BUILD_OUTPUT_DIR`. Use the same platform names and artifact conventions as the worker. The relay requires anonymous HTTPS checkout of the repository.
2. Add one entry to [applications.json](../../programs/native-ci/applications.json). The [validator](../../programs/native-ci/registry.ts) checks the repository, platform identities and destinations. Example for Android:

   ```json
   {
     "sample": {
       "name": "Sample",
       "repository": "rfhold/sample",
       "androidCertificate": "<lowercase SHA-256 of the signing certificate>",
       "platforms": { "android": { "package": "net.example.sample" } },
       "distribution": { "forgejo": true, "obtainium": true, "catalog": true }
     }
   }
   ```

3. Provision credentials separately. Android uses `kv/ci/<slug>/android-signing` with a base64 PKCS12 `keystore`, `password` and alias `<slug>`. Use one dedicated key per app. Android TV needs a distinct package ID. The default version code equals `N`. For BeamSpeak's version formula, select `androidVersionCode: "semver"`: `((X * 100 + Y) * 100 + Z) * 10000 + N`.
4. For Apple, set `name` to the product name, plus `bundleId` and `keyOwner` per platform. Store the certificate and Ad Hoc profile under `kv/ci/<slug>/<platform>-distribution`. Use the same distribution identity for iOS and tvOS only with matching profiles. Both use `<keyOwner>/ios-key` under `kv/ci`. macOS uses `<keyOwner>/macos-key` and `<keyOwner>/macos-notarization`. Declare its exact executable, helper names and icon. Never put credentials in either repository.
5. Choose destinations. Forgejo accepts Android, Android TV, Windows, Debian, Arch, AppImage and macOS. Apple mobile and TV archives stay private. The catalog supports iOS, tvOS and Android. Android catalog entries require both Forgejo and Obtainium. An optional `programs/native-ci/catalog/<slug>.png` overrides the default icon.
6. Run `bun test programs/native-ci/`. Review all existing matching tags before activation. Preview and apply `native-ci/pantheon` with operator approval. Confirm the first PipelineRun uses the correct repository, package and release destination.

Pulumi supplies the registry to the relay, publisher, tag verifier, Apple broker and catalog. Workers receive their checkout policy from the relay. The Apple signer receives its target from the broker. App recipes cannot select credential paths. Existing platforms need no worker update for another registration. The shared Apple and publisher services retain their original `beamspeak-` resource names.

### Execution and distribution

`native-build` submits work to the relay. Only worker claims and job traffic cross the private HTTPS route. The relay uses a dedicated NATS account and stages artifacts and checksums on a protected 20 GiB CephFS claim. Each platform needs one JetStream consumer. Before adding a platform, check `maxConsumers` for `rfhold/build-worker` in [NATS](../../programs/nats/Pulumi.pantheon.yaml). Roll out quota increases before the relay, then update the polling workers. Daily cleanup removes job directories older than three full days. Use separate worker tokens and configure their SHA-256 fingerprints in the stack.

The [Mac worker](../../deploys/native-ci/net.holdenitdown.build-worker.plist) runs Apple builds as `ci`. Vulkan runs the other builds in rootless Docker through the [user service](../../deploys/native-ci/build-worker.service). Keep signing identities outside recipe environments. The [Android signer](../../programs/native-ci/android-sign.sh) checks the APK certificate and returns its digest.

Screenroom requires the iOS and tvOS SDKs, XcodeGen and Rust's `aarch64-apple-ios` and `aarch64-apple-tvos` targets on the `ci` user's `stable` toolchain. Install `nightly` with `rust-src` for the Apple build scripts. Targets installed on a pinned Rust toolchain do not carry over to `stable`.

The [Mac signing service](../../deploys/native-ci/net.holdenitdown.apple-signer.plist) enters the `ci-sign` user session and runs as `ci-sign` (UID 492). It pulls jobs from the [Apple broker](../../programs/native-ci/apple.ts) using a separate machine credential. OpenBao issues five-minute tokens restricted to the requested profile and signing identity. The signer reads Apple intermediate certificates from `~/Library/Keychains/apple-ca.keychain-db`, uses a temporary signing keychain and retains notarization receipts. A macOS release requires Apple acceptance and a validated stapled ticket. The iOS and tvOS Ad Hoc IPAs stay private.

The [publisher](../../programs/native-ci/publish.sh) checks the manifest and signed digest where applicable. It reads the shared Forgejo release credential through its own OpenBao role. Each platform appends files and checksums to `release/vX.Y.Z-rc.N` at a single commit. Debian uses `trixie-rc/main`. Arch and macOS use `<package>-rc`, including the cask in `rfhold/homebrew-tap`. `packageName` defaults to the repository slug. N1 Deck uses `n1-deck` for packages and `n1-deck-mcp` for checkout and release assets. Serialize retries for each platform. Never move an RC tag or overwrite a conflicting package. If an Apple submission has no saved ID, reconcile with Apple before retrying.

Use `-appimage` for Waltr's Linux build and `-android` for its APK. The older unsuffixed Waltr RC workflow uses a different Android key. Use platform tags for all future mobile builds. Waltr and Nebula Edge use dedicated Android keys and semver version codes. Back up local data before uninstalling an older APK signed with the shared key.

Nebula Edge follows the standard Forgejo and Homebrew paths. Keep it off GitHub. Its private iOS distribution record includes `profile` and `extension_profile` for the app and packet tunnel. Renew both together for the same devices. The install page lists registered mobile apps before their first release and adds downloads after successful ingestion.

The [private app catalog](../../programs/native-ci/catalog/serve.ts) serves `https://install.holdenitdown.net` on Pantheon's default gateway. Anyone with network access can download an IPA, including its embedded device identifiers. Use Safari on a provisioned device. On Android, open the Obtainium link or import the JSON file. The config follows Forgejo releases, including prereleases.

The [ingestion Task](../../programs/native-ci/catalog/ingest.ts) checks the signed digest after iOS or tvOS signing or Android publication, then retains the five newest versions per app and platform. Only private IPAs and release metadata go to the protected catalog volume. The web pod mounts it read-only and has no signing credentials. For Apple TV, download the tvOS IPA on a Mac and install it with Apple Configurator on a provisioned device. Screenroom's mobile and TV APKs have separate Obtainium filters and share a dedicated Screenroom signing key. Replacing an install signed with the old shared key requires uninstalling it, which clears local data.

## Image Classes

| Class | Tracked source | Publishing path |
| --- | --- | --- |
| Generic CI helpers | [`docker/bun-ci/Dockerfile`](../../docker/bun-ci/Dockerfile), [`docker/tauri-e2e-ci/Dockerfile`](../../docker/tauri-e2e-ci/Dockerfile), [`docker/tauri-release-ci/Dockerfile`](../../docker/tauri-release-ci/Dockerfile) | Path-filtered Tekton BuildKit pipelines are configured to publish the mutable Bun and Tauri E2E images and the version-tagged Tauri release image |
| Application images | The four image guides indexed in [`README.md`](README.md) | Three manual GitHub workflows are configured to publish version-tagged GHCR images; no workflow references `docker/vllm/` |

The CI helpers provide workflow tooling and follow the Dockerfile-only Tekton pattern. The application images package database extensions, NVR models, or an inference runtime and are not generic CI environments.

## CI Toolchain Contracts

- [`docker/general-ci/Dockerfile`](../../docker/general-ci/Dockerfile) installs `protoc-gen-prost` 0.5.0 and `protoc-gen-tonic` 0.5.0 with exact-version `cargo install --locked` commands.
- [`docker/general-ci/versions.sh`](../../docker/general-ci/versions.sh) checks both plugins and Buf 1.47.2.
- [`docker/rust-ci/Dockerfile`](../../docker/rust-ci/Dockerfile), [`docker/android-ci/Dockerfile`](../../docker/android-ci/Dockerfile), and both Tauri Dockerfiles pin Rust 1.96.0 with explicit Clippy and rustfmt components.
- Each native image's final Dockerfile copies and executes its adjacent `verify.sh`; the current publication pipeline uses that final build context.
- [`docker/tauri-release-ci/verify.sh`](../../docker/tauri-release-ci/verify.sh) checks release tools, SDK packages, Java 17, and Rust targets. It also compiles, links, and executes an ALSA C probe without audio hardware.
- The release image uses NDK 29.0.14206865 and build-tools 36.0.0. `android-ci` retains NDK 29.0.13846066 and build-tools 35.0.0.

The visible Kuri release consumer retains its version-tagged builder reference and `Always` pull policy. Source inspection does not establish other repositories' consumers or registry contents. See [verification.md](verification.md#ci-toolchain-verification) for local evidence and unresolved image checks.

## Focused Rust/Web And Browser Images

| Source | Tracked behavior |
| --- | --- |
| [`docker/rust-web-ci/Dockerfile`](../../docker/rust-web-ci/Dockerfile) and [`verify.sh`](../../docker/rust-web-ci/verify.sh) | Bookworm toolchain; native/offline WASM checks; web glue execution with a locked, tool-owned fixture |
| [`.tekton/build-rust-web-ci.yaml`](../../.tekton/build-rust-web-ci.yaml) | Native amd64/arm64 builds, architecture-matched verification, unique manifest tag, and digest result; no `latest` |
| [`docker/playwright-ci/Dockerfile`](../../docker/playwright-ci/Dockerfile) and [`verify.mjs`](../../docker/playwright-ci/verify.mjs) | amd64-only Bookworm browser tools, exact Playwright metadata contract, nonroot sandboxed Chromium local-page check |
| [`.tekton/build-playwright-ci.yaml`](../../.tekton/build-playwright-ci.yaml) | Unique candidate tag, restricted amd64 verification with memory-backed shared memory, and digest promotion to a unique final tag |

The Rust/web image supplies tools, not Kuri application dependencies or caches. Kuri's Dockerfile retains its current provisioning; digest-based adoption remains deferred.

Kuri's `scripts/test-browser-image.mjs` validates repository-local Playwright/core metadata against the image contract. Its configuration imports the current Apps browser harness, forces the Chromium sandbox, and adds `--locked --offline` to Cargo commands. This opt-in launcher does not alter current Kuri CI adoption.

## AppImage Main Dependency Inspection

[`tauri-release-build.yaml`](../../src/components/tekton-tasks/tauri-release-build.yaml) extracts the actual AppImage without FUSE or application startup. It resolves the main executable through the single root desktop entry and requires a safe `usr/bin` amd64 ELF64 binary.

Before APK signature operations and final asset installation, the Task checks the main ELF dependency closure with `ldd`. Resolution uses AppDir `usr/lib`, ELF RPATH/RUNPATH, and builder-host defaults. Any unresolved direct, transitive, or version dependency fails the check; unrelated plugins do not define this closure.

If the closure links `libasound.so.2`, the Task requires resolution and reports `bundled` or `builder-host`. A valid application without that dependency reports `not-linked` and passes.

The Task requires `timeout` and `realpath` from coreutils, `readelf` from binutils, and `ldd` from libc-bin. It bounds execution time and private output, clears probe environments, and cleans temporary extraction data. This checks builder resolution, not target-OS portability, application startup, dynamic plugin loads, devices, Wayland, permissions, or audio acceptance.

## Tekton

- [`programs/tekton/index.ts`](../../programs/tekton/index.ts) passes configured repositories and deployment credentials into the Tekton component.
- [`src/components/tekton.ts`](../../src/components/tekton.ts) creates PAC `Repository` resources and per-cluster deployer access.
- The deployer `ClusterRole` grants the existing CRUD verb set to both `jobs` and `cronjobs` in the `batch` API group.
- The deployer `ClusterRole` grants the deployment CRUD verb set to cert-manager `certificates` while retaining get and list access to `clusterissuers`.
- [`programs/tekton/Pulumi.pantheon.yaml`](../../programs/tekton/Pulumi.pantheon.yaml) configures the shared component to provision deployer access for Romulus and Pantheon.
- [`programs/tekton/Pulumi.pantheon.yaml`](../../programs/tekton/Pulumi.pantheon.yaml) includes `rfhold/kokoro-server`, `rfhold/whisperx-server`, `rfhold/smarthome-mcp`, and `rfhold/esp-wifi-cam` in the tracked PAC repository list.
- [`programs/tekton/index.ts`](../../programs/tekton/index.ts) reads the optional plain `tekton:kuri-android-signing-cert-sha256` configuration value, and [`src/components/tekton.ts`](../../src/components/tekton.ts) maps it to `KURI_ANDROID_SIGNING_CERT_SHA256` only on the exact `rfhold/kuri` PAC `Repository`.
- [`src/components/tekton-tasks/tauri-release-build.yaml`](../../src/components/tekton-tasks/tauri-release-build.yaml) references the shared OpenBao login StepAction and confines credentials to memory-backed Task storage.
- Its `artifact-prefix` parameter selects the APK and AppImage filename prefix, defaults to `kuri`, and requires a portable lowercase slug. Waltr consumers explicitly pass `waltr`.
- [`src/components/tekton-tasks/forgejo-release-upsert.yaml`](../../src/components/tekton-tasks/forgejo-release-upsert.yaml) references the same login StepAction and reconciles Forgejo release metadata and replacement assets using a token read into memory-backed Task storage.
- [`src/components/tekton-tasks/kustomization.yaml`](../../src/components/tekton-tasks/kustomization.yaml) registers both release Tasks without changing the existing `forgejo-release` resource.

### Shared Release Contracts

[`programs/tekton/index.ts`](../../programs/tekton/index.ts) adds shared release identities through the current OpenBao attachment gate. They supplement the legacy Kuri and ESP contracts; this source change does not migrate those consumers.

| Contract | Shared value |
| --- | --- |
| Build ServiceAccount, role, policy, audience | `tauri-release-build-v1` |
| Publication ServiceAccount, role, policy, audience | `forgejo-release-v1` |
| Build KV v2 API path | `kv/data/ci/signing/android/release` |
| Publication KV v2 API path | `kv/data/ci/forgejo/release` |
| Public trust Secret and key | `pipelines-as-code/release-trusted-signers`, `signing-key.asc` |

Both ServiceAccounts disable automatic token mounts. Each role binds its exact ServiceAccount, namespace, and audience, suppresses `default`, and issues non-renewable batch tokens with 900-second TTL and maximum TTL. Each policy reads only its exact secret path and `auth/token/lookup-self`. The shared publisher has no ESP firmware private-key permission.

The Tekton program accepts optional public armored key configuration `tekton:release-trusted-signers` for the public trust Secret. It does not import secret payloads or create Forgejo credentials.

The optional `tekton:android-signing-cert-sha256-by-repository` map supplies fingerprints by exact enrolled repository name. [`src/components/tekton.ts`](../../src/components/tekton.ts) emits `ANDROID_SIGNING_CERT_SHA256` only on the matching PAC repository, never globally. The legacy Kuri configuration and `KURI_ANDROID_SIGNING_CERT_SHA256` parameter remain independent.

These statements describe the source target, not an applied release platform. Live identity readback, secret bootstrap, negative authorization checks, and consumer release canaries require separate authorization. See the [shared bootstrap runbook](../operations/shared-release-secret-bootstrap.md).

## Shared Service Deployment v1 API

The four additive Tasks reside in [`src/components/tekton-tasks/`](../../src/components/tekton-tasks/kustomization.yaml). Legacy Tasks remain unchanged. These are source contracts, not evidence of cluster installation or registry publication. Consumer execution requires separate installation approval.

All parameters below have string type. JSON inputs have an 8192-character limit. Task scripts validate allowed fields and reject shell fragments as executable input. Registry operations use HTTPS and Docker auth from `/tekton/home/.docker/config.json`, or the `DOCKER_CONFIG` directory. Docker credential helpers, identity tokens, and cross-host bearer-token endpoints fail closed. Config-blob reads allow at most three HTTPS storage redirects without forwarding registry credentials. Other redirects fail. No Task creates an application `latest` alias.

### `service-build-v1`

| Parameter | Contract |
| --- | --- |
| `repository` | Untagged registry/repository |
| `revision` | Exactly 40 lowercase hexadecimal characters |
| `arch` | `amd64` or `arm64` |
| `builder-address` | `tcp://HOST:PORT`; caller selects the native builder |
| `context` | Workspace-relative build context; default `.` |
| `dockerfile` | Context-relative regular Dockerfile; default `Dockerfile` |
| `target` | Required named stage; test targets fail |
| `revision-arg` | `REVISION` default, or `OCI_REVISION` |
| `expected-user` | `65532:65532`, `10001:10001`, or `node` |

Workspace `source` is required. Optional read-only workspace `git-credentials` requires a Secret binding. Files `.gitconfig` and `.git-credentials` become BuildKit secret mounts `gitconfig` and `git-credentials`. Files `GIT_AUTH_TOKEN` and `GIT_AUTH_HEADER` use matching secret IDs. Credentials never become build arguments.

Result `image` contains `repository@sha256:DIGEST`. Result `platform` contains `linux/ARCH`. The Task copies the client from the consumer-pinned `docker.io/moby/buildkit:v0.26.3@sha256:5601811fde88bb9e8a577bfe804af82bccb712e1cd07ff94663bded5e628cf75` into a pod-local tool volume. The execution step uses `general-ci:latest` with `Always`.

BuildKit publishes by digest. The Task checks actual config architecture, OS, revision label, and user, then creates `<SHA>-<arch>`. A verified current architecture alias serves retries without another build. If the alias appears during a build, the Task verifies it and returns that image instead of its own. Registry requests time out after 15 minutes, because registry garbage collection can delay them for several minutes. The caller owns checkout integrity and native builder selection.

### `service-manifest-v1`

Parameters: `repository`, `revision`, `expected-user`, and `sources`. Repository, revision, and user follow the build contract. No workspace is required. Result `image` contains the immutable joined index.

`sources` contains an explicit immutable array in amd64, arm64 order:

```json
[
  {"arch":"amd64","image":"registry.example/org/app@sha256:AMD64_DIGEST"},
  {"arch":"arm64","image":"registry.example/org/app@sha256:ARM64_DIGEST"}
]
```

The placeholders require actual 64-character lowercase digests. Every image must use the supplied repository. Only Faktory visual-renderer uses the explicit one-entry amd64 array. Metadata checks compare exact descriptor media types, sizes, platforms, user, and revision. The Task publishes `repository:<SHA>` without another architecture-alias lookup.

### `service-promote-v1`

Parameters: `revision`, `version`, and `images`. Version accepts stable `vX.Y.Z`, without prerelease, build metadata, or leading zeroes. No workspace is required. Result `images` contains a JSON object whose keys identify Pulumi image configuration.

`images` contains one through six entries:

```json
[
  {"key":"image","repository":"registry.example/org/app","platforms":["amd64","arm64"],"user":"65532:65532"},
  {"key":"visualRendererImage","repository":"registry.example/org/renderer","platforms":["amd64"],"user":"node"}
]
```

Keys and repositories must be unique. Each source is `repository:<SHA>`. The Task resolves every source once and verifies all sources before any publication. It also prechecks all destination version tags before the first write. A structured `MANIFEST_UNKNOWN` 404 permits creation; auth, network, and other registry errors fail.

Copies preserve the source index bytes and digest. The Task verifies destination digests and returns immutable references. Same-digest destinations pass; conflicts fail. Multi-repository publication is not atomic. A restart accepts identical completed aliases and completes absent aliases after the full precheck. Registry immutable-tag protection or exclusive writers must protect against external concurrent writers; OCI Distribution has no conditional tag-create operation.

### `service-pulumi-up-v1`

| Parameter | Contract |
| --- | --- |
| `source-subdir` | Required workspace-relative program directory |
| `stack` | Explicit Pulumi stack |
| `image-config` | JSON object with one through six config keys and immutable image values |
| `authentik-enabled` | `true` or `false`; default `false` |
| `grafana-enabled` | `true` or `false`; default `false` |
| `openbao-enabled` | `true` or `false`; default `false`; exclusively homelab preview |

Workspace `source` is required. There are no Results. The Task guards Bun `1.3.5` and Pulumi `v3.253.0`, then runs frozen dependency installation. It invokes `pulumi up --stack STACK --yes --skip-preview` with one `--config KEY=IMMUTABLE_IMAGE` argument per map entry.

The Task streams `pulumi up` stdout and stderr to the Tekton `execute` step logs on success or failure. Pulumi's default secret redaction stays enabled. It does not protect arbitrary values that programs or providers print without marking them as secret. Restrict access to these logs and do not print credentials from deployment programs. Version and dependency-install output remain private.

| Fixed credential source | Keys and behavior |
| --- | --- |
| Secret `tekton-cluster-kubeconfig` | Key `kubeconfig`; read-only `/etc/kubeconfig/kubeconfig` |
| Secret `pulumi-credentials` | `PULUMI_CONFIG_PASSPHRASE`, `PULUMI_BACKEND_URL`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`; required |
| Secret `authentik-credentials` | `AUTHENTIK_URL`, `AUTHENTIK_TOKEN`; optional references; enable flag requires both |
| Secret `grafana-credentials` | `GRAFANA_URL`, `GRAFANA_TOKEN`; optional references; enable flag requires both |

Disabled optional flags remove those credentials before subprocess execution. Grafana retains `GRAFANA_URL` and translates `GRAFANA_TOKEN` to `GRAFANA_AUTH`. There is no arbitrary `envFrom`, secret-name, or script parameter.

Only the homelab preview consumer enables OpenBao. Its PipelineRun uses `taskRunSpecs` to select `serviceAccountName: openbao-pulumi-admin-v1` for this Task. An authority guard requires that ServiceAccount and `stack: preview` before the login StepAction. Standard consumers retain their non-admin identity and leave OpenBao disabled.

The fixed StepAction role is `openbao-pulumi-admin-v1`; the exact policy is `openbao-pulumi-admin`; the maximum accepted lease is 1800 seconds. The Task projects audience `openbao-pulumi-admin-v1` into `openbao-ci-jwt`. A memory-backed `openbao-ci-session` volume holds the fixed token path. The script clears inherited `BAO_*` and `VAULT_*` values, then guards token mode, length, and whitespace. It reads the token after dependency installation. It removes the token and memory-backed CLI homes on exit. No JWT or token enters a workspace, Result, or log. This Task adds no ServiceAccount, role, or policy.

### Consumer Composition

Service pipelines import shared Tasks through `pipelinesascode.tekton.dev/task` from `https://git.holdenitdown.net/rfhold/homelab/raw/branch/main/src/components/tekton-tasks/<task-name>.yaml`. Pipelines as Code resolves the referenced definitions for each run. Main builds use `service-build-v1` and `service-manifest-v1`; stable releases use `service-promote-v1`.

BuildKit, dependency installation and Pulumi updates stream native output to Tekton. Git and preview stderr pass through. The gate reads preview JSON privately and reports diagnostics. Pulumi retains default secret masking and suppresses stack outputs.

Every independent image/platform build runs concurrently. Separate amd64 and arm64 Tasks can select different builder addresses without an accidental matrix Cartesian product. A caller can also use one architecture matrix per image when its builder selection preserves that association.

```yaml
matrix:
  params:
    - name: arch
      value: [amd64, arm64]
```

A matrix consumer must pair each immutable image Result with its platform Result. It must not reconstruct mutable architecture aliases. A caller with explicit build Tasks can supply manifest `sources` directly:

```yaml
- name: sources
  value: >-
    [{"arch":"amd64","image":"$(tasks.build-amd64.results.image)"},
     {"arch":"arm64","image":"$(tasks.build-arm64.results.image)"}]
```

Main deploys consume immutable manifest Results:

```yaml
- name: image-config
  value: >-
    {"image":"$(tasks.manifest-app.results.image)",
     "companionImage":"$(tasks.manifest-companion.results.image)"}
```

Stable-tag deploys pass `$(tasks.promote.results.images)` directly as `image-config`. Promotion entry keys must match the program's image config keys. Six services use main-preview and tag-prod; Codex and Claude proxies retain main-prod only. Repository checkout, scans, signed-tag trust, and repository-specific version validation remain consumer-local. Common build, index, promotion, and Pulumi mechanisms use shared `taskRef` names.

Local fixtures can verify protocol and command behavior without a registry or cluster. They do not prove native image execution, registry compatibility, or live Task admission.

## BuildKit

[`programs/buildkit/Pulumi.pantheon.yaml`](../../programs/buildkit/Pulumi.pantheon.yaml) selects Artemis and Jupiter for AMD64 and Mars for ARM64. [`programs/buildkit/index.ts`](../../programs/buildkit/index.ts) preserves the original endpoints and exports `amd64JupiterHost` separately. The shared `service-build-v1` Task on Homelab `main` uses [repository affinity](spec/buildkit.md) for the standard AMD64 address. Legacy `buildkit-build` clients keep their original endpoints.

[`src/components/buildkit.ts`](../../src/components/buildkit.ts) creates one-replica StatefulSets backed by those hostPath caches. Each BuildKit daemon holds `buildkitd.lock` for its cache lifetime, so node maintenance must terminate the pinned builder cleanly before K3s restarts.
