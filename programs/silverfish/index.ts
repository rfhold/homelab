import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";

const config = new pulumi.Config("silverfish");
const namespaceName = config.require("namespace");
const hostname = config.require("hostname");
const image = config.require("image");
if (!/@sha256:[a-f0-9]{64}$/.test(image)) {
  throw new Error("silverfish:image requires a SHA-256 digest");
}
const protection = { protect: config.requireBoolean("protectData") };
const labels = {
  "app.kubernetes.io/name": "silverfish",
  "app.kubernetes.io/instance": namespaceName,
  "app.kubernetes.io/part-of": "silverfish",
  "app.kubernetes.io/managed-by": "pulumi",
};
const extraLabels = config.getObject<Record<string, string>>("workloadLabels") ?? {};
const selector = { ...labels, "app.kubernetes.io/component": "server" };
const workloadLabels = { ...extraLabels, ...selector };
const databaseLabels = { ...extraLabels, ...labels, "app.kubernetes.io/component": "database" };
const namespace = new k8s.core.v1.Namespace("silverfish-namespace", {
  metadata: { name: namespaceName, labels },
}, protection);
const metadata = (name: string) => ({ name, namespace: namespace.metadata.name, labels });

const backupName = "silverfish-backups";
const bucket = new k8s.apiextensions.CustomResource(backupName, {
  apiVersion: "objectbucket.io/v1alpha1",
  kind: "ObjectBucketClaim",
  metadata: {
    ...metadata(backupName),
    annotations: { "pulumi.com/waitFor": "jsonpath={.status.phase}=Bound" },
  },
  spec: {
    storageClassName: config.require("bucketStorageClass"),
    generateBucketName: `${namespaceName}-backups`,
  },
}, protection);
const bucketConfig = bucket.id.apply(() =>
  k8s.core.v1.ConfigMap.get("silverfish-backups-generated-config", `${namespaceName}/${backupName}`));
const clusterName = "silverfish-postgres";
const cluster = new k8s.apiextensions.CustomResource(clusterName, {
  apiVersion: "postgresql.cnpg.io/v1",
  kind: "Cluster",
  metadata: {
    ...metadata(clusterName),
    labels: databaseLabels,
    annotations: { "pulumi.com/waitFor": "condition=Ready" },
  },
  spec: {
    imageName: config.require("databaseImage"),
    inheritedMetadata: { labels: databaseLabels },
    instances: 1,
    enableSuperuserAccess: false,
    storage: {
      size: config.require("databaseStorageSize"),
      storageClass: config.require("storageClass"),
    },
    bootstrap: { initdb: { database: "silverfish", owner: "app" } },
    backup: {
      retentionPolicy: config.require("backupRetention"),
      barmanObjectStore: {
        destinationPath: bucketConfig.data.apply(({ BUCKET_NAME }) => `s3://${BUCKET_NAME}/database`),
        endpointURL: config.require("s3Endpoint"),
        s3Credentials: {
          accessKeyId: { name: backupName, key: "AWS_ACCESS_KEY_ID" },
          secretAccessKey: { name: backupName, key: "AWS_SECRET_ACCESS_KEY" },
        },
        wal: { compression: "gzip" },
        data: { compression: "gzip" },
      },
    },
    resources: {
      requests: { cpu: "250m", memory: "512Mi" },
      limits: { cpu: "2", memory: "2Gi" },
    },
  },
}, { ...protection, dependsOn: [bucket] });
new k8s.apiextensions.CustomResource("silverfish-postgres-backup", {
  apiVersion: "postgresql.cnpg.io/v1",
  kind: "ScheduledBackup",
  metadata: metadata(clusterName),
  spec: {
    schedule: config.require("backupSchedule"),
    cluster: { name: clusterName },
    backupOwnerReference: "self",
    method: "barmanObjectStore",
  },
}, { ...protection, dependsOn: [cluster] });

const caDir = "/var/run/secrets/silverfish/postgres";
const appCredentials = cluster.id.apply(() =>
  k8s.core.v1.Secret.get("silverfish-postgres-generated-app", `${namespaceName}/${clusterName}-app`));
const decode = (value: string) => encodeURIComponent(Buffer.from(value, "base64").toString());
const databaseUrl = pulumi.secret(appCredentials.data.apply(({ username, password }) =>
  `postgresql://${decode(username)}:${decode(password)}@${clusterName}-rw.${namespaceName}.svc:5432/silverfish` +
  `?sslmode=verify-full&sslrootcert=${encodeURIComponent(`${caDir}/ca.crt`)}`));
const database = new k8s.core.v1.Secret("silverfish-db", {
  metadata: metadata("silverfish-db"),
  stringData: { "database-url": databaseUrl },
});
const invite = new random.RandomPassword("silverfish-invite", {
  length: 32, special: false,
}, protection);
const inviteSecret = new k8s.core.v1.Secret("silverfish-invite", {
  metadata: metadata("silverfish-invite"),
  stringData: { "invite-code": pulumi.secret(invite.result) },
}, protection);

const hardcover = new k8s.core.v1.Secret("silverfish-hardcover", {
  metadata: metadata("silverfish-hardcover"),
  stringData: { token: config.requireSecret("hardcoverToken") },
}, protection);

const gatewayNamespace = "ingress";
const gatewayName = "default-gateway";
const namespaceSelector = (name: string) => ({ matchLabels: { "kubernetes.io/metadata.name": name } });
const policy = new k8s.networking.v1.NetworkPolicy("silverfish-server", {
  metadata: metadata("silverfish-server"),
  spec: {
    podSelector: { matchLabels: selector },
    policyTypes: ["Ingress", "Egress"],
    ingress: [{
      from: [{
        namespaceSelector: namespaceSelector(gatewayNamespace),
        podSelector: { matchLabels: { "gateway.networking.k8s.io/gateway-name": gatewayName } },
      }],
      ports: [{ port: 8080, protocol: "TCP" }],
    }],
    egress: [
      {
        to: [{ namespaceSelector: namespaceSelector("kube-system") }],
        ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }],
      },
      {
        to: [{ podSelector: { matchLabels: { "cnpg.io/cluster": clusterName } } }],
        ports: [{ port: 5432, protocol: "TCP" }],
      },
      {
        to: [{ ipBlock: {
          cidr: "0.0.0.0/0",
          except: ["10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16"],
        } }, { ipBlock: { cidr: "172.16.4.60/32" } }, { ipBlock: { cidr: "172.16.3.53/32" } }, {
          namespaceSelector: namespaceSelector(gatewayNamespace),
          podSelector: { matchLabels: { "gateway.networking.k8s.io/gateway-name": gatewayName } },
        }],
        ports: [{ port: 443, protocol: "TCP" }],
      },
    ],
  },
});
const health = { path: "/healthz", port: "http" };
new k8s.apps.v1.Deployment("silverfish", {
  metadata: { ...metadata("silverfish"), labels: workloadLabels },
  spec: {
    replicas: 1,
    strategy: { type: "Recreate" },
    selector: { matchLabels: selector },
    template: {
      metadata: { labels: workloadLabels },
      spec: {
        automountServiceAccountToken: false,
        securityContext: {
          runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001,
          seccompProfile: { type: "RuntimeDefault" },
        },
        containers: [{
          name: "silverfish",
          image,
          imagePullPolicy: "IfNotPresent",
          ports: [{ name: "http", containerPort: 8080, protocol: "TCP" }],
          env: [
            { name: "LISTEN_ADDR", value: "0.0.0.0:8080" },
            { name: "PUBLIC_ORIGIN", value: `https://${hostname}` },
            { name: "RECALL_SUBMIT_SECRET", valueFrom: {
              secretKeyRef: { name: "recall-submit", key: "clientSecret" },
            } },
            { name: "DATABASE_URL", valueFrom: {
              secretKeyRef: { name: database.metadata.name, key: "database-url" },
            } },
            { name: "INVITE_CODE", valueFrom: {
              secretKeyRef: { name: inviteSecret.metadata.name, key: "invite-code" },
            } },
            { name: "HARDCOVER_TOKEN", valueFrom: {
              secretKeyRef: { name: hardcover.metadata.name, key: "token" },
            } },
          ],
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ["ALL"] },
          },
          resources: {
            requests: { cpu: "50m", memory: "128Mi" },
            limits: { cpu: "1", memory: "512Mi" },
          },
          startupProbe: { httpGet: health, periodSeconds: 2, failureThreshold: 60, timeoutSeconds: 3 },
          readinessProbe: { httpGet: health, periodSeconds: 5, timeoutSeconds: 3 },
          livenessProbe: { tcpSocket: { port: "http" }, periodSeconds: 10 },
          volumeMounts: [{ name: "postgres-ca", mountPath: caDir, readOnly: true }],
        }],
        volumes: [{
          name: "postgres-ca",
          secret: { secretName: `${clusterName}-ca`, items: [{ key: "ca.crt", path: "ca.crt" }] },
        }],
      },
    },
  },
}, { dependsOn: [cluster, policy] });

const service = new k8s.core.v1.Service("silverfish", {
  metadata: metadata("silverfish"),
  spec: {
    selector,
    ports: [{ name: "http", port: 8080, targetPort: "http" }],
  },
});
new k8s.apiextensions.CustomResource("silverfish-route", {
  apiVersion: "gateway.networking.k8s.io/v1",
  kind: "HTTPRoute",
  metadata: metadata("silverfish"),
  spec: {
    parentRefs: [{
      group: "gateway.networking.k8s.io", kind: "Gateway",
      namespace: gatewayNamespace, name: gatewayName, sectionName: "https-0",
    }],
    hostnames: [hostname],
    rules: [{
      matches: [{ path: { type: "PathPrefix", value: "/" } }],
      backendRefs: [{ name: service.metadata.name, port: 8080 }],
      timeouts: { request: "60s" },
    }],
  },
});
