import * as k8s from "@pulumi/kubernetes";
import type { Input } from "@pulumi/pulumi";
import * as tls from "@pulumi/tls";

interface BackupArgs {
  namespace: Input<string>;
  role: "accounts" | "server";
  image: string;
  storageClassName: string;
  size: string;
  claimName: Input<string>;
  storeSecret: Input<string>;
  backupSecret: Input<string>;
  attachments: "disabled" | "persistent";
}

const script = `set -euo pipefail
umask 077
cd /tmp
mkdir archive restored
printf '%s %s\\n' "$ROLE" "/snapshot/$DATABASE" >stores
test -s "/snapshot/$DATABASE"
/usr/bin/beamspeak-backup save >archive/store.tar
files=(store.tar)
if [[ "$ATTACHMENTS" == persistent ]]; then
  test -d /snapshot/files
  test ! -L /snapshot/files
  find /snapshot/files -mindepth 1 ! -type f -print -quit >unexpected
  test ! -s unexpected
  files+=(-C /snapshot files)
fi
partial=$(mktemp "/backup/.$ROLE-XXXXXXXX")
trap 'rm -f "$partial"' EXIT
archive() {
  tar -cf - -C /tmp/archive "\${files[@]}"
}
archive | age -R /identity/recipient >"$partial"
sync "$partial"
archive | sha256sum >expected
age -d -i /identity/key "$partial" | sha256sum >actual
cmp expected actual
printf '%s %s\\n' "$ROLE" "/tmp/restored/$DATABASE" >stores
/usr/bin/beamspeak-backup restore <archive/store.tar
/usr/bin/beamspeak-backup check
target="/backup/$ROLE-$(date -u +%Y%m%dT%H%M%SZ).tar.age"
mv -T --no-clobber "$partial" "$target"
test ! -e "$partial"
find /backup -maxdepth 1 -regextype posix-extended -type f -regex "/backup/$ROLE-[0-9]{8}T[0-9]{6}Z[.]tar[.]age" -mmin +43200 -delete
echo "$ROLE backup restored and checked"
`;

export function createBackup(args: BackupArgs): k8s.batch.v1.CronJob {
  const { role, namespace } = args;
  const name = `backup-${role}`;
  const labels = { "app.kubernetes.io/name": "beamspeak-server", "app.kubernetes.io/component": name };
  const metadata = { name, namespace, labels };
  const identity = new tls.PrivateKey(name, { algorithm: "ED25519" }, { protect: true });
  const secret = new k8s.core.v1.Secret(name, {
    metadata, immutable: true,
    stringData: { key: identity.privateKeyOpenssh, recipient: identity.publicKeyOpenssh },
  }, { protect: true });
  const policy = new k8s.networking.v1.NetworkPolicy(name, {
    metadata, spec: { podSelector: { matchLabels: labels }, policyTypes: ["Ingress", "Egress"] },
  });
  const pod = {
    automountServiceAccountToken: false,
    restartPolicy: "Never",
    securityContext: {
      runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001,
      seccompProfile: { type: "RuntimeDefault" },
    },
    containers: [{
      name, image: args.image, command: ["/bin/bash", "-c", script],
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
      env: [
        { name: "ROLE", value: role },
        { name: "DATABASE", value: role === "accounts" ? "accounts.sqlite" : "store.sqlite" },
        { name: "ATTACHMENTS", value: role === "server" ? args.attachments : "disabled" },
        { name: "BEAMSPEAK_STORES", value: "/tmp/stores" },
        { name: "BEAMSPEAK_STORE_KEY", value: "/store/store.key" },
        { name: "BEAMSPEAK_BACKUP_KEY", value: "/backup-key/backup.key" },
      ],
      volumeMounts: [
        { name: "snapshot", mountPath: "/snapshot" },
        { name: "scratch", mountPath: "/tmp" },
        { name: "backup", mountPath: "/backup", subPath: `beamspeak-pantheon/${role}` },
        ...["store", "backup-key", "identity"].map(key => ({ name: key, mountPath: `/${key}`, readOnly: true })),
      ],
    }],
    volumes: [
      { name: "snapshot", ephemeral: { volumeClaimTemplate: { spec: {
        accessModes: ["ReadWriteOnce"], storageClassName: args.storageClassName,
        resources: { requests: { storage: args.size } },
        dataSource: { kind: "PersistentVolumeClaim", name: args.claimName },
      } } } },
      { name: "scratch", emptyDir: {} },
      { name: "backup", nfs: { server: "172.16.3.15", path: "/export/backup/cluster" } },
      { name: "store", secret: {
        secretName: args.storeSecret, defaultMode: 0o440, items: [{ key: "store.key", path: "store.key" }],
      } },
      { name: "backup-key", secret: { secretName: args.backupSecret, defaultMode: 0o440 } },
      { name: "identity", secret: { secretName: secret.metadata.name, defaultMode: 0o440 } },
    ],
  };
  return new k8s.batch.v1.CronJob(name, {
    metadata, spec: {
      schedule: role === "accounts" ? "15 3 * * *" : "45 3 * * *", timeZone: "Etc/UTC",
      concurrencyPolicy: "Forbid", successfulJobsHistoryLimit: 1, failedJobsHistoryLimit: 2,
      jobTemplate: { metadata: { labels }, spec: {
        activeDeadlineSeconds: 7200, backoffLimit: 1, ttlSecondsAfterFinished: 3600,
        template: { metadata: { labels }, spec: pod },
      } },
    },
  }, { dependsOn: [policy] });
}
