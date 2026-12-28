import fs from "node:fs";
import path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";
import { BeamSpeakBackup } from "../../src/components/beamspeak-backup";

const config = new pulumi.Config("beamspeak-backup");
const suspend = config.getBoolean("suspend") ?? false;
const hostKey = config.get("host-key");
const workloadLabels = config.getObject<Record<string, Record<string, string>>>("workloadLabels") ?? {};

if (!suspend && !hostKey) {
  throw new Error("host-key is required unless suspend is true");
}

const namespace = new k8s.core.v1.Namespace("beamspeak-backup-namespace", {
  metadata: {
    name: "beamspeak-backup",
  },
});

const backup = new BeamSpeakBackup("beamspeak-backup", {
  namespace: namespace.metadata.name,
  workloadLabels: workloadLabels["beamspeak-backup"],
  schedule: config.require("schedule"),
  suspend,
  keepDays: config.requireNumber("keep-days"),
  host: config.require("host"),
  hostKey: hostKey ?? "",
  script: fs.readFileSync(path.join(__dirname, "fetch-backup.sh"), "utf8"),
  storage: {
    size: "10Gi",
    storageClass: "shared-fs",
    nfs: {
      server: config.require("nfs-server"),
      path: config.require("nfs-path"),
    },
  },
  folder: config.require("folder"),
});

export const publicKey = backup.publicKey;
export const cronJobName = backup.cronJob.metadata.name;
