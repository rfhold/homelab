import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { identity } from "./authentik";
import { callback, httpsOrigin, ingressCidr, recallImage, validateTarget } from "./policy";

const config = new pulumi.Config("recall");
const namespaceName = config.require("namespace");
const hostname = config.require("hostname");
validateTarget(pulumi.getStack(), new pulumi.Config("kubernetes").require("context"), namespaceName, hostname);
const image = recallImage(config.require("image"));
const origin = httpsOrigin(`https://${hostname}`);
const cidr = ingressCidr(config.require("httpsIngressEgressCidr"));
const endpoint = httpsOrigin(config.require("backupEndpoint"));
const databaseImage = config.require("databaseImage");
if (!/@sha256:[a-f0-9]{64}$/.test(databaseImage)) throw new Error("Expected a digest-pinned PostgreSQL image");
const auth = identity(origin, httpsOrigin(config.require("authentikBaseUrl")), config.require("operatorGroup"),
  callback(config.require("mcpCallback")));
new k8s.core.v1.Secret("silverfish-recall-submit", {
  metadata: { name: "recall-submit", namespace: "silverfish" },
  stringData: pulumi.secret({ clientSecret: auth.secrets.AUTHENTIK_SUBMIT_SECRET }),
}, { additionalSecretOutputs: ["stringData", "data"], dependsOn: auth.bindings });
const protection = { protect: true };
const labels = {
  "app.kubernetes.io/name": "recall",
  "app.kubernetes.io/instance": namespaceName,
  "app.kubernetes.io/part-of": "recall",
  "app.kubernetes.io/managed-by": "pulumi",
};
const extraLabels = config.getObject<Record<string, string>>("workloadLabels") ?? {};
const selector = { ...labels, "app.kubernetes.io/component": "server" };
const workloadLabels = { ...extraLabels, ...selector };
const databaseLabels = { ...extraLabels, ...labels, "app.kubernetes.io/component": "database" };
const namespace = new k8s.core.v1.Namespace("recall-namespace", {
  metadata: { name: namespaceName, labels },
}, protection);
const metadata = (name: string) => ({ name, namespace: namespace.metadata.name, labels });

const backupName = "recall-backups";
const bucket = new k8s.apiextensions.CustomResource(backupName, {
  apiVersion: "objectbucket.io/v1alpha1",
  kind: "ObjectBucketClaim",
  metadata: {
    ...metadata(backupName),
    annotations: { "pulumi.com/waitFor": "jsonpath={.status.phase}=Bound" },
  },
  spec: {
    storageClassName: "default-bucket",
    generateBucketName: `${namespaceName}-backups`,
  },
}, protection);
const bucketConfig = bucket.id.apply(() =>
  k8s.core.v1.ConfigMap.get("recall-backups-generated-config", `${namespaceName}/${backupName}`));
const clusterName = "recall-postgres";
const cluster = new k8s.apiextensions.CustomResource(clusterName, {
  apiVersion: "postgresql.cnpg.io/v1",
  kind: "Cluster",
  metadata: {
    ...metadata(clusterName),
    labels: databaseLabels,
    annotations: { "pulumi.com/waitFor": "condition=Ready" },
  },
  spec: {
    imageName: databaseImage,
    inheritedMetadata: { labels: databaseLabels },
    instances: 1,
    enableSuperuserAccess: false,
    storage: {
      size: config.require("databaseStorageSize"),
      storageClass: "shared-fs",
    },
    bootstrap: { initdb: { database: "recall", owner: "app" } },
    backup: {
      retentionPolicy: config.require("backupRetention"),
      barmanObjectStore: {
        destinationPath: bucketConfig.data.apply(({ BUCKET_NAME }) => `s3://${BUCKET_NAME}/database`),
        endpointURL: endpoint,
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
new k8s.apiextensions.CustomResource("recall-postgres-backup", {
  apiVersion: "postgresql.cnpg.io/v1",
  kind: "ScheduledBackup",
  metadata: metadata(clusterName),
  spec: {
    schedule: config.require("backupSchedule"),
    cluster: { name: clusterName },
    backupOwnerReference: "self",
    method: "barmanObjectStore", immediate: true,
  },
}, { ...protection, dependsOn: [cluster] });

const caDir = "/var/run/secrets/recall/postgres";
const appCredentials = cluster.id.apply(() =>
  k8s.core.v1.Secret.get("recall-postgres-generated-app", `${namespaceName}/${clusterName}-app`));
const decode = (value: string) => encodeURIComponent(Buffer.from(value, "base64").toString());
const databaseUrl = pulumi.secret(appCredentials.data.apply(({ username, password }) =>
  `postgresql://${decode(username)}:${decode(password)}@${clusterName}-rw.${namespaceName}.svc:5432/recall` +
  `?sslmode=verify-full&sslrootcert=${encodeURIComponent(`${caDir}/ca.crt`)}`));
const credentials = new k8s.core.v1.Secret("recall-server", {
  metadata: metadata("recall-server"),
  stringData: pulumi.secret({ DATABASE_URL: databaseUrl, ...auth.secrets }),
}, { additionalSecretOutputs: ["stringData", "data"] });

const gatewayNamespace = "ingress";
const gatewayName = "default-gateway";
const namespaceSelector = (name: string) => ({ matchLabels: { "kubernetes.io/metadata.name": name } });
const policy = new k8s.networking.v1.NetworkPolicy("recall-server", {
  metadata: metadata("recall-server"),
  spec: {
    podSelector: { matchLabels: selector },
    policyTypes: ["Ingress", "Egress"],
    ingress: [{
      from: [{
        namespaceSelector: namespaceSelector(gatewayNamespace),
        podSelector: { matchLabels: { "gateway.networking.k8s.io/gateway-name": gatewayName } },
      }],
      ports: [{ port: 8078, protocol: "TCP" }],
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
        to: [{ ipBlock: { cidr } }],
        ports: [{ port: 443, protocol: "TCP" }],
      },
    ],
  },
});
const live = { path: "/livez", port: "http" };
const ready = { path: "/readyz", port: "http" };
const env = { RECALL_BIND: "0.0.0.0:8078", RECALL_ORIGIN: origin, ...auth.env };
const deployment = new k8s.apps.v1.Deployment("recall", {
  metadata: { ...metadata("recall"), labels: workloadLabels },
  spec: {
    replicas: 1,
    strategy: { type: "Recreate" },
    selector: { matchLabels: selector },
    template: {
      metadata: { labels: workloadLabels },
      spec: {
        automountServiceAccountToken: false,
        terminationGracePeriodSeconds: 45,
        securityContext: {
          runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001,
          seccompProfile: { type: "RuntimeDefault" },
        },
        containers: [{
          name: "recall",
          image,
          imagePullPolicy: "IfNotPresent",
          ports: [{ name: "http", containerPort: 8078, protocol: "TCP" }],
          env: [
            ...Object.entries(env).map(([name, value]) => ({ name, value })),
            ...["DATABASE_URL", ...Object.keys(auth.secrets)].map(name => ({
              name, valueFrom: { secretKeyRef: { name: credentials.metadata.name, key: name } },
            })),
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
          startupProbe: { httpGet: live, periodSeconds: 2, failureThreshold: 60, timeoutSeconds: 3 },
          readinessProbe: { httpGet: ready, periodSeconds: 5, timeoutSeconds: 3 },
          livenessProbe: { httpGet: live, periodSeconds: 10 },
          volumeMounts: [{ name: "postgres-ca", mountPath: caDir, readOnly: true }],
        }],
        volumes: [{
          name: "postgres-ca",
          secret: { secretName: `${clusterName}-ca`, items: [{ key: "ca.crt", path: "ca.crt" }] },
        }],
      },
    },
  },
}, { dependsOn: [cluster, policy, ...auth.bindings] });

const service = new k8s.core.v1.Service("recall", {
  metadata: metadata("recall"),
  spec: {
    type: "ClusterIP", selector,
    ports: [{ name: "http", port: 8078, targetPort: "http" }],
  },
});
new k8s.apiextensions.CustomResource("recall-route", {
  apiVersion: "gateway.networking.k8s.io/v1",
  kind: "HTTPRoute",
  metadata: metadata("recall"),
  spec: {
    parentRefs: [{
      group: "gateway.networking.k8s.io", kind: "Gateway",
      namespace: gatewayNamespace, name: gatewayName, sectionName: "https-0",
    }],
    hostnames: [hostname],
    rules: [
      {
        matches: [{ path: { type: "PathPrefix", value: "/mcp" } }],
        backendRefs: [{ name: service.metadata.name, port: 8078 }],
        timeouts: { request: "0s" },
      },
      {
        matches: [
          ...["/", "/config.json", "/.well-known/oauth-protected-resource/mcp"].map(value => ({ path: { type: "Exact", value } })),
          ...["/assets", "/api/reports"].map(value => ({ path: { type: "PathPrefix", value } })),
        ],
        backendRefs: [{ name: service.metadata.name, port: 8078 }],
        timeouts: { request: "30s" },
      },
    ],
  },
}, { dependsOn: [deployment] });

export const namespaceNameOutput = namespace.metadata.name;
export const publicUrlOutput = `${origin}/`;
export const mcpResource = `${origin}/mcp`;
