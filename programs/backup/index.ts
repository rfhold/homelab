import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";
import { K3sEtcdS3Config } from "../../src/components/k3s-etcd-s3-config";
import { Velero } from "../../src/components/velero";
import { KopiaRepositorySync } from "../../src/components/kopia-repository-sync";
import { getStackOutput } from "../../src/adapters/stack-reference";
import { StorageConfig } from "../../src/adapters/storage";

interface BackupConfig {
  objectStoreStack: string;
  objectStoreName: string;
  bucketName: string;
  userName: string;
  secretName: string;
  s3Folder?: string;
  skipSslVerify?: boolean;
  insecure?: boolean;
  timeout?: string;
}

const config = new pulumi.Config("backup");

const backupConfig: BackupConfig = {
  objectStoreStack: config.require("object-store-stack"),
  objectStoreName: config.get("object-store-name") || "default",
  bucketName: config.get("bucket-name") || "etcd-snapshots",
  userName: config.get("user-name") || "backup",
  secretName: config.get("secret-name") || "etcd-s3-config",
  s3Folder: config.get("s3-folder"),
  skipSslVerify: config.getBoolean("skip-ssl-verify") || false,
  insecure: config.getBoolean("insecure") || false,
  timeout: config.get("timeout"),
};

const veleroNamespaceConfig = config.get("velero-namespace") || "velero";
const veleroClusterBackupBucket = config.get("velero-cluster-backup-bucket") || "cluster-backup";
const veleroClusterBackupUser = config.get("velero-cluster-backup-user") || "backup";
const veleroRepositoryPassword = config.requireSecret("velero-repository-password");
const veleroDefaultBackupTtl = config.get("velero-default-backup-ttl") || "720h";
const veleroBackupSchedule = config.get("velero-backup-schedule") || "0 2 * * *";
const veleroBackupScheduleEnabled = config.getBoolean("velero-backup-schedule-enabled") ?? true;

const nfsBackupEnabled = config.getBoolean("nfs-backup-enabled") || false;
const nfsBackupServer = config.get("nfs-backup-server");
const nfsBackupPath = config.get("nfs-backup-path");
const nfsBackupSchedule = config.get("nfs-backup-schedule") || "0 3 * * *";
const nfsBackupSize = config.get("nfs-backup-size") || "500Gi";
const nfsBackupPrefix = config.get("nfs-backup-prefix") || "kopia";
const workloadLabels = config.getObject<Record<string, Record<string, string>>>("workloadLabels") ?? {};

const organization = pulumi.getOrganization();

const objectStoreData = getStackOutput(
  {
    organization: organization,
    project: "object-storage",
    stack: backupConfig.objectStoreStack,
  },
  "objectStores"
).apply((stores: any) => {
  const store = stores[backupConfig.objectStoreName];
  const user = store.users[backupConfig.userName];
  const bucket = store.buckets[backupConfig.bucketName];

  const strippedEndpoint = store.endpoint.replace(/^https?:\/\//, "");

  return {
    endpoint: strippedEndpoint,
    bucketName: bucket.bucketName,
    accessKey: user.accessKey,
    secretKey: user.secretKey,
  };
});

const etcdS3Config = new K3sEtcdS3Config("k3s-etcd-s3", {
  namespace: "kube-system",
  secretName: backupConfig.secretName,
  s3Config: {
    endpoint: objectStoreData.endpoint,
    bucket: objectStoreData.bucketName,
    region: "auto",
    accessKey: objectStoreData.accessKey,
    secretKey: objectStoreData.secretKey,
    folder: backupConfig.s3Folder,
    skipSslVerify: backupConfig.skipSslVerify,
    insecure: backupConfig.insecure,
    timeout: backupConfig.timeout,
  },
});

const veleroObjectStoreData = getStackOutput(
  {
    organization: organization,
    project: "object-storage",
    stack: "pantheon",
  },
  "objectStores"
).apply((stores: any) => {
  const store = stores["default"];
  const user = store.users[veleroClusterBackupUser];
  const bucket = store.buckets[veleroClusterBackupBucket];

  return {
    endpoint: store.endpoint,
    bucketName: bucket.bucketName,
    accessKey: user.accessKey,
    secretKey: user.secretKey,
  };
});

const veleroNamespace = new k8s.core.v1.Namespace("velero-namespace", {
  metadata: {
    name: veleroNamespaceConfig,
  },
});

const velero = new Velero("velero", {
  namespace: veleroNamespace.metadata.name,
  workloadLabels: workloadLabels["velero"],
  s3Endpoint: veleroObjectStoreData.endpoint,
  s3Region: "auto",
  s3Bucket: veleroObjectStoreData.bucketName,
  s3AccessKey: veleroObjectStoreData.accessKey,
  s3SecretKey: veleroObjectStoreData.secretKey,
  repositoryPassword: veleroRepositoryPassword,
  serverDeploymentName: config.get("velero-server-deployment-name"),
  defaultBackupTtl: veleroDefaultBackupTtl,
  garbageCollectionFrequency: "1h",
  defaultVolumesToFsBackup: false,
  schedules: {
    "nightly-backup": {
      schedule: veleroBackupSchedule,
      disabled: !veleroBackupScheduleEnabled,
      template: {
        ttl: veleroDefaultBackupTtl,
        defaultVolumesToFsBackup: false,
      },
    },
  },
});

let kopiaSync: KopiaRepositorySync | undefined;

if (nfsBackupEnabled) {
  if (!nfsBackupServer || !nfsBackupPath) {
    throw new Error("nfs-backup-server and nfs-backup-path are required when nfs-backup-enabled is true");
  }

  const nfsStorageConfig: StorageConfig = {
    size: nfsBackupSize,
    storageClass: "shared-fs",
    nfs: {
      server: nfsBackupServer,
      path: nfsBackupPath,
      readOnly: false,
    },
  };

  kopiaSync = new KopiaRepositorySync("kopia-nfs-backup", {
    namespace: veleroNamespace.metadata.name,
    workloadLabels: workloadLabels["kopia-nfs-backup"],
    schedule: nfsBackupSchedule,
    source: {
      endpoint: veleroObjectStoreData.endpoint,
      bucket: veleroObjectStoreData.bucketName,
      prefix: nfsBackupPrefix,
      accessKey: veleroObjectStoreData.accessKey,
      secretKey: veleroObjectStoreData.secretKey,
      region: "auto",
    },
    repositoryPassword: veleroRepositoryPassword,
    storage: nfsStorageConfig,
    mountPath: "/nfs-backup",
  });
}

export const secretName = etcdS3Config.secret.metadata.name;
export const secretNamespace = etcdS3Config.secret.metadata.namespace;
export const veleroNamespaceName = velero.namespace;
export const veleroBackupStorageLocation = velero.backupStorageLocation;
export const veleroS3Endpoint = veleroObjectStoreData.endpoint;
export const veleroS3Bucket = veleroObjectStoreData.bucketName;
export const veleroS3AccessKey = veleroObjectStoreData.accessKey;
export const veleroS3SecretKey = veleroObjectStoreData.secretKey;
export const nfsBackupCronJobName = kopiaSync?.getCronJobName();
export const nfsBackupPvcName = kopiaSync?.getPvcName();
