import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { browserApplication } from "./authentik";

const config = new pulumi.Config("artifacts");
const hostname = config.require("hostname");
export const publicUrl = `https://${hostname}`;
if (new URL(publicUrl).origin !== publicUrl || hostname.includes("*")) throw new Error("Invalid hostname");
const browser = browserApplication(publicUrl, config.require("authentikBaseUrl"), config.require("slug"));
const legacySubject = config.get("legacySubject");
const adminSubject = config.get("platformAdminSubject");
if (adminSubject !== undefined && (!/^[!-~]{1,255}$/.test(adminSubject) || adminSubject.includes("$"))) {
  throw new Error("platformAdminSubject requires an explicit OIDC subject");
}
if (legacySubject !== undefined && (!/^[!-~]{1,255}$/.test(legacySubject) || legacySubject.includes("$"))) {
  throw new Error("legacySubject requires an explicit OIDC subject");
}
const storageClass = config.require("storageClass");
const endpoint = config.require("s3Endpoint");
const protect = config.requireBoolean("protectData");
const labels = {
  "app.kubernetes.io/name": "artifacts",
  "app.kubernetes.io/managed-by": "pulumi",
};
const namespace = new k8s.core.v1.Namespace("artifacts-namespace", {
  metadata: { name: config.require("namespace"), labels },
}, { protect });
const metadata = (name: string) => ({ name, namespace: namespace.metadata.name, labels });

function image(key: string) {
  const value = config.require(key);
  if (!/^[^@\s]+@sha256:[a-f0-9]{64}$/.test(value)) throw new Error(`${key} requires a digest`);
  return value;
}

function bucket(name: string) {
  return new k8s.apiextensions.CustomResource(name, {
    apiVersion: "objectbucket.io/v1alpha1",
    kind: "ObjectBucketClaim",
    metadata: { ...metadata(name), annotations: { "pulumi.com/waitFor": "jsonpath={.status.phase}=Bound" } },
    spec: { storageClassName: config.require("bucketStorageClass"), generateBucketName: name },
  }, { protect });
}

const objects = bucket("artifacts-objects");
const backups = bucket("artifacts-backups");
const backupConfig = k8s.core.v1.ConfigMap.get("backup-settings",
  pulumi.interpolate`${namespace.metadata.name}/${backups.metadata.name}`);

// CNPG needs the major version even when the image is pinned by digest.
const catalog = new k8s.apiextensions.CustomResource("artifacts-postgres-images", {
  apiVersion: "postgresql.cnpg.io/v1",
  kind: "ImageCatalog",
  metadata: metadata("artifacts-postgres-images"),
  spec: { images: [{ major: 18, image: image("postgresImage") }] },
});
const database = new k8s.apiextensions.CustomResource("artifacts-postgres", {
  apiVersion: "postgresql.cnpg.io/v1",
  kind: "Cluster",
  metadata: {
    ...metadata("artifacts-postgres"),
    annotations: { "pulumi.com/waitFor": "condition=Ready", "pulumi.com/timeoutSeconds": "1200" },
  },
  spec: {
    instances: 1,
    imageCatalogRef: {
      apiGroup: "postgresql.cnpg.io", kind: "ImageCatalog", name: catalog.metadata.name, major: 18,
    },
    postgresUID: 26,
    postgresGID: 102,
    enableSuperuserAccess: false,
    bootstrap: { initdb: { database: "app", owner: "app" } },
    storage: { size: config.require("databaseStorageSize"), storageClass },
    resources: {
      requests: { cpu: "250m", memory: "512Mi" },
      limits: { cpu: "2", memory: "2Gi" },
    },
    backup: {
      retentionPolicy: "30d",
      barmanObjectStore: {
        destinationPath: pulumi.interpolate`s3://${backupConfig.data.BUCKET_NAME}/database`,
        endpointURL: endpoint,
        s3Credentials: {
          accessKeyId: { name: backups.metadata.name, key: "AWS_ACCESS_KEY_ID" },
          secretAccessKey: { name: backups.metadata.name, key: "AWS_SECRET_ACCESS_KEY" },
        },
        wal: { compression: "gzip" },
        data: { compression: "gzip" },
      },
    },
  },
}, { protect });

new k8s.apiextensions.CustomResource("artifacts-postgres-backup", {
  apiVersion: "postgresql.cnpg.io/v1",
  kind: "ScheduledBackup",
  metadata: metadata("artifacts-postgres"),
  spec: {
    schedule: "0 0 2 * * *",
    backupOwnerReference: "self",
    cluster: { name: database.metadata.name },
  },
});

const keys = new k8s.core.v1.PersistentVolumeClaim("artifacts-keys", {
  metadata: metadata("artifacts-keys"),
  spec: {
    accessModes: ["ReadWriteOnce"],
    storageClassName: storageClass,
    resources: { requests: { storage: "1Gi" } },
  },
}, { protect });

const secret = (name: pulumi.Input<string>, key: string) => ({ secretKeyRef: { name, key } });
const credentials = new pulumi.Stash("nats-credentials", {
  input: pulumi.secret(process.env.PULUMI_NATS_CREDENTIALS ?? ""),
}, { additionalSecretOutputs: ["output"], ignoreChanges: ["input"] }).output.apply(value => {
  if (typeof value !== "string" || Buffer.byteLength(value) > 16384 || value.includes("\0") ||
      !/-----BEGIN NATS USER JWT-----\s+[A-Za-z0-9_.-]+\s+------END NATS USER JWT------/.test(value) ||
      !/-----BEGIN USER NKEY SEED-----\s+SU[A-Z2-7]+\s+------END USER NKEY SEED------/.test(value)) {
    throw new Error("Missing or invalid NATS credentials");
  }
  return value;
});
const natsSecret = new k8s.core.v1.Secret("artifacts-nats", {
  metadata: { namespace: namespace.metadata.name, labels },
  immutable: true,
  stringData: { "nats.creds": credentials },
}, { replaceOnChanges: ["stringData"] });
const commonEnv: k8s.types.input.core.v1.EnvVar[] = [
  { name: "ARTIFACTS_SIDECAR", value: "1" },
  { name: "ARTIFACTS_ENDPOINTS", value: config.getBoolean("enableEndpoints") ? "1" : "0" },
  { name: "NATS_URL", value: "nats://nats.nats.svc.cluster.local:4222" },
  { name: "NATS_CREDENTIALS_FILE", value: "/etc/nats/nats.creds" },
  { name: "DATABASE_URL", valueFrom: secret("artifacts-postgres-app", "uri") },
  { name: "PGSSLMODE", value: "verify-full" },
  { name: "PGSSLROOTCERT", value: "/etc/postgres/ca.crt" },
  { name: "AWS_ENDPOINT", value: endpoint },
  { name: "AWS_REGION", value: "us-east-1" },
  { name: "BUCKET_NAME", valueFrom: { configMapKeyRef: { name: objects.metadata.name, key: "BUCKET_NAME" } } },
  ...["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"].map(name => ({
    name, valueFrom: secret(objects.metadata.name, name),
  })),
];
const oidcSecret = new k8s.core.v1.Secret("artifacts-oidc", {
  metadata: { namespace: namespace.metadata.name, labels },
  immutable: true,
  stringData: { OIDC_CLIENT_SECRET: browser.clientSecret },
}, { dependsOn: browser.application, replaceOnChanges: ["stringData"] });
const webEnv: k8s.types.input.core.v1.EnvVar[] = [
  ...(adminSubject === undefined ? [] : [{ name: "PLATFORM_ADMIN_SUBJECT", value: adminSubject }]),
  { name: "ARTIFACTS_ORIGIN", value: publicUrl },
  { name: "OIDC_ISSUER", value: browser.issuer },
  { name: "OIDC_CLIENT_ID", value: browser.clientId },
  { name: "OIDC_CLIENT_SECRET", valueFrom: secret(oidcSecret.metadata.name, "OIDC_CLIENT_SECRET") },
  ...(legacySubject === undefined ? [] : [{ name: "ARTIFACTS_LEGACY_SUBJECT", value: legacySubject }]),
  { name: "MCP_HOST", value: hostname },
  { name: "OAUTH_CALLBACK_URL", value: `${publicUrl}/oauth/callback` },
  { name: "ARTIFACTS_OAUTH_PINS", value: JSON.stringify(config.getObject<Record<string, string>>("oauthPins") ?? {}) },
  { name: "OAUTH_KEY_PATH", value: "/var/lib/artifacts/oauth.key" },
  { name: "VAPID_SUBJECT", value: publicUrl },
];

const selector = (component: string) => ({ ...labels, "app.kubernetes.io/component": component });
for (const component of ["web", "builder"]) {
  const web = component === "web";
  const name = web ? "artifacts" : "artifacts-builder";
  const podLabels = selector(component);
  new k8s.apps.v1.Deployment(name, {
    metadata: metadata(name),
    spec: {
      replicas: 1,
      strategy: { type: "Recreate" },
      selector: { matchLabels: podLabels },
      template: {
        metadata: { labels: podLabels },
        spec: {
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          securityContext: {
            runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, fsGroup: 65532,
            fsGroupChangePolicy: "OnRootMismatch", seccompProfile: { type: "RuntimeDefault" },
          },
          containers: [{
            name: component,
            image: image(web ? "image" : "workerImage"),
            env: web ? [...commonEnv, ...webEnv] : commonEnv,
            securityContext: {
              readOnlyRootFilesystem: true,
              // The worker owns the inputs and drops to a distinct UID for Node.
              allowPrivilegeEscalation: !web,
              capabilities: { drop: ["ALL"], add: web ? [] : ["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE"] },
            },
            resources: {
              requests: { cpu: web ? "100m" : "250m", memory: "256Mi" },
              limits: { cpu: "2", memory: "1Gi" },
            },
            ports: web ? [{ name: "http", containerPort: 8080 }, { name: "runtime", containerPort: 8081 }] : [],
            readinessProbe: web ? { httpGet: { path: "/", port: "http" }, periodSeconds: 5 } : undefined,
            volumeMounts: [
              { name: "nats", mountPath: "/etc/nats", readOnly: true },
              { name: "ca", mountPath: "/etc/postgres", readOnly: true },
              web ? { name: "keys", mountPath: "/var/lib/artifacts" } : { name: "tmp", mountPath: "/tmp" },
            ],
          }, {
            name: "runtime",
            image: image("image"),
            args: ["runtime-sidecar"],
            readinessProbe: { exec: { command: ["/app/artifacts", "runtime-ready"] }, periodSeconds: 10, timeoutSeconds: 3 },
            securityContext: {
              runAsUser: 65531, runAsGroup: 65531, allowPrivilegeEscalation: false,
              readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] },
            },
            resources: {
              requests: { cpu: "50m", memory: "64Mi" },
              limits: { cpu: "1", memory: "512Mi" },
            },
          }],
          volumes: [
            { name: "nats", secret: { secretName: natsSecret.metadata.name, defaultMode: 0o440 } },
            { name: "ca", secret: { secretName: "artifacts-postgres-ca", items: [{ key: "ca.crt", path: "ca.crt" }] } },
            web ? { name: "keys", persistentVolumeClaim: { claimName: keys.metadata.name } }
              : { name: "tmp", emptyDir: { medium: "Memory", sizeLimit: "256Mi" } },
          ],
        },
      },
    },
  }, { dependsOn: [database, objects] });
}

const service = new k8s.core.v1.Service("artifacts", {
  metadata: metadata("artifacts"),
  spec: {
    selector: selector("web"),
    ports: [{ name: "http", port: 8080 }, { name: "runtime", port: 8081 }],
  },
});

for (const [name, host, port] of [["artifacts", hostname, 8080], ["artifacts-runtime", `*.${hostname}`, 8081]] as const) {
  new k8s.apiextensions.CustomResource(`${name}-route`, {
    apiVersion: "gateway.networking.k8s.io/v1",
    kind: "HTTPRoute",
    metadata: metadata(name),
    spec: {
      parentRefs: [{ group: "gateway.networking.k8s.io", kind: "Gateway", name: "default-gateway", namespace: "ingress" }],
      hostnames: [host],
      rules: [{
        matches: [{ path: { type: "PathPrefix", value: "/" } }],
        backendRefs: [{ name: service.metadata.name, port }],
        timeouts: { request: "0s" },
      }],
    },
  });
}

export const runtimeHosts = `*.${hostname}`;
