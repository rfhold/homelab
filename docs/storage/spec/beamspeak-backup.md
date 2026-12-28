# BeamSpeak Backup

## Contract

- A scheduled job on Pantheon fetches a copy of every BeamSpeak store over SSH each night. Nothing in the homelab accepts connections for this.
- The job checks every file against the checksums in the backup before it keeps it. If anything is wrong, the job fails and deletes nothing.
- Backups older than 30 days are deleted, only after a new one is in place.
- The SSH key is made by the `beamspeak-backup` stack. The BeamSpeak machine lets it run `beamspeak-backup save` and nothing else.
- The job accepts only the host key that is configured.
- The job is suspended while the BeamSpeak machine is spun down.
- An alert fires when no backup has succeeded for about two days while the job is not suspended.

Backups contain kept messages in readable form. Whoever can read the NFS export can read them.

They do not contain the key that signs BeamSpeak passes. That key is in the state of the BeamSpeak Pulumi stack.
