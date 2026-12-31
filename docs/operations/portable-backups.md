# Portable backups

The [producer](../../backups/produce.py) encrypts each backup before upload. The [drive agent](../../backups/drive.py) copies ciphertext from Pantheon to mounted exFAT drives. Neither process needs a vault session or private recovery key. The configuration alone provides no recovery guarantee.

## Before activation

1. Secure each age identity offline. Test decryption without Vaultwarden, OpenBao or either cluster. Keep private keys off the portable drive.
2. Review a full preview of `object-storage/pantheon`. Expect a protected `portable-backups` claim and four users. Stop on unrelated changes. Obtain deployment approval.
3. Verify HTTPS, conditional creates, readback and denied operations with disposable data. Test each credential against a sibling prefix. Never distribute the bucket owner credential. The client requests exclusive creation. The policy alone cannot enforce immutability.
4. Verify the actual PostgreSQL version, TLS certificate and volume ownership. Verify the OpenBao recovery prerequisites in the [runbook](openbao-recovery.md).
5. Require separate approval for each host, drive, production capture and schedule. Keep current backups in place until isolated recovery succeeds.

## Scheduled OpenBao snapshots

Both [OpenBao stacks](../../programs/openbao/schedule.ts) use a pinned [image](../../backups/Dockerfile) built from the repository root. [The scheduled producer](../../backups/scheduled.py) uses age for the X25519 snapshot recipient and boto3 for conditional writes. Pantheon runs at 00:00, 06:00, 12:00 and 18:00 UTC. Romulus runs 15 minutes later.

Provision `openbao-snapshot` in each `openbao` namespace outside Pulumi. Supply `access` and `secret` from that site's S3 writer, `recipient` from `openbao-snapshots.pub` and `token` from the local OpenBao site. Issue an orphan periodic token with only `openbao-raft-snapshot`, no default policy and a 168-hour period. Each run renews it before capture. Replace expired tokens through operator authentication. Revoke superseded tokens by accessor. Keep these credentials separate from peer unseal tokens.

Pantheon's `openbao-readback` Secret contains only `access` and `secret` for `portable-reader`. Two independent jobs check the latest objects and their hashes every 15 minutes. Each requires a snapshot from the latest scheduled interval after 20 minutes of grace. Check the source job in each cluster and the corresponding reader in Pantheon. Restore from Dev separately. Keep all copies and review Ceph and drive free space monthly. No expiry or prune operation is authorized.

[Grafana rules](../../programs/grafana-alerts/openbao.ts) send failures, lost freshness verification and overdue drills directly to `homelab-mcp-prod`. Romulus failures are detected through missing or invalid objects. Pantheon monitoring cannot report its own complete outage. After restoring both sites from Dev and proving reciprocal restart, advance `lastRestore` to the verified UTC date. Review and deploy `grafana-alerts/pantheon`. Repeat within 30 days.

## Manual capture

Use Python 3.11+, age 1.4+, and an AWS CLI with `s3api put-object --if-none-match`. Use private local scratch space for two ciphertext copies. OpenBao requires hard links there. Check the single PUT size limit before rollout. Use a trusted executable path.

| Dataset | Public recipient file | S3 user | Source |
| --- | --- | --- | --- |
| `openbao-pantheon` | `openbao-snapshots.pub` | `backup-pantheon` | Pantheon Raft snapshot |
| `openbao-romulus` | `openbao-snapshots.pub` | `backup-romulus` | Romulus Raft snapshot |
| `escrow-pantheon` | `openbao-escrow.pub` | `backup-pantheon` | `unseal-romulus` |
| `escrow-romulus` | `openbao-escrow.pub` | `backup-romulus` | `unseal-pantheon` |
| `vaultwarden-romulus` | `vaultwarden-romulus.pub` | `backup-vaultwarden` | PostgreSQL and `/data` |

Mount only the selected dataset's inputs under `/run/backup/<dataset>/`. Copy the corresponding public key to `recipient`. Confirm its fingerprint against independent custody records. Supply `aws` as a private AWS credentials file with a `[default]` profile. Use mode `0600` or `0400` for private files. Keep all inputs outside the backup source.

For OpenBao, supply a fresh, purpose-specific `token`. Keep snapshot and escrow tokens separate. Use escrow after key creation and every rotation. The [six-hour cron template](../../backups/jobs/openbao.crontab) requires external token refresh, failure alerts and the three destination variables below. Enable only sites that pass their recovery gates.

```sh
export BACKUP_ENDPOINT=https://s3.pantheon.holdenitdown.net
export BACKUP_BUCKET=portable-backups
export BACKUP_REGION=us-east-1
python3 -IB backups/produce.py "$DATASET" --inputs /run/backup \
  --endpoint "$BACKUP_ENDPOINT" --region "$BACKUP_REGION" --bucket "$BACKUP_BUCKET"
```

Confirm the region with the gateway. For Vaultwarden, select `vaultwarden-romulus` and append `--data /data`. Use a compatible `pg_dump` and supply:

- `postgres.json`: `host`, integer `port`, `database` and `user`.
- `postgres-ca.pem` and private `pgpass` for PostgreSQL with `verify-full`.
- Private `restore.json`: `applicationVersion`, `postgresVersion`, `domain` and a `configuration` object with the required restore settings.

Stop all Vaultwarden writers under a maintenance approval. Mount the correct `/data` volume read-only. Confirm the freeze interactively and keep it until the command exits. Restore service even if the command fails. Verify login and health. The producer cannot prove writer quiescence or restart the service.

The producer retrieves each upload and verifies its digest. Record the complete object key independently. A digest within a filename detects accidental corruption but cannot authenticate a replacement. Investigate failures before retry. No job deletes remote or portable copies. Review capacity and retention before schedule activation.

## Enroll and move a drive

1. Run `python3 -IB backups/drive.py list` on the host. Verify the GPT partition UUID against the intended physical drive. The `openbao` profile selects both snapshots and both peer key backups. Keep their two private age identities off the drive.
2. Add its name, `partitionUuid`, `profile` and `reserveGiB` to [drives.json](../../backups/drives.json). Distribute the approved registry to each host. Profiles select files. The S3 account determines actual access.
3. For the registered Dev partition on workbook, use `python3 -IB backups/drive.py enroll dev /Volumes/Dev` after approval. This creates `.homelab-drive` once. Leave the Docker partition alone.
4. Configure the `homelab-backup-read` AWS profile with the `portable-reader` credentials and the gateway region. Clear ambient AWS credentials. Run:

   ```sh
   AWS_PROFILE=homelab-backup-read AWS_EC2_METADATA_DISABLED=true \
     python3 -IB backups/drive.py sync --endpoint https://s3.pantheon.holdenitdown.net --bucket portable-backups
   ```

5. Check hashes and freshness per dataset under `homelab-backups/`. Empty prefixes report failure, including future sites. A disconnected drive reports `absent`. The agent rejects timestamps over five minutes ahead. It flags snapshots older than 12 hours and Vaultwarden copies older than seven days. Check escrow versions against live key metadata after each rotation. Time alone cannot establish escrow currency.
6. Install [host templates](../../backups/hosts/) only after a successful manual test. Adapt Python and log paths. Use a launch agent or systemd user timer. Linux requires an exFAT mount and `findmnt` with `PARTUUID`. On cluster hosts, exclude the drive from storage provisioning first.
7. Eject safely before transfer. The next host requires the same registry and read profile. On filesystems without exclusive rename support, the agent creates a second copy exclusively and verifies its digest. Allow space for both copies above the reserve. Abrupt removal can leave a `.partial` file or an incomplete final file. The agent rejects a mismatched final file. Inspect and quarantine damaged copies before retrying.

## Restore proof

Compare the ciphertext hash to the independent record. Use an isolated host with private scratch space. Read the age identity from separate offline storage. Follow the [OpenBao procedure](openbao-recovery.md) for snapshots and escrow.

For Vaultwarden, decrypt into private storage. Validate the ZIP and inspect its paths before extraction. Use `restore.json` to select compatible versions. Restore `database.dump` with `pg_restore --exit-on-error` into an empty database. Restore `data/` with the correct owner and permissions. Disable external mail, webhooks and production connections. Test login, a sample item, an attachment, a Send and restart persistence. Record the recovery time and destroy the temporary copy under the approved procedure.
