# BeamSpeak Backup Operations

Every step that applies a stack needs explicit authorization. This procedure does not prove that it has run.

## Set Up

The two stacks each need a public key from the other, so the job starts suspended.

1. Apply the `beamspeak-backup` stack for Pantheon and read its `publicKey` output.
2. In the BeamSpeak repository, add that key to `backupKeys` in the stack configuration, deploy, and read the `hostPublicKey` output.
3. Set `host-key` to that value and `suspend` to `false` in [`../../../programs/beamspeak-backup/Pulumi.pantheon.yaml`](../../../programs/beamspeak-backup/Pulumi.pantheon.yaml), then apply again.
4. Start a job from the CronJob and confirm that a file named `beamspeak-TIMESTAMP.tar` appears.
5. Apply the `grafana-alerts` stack for the `BeamSpeakBackupMissing` rule.

The BeamSpeak machine accepts SSH only from the addresses in its `adminCidrs`. The job's traffic has to leave through one of them.

## Spin Down And Up

Set `suspend` to `true` before the BeamSpeak machine is spun down, and to `false` after it is back. The host key stays the same.

## Restore

Copy the wanted file from the `beamspeak` folder of the NFS export to a computer with the BeamSpeak repository, then run `scripts/spin.sh up FILE` there. It replaces a machine that is gone and does not change one that is running.

## Update The Script

[`fetch-backup.sh`](../../../programs/beamspeak-backup/fetch-backup.sh) is a copy of `scripts/fetch-backup.sh` in the BeamSpeak repository. Change it there first.
