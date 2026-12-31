import * as k8s from "@pulumi/kubernetes";

export function schedules(site: string, image: string): k8s.types.input.batch.v1.CronJobSpec[] {
  if (!["pantheon", "romulus"].includes(site) ||
      !/^cr\.holdenitdown\.net\/rfhold\/openbao-backup@sha256:[a-f0-9]{64}$/.test(image)) {
    throw new Error("Invalid snapshot site or image");
  }
  return (site === "pantheon" ? [site, "verify-pantheon", "verify-romulus"] : [site]).map(mode => ({
    schedule: mode.startsWith("verify-") ? "10,25,40,55 * * * *" : `${site === "pantheon" ? 0 : 15} */6 * * *`,
    timeZone: "Etc/UTC", concurrencyPolicy: "Forbid", startingDeadlineSeconds: 600,
    successfulJobsHistoryLimit: 2, failedJobsHistoryLimit: 3,
    jobTemplate: { spec: {
      backoffLimit: 1, activeDeadlineSeconds: 600,
      template: { spec: {
        restartPolicy: "Never", automountServiceAccountToken: false,
        securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001,
          fsGroup: 10001, seccompProfile: { type: "RuntimeDefault" } },
        containers: [{
          name: "backup", image, args: [mode],
          securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true,
            capabilities: { drop: ["ALL"] } },
          resources: { requests: { memory: "96Mi", cpu: "50m" }, limits: { memory: "384Mi", cpu: "1" } },
          volumeMounts: [{ name: "inputs", mountPath: "/run/backup", readOnly: true },
            { name: "scratch", mountPath: "/tmp" }],
        }],
        volumes: [{ name: "inputs", secret: {
          secretName: mode.startsWith("verify-") ? "openbao-readback" : "openbao-snapshot", defaultMode: 0o440,
        } }, { name: "scratch", emptyDir: { sizeLimit: "1Gi" } }],
      } },
    } },
  }));
}
