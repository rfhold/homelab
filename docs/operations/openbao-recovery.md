# OpenBao recovery and peer unseal

Use this procedure only with approval for the named operation, cluster and storage destination. Keep this runbook, client binaries and recovery access available offline. No step requires Tekton or the Pulumi secrets canary to start.

| Start first | Key to restore | Escrow source | Normal peer address |
| --- | --- | --- | --- |
| Pantheon | `unseal-pantheon` | Romulus | `https://openbao-romulus.holdenitdown.net` |
| Romulus | `unseal-romulus` | Pantheon | `https://openbao.holdenitdown.net` |

Each Raft cluster owns its data. Recovering one site does not restore the other's data. After migration, three recovery shares can authorize administrative recovery. They cannot replace a missing Transit key.

## Disposable rehearsal

Review [the drill](../../scripts/openbao-drill.py) and [the backup utility](../../scripts/openbao-backup.py) first. Run `python3 -B scripts/openbao-drill.py` with the target `bao` binary on `PATH` in an isolated environment. The drill uses loopback, fresh single-voter servers, one share per server and synthetic data. It checks a Shamir restore, reciprocal migration, explicit token renewal and both startup orders. It tests retained data and fresh storage separately. It cannot establish three-voter failover, automatic renewal, Gateway trust or offline custody.

## Prove Pantheon recovery first

1. Check the live server version, cluster ID, leader, three healthy voters and independent access to three Shamir shares. Stop on degraded quorum or missing custody. Keep shares, tokens and decrypted responses out of logs and chat.
2. Select offline age recipients and an independent, access-controlled destination with hard-link support. Keep snapshot and key escrow identities separate. Verify recovery access without either cluster. Use Python 3.11+ and `age`. Disable shell tracing.
3. Encrypt a random challenge with `transit/pulumi`. Preserve its ciphertext, expected digest and encrypted canary checkpoint independently. Obtain an approved short-lived token with only `read` on `sys/storage/raft/snapshot`. The current administrator policy denies this path. Bootstrap requires separately authorized snapshot access before the peer policies exist. Supply `BAO_TOKEN` privately to this process only.

   ```sh
   python3 scripts/openbao-backup.py pantheon snapshot --recipient "$SNAPSHOT_RECIPIENT" --destination "$UNUSED_SNAPSHOT_PATH"
   ```

4. Retrieve the encrypted snapshot independently. Compare its SHA-256 against the separately recorded digest. Record the time, source cluster ID, version and Raft index. Treat the snapshot as production-sensitive throughout. The utility checks archive structure and plaintext checksums. It checks only the presence of the sealed checksum. A forced restore bypasses that seal check.
5. Prepare a disposable same-version Raft server with empty storage on an isolated network. Block outbound traffic, discovery, callbacks and all production endpoints. Use an explicit loopback address and a clean environment. Verify the target is disposable before continuing.
6. Initialize and unlock the disposable server with temporary credentials. Decrypt the snapshot into private memory-backed storage. Check the gzip stream for corruption. Restore with `bao operator raft snapshot restore -force` **only on the isolated target** using its temporary token.
7. Wait for the restored clone to seal. Restart only the disposable server with the same storage. OpenBao 2.5.3 can report the temporary threshold until restart. Confirm the restored Shamir threshold and share count match the source before entering the original shares privately with `bao operator unseal`. Verify the original cluster identity, challenge digest, expected mount and policy metadata, and restart persistence. Check the copied canary against the clone and a disposable backend. Use an approved offline operator credential or isolated root generation ceremony. Suppress all secret responses.
8. Record elapsed time, snapshot age and pass/fail evidence. Destroy the clone and temporary material. Stop on any mismatch. Never initialize an existing production voter or force a restore over live storage.

## Prepare both sites

1. Inspect the existing `openbao/romulus` stack record, backend and provider context. Require empty resource ownership, no stale PVCs and three schedulable hosts. Verify `shared-fs` supports durable Raft writes, independent claims and node failover. Stop if storage or historical ownership is uncertain.
2. Review a full-stack preview before each approved update. Reject unexpected replacements, PVC changes, public routes or unrelated identity changes. Keep both OpenBao stacks independently accessible during recovery.
3. Deploy Romulus in `bootstrap`. With `OrderedReady`, expect only `openbao-chart-0` initially. Verify it has empty Raft storage and is uninitialized. Initialize it once with five shares and a threshold of three. Confirm custody before unsealing it. As each next pod appears, join it to the leader and unseal it with the same shares. Verify three voters on separate hosts and one leader. Establish independent offline custody and prove manual restart and snapshot recovery. Verify private routing, active-only endpoints, DNS and certificate trust from both sites. The Gateway-to-pod hop uses HTTP. Assess exposure there before sending escrow material.
4. Set `openbao:peer-seal-phase` to `escrow` on each stack separately. Use a site-specific runtime `VAULT_TOKEN` for each provider. Inspect key metadata and policies. Both backup and export are irreversible permissions on these dedicated keys. Restrict privileged policy writers and audit key access. Keep `transit/keys/pulumi` non-exportable.
5. For each source, use only its `unseal-<peer>-escrow` policy for backup. Run the following with the appropriate public recipient and unused destination:

   ```sh
   python3 scripts/openbao-backup.py "$SOURCE" escrow --recipient "$ESCROW_RECIPIENT" --destination "$UNUSED_ESCROW_PATH"
   ```

6. Restore each backup independently to a fresh temporary Transit mount. Decryption yields the original Base64 backup string. Supply it through stdin to `bao write transit/restore/<key> backup=-`. Never overwrite an existing key. Verify all versions and decrypt a pre-recorded random challenge without printing plaintext. Repeat after every rotation. Retain versions needed by old snapshots.
7. Issue a renewable orphan periodic token on each source with only the matching `unseal-<peer>` policy. Omit `default`. Choose a renewal period that covers approved maintenance. Install it privately in the consuming namespace as Secret `openbao-transit-seal`, field `token`. Check encryption, decryption, renewal and denial of key backup, sibling keys and snapshots. Verify renewal across a full period. Escalate renewal failures immediately.

## Migrate one cluster at a time

Rehearse [OpenBao seal migration](https://openbao.org/docs/concepts/seal/) on isolated restored data first. Freeze application writes and node maintenance before the final snapshot of each site. Preserve that snapshot, its digest and original Shamir custody independently. Keep both sites healthy.

1. Select Pantheon first. Set `openbao:peer-seal-phase` to `auto`. Verify the reviewed `OnDelete` StatefulSet, peer address, key name and Secret reference. Unexpected pod replacements also adopt the changed configuration.
2. Replace one standby at a time. Enter the current Shamir shares interactively with `bao operator unseal -migrate` for each share. Check quorum and standby membership before proceeding. On 2.5.3 the migrated follower may return HTTP 500 for seal status while the leader still uses Shamir. If the disruption budget blocks another eviction, preserve it. Confirm the follower is unsealed, all three Raft voters are healthy at the same index and failure tolerance is one before a leadership handoff. If a Shamir leader wins, stop and reassess.
3. Step down the old leader. Confirm the Transit leader logged `seal migration complete` and all three voters replicated the change. Replace each remaining old-revision standby separately, including the former leader. Verify automatic unseal, unchanged claims and three healthy voters after each replacement. Confirm application access and the approved canary.
4. Test another automatic standby restart and recover a fresh snapshot in isolation. Release the freeze only after quorum, renewal, restored challenges and application checks pass. Repeat for Romulus only after all Pantheon checks pass.

On failure, stop replacements and preserve quorum. Before migration starts, withdraw the pending configuration under a reviewed rollback. After migration starts, retain the original seal service and key versions. Reverting YAML alone cannot reverse migration. Returning to Shamir requires the supported reverse migration with a disabled Transit stanza and the recovery threshold. Snapshot rollback loses subsequent writes. Inventory and reconcile affected changes under separate recovery approval before reopening writes.

## Cold start with either peer unavailable

1. Select the first site from the table. Verify the backup digest and restore the indicated key into a temporary, independently initialized Transit server. Use a trusted TLS endpoint reachable only by the recovering site. Test the challenge first.
2. Issue a temporary key-scoped token. Under incident authorization, override only the first site's seal endpoint and token outside Pulumi. Preserve the key name, mount, certificate validation, node IDs and PVCs. Keep reconciliation paused. Do not redirect the normal peer hostname globally.
3. Start enough existing voters to form quorum. Confirm the original cluster identity and sealed-data continuity. Verify its hosted key can serve the second site. Replace expired tokens privately before starting the second site.
4. Start the second site against the first. Verify its active endpoint, quorum, data and hosted key. Restore the first site's normal peer address and token. Restart one standby at a time and step down before restarting the leader.
5. Confirm both sites can restart independently with the other available. Revoke temporary tokens, destroy the temporary server and verify reconciliation matches source.
6. Rehearse both startup orders on isolated copies, including clean-storage restores. Record recovery times and data loss windows. A disposable drill alone cannot establish production recoverability.

Before migrating workload providers, require scheduled independent encrypted snapshots, freshness and restore alerts, and tested retention. Monitor quorum, sealed voters, peer HTTPS availability, token renewal, escrow currency and restore-test age. Agree on destinations, cadence, retention and alert ownership before enabling automation.
