# App delivery operations

## Recall on Pantheon

Manage `pac-rfhold-recall` and the shared `delivery-recall-prod-*` resources through the [Pantheon Tekton stack](../../../programs/tekton/Pulumi.pantheon.yaml). Keep the retired `recall-ci/pantheon` stack out of automation. Confirm sole ownership before applying any changes to the profile.

The [application project](../../../programs/recall/index.ts) has one stack, `recall/prod`. Its first pin must match a successful main publication and pass registry verification for both architectures. Bootstrap with manual preview and approved up before enabling release. Subsequent main pushes may change only the application image. The single replica uses `Recreate`; consumers should reconnect and read `recall://events?after={id}` with the last processed report ID.

Check the SPA and `/.well-known/oauth-protected-resource/mcp` on `https://recall.holdenitdown.net`. Unauthenticated requests to `/api/reports` and `/mcp` must return 401. Keep `/livez` and `/readyz` internal. Verify operator sign-in, MCP discovery and notification delivery with a synthetic submission. Use synthetic reports only until retention, consent, deletion, application-specific access and auditing are available.

The three [Authentik providers](../../../programs/recall/authentik.ts) use distinct audiences. The browser and MCP client use public authorization flows. The server holds per-provider introspection credentials for Authentik 2025.10.2. Revalidate public-provider introspection before Authentik upgrades. Restart the deployment after rotating credentials. Never include tokens or report contents in diagnostics.

Silverfish is the first submitter. Its authenticated server exchanges the submit-only client credential for a scoped token. Never expose that credential to browser or native clients. Use a synthetic library to check the explicit capture, review and submission flow. Match the returned report ID to the Recall inbox. The SPA and MCP client remain read-only.

For recovery, suspend the Recall dispatcher with authorization, verify migration compatibility, and restore known-good code through a reviewed main commit. Preserve the protected namespace, database and backup claim. Validate restores separately before switching databases.

## Shared and isolated delivery

Each step that changes infrastructure, credentials or a repository requires separate approval.

For [Transit enrollment](../spec/tekton.md#application-secrets-providers), first verify both sites' restore evidence and independent operator access. Freeze automatic releases and manual writers. Save the encrypted checkpoint, matching stack file and baseline preview. Reconcile unrelated Tekton changes before updating the delivery profile. Verify the target runner, projected audience and policy with a disposable canary. Change the provider and land the matching configuration while writers remain paused. Compare resource identities and full previews without the passphrase before resuming. Stop on drift or partial migration. Never restore a checkpoint over concurrent writes.
Pantheon app profiles use `shared: true` and the existing `pipelines-as-code` credentials. Keep the deployer bindings active. The Git token has broader access than the single pin path checked by the runner. Treat every workflow with access to those credentials as trusted.

Before Transit opt-in, Artifacts and Re-search use `default` for NATS login. Homelab MCP preview keeps `openbao-pulumi-admin-v1`. Their execute steps mount a separate Kubernetes API token to read publications and update their own delivery state. Homelab MCP uses the tracked encrypted stack files and Grafana credentials. Inspect `prepare` for dependency output and `execute` for Git errors, Pulumi diagnostics and native update logs.
For shared profiles follow steps 1–3 and 8 below. Use `DELIVERY_SHARED=true bun delivery/request.ts preview smarthome-mcp/preview REVISION` and the same environment flag for `up`. Inspect the prefixed resources under `pipelines-as-code`. Shared profiles require `kubernetes:context: pantheon`.

Automatic releases can proceed if the only differences on Homelab main are other stacks’ image pins. Manual requests require the exact Homelab revision.

### Transit cutover for Artifacts, Re-search and Homelab MCP preview

1. Suspend the target dispatcher. Drain its Jobs and TaskRuns. Check the lock and pending requests. Land the runner code on Homelab main before any profile change. Update the affected NATS controller ConfigMaps before dispatch. Without a dispatcher override, each profile keeps its prior account. Verify that new Jobs mount the updated code. For both MCP stacks, seed the Grafana Stash and verify a clean preview without Grafana environment variables before removing the pipeline credential.
2. For `artifacts/prod`, `re-search/preview` and `re-search/prod`, verify the secret `nats-credentials` Stash and active broker generation. Check revocation separately. These runners skip the OpenBao NATS record check. Stop if the Stash needs a seed, rotation or repair. Follow [NATS operations](../../operations/nats-accounts.md) separately.
3. Preview the Tekton profile change. Each NATS target adds `delivery-<project>-<stack>-runner` and the corresponding `-transit` OpenBao role. The runner and publications RoleBindings switch from `default` to that runner. Only these dispatcher CronJobs set `DELIVERY_SECRETS_PROVIDER=hashivault://pulumi` to select the dedicated runner. The preview, up and release Tasks replace NATS login with Transit login. For `homelab-mcp/preview`, only those three Tasks change. Preserve its administrator login and Grafana access.
4. Keep dispatch suspended through the Tekton update. Check the live controller ConfigMap and Tasks before any dispatch. Confirm that the dispatcher can create TaskRuns and read target request and state ConfigMaps. Verify the runner's `get` on those ConfigMaps, `update` on target state and `list` on PipelineRuns in `pipelines-as-code`. Check the dispatcher's PipelineRun access too. Confirm that the dedicated runner cannot log into NATS or administrator roles. Verify the target login and Transit round trip. For MCP preview, check the administrator lease and both provider calls within 30 minutes.
5. Complete the provider migration and land the corresponding stack file under the freeze. Run a fresh preview through the target Task. Require an unchanged Stash for each NATS target. Compare the full preview with the baseline. Resume only after all checks pass. On failure, keep dispatch suspended and reconcile the controller, Tasks, identity, stack file and checkpoint together.

## Optional transition to isolated profiles

The shared deployer has cluster-wide access.
Inventory and migrate all consumers of that credential before revocation. This includes production and unrelated workflows.
Do not enable isolated profiles alongside the shared deployer. If consumers still need it, stop and plan narrower grants separately.
After separate approval, set `tekton:disableLegacyDeployer` first with no profiles. This removes subjects from every configured cluster's shared deployer binding.
Verify denial of Secret reads, Pod creation and ConfigMap changes for legacy identities. Check for other grants and privileged PaC identities.
Keep `tekton/pantheon` outside the runner until a separate administrator session design passes review.

## Prepare one target

1. Compare the [catalog](../../../delivery/catalog.ts), app source and last successful deployment. Check project, stack, backend, providers, data and resource names.
2. Verify the producer against the [publication contract](../spec/tekton.md#homelab-app-delivery). With all app checkouts alongside Homelab, run `PRODUCER_ROOT=.. bun test delivery/producers.test.ts` from the Homelab root. This checks simulated results. Restrict PaC metadata and results to trusted producers. Deny forged runs.
3. Verify the current digest set, Git revision and full ref. Replace `observed` with `revision` and `ref` in `delivery/pins/<project>/<stack>.json`. Preserve `images`.
4. Restrict each Forgejo writer to one target. Install [the policy](../../../delivery/pre-receive.ts) outside the checkout behind a trusted identity check. Map the authenticated bot to `DELIVERY_TARGET` on the server. Reject unknown bots and bypass paths. Test rejection of other files and refs.
5. Configure `tekton:deliveryProfiles` on `tekton/pantheon` with one [profile](../../../programs/tekton/delivery.ts) per approved target. Start with `operations: [preview]`. Supply `target`, digest-pinned `image` for `general-ci`, nonsecret S3 `backend`, `cluster` and HTTPS `server`. Use cluster `none` for cloud-only projects.
6. Use namespace `delivery-<project>-<stack>` with periods in the stack name replaced by hyphens. Reserve TaskRun creation for the dispatcher. Deny app identities access to this namespace, its service accounts and credential sources. Test these denials before any grant.
7. Provision `profile` as a Secret with the target kubeconfig under `kubeconfig` where applicable. Supply `Pulumi.<stack>.yaml` for external configuration. Preserve encrypted settings and secrets providers. Supply `credentials` separately with only the environment keys required by [the runner](../../../delivery/pulumi.ts). Never put credentials in requests or Git.
8. Verify Pulumi `v3.253.0`, locked dependencies and all provider requirements. Check the media submodule commit and access separately. Confirm model preparation and NFS prerequisites before Whispers updates.
9. For Artifacts and Re-search, verify the generated namespace-specific OpenBao role and `nats-pipeline` ConfigMap key `nats.json`. Check `ci/nats/rfhold/<project>/<stack>` and its exact exposure policy. The role and audience must match the delivery namespace.
10. For Homelab MCP preview, review the isolated `openbao-pulumi-admin-v1` binding separately. Verify the administrator policy and lease. Do not grant this role to production. Verify any extra Kubernetes contexts explicitly.

## Manual requests

Grant the operator only the appropriate group: `<namespace>-preview` or `<namespace>-up`.
Inspect the exact Homelab main commit before each request. Substitute its full SHA for `REVISION`.

```sh
bun delivery/request.ts preview smarthome-mcp/preview REVISION
```

Check the TaskRun status, resource names, field names and counts in the target namespace. Review value changes through an authorized private preview.
Require a no-change preview before migration. Obtain separate approval before `up` and enable that operation on the profile.
Repeat preview after profile changes. Substitute the reviewed `approval` fingerprint for `APPROVAL`.

```sh
bun delivery/request.ts up smarthome-mcp/preview REVISION APPROVAL
```

Each operation has one request slot. Wait for completion before the next request. A newer request supersedes a pending one.
An `up` request runs a fresh full-stack preview and checks its fingerprint against the approved preview. After the final Git checks, `pulumi up` recomputes the changes using the same stack configuration and pins. Avoid concurrent changes because Pulumi can see different state during the update. Observed pins allow preview only.

## Cutover and recovery

Freeze the old writer and drain queued runs. Confirm no app workflow retains deployment access.
For automatic delivery, provision Secret `pin-writer` with key `credential` in Git credential protocol format. Enable `release` alongside `preview` and `up`.
Expect one pin commit and one target update. Verify workload digests, readiness, outputs, storage and unchanged neighbors.
Preserve the prior writer for recovery until every stack passes. Adopt the dot CronJob separately before `tekton:manageDotScheduler` takes ownership.

On failure, suspend the dispatcher and inspect TaskRuns, `delivery-state`, Git and Pulumi status. Never clear a live lock.
The dispatcher retries a failed release twice. It stops if a lock survives a pod failure or history exceeds 500 matching runs.
After approval, clear a stranded `owner` only after all runs stop. Clear `release-attempt` for another retry cycle after diagnosis.
The same publication reuses a matching pin commit. Manual retries need a fresh request ID.
Check schema compatibility before a pin revert. Preview the prior set and restore only one writer at a time.
Leave retired resources, data and credentials intact until separate retention and shutdown decisions.

## BeamSpeak gates

Keep deployment credentials out of the BeamSpeak build. On `main`, publish the `beamspeak-server` index for Linux amd64 and arm64. Verify both platforms against the source revision before deployment.
For [public BeamSpeak](../../../programs/beamspeak/index.ts), wait for the `main` build and validate the private server. Push a signed, annotated `vX.Y.Z` tag at that commit. Prereleases do not qualify. The producer promotes the internal image. Homelab verifies the signature and ancestry again, copies both platforms to `ghcr.io/rfhold/beamspeak-server` under the source SHA and checks anonymous pulls. The public pin records the internal digest. Pulumi uses the same digest at GHCR.

In `pipelines-as-code`, mount `delivery-beamspeak-prod-ghcr` (`GHCR_TOKEN`) only for the copy step. The Pulumi step needs `delivery-beamspeak-prod-hcloud` (`HCLOUD_TOKEN`) and `delivery-beamspeak-prod-cloudflare` (`CLOUDFLARE_API_TOKEN`, zone and DNS read access only). Keep token administration credentials out of Tekton. The preflight tests backup restore before the installer stops the five services. Stop on cloud infrastructure changes, unexpected script changes or missing host state.

Use the [production pin](../../../delivery/pins/beamspeak/prod.json) for every preview. The stack file records the initial image. For a local preview, pass the pinned digest as `--config image=ghcr.io/rfhold/beamspeak-server@sha256:…` with a temporary copy of the stack configuration. If only one command completed, inspect host state before any further action. The release guard rejects partial updates.
The program upgrades the existing Hetzner host only. It requires the installed backup tools, issuer, keys, environment files and original store paths. Preflight checks restricted backup access and restores all five encrypted stores in temporary storage. The installer stops the old writers before copying stores and attachments under `/root/beamspeak-rollback.*`. It rolls back the service and Caddy configuration on failure. Verify store compatibility before each upgrade; rollback reuses live stores.
Check `beamspeak-container@` units for accounts, private, public, thinktank and bool. Check HTTPS and WebSocket routes and run the Pantheon `beamspeak-backup` job. The scheduled backup covers stores only. Retain the original package and rollback directory until recovery is verified.

For [private BeamSpeak](../../../programs/beamspeak-server/config.ts), verify the runtime image, private Gateway selectors and TLS listeners. Envoy routes accounts to 8070, WebSocket upgrades and MCP paths to 8090, and the web client to 8091. Only ingress Gateway pods may reach those ports. Set `BEAMSPEAK_TLS_GATEWAY_POD_IP` from the pod IP to enable these listeners.
Confirm private DNS for `beamspeak.holdenitdown.net` and `id.beamspeak.holdenitdown.net`. Verify the accounts certificate and passkey domain.
Reserve the media address. Check effective LAN and Nebula source ranges, NAT and policy enforcement for TCP and UDP 8080 (voice), 8081 (private conversations) and 8082 (video).
Require an outside-network denial test for both HTTPS hosts and media. Never expose these services through WAN port forwards.
Decide storage, invite policy, attachment retention and separate backup recovery before launch. Start with `enrollmentOnly: true` after first-create approval.
Enroll the private owner, supply its secret account ID and preview `enrollmentOnly: false` separately.
Test passkeys, chat, voice, TCP fallback, screen share, reconnect, persistence and an isolated restore. Preserve storage on failure.

`backup-accounts` and `backup-server` run at 03:15 and 03:45 UTC respectively once their role is enabled. Each job clones its Ceph claim, exports the encrypted SQLite store and includes the server's persistent files. It checks the encrypted archive against the source, restores the store in scratch space and checks for data before publishing under `beamspeak-pantheon` on the cluster backup share. It removes that role's archives older than 30 days only after success. Test after enrollment: an empty store fails the check.

Keep the protected backup identities, backup key, per-role store keys and accounts issuer recoverable independently of NFS. For recovery, use the matching role identity to decrypt into isolated storage, restore `store.tar` with `beamspeak-backup restore` into an empty store, run `beamspeak-backup check` and restore any `files` directory alongside the server store. Preserve the original issuer and verify authentication and attachments before switching claims. Never print keys or overwrite a live store.
