import * as authentik from "@pulumi/authentik";
import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import * as tls from "@pulumi/tls";
import { createHash } from "node:crypto";
import { OAuthApplication } from "./authentik";
import { requireImmutableImage, requireSingleHostCidr, telemetrySettings, validateHttpsOrigin, validateNatsCredentials, validateWrappingKeyVersions } from "./policy";

const config = new pulumi.Config();
const namespaceName = config.require("namespace");
const hostname = config.require("hostname");
const displayName = config.require("displayName");
const slug = config.require("slug");
const image = requireImmutableImage(config.require("image"));
const authentikBaseUrl = validateHttpsOrigin(config.require("authentikBaseUrl"), "authentikBaseUrl");
const searxngUrl = validateHttpsOrigin(config.require("searxngUrl"), "searxngUrl");
// Source-declared Romulus ingress IP; verify pod DNS and routing for search and Authentik before any apply.
const httpsIngressEgressCidr = requireSingleHostCidr(config.require("httpsIngressEgressCidr"));
const telemetry = telemetrySettings();
const protectData = config.requireBoolean("protectData");
const storageClass = config.require("storageClass");
const databaseStorageSize = config.require("databaseStorageSize");
const backupStorageClass = config.require("backupStorageClass");
const backupEndpoint = validateHttpsOrigin(config.require("backupEndpoint"), "backupEndpoint");
const backupRetention = config.require("backupRetention");
const backupSchedule = config.require("backupSchedule");
const accessTokenTtl = config.require("mcpOAuthAccessTokenTtl");
const refreshTokenTtl = config.require("mcpOAuthRefreshTokenTtl");
const refreshFamilyTtl = config.require("mcpOAuthRefreshFamilyTtl");
const codeTtl = config.require("mcpOAuthCodeTtl");
const cimdTrustedPrivateOrigins = (config.getObject<string[]>("mcpOAuthCimdTrustedPrivateOrigins") ?? [])
  .map((origin) => validateHttpsOrigin(origin, "mcpOAuthCimdTrustedPrivateOrigins"));
const wrappingKeyVersions = config.requireObject<string[]>("mcpOAuthWrappingKeyVersions");
const activeWrappingKeyVersion = config.require("mcpOAuthActiveWrappingKeyVersion");
validateWrappingKeyVersions(wrappingKeyVersions, activeWrappingKeyVersion);

const labels = {
  "app.kubernetes.io/name": "re-search",
  "app.kubernetes.io/instance": slug,
  "app.kubernetes.io/part-of": "re-search",
  "app.kubernetes.io/managed-by": "pulumi",
};
const workloadLabels = { ...labels, "app.kubernetes.io/component": "server" };
const deploymentEnvironment = pulumi.getStack();
const workerLabels = { ...labels, "app.kubernetes.io/component": "scrape-worker" };
const workerImage = requireImmutableImage(config.require("workerImage"));
const workerReplicas = config.requireNumber("workerReplicas");
if (!Number.isSafeInteger(workerReplicas) || workerReplicas < 1) {
  throw new Error("workerReplicas must be a positive integer");
}
const workerQueueName = config.require("workerQueueName");
if (workerQueueName.length > 64 || workerQueueName.split(".").some(part => !part || /[^a-z0-9]/.test(part))) {
  throw new Error("workerQueueName must contain dot-separated lowercase alphanumeric tokens (up to 64 characters)");
}
const publicUrl = `https://${hostname}/`;
const browserCallback = `${publicUrl}oidc/callback`;
const mcpIssuer = `${publicUrl}oauth`;
const mcpResource = `${publicUrl}mcp`;
const wrappingKeyMountPath = "/var/run/secrets/re-search/oauth";
const wrappingKeyFile = `${wrappingKeyMountPath}/keyring.json`;
const postgresTrustMountPath = "/var/run/secrets/re-search/postgres";
const postgresCaFile = `${postgresTrustMountPath}/ca.crt`;
const natsCredentialsMountPath = "/var/run/secrets/re-search/nats";
const natsCredentialsFile = `${natsCredentialsMountPath}/nats.creds`;
const natsCredentials = new pulumi.Stash("nats-credentials", {
  input: pulumi.secret(process.env.PULUMI_NATS_CREDENTIALS ?? ""),
}, { additionalSecretOutputs: ["output"], ignoreChanges: ["input"] }).output.apply(validateNatsCredentials);

const namespace = new k8s.core.v1.Namespace("re-search-namespace", {
  metadata: { name: namespaceName, labels },
});

const workerBucket = new k8s.apiextensions.CustomResource("re-search-worker-cache-bucket", {
  apiVersion: "objectbucket.io/v1alpha1",
  kind: "ObjectBucketClaim",
  metadata: { name: "re-search-worker-cache", namespace: namespace.metadata.name, labels: workerLabels },
  spec: {
    storageClassName: config.require("workerCacheStorageClass"),
    generateBucketName: `${slug}-worker-cache`,
  },
}, { dependsOn: [namespace], protect: protectData });
const workerCacheConfig = pulumi.all([namespace.metadata.name, workerBucket.id]).apply(([resolvedNamespace]) =>
  k8s.core.v1.ConfigMap.get("re-search-worker-cache-generated-config", `${resolvedNamespace}/re-search-worker-cache`),
);
const workerCacheCredentials = pulumi.all([namespace.metadata.name, workerBucket.id]).apply(([resolvedNamespace]) =>
  k8s.core.v1.Secret.get("re-search-worker-cache-generated-secret", `${resolvedNamespace}/re-search-worker-cache`),
);
const decodeWorkerCredential = (key: string) => pulumi.secret(workerCacheCredentials.data.apply((values) =>
  Buffer.from(values[key], "base64").toString("utf8"),
));
const workerNatsSecret = new k8s.core.v1.Secret("re-search-worker-nats", {
  metadata: { name: "re-search-worker-nats", namespace: namespace.metadata.name, labels: workerLabels },
  type: "Opaque",
  stringData: pulumi.secret(natsCredentials.apply((value) => ({ "nats.creds": value }))),
});
const workerSecret = new k8s.core.v1.Secret("re-search-worker", {
  metadata: { name: "re-search-worker", namespace: namespace.metadata.name, labels: workerLabels },
  type: "Opaque",
  stringData: {
    RE_SEARCH_WORKER_BIND: "0.0.0.0:50051",
    RE_SEARCH_WORKER_QUEUE_NAME: workerQueueName,
    RE_SEARCH_WORKER_TELEMETRY_ENVIRONMENT: deploymentEnvironment,
    RE_SEARCH_WORKER_NATS_URL: "nats://nats.nats.svc.cluster.local:4222",
    RE_SEARCH_WORKER_S3_ENDPOINT: backupEndpoint,
    RE_SEARCH_WORKER_S3_BUCKET: workerCacheConfig.data.apply((values) => values.BUCKET_NAME),
    RE_SEARCH_WORKER_S3_REGION: "us-east-1",
    RE_SEARCH_WORKER_S3_ACCESS_KEY: decodeWorkerCredential("AWS_ACCESS_KEY_ID"),
    RE_SEARCH_WORKER_S3_SECRET_KEY: decodeWorkerCredential("AWS_SECRET_ACCESS_KEY"),
    ...telemetry.env,
  },
}, { dependsOn: [workerBucket] });
new k8s.core.v1.Service("re-search-worker", {
  metadata: { name: "re-search-worker", namespace: namespace.metadata.name, labels: workerLabels },
  spec: {
    type: "ClusterIP", selector: workerLabels,
    ports: [{ name: "grpc", port: 50051, targetPort: "grpc", protocol: "TCP" }],
  },
});
new k8s.apps.v1.Deployment("re-search-worker", {
  metadata: {
    name: "re-search-worker", namespace: namespace.metadata.name, labels: workerLabels,
    annotations: { "secret.reloader.stakater.com/reload": "re-search-worker,re-search-worker-nats" },
  },
  spec: {
    replicas: workerReplicas,
    strategy: { type: "Recreate" },
    selector: { matchLabels: workerLabels },
    template: {
      metadata: {
        labels: workerLabels,
        annotations: {
          "resource.opentelemetry.io/service.name": "re-search-worker",
          "resource.opentelemetry.io/service.namespace": "re-search",
          "resource.opentelemetry.io/deployment.environment.name": deploymentEnvironment,
        },
      },
      spec: {
        automountServiceAccountToken: false,
        nodeSelector: { "kubernetes.io/arch": "amd64" },
        securityContext: {
          runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, fsGroup: 65532,
          fsGroupChangePolicy: "OnRootMismatch", seccompProfile: { type: "RuntimeDefault" },
        },
        terminationGracePeriodSeconds: 30,
        containers: [{
          name: "re-search-worker", image: workerImage, imagePullPolicy: "IfNotPresent",
          ports: [{ name: "grpc", containerPort: 50051, protocol: "TCP" }],
          envFrom: [{ secretRef: { name: workerSecret.metadata.name } }],
          env: [
            { name: "RE_SEARCH_WORKER_NATS_CREDENTIALS_FILE", value: natsCredentialsFile },
            { name: "POD_NAMESPACE", valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } } },
            { name: "POD_NAME", valueFrom: { fieldRef: { fieldPath: "metadata.name" } } },
            { name: "POD_UID", valueFrom: { fieldRef: { fieldPath: "metadata.uid" } } },
          ],
          securityContext: {
            runAsNonRoot: true, allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] },
          },
          resources: {
            requests: { cpu: "500m", memory: "1Gi" }, limits: { cpu: "2", memory: "2Gi" },
          },
          startupProbe: { tcpSocket: { port: "grpc" }, periodSeconds: 2, failureThreshold: 60 },
          readinessProbe: { tcpSocket: { port: "grpc" }, periodSeconds: 5, failureThreshold: 3 },
          livenessProbe: { tcpSocket: { port: "grpc" }, periodSeconds: 10, failureThreshold: 3 },
          volumeMounts: [
            { name: "data", mountPath: "/data" },
            { name: "tmp", mountPath: "/tmp" },
            { name: "nats-credentials", mountPath: natsCredentialsMountPath, readOnly: true },
          ],
        }],
        volumes: [
          { name: "data", emptyDir: { sizeLimit: "1Gi" } },
          { name: "tmp", emptyDir: { sizeLimit: "1Gi" } },
          { name: "nats-credentials", secret: {
            secretName: workerNatsSecret.metadata.name, defaultMode: 0o440,
            items: [{ key: "nats.creds", path: "nats.creds" }],
          } },
        ],
      },
    },
  },
}, { dependsOn: [workerSecret, workerNatsSecret] });
new k8s.networking.v1.NetworkPolicy("re-search-worker-network", {
  metadata: { name: "re-search-worker-network", namespace: namespace.metadata.name, labels: workerLabels },
  spec: {
    podSelector: { matchLabels: workerLabels }, policyTypes: ["Ingress", "Egress"],
    ingress: [{ from: [{ podSelector: { matchLabels: workloadLabels } }], ports: [{ port: 50051, protocol: "TCP" }] }],
    egress: [
      {
        to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } } }],
        ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }],
      },
      {
        to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "nats" } } }],
        ports: [{ port: 4222, protocol: "TCP" }],
      },
      { ports: [{ port: 80, protocol: "TCP" }, { port: 443, protocol: "TCP" }] },
      ...telemetry.egress,
    ],
  },
});

const backupBucket = new k8s.apiextensions.CustomResource("re-search-backups-bucket", {
  apiVersion: "objectbucket.io/v1alpha1",
  kind: "ObjectBucketClaim",
  metadata: { name: "re-search-backups", namespace: namespace.metadata.name, labels },
  spec: { storageClassName: backupStorageClass, generateBucketName: `${slug}-backups` },
}, { dependsOn: [namespace], protect: protectData });
const backupConfig = pulumi.all([namespace.metadata.name, backupBucket.id]).apply(([resolvedNamespace]) =>
  k8s.core.v1.ConfigMap.get("re-search-backups-generated-config", `${resolvedNamespace}/re-search-backups`),
);

const databaseCluster = new k8s.apiextensions.CustomResource("re-search-postgres", {
  apiVersion: "postgresql.cnpg.io/v1",
  kind: "Cluster",
  metadata: { name: "re-search-postgres", namespace: namespace.metadata.name, labels },
  spec: {
    instances: 1,
    enableSuperuserAccess: false,
    backup: {
      retentionPolicy: backupRetention,
      barmanObjectStore: {
        destinationPath: backupConfig.data.apply((values) => `s3://${values.BUCKET_NAME}/database`),
        endpointURL: backupEndpoint,
        s3Credentials: {
          accessKeyId: { name: "re-search-backups", key: "AWS_ACCESS_KEY_ID" },
          secretAccessKey: { name: "re-search-backups", key: "AWS_SECRET_ACCESS_KEY" },
        },
        wal: { compression: "gzip" },
        data: { compression: "gzip" },
      },
    },
    storage: { size: databaseStorageSize, storageClass },
    resources: { requests: { cpu: "100m", memory: "256Mi" }, limits: { cpu: "1", memory: "1Gi" } },
  },
}, { dependsOn: [backupBucket], protect: protectData });
new k8s.apiextensions.CustomResource("re-search-postgres-backup", {
  apiVersion: "postgresql.cnpg.io/v1",
  kind: "ScheduledBackup",
  metadata: { name: "re-search-postgres", namespace: namespace.metadata.name, labels },
  spec: {
    schedule: backupSchedule, backupOwnerReference: "self",
    cluster: { name: "re-search-postgres" }, immediate: true, method: "barmanObjectStore",
  },
}, { dependsOn: [databaseCluster] });
const database = new k8s.apiextensions.CustomResource("re-search-database", {
  apiVersion: "postgresql.cnpg.io/v1",
  kind: "Database",
  metadata: { name: "re-search", namespace: namespace.metadata.name, labels },
  spec: { name: "re_search", owner: "app", cluster: { name: "re-search-postgres" } },
}, { dependsOn: [databaseCluster] });

const signingPrivateKey = new tls.PrivateKey("re-search-oidc-signing-key", { algorithm: "RSA", rsaBits: 4096 });
const signingCertificate = new tls.SelfSignedCert("re-search-oidc-signing-certificate", {
  privateKeyPem: signingPrivateKey.privateKeyPem,
  subject: { commonName: `${slug} OAuth signing` },
  validityPeriodHours: 87600,
  allowedUses: ["digital_signature", "key_encipherment"],
});
const signingKey = new authentik.CertificateKeyPair("re-search-oidc-signing-keypair", {
  name: `${displayName} OAuth signing key`,
  certificateData: signingCertificate.certPem,
  keyData: signingPrivateKey.privateKeyPem,
});
const openid = authentik.getPropertyMappingProviderScopeOutput({ managed: "goauthentik.io/providers/oauth2/scope-openid" });
const profile = authentik.getPropertyMappingProviderScopeOutput({ managed: "goauthentik.io/providers/oauth2/scope-profile" });
const email = authentik.getPropertyMappingProviderScopeOutput({ managed: "goauthentik.io/providers/oauth2/scope-email" });
const browserApp = new OAuthApplication("re-search-browser", {
  displayName: `${displayName} Browser`, slug: `${slug}-browser`, issuerBaseUrl: authentikBaseUrl,
  redirectUri: browserCallback, signingKeyId: signingKey.id,
  propertyMappings: [openid.id, profile.id, email.id], launchUrl: publicUrl,
});

const cnpgAppSecret = pulumi.all([namespace.metadata.name, databaseCluster.id]).apply(([resolvedNamespace]) =>
  k8s.core.v1.Secret.get("re-search-postgres-generated-app", `${resolvedNamespace}/re-search-postgres-app`),
);
const decodeDatabaseSecret = (key: string) => cnpgAppSecret.data.apply((values) =>
  Buffer.from(values[key], "base64").toString("utf8"),
);
const databaseUrl = pulumi.all([decodeDatabaseSecret("username"), decodeDatabaseSecret("password")])
  .apply(([username, password]) =>
    `postgresql://${encodeURIComponent(username)}:${encodeURIComponent(password)}@re-search-postgres-rw.${namespaceName}.svc:5432/re_search?sslmode=verify-full&sslrootcert=${encodeURIComponent(postgresCaFile)}`,
  );

const wrappingKeys = wrappingKeyVersions.map((version) => ({
  version,
  key: new random.RandomBytes(`re-search-oauth-wrapping-key-${version}`, { length: 32 }).base64,
}));
const wrappingKeyring = pulumi.secret(pulumi.all(wrappingKeys.map(({ key }) => key)).apply((keys) => {
  if (keys.some((key) => typeof key !== "string" || !key)) return "";
  return JSON.stringify({
    schema_version: 1, active: activeWrappingKeyVersion,
    keys: wrappingKeyVersions.map((version, index) => ({
      id: version, key: Buffer.from(keys[index], "base64").toString("base64url"),
    })),
  });
}));
const wrappingKeyChecksum = wrappingKeyring.apply((keyring) => createHash("sha256").update(keyring).digest("hex"));
const wrappingKeySecret = new k8s.core.v1.Secret("re-search-oauth-wrapping-keys", {
  metadata: {
    name: "re-search-oauth-wrapping-keys", namespace: namespace.metadata.name, labels,
    annotations: { "re-search.holdenitdown.net/keyring-format": "1" },
  },
  type: "Opaque", stringData: { "keyring.json": wrappingKeyring },
});

const appSecret = new k8s.core.v1.Secret("re-search-app", {
  metadata: { name: "re-search-app", namespace: namespace.metadata.name, labels },
  stringData: {
    RE_SEARCH_DATABASE_URL: databaseUrl,
    RE_SEARCH_PUBLIC_URL: publicUrl,
    RE_SEARCH_OIDC_ISSUER: browserApp.issuer,
    RE_SEARCH_OIDC_CLIENT_ID: browserApp.clientId,
    RE_SEARCH_OIDC_CLIENT_SECRET: browserApp.clientSecret,
    RE_SEARCH_OIDC_REDIRECT_URI: browserCallback,
    RE_SEARCH_OIDC_SCOPES: "openid profile email",
    RE_SEARCH_OAUTH_ISSUER: mcpIssuer,
    RE_SEARCH_OAUTH_RESOURCE: mcpResource,
    RE_SEARCH_OAUTH_REQUIRED_SCOPE: "mcp:use",
    RE_SEARCH_OAUTH_ACCESS_TOKEN_TTL: accessTokenTtl,
    RE_SEARCH_OAUTH_REFRESH_TOKEN_TTL: refreshTokenTtl,
    RE_SEARCH_OAUTH_REFRESH_FAMILY_TTL: refreshFamilyTtl,
    RE_SEARCH_OAUTH_CODE_TTL: codeTtl,
    RE_SEARCH_OAUTH_ALLOW_DCR: "true",
    RE_SEARCH_OAUTH_ALLOW_CIMD: "true",
    ...(cimdTrustedPrivateOrigins.length ? {
      RE_SEARCH_OAUTH_CIMD_TRUSTED_PRIVATE_ORIGINS: cimdTrustedPrivateOrigins.join(","),
    } : {}),
    RE_SEARCH_OAUTH_ALLOW_LOOPBACK_REDIRECTS: "true",
    RE_SEARCH_OAUTH_WRAPPING_KEYS_FILE: wrappingKeyFile,
    RE_SEARCH_SEARXNG_URL: searxngUrl,
    RE_SEARCH_DEPLOYMENT_ENVIRONMENT: deploymentEnvironment,
    RE_SEARCH_SCRAPE_WORKER_URL: `http://re-search-worker.${namespaceName}.svc.cluster.local:50051`,
    ...telemetry.env,
    OTEL_SERVICE_NAME: "re-search",
    OTEL_RESOURCE_ATTRIBUTES: `service.namespace=re-search,deployment.environment.name=${deploymentEnvironment}`,
  },
}, { dependsOn: [database, browserApp] });

new k8s.apps.v1.Deployment("re-search", {
  metadata: {
    name: "re-search", namespace: namespace.metadata.name, labels: workloadLabels,
    annotations: { "secret.reloader.stakater.com/reload": "re-search-app,re-search-oauth-wrapping-keys" },
  },
  spec: {
    replicas: 1,
    strategy: { type: "Recreate" },
    selector: { matchLabels: workloadLabels },
    template: {
      metadata: {
        labels: workloadLabels,
        annotations: {
          "re-search.holdenitdown.net/wrapping-key-checksum": wrappingKeyChecksum,
          "resource.opentelemetry.io/service.name": "re-search",
          "resource.opentelemetry.io/service.namespace": "re-search",
          "resource.opentelemetry.io/deployment.environment.name": deploymentEnvironment,
        },
      },
      spec: {
        automountServiceAccountToken: false,
        securityContext: {
          runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, fsGroup: 65532,
          fsGroupChangePolicy: "OnRootMismatch", seccompProfile: { type: "RuntimeDefault" },
        },
        terminationGracePeriodSeconds: 30,
        containers: [{
          name: "re-search", image, imagePullPolicy: "IfNotPresent",
          ports: [{ name: "http", containerPort: 14335, protocol: "TCP" }],
          envFrom: [{ secretRef: { name: appSecret.metadata.name } }],
          env: [
            { name: "RE_SEARCH_K8S_NAMESPACE", valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } } },
            { name: "RE_SEARCH_K8S_POD_NAME", valueFrom: { fieldRef: { fieldPath: "metadata.name" } } },
            { name: "RE_SEARCH_K8S_POD_UID", valueFrom: { fieldRef: { fieldPath: "metadata.uid" } } },
          ],
          securityContext: {
            runAsNonRoot: true, allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] },
          },
          resources: {
            requests: { cpu: "50m", memory: "64Mi" }, limits: { cpu: "500m", memory: "256Mi" },
          },
          startupProbe: { httpGet: { path: "/health", port: "http" }, periodSeconds: 2, failureThreshold: 60 },
          readinessProbe: { httpGet: { path: "/ready", port: "http" }, periodSeconds: 5, failureThreshold: 3 },
          livenessProbe: { httpGet: { path: "/health", port: "http" }, periodSeconds: 10, failureThreshold: 3 },
          volumeMounts: [
            { name: "tmp", mountPath: "/tmp" },
            { name: "oauth-wrapping-keys", mountPath: wrappingKeyMountPath, readOnly: true },
            { name: "postgres-ca", mountPath: postgresTrustMountPath, readOnly: true },
          ],
        }],
        volumes: [
          { name: "tmp", emptyDir: { sizeLimit: "64Mi" } },
          { name: "oauth-wrapping-keys", secret: {
            secretName: wrappingKeySecret.metadata.name, defaultMode: 0o440,
            items: [{ key: "keyring.json", path: "keyring.json", mode: 0o440 }],
          } },
          { name: "postgres-ca", secret: {
            secretName: "re-search-postgres-ca", defaultMode: 0o444,
            items: [{ key: "ca.crt", path: "ca.crt", mode: 0o444 }],
          } },
        ],
      },
    },
  },
}, { dependsOn: [appSecret, wrappingKeySecret] });

new k8s.networking.v1.NetworkPolicy("re-search-egress", {
  metadata: { name: "re-search-egress", namespace: namespace.metadata.name, labels },
  spec: {
    podSelector: { matchLabels: workloadLabels }, policyTypes: ["Egress"],
    egress: [
      {
        to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } } }],
        ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }],
      },
      {
        to: [{ podSelector: { matchLabels: { "cnpg.io/cluster": "re-search-postgres" } } }],
        ports: [{ port: 5432, protocol: "TCP" }],
      },
      {
        to: [{ ipBlock: { cidr: httpsIngressEgressCidr } }],
        ports: [{ port: 443, protocol: "TCP" }],
      },
      {
        to: [{ ipBlock: { cidr: "0.0.0.0/0", except: [
          "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8",
          "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
          "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24",
          "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
        ] } }],
        ports: [{ port: 443, protocol: "TCP" }],
      },
      {
        to: [{ podSelector: { matchLabels: workerLabels } }],
        ports: [{ port: 50051, protocol: "TCP" }],
      },
      ...telemetry.egress,
    ],
  },
});

const service = new k8s.core.v1.Service("re-search", {
  metadata: { name: "re-search", namespace: namespace.metadata.name, labels },
  spec: { type: "ClusterIP", selector: workloadLabels, ports: [{ name: "http", port: 14335, targetPort: "http" }] },
});
new k8s.apiextensions.CustomResource("re-search-route", {
  apiVersion: "gateway.networking.k8s.io/v1", kind: "HTTPRoute",
  metadata: { name: "re-search", namespace: namespace.metadata.name, labels },
  spec: {
    parentRefs: [{ group: "gateway.networking.k8s.io", kind: "Gateway", name: "default-gateway", namespace: "ingress" }],
    hostnames: [hostname],
    rules: [{
      matches: [{ path: { type: "PathPrefix", value: "/" } }],
      backendRefs: [{ name: service.metadata.name, port: 14335 }],
      timeouts: { request: "0s" },
    }],
  },
});

export const namespaceNameOutput = namespace.metadata.name;
export const publicUrlOutput = publicUrl;
export const mcpOAuthIssuer = mcpIssuer;
export const mcpOAuthResource = mcpResource;
export const mcpOAuthMetadataUrl = `${publicUrl}.well-known/oauth-authorization-server/oauth`;
export const mcpOAuthJwksUrl = `${mcpIssuer}/jwks.json`;
