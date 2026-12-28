import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";
import * as tls from "@pulumi/tls";
import { StorageConfig, createPVC } from "../adapters/storage";
import { DOCKER_IMAGES } from "../docker-images";
import { WorkloadLabelArgs, withWorkloadLabels } from "../types";

export interface BeamSpeakBackupArgs extends WorkloadLabelArgs {
  namespace: pulumi.Input<string>;
  schedule: pulumi.Input<string>;
  suspend?: pulumi.Input<boolean>;
  keepDays: pulumi.Input<number>;
  host: pulumi.Input<string>;
  hostKey: pulumi.Input<string>;
  script: pulumi.Input<string>;
  storage: StorageConfig;
  folder: pulumi.Input<string>;
  image?: pulumi.Input<string>;
}

export class BeamSpeakBackup extends pulumi.ComponentResource {
  public readonly cronJob: k8s.batch.v1.CronJob;
  public readonly secret: k8s.core.v1.Secret;
  public readonly configMap: k8s.core.v1.ConfigMap;
  public readonly pvc: k8s.core.v1.PersistentVolumeClaim;
  public readonly publicKey: pulumi.Output<string>;

  constructor(name: string, args: BeamSpeakBackupArgs, opts?: pulumi.ComponentResourceOptions) {
    super("homelab:components:BeamSpeakBackup", name, {}, withWorkloadLabels(opts, args.workloadLabels));

    const defaultResourceOptions: pulumi.ResourceOptions = { parent: this };

    const labels = { app: name, component: "beamspeak-backup" };

    const key = new tls.PrivateKey(`${name}-key`, { algorithm: "ED25519" }, defaultResourceOptions);
    this.publicKey = key.publicKeyOpenssh.apply(publicKey => publicKey.trim());

    this.secret = new k8s.core.v1.Secret(`${name}-secret`, {
      metadata: {
        name: `${name}-key`,
        namespace: args.namespace,
        labels,
      },
      stringData: {
        key: key.privateKeyOpenssh,
      },
    }, defaultResourceOptions);

    this.configMap = new k8s.core.v1.ConfigMap(`${name}-configmap`, {
      metadata: {
        name: `${name}-config`,
        namespace: args.namespace,
        labels,
      },
      data: {
        "fetch-backup.sh": args.script,
        known_hosts: pulumi.interpolate`${args.host} ${args.hostKey}\n`,
        ssh_config: [
          "Host *",
          "    User root",
          "    IdentityFile /key/key",
          "    IdentitiesOnly yes",
          "    UserKnownHostsFile /config/known_hosts",
          "    StrictHostKeyChecking yes",
          "",
        ].join("\n"),
      },
    }, defaultResourceOptions);

    this.pvc = createPVC(`${name}-pvc`, {
      ...args.storage,
      namespace: args.namespace,
      labels: { ...args.storage.labels, ...labels },
      accessModes: args.storage.accessModes || ["ReadWriteMany"],
    }, defaultResourceOptions, {
      ...defaultResourceOptions,
      ignoreChanges: ["spec.storageClassName"],
    });

    this.cronJob = new k8s.batch.v1.CronJob(`${name}-cronjob`, {
      metadata: {
        name: name,
        namespace: args.namespace,
        labels,
      },
      spec: {
        schedule: args.schedule,
        suspend: args.suspend ?? false,
        successfulJobsHistoryLimit: 3,
        failedJobsHistoryLimit: 3,
        concurrencyPolicy: "Forbid",
        jobTemplate: {
          spec: {
            backoffLimit: 2,
            activeDeadlineSeconds: 3600,
            template: {
              metadata: {
                labels,
              },
              spec: {
                restartPolicy: "Never",
                automountServiceAccountToken: false,
                containers: [{
                  name: "fetch-backup",
                  image: args.image || DOCKER_IMAGES.ALPINE_GIT.image,
                  command: ["/bin/sh", "/config/fetch-backup.sh"],
                  args: [args.host, "/backups", pulumi.interpolate`${args.keepDays}`],
                  env: [{ name: "SSH_CONFIG", value: "/config/ssh_config" }],
                  securityContext: {
                    runAsUser: 0,
                    allowPrivilegeEscalation: false,
                    readOnlyRootFilesystem: true,
                    capabilities: { drop: ["ALL"] },
                  },
                  volumeMounts: [
                    {
                      name: "backups",
                      mountPath: "/backups",
                      subPath: args.folder,
                    },
                    {
                      name: "config",
                      mountPath: "/config",
                      readOnly: true,
                    },
                    {
                      name: "key",
                      mountPath: "/key",
                      readOnly: true,
                    },
                  ],
                  resources: {
                    requests: { memory: "64Mi", cpu: "50m" },
                    limits: { memory: "512Mi", cpu: "500m" },
                  },
                }],
                volumes: [
                  {
                    name: "backups",
                    persistentVolumeClaim: { claimName: this.pvc.metadata.name },
                  },
                  {
                    name: "config",
                    configMap: { name: this.configMap.metadata.name },
                  },
                  {
                    name: "key",
                    secret: {
                      secretName: this.secret.metadata.name,
                      defaultMode: 0o400,
                    },
                  },
                ],
              },
            },
          },
        },
      },
    }, defaultResourceOptions);

    this.registerOutputs({
      cronJob: this.cronJob,
      secret: this.secret,
      configMap: this.configMap,
      pvc: this.pvc,
      publicKey: this.publicKey,
    });
  }
}
