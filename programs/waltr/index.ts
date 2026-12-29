import * as authentik from "@pulumi/authentik";
import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import * as tls from "@pulumi/tls";
import { createHash } from "node:crypto";
import { artifactConfig, artifactPort, hostedArtifacts } from "./artifacts";
import { OAuthApplication, verifyDeviceCodeIssuer } from "./authentik";

const config = new pulumi.Config();
const namespaceName = config.require("namespace");
const hostname = config.require("hostname");
const appsHostname = config.require("appsHostname");
const displayName = config.require("displayName");
const slug = config.require("slug");
const image = config.require("image");
const workerImage = config.require("workerImage");
const authentikBaseUrl = config.require("authentikBaseUrl").replace(/\/$/, "");
const storageClass = config.require("storageClass");
const bucketStorageClass = config.require("bucketStorageClass");
const dataStorageSize = config.require("dataStorageSize");
const workspaceStorageSize = config.require("workspaceStorageSize");
const databaseStorageSize = config.require("databaseStorageSize");
const s3Endpoint = config.require("s3Endpoint");
const s3Prefix = config.require("s3Prefix");
const datastoreS3Prefix = config.require("datastoreS3Prefix");
const datastoreS3AllowStaleOverwrite =
  config.getBoolean("datastoreS3AllowStaleOverwrite") ?? false;
const apiAudience = config.require("apiAudience");
const apiScope = config.require("apiScope");
const mcpScope = config.require("mcpScope");
const mcpOAuthAccessTokenTtl = config.require("mcpOAuthAccessTokenTtl");
const mcpOAuthRefreshTokenTtl = config.require("mcpOAuthRefreshTokenTtl");
const mcpOAuthRefreshFamilyTtl = config.require("mcpOAuthRefreshFamilyTtl");
const mcpOAuthCodeTtl = config.require("mcpOAuthCodeTtl");
const mcpOAuthAllowDcr = config.requireBoolean("mcpOAuthAllowDcr");
const mcpOAuthAllowCimd = config.requireBoolean("mcpOAuthAllowCimd");
const wrappingKeyVersions = config.requireObject<string[]>(
  "mcpOAuthWrappingKeyVersions",
);
const activeWrappingKeyVersion = config.require(
  "mcpOAuthActiveWrappingKeyVersion",
);
const protectData = config.requireBoolean("protectData");
const androidNativeRedirectUri = config.require("androidNativeRedirectUri");

const authentikUrl = new URL(authentikBaseUrl);
if (
  authentikUrl.protocol !== "https:" ||
  authentikUrl.username !== "" ||
  authentikUrl.password !== "" ||
  authentikUrl.pathname !== "/" ||
  authentikUrl.search !== "" ||
  authentikUrl.hash !== ""
) {
  throw new Error(
    "authentikBaseUrl must be an HTTPS origin without credentials, path, query, or fragment",
  );
}

if (
  wrappingKeyVersions.length === 0 ||
  new Set(wrappingKeyVersions).size !== wrappingKeyVersions.length ||
  !wrappingKeyVersions.includes(activeWrappingKeyVersion) ||
  wrappingKeyVersions.some(
    (version) => !/^[a-z0-9][a-z0-9-]{0,62}$/.test(version),
  )
) {
  throw new Error(
    "mcpOAuthWrappingKeyVersions must be unique DNS labels and contain mcpOAuthActiveWrappingKeyVersion",
  );
}

const labels = {
  "app.kubernetes.io/name": "waltr",
  "app.kubernetes.io/instance": slug,
  "app.kubernetes.io/part-of": "waltr",
  "app.kubernetes.io/managed-by": "pulumi",
};
const workloadLabels = { ...labels, "app.kubernetes.io/component": "server" };
const deploymentEnvironment = pulumi.getStack();
const publicUrl = `https://${hostname}`;
const appsPublicUrl = `https://${appsHostname}`;
for (const host of [hostname, appsHostname]) {
  if (
    !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(host)
  ) {
    throw new Error("hostname and appsHostname must be exact DNS hostnames");
  }
}
if (appsHostname === hostname) {
  throw new Error("appsHostname must be separate from the API hostname");
}
const artifactSettings = artifactConfig(config, hostname, appsHostname);
const mcpIssuer = `${publicUrl}/oauth`;
const mcpResource = `${publicUrl}/mcp`;
const wrappingKeyMountPath = "/var/run/secrets/waltr/mcp-oauth";
const wrappingKeyFile = `${wrappingKeyMountPath}/keyring.json`;
const postgresTrustMountPath = "/var/run/secrets/waltr/postgres";
const postgresCaFile = `${postgresTrustMountPath}/ca.crt`;
const sandboxSocket = "/run/waltr-sandbox/gateway.sock";
const workspaceRoot = "/workspace";
const browserCallback = `https://${hostname}/oidc/callback`;
const nativeRedirectPattern = "^http://127\\.0\\.0\\.1:[0-9]+/callback$";
const nativeRedirectUris: Array<{
  matching_mode: "strict" | "regex";
  url: string;
}> = [
  { matching_mode: "regex", url: nativeRedirectPattern },
  { matching_mode: "strict", url: androidNativeRedirectUri },
];

const namespace = new k8s.core.v1.Namespace("waltr-namespace", {
  metadata: { name: namespaceName, labels },
});

const bucketClaim = new k8s.apiextensions.CustomResource(
  "waltr-sessions-bucket",
  {
    apiVersion: "objectbucket.io/v1alpha1",
    kind: "ObjectBucketClaim",
    metadata: {
      name: "waltr-sessions",
      namespace: namespace.metadata.name,
      labels,
    },
    spec: {
      storageClassName: bucketStorageClass,
      generateBucketName: `${slug}-sessions`,
    },
  },
  { dependsOn: [namespace], protect: protectData },
);
const bucketConfig = pulumi
  .all([namespace.metadata.name, bucketClaim.id])
  .apply(([resolvedNamespace]) =>
    k8s.core.v1.ConfigMap.get(
      "waltr-sessions-generated-config",
      `${resolvedNamespace}/waltr-sessions`,
    ),
  );
const bucketSecret = pulumi
  .all([namespace.metadata.name, bucketClaim.id])
  .apply(([resolvedNamespace]) =>
    k8s.core.v1.Secret.get(
      "waltr-sessions-generated-secret",
      `${resolvedNamespace}/waltr-sessions`,
    ),
  );

const databaseCluster = new k8s.apiextensions.CustomResource(
  "waltr-postgres",
  {
    apiVersion: "postgresql.cnpg.io/v1",
    kind: "Cluster",
    metadata: {
      name: "waltr-postgres",
      namespace: namespace.metadata.name,
      labels,
    },
    spec: {
      instances: 1,
      enableSuperuserAccess: false,
      backup: {
        retentionPolicy: "30d",
        barmanObjectStore: {
          destinationPath: bucketConfig.data.apply(
            (values) => `s3://${values.BUCKET_NAME}/database`,
          ),
          endpointURL: s3Endpoint,
          s3Credentials: {
            accessKeyId: { name: "waltr-sessions", key: "AWS_ACCESS_KEY_ID" },
            secretAccessKey: {
              name: "waltr-sessions",
              key: "AWS_SECRET_ACCESS_KEY",
            },
          },
          wal: { compression: "gzip" },
          data: { compression: "gzip" },
        },
      },
      storage: { size: databaseStorageSize, storageClass },
      resources: {
        requests: { cpu: "250m", memory: "512Mi" },
        limits: { cpu: "2", memory: "2Gi" },
      },
    },
  },
  { dependsOn: [bucketClaim], protect: protectData },
);

new k8s.apiextensions.CustomResource(
  "waltr-postgres-backup",
  {
    apiVersion: "postgresql.cnpg.io/v1",
    kind: "ScheduledBackup",
    metadata: {
      name: "waltr-postgres",
      namespace: namespace.metadata.name,
      labels,
    },
    spec: {
      schedule: "0 0 2 * * *",
      backupOwnerReference: "self",
      cluster: { name: "waltr-postgres" },
      immediate: true,
      method: "barmanObjectStore",
    },
  },
  { dependsOn: [databaseCluster] },
);

const database = new k8s.apiextensions.CustomResource(
  "waltr-database",
  {
    apiVersion: "postgresql.cnpg.io/v1",
    kind: "Database",
    metadata: { name: "waltr", namespace: namespace.metadata.name, labels },
    spec: { name: "waltr", owner: "app", cluster: { name: "waltr-postgres" } },
  },
  { dependsOn: [databaseCluster] },
);

const datastoreDatabaseName = "waltr_datastore";
const datastoreDatabase = new k8s.apiextensions.CustomResource(
  "waltr-datastore-database",
  {
    apiVersion: "postgresql.cnpg.io/v1",
    kind: "Database",
    metadata: {
      name: "waltr-datastore",
      namespace: namespace.metadata.name,
      labels,
      annotations: { "pulumi.com/waitFor": "jsonpath={.status.applied}=true" },
    },
    spec: {
      name: datastoreDatabaseName,
      owner: "app",
      cluster: { name: "waltr-postgres" },
      databaseReclaimPolicy: "retain",
    },
  },
  { dependsOn: [databaseCluster], protect: protectData },
);

const artifactsDatabaseName = "waltr_artifacts";
const artifactsDatabase = new k8s.apiextensions.CustomResource(
  "waltr-artifacts-database",
  {
    apiVersion: "postgresql.cnpg.io/v1",
    kind: "Database",
    metadata: {
      name: artifactsDatabaseName,
      namespace: namespace.metadata.name,
      labels,
      annotations: { "pulumi.com/waitFor": "jsonpath={.status.applied}=true" },
    },
    spec: {
      name: artifactsDatabaseName,
      owner: "app",
      cluster: { name: "waltr-postgres" },
      databaseReclaimPolicy: "retain",
    },
  },
  { dependsOn: [databaseCluster], protect: protectData },
);
const artifacts = hostedArtifacts({
  config: artifactSettings,
  namespace,
  slug,
  labels,
  apiPodLabels: workloadLabels,
  publicUrl,
  s3Endpoint,
  bucketStorageClass,
  protectData,
});

const data = new k8s.core.v1.PersistentVolumeClaim(
  "waltr-data",
  {
    metadata: { name: "waltr-data", namespace: namespace.metadata.name, labels },
    spec: {
      accessModes: ["ReadWriteOnce"],
      storageClassName: storageClass,
      resources: { requests: { storage: dataStorageSize } },
    },
  },
  { dependsOn: [namespace], protect: protectData },
);

const workspace = new k8s.core.v1.PersistentVolumeClaim(
  "waltr-workspace",
  {
    metadata: {
      name: "waltr-workspace",
      namespace: namespace.metadata.name,
      labels,
    },
    spec: {
      accessModes: ["ReadWriteOnce"],
      storageClassName: storageClass,
      resources: { requests: { storage: workspaceStorageSize } },
    },
  },
  { dependsOn: [namespace], protect: protectData },
);

const signingPrivateKey = new tls.PrivateKey("waltr-oidc-signing-key", {
  algorithm: "RSA",
  rsaBits: 4096,
});
const signingCertificate = new tls.SelfSignedCert(
  "waltr-oidc-signing-certificate",
  {
    privateKeyPem: signingPrivateKey.privateKeyPem,
    subject: { commonName: `${slug} OAuth signing` },
    validityPeriodHours: 87600,
    allowedUses: ["digital_signature", "key_encipherment"],
  },
);
const signingKey = new authentik.CertificateKeyPair(
  "waltr-oidc-signing-keypair",
  {
    name: `${displayName} OAuth signing key`,
    certificateData: signingCertificate.certPem,
    keyData: signingPrivateKey.privateKeyPem,
  },
);

const openid = authentik.getPropertyMappingProviderScopeOutput({
  managed: "goauthentik.io/providers/oauth2/scope-openid",
});
const profile = authentik.getPropertyMappingProviderScopeOutput({
  managed: "goauthentik.io/providers/oauth2/scope-profile",
});
const email = authentik.getPropertyMappingProviderScopeOutput({
  managed: "goauthentik.io/providers/oauth2/scope-email",
});
const offlineAccess = new authentik.PropertyMappingProviderScope(
  "waltr-offline-access",
  {
    name: `${displayName} offline access`,
    scopeName: "offline_access",
    expression: "return {}",
  },
);
const apiAudienceMapping = new authentik.PropertyMappingProviderScope(
  "waltr-api-audience",
  {
    name: `${displayName} API audience`,
    scopeName: apiScope,
    expression: `return {"aud": ${JSON.stringify(apiAudience)}}`,
  },
);
const identityMappings = [openid.id, profile.id, email.id];
const nativeMappings = [
  ...identityMappings,
  offlineAccess.propertyMappingProviderScopeId,
  apiAudienceMapping.propertyMappingProviderScopeId,
];

// The homelab stack owns the Authentik brand and its shared device code flow.
const issuerBaseUrl = verifyDeviceCodeIssuer(authentikBaseUrl);
const browserApp = new OAuthApplication("waltr-browser", {
  displayName: `${displayName} Browser`,
  slug: `${slug}-browser`,
  issuerBaseUrl,
  clientType: "confidential",
  redirectUris: [{ matching_mode: "strict", url: browserCallback }],
  signingKeyId: signingKey.id,
  propertyMappings: identityMappings,
  launchUrl: `https://${hostname}`,
});
const nativeApp = new OAuthApplication("waltr-native", {
  displayName: `${displayName} Native API`,
  slug: `${slug}-native`,
  issuerBaseUrl,
  clientType: "public",
  redirectUris: nativeRedirectUris,
  signingKeyId: signingKey.id,
  propertyMappings: nativeMappings,
});
const cnpgAppSecret = pulumi
  .all([namespace.metadata.name, databaseCluster.id])
  .apply(([resolvedNamespace]) =>
    k8s.core.v1.Secret.get(
      "waltr-postgres-generated-app",
      `${resolvedNamespace}/waltr-postgres-app`,
    ),
  );
const decodeSecret = (key: string) =>
  cnpgAppSecret.data.apply((values) =>
    Buffer.from(values[key], "base64").toString("utf8"),
  );
const decodeBucketSecret = (key: string) =>
  bucketSecret.data.apply((values) =>
    Buffer.from(values[key], "base64").toString("utf8"),
  );
const databaseUrlFor = (name: string) =>
  pulumi
    .all([decodeSecret("username"), decodeSecret("password")])
    .apply(
      ([username, password]) =>
        `postgresql://${encodeURIComponent(username)}:${encodeURIComponent(password)}@waltr-postgres-rw.${namespaceName}.svc:5432/${name}?sslmode=verify-full&sslrootcert=${encodeURIComponent(postgresCaFile)}`,
    );
const databaseUrl = databaseUrlFor("waltr");
const s3BucketName = bucketConfig.data.apply((values) => values.BUCKET_NAME);
const s3AccessKeyId = decodeBucketSecret("AWS_ACCESS_KEY_ID");
const s3SecretAccessKey = decodeBucketSecret("AWS_SECRET_ACCESS_KEY");

const wrappingKeys = wrappingKeyVersions.map((version) => ({
  version,
  key: new random.RandomBytes(`waltr-mcp-oauth-wrapping-key-${version}`, {
    length: 32,
  }).base64,
}));
const wrappingKeyring = pulumi
  .all(wrappingKeys.map(({ key }) => key))
  .apply((keys) =>
    JSON.stringify({
      schema_version: 1,
      active: activeWrappingKeyVersion,
      keys: wrappingKeyVersions.map((version, index) => ({
        id: version,
        key: Buffer.from(keys[index], "base64").toString("base64url"),
      })),
    }),
  );
const wrappingKeyChecksum = wrappingKeyring.apply((keyring) =>
  createHash("sha256").update(keyring).digest("hex"),
);
const wrappingKeySecret = new k8s.core.v1.Secret(
  "waltr-mcp-oauth-wrapping-keys",
  {
    metadata: {
      name: "waltr-mcp-oauth-wrapping-keys",
      namespace: namespace.metadata.name,
      labels,
      annotations: { "waltr.holdenitdown.net/keyring-format": "1" },
    },
    type: "Opaque",
    stringData: { "keyring.json": wrappingKeyring },
  },
);

const appSecret = new k8s.core.v1.Secret(
  "waltr-app",
  {
    metadata: { name: "waltr-app", namespace: namespace.metadata.name, labels },
    stringData: {
      WALTR_DATABASE_URL: databaseUrl,
      WALTR_MCP_DATABASE_URL: databaseUrl,
      WALTR_DATASTORE_DATABASE_URL: databaseUrlFor(datastoreDatabaseName),
      WALTR_SANDBOX_SOCKET: sandboxSocket,
      WALTR_WORKSPACE_ROOT: workspaceRoot,
      WALTR_AUTH_MODE: "oidc",
      WALTR_PUBLIC_URL: publicUrl,
      WALTR_APP_CONTAINER_ADDR: "0.0.0.0:14334",
      WALTR_APP_CONTAINER_ORIGIN: appsPublicUrl,
      WALTR_APP_CONTAINER_HOST_ORIGINS: publicUrl,
      WALTR_OIDC_ISSUER: browserApp.issuer,
      WALTR_OIDC_CLIENT_ID: browserApp.clientId,
      WALTR_OIDC_CLIENT_SECRET: browserApp.clientSecret!,
      WALTR_OIDC_REDIRECT_URI: browserCallback,
      WALTR_OIDC_SCOPES: "openid profile email",
      WALTR_API_OIDC_ISSUER: nativeApp.issuer,
      WALTR_API_OIDC_AUDIENCE: apiAudience,
      WALTR_API_OIDC_CLIENT_ID: nativeApp.clientId,
      WALTR_API_REQUIRED_SCOPES: apiScope,
      WALTR_MCP_REQUIRED_SCOPES: mcpScope,
      WALTR_MCP_OAUTH_ISSUER: mcpIssuer,
      WALTR_MCP_OAUTH_WRAPPING_KEYS_FILE: wrappingKeyFile,
      WALTR_MCP_OAUTH_ACCESS_TOKEN_TTL: mcpOAuthAccessTokenTtl,
      WALTR_MCP_OAUTH_REFRESH_TOKEN_TTL: mcpOAuthRefreshTokenTtl,
      WALTR_MCP_OAUTH_REFRESH_FAMILY_TTL: mcpOAuthRefreshFamilyTtl,
      WALTR_MCP_OAUTH_CODE_TTL: mcpOAuthCodeTtl,
      WALTR_MCP_OAUTH_ALLOW_DCR: String(mcpOAuthAllowDcr),
      WALTR_MCP_OAUTH_ALLOW_CIMD: String(mcpOAuthAllowCimd),
      WALTR_OTEL_EXPORT: "true",
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://telemetry.holdenitdown.net:4318",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
      OTEL_RESOURCE_ATTRIBUTES: `deployment.environment.name=${deploymentEnvironment}`,
      WALTR_PYROSCOPE_URL: "https://telemetry.holdenitdown.net:4040",
      WALTR_SESSION_STORE: "s3",
      WALTR_SESSION_S3_ENDPOINT: s3Endpoint,
      WALTR_SESSION_S3_REGION: "us-east-1",
      WALTR_SESSION_S3_BUCKET: s3BucketName,
      WALTR_SESSION_S3_PREFIX: s3Prefix,
      WALTR_SESSION_S3_ACCESS_KEY_ID: s3AccessKeyId,
      WALTR_SESSION_S3_SECRET_ACCESS_KEY: s3SecretAccessKey,
      WALTR_SESSION_S3_FORCE_PATH_STYLE: "true",
      WALTR_SESSION_S3_WRITE_MODE: "single-writer",
      WALTR_DATASTORE_OBJECT_STORE: "s3",
      WALTR_DATASTORE_S3_ENDPOINT: s3Endpoint,
      WALTR_DATASTORE_S3_REGION: "us-east-1",
      WALTR_DATASTORE_S3_BUCKET: s3BucketName,
      WALTR_DATASTORE_S3_PREFIX: datastoreS3Prefix,
      WALTR_DATASTORE_S3_ALLOW_STALE_OVERWRITE: String(datastoreS3AllowStaleOverwrite),
      WALTR_DATASTORE_S3_ACCESS_KEY_ID: s3AccessKeyId,
      WALTR_DATASTORE_S3_SECRET_ACCESS_KEY: s3SecretAccessKey,
      WALTR_DATASTORE_S3_FORCE_PATH_STYLE: "true",
      ...artifacts.controllerConfig,
      WALTR_ARTIFACTS_DATABASE_URL: databaseUrlFor(artifactsDatabaseName),
    },
  },
  { dependsOn: [database, datastoreDatabase, artifactsDatabase, data, browserApp, nativeApp] },
);

const deployment = new k8s.apps.v1.Deployment(
  "waltr",
  {
    metadata: {
      name: "waltr",
      namespace: namespace.metadata.name,
      labels: workloadLabels,
      annotations: {
        "secret.reloader.stakater.com/reload":
          ["waltr-app", "waltr-mcp-oauth-wrapping-keys", ...artifacts.controllerReload].join(","),
      },
    },
    spec: {
      replicas: 1,
      strategy: { type: "Recreate" },
      selector: { matchLabels: workloadLabels },
      template: {
        metadata: {
          labels: workloadLabels,
          annotations: {
            "waltr.holdenitdown.net/wrapping-key-checksum": wrappingKeyChecksum,
          },
        },
        spec: {
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 65532,
            runAsGroup: 65532,
            fsGroup: 65532,
            fsGroupChangePolicy: "OnRootMismatch",
            seccompProfile: { type: "RuntimeDefault" },
          },
          terminationGracePeriodSeconds: 30,
          initContainers: [
            {
              name: "waltr-private-init",
              image,
              imagePullPolicy: "IfNotPresent",
              command: ["/usr/bin/install"],
              args: ["-d", "-m", "0700", "/private-volume/routines"],
              workingDir: "/",
              securityContext: {
                runAsNonRoot: true,
                runAsUser: 65532,
                runAsGroup: 65532,
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ["ALL"] },
              },
              volumeMounts: [
                { name: "server-private", mountPath: "/private-volume" },
              ],
            },
          ],
          containers: [
            {
              name: "waltr",
              image,
              imagePullPolicy: "IfNotPresent",
              ports: [
                { name: "grpc-web", containerPort: 14333, protocol: "TCP" },
                { name: "apps-http", containerPort: 14334, protocol: "TCP" },
                { name: "artifacts-http", containerPort: artifactPort, protocol: "TCP" },
              ],
              envFrom: [{ secretRef: { name: appSecret.metadata.name } }],
              env: [{ name: "TMPDIR", value: "/run/waltr-private" }, ...artifacts.controllerEnvs],
              securityContext: {
                runAsNonRoot: true,
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ["ALL"] },
              },
              resources: {
                requests: { cpu: "250m", memory: "512Mi" },
                limits: { cpu: "2", memory: "2Gi" },
              },
              startupProbe: {
                httpGet: { path: "/health", port: "grpc-web" },
                periodSeconds: 2,
                failureThreshold: 60,
              },
              readinessProbe: {
                httpGet: { path: "/ready", port: "grpc-web" },
                periodSeconds: 5,
                failureThreshold: 3,
              },
              livenessProbe: {
                httpGet: { path: "/health", port: "grpc-web" },
                periodSeconds: 10,
                failureThreshold: 3,
              },
              volumeMounts: [
                { name: "data", mountPath: "/data" },
                { name: "tmp", mountPath: "/tmp" },
                {
                  name: "server-private",
                  mountPath: "/run/waltr-private",
                  subPath: "routines",
                },
                { name: "sandbox-socket", mountPath: "/run/waltr-sandbox" },
                {
                  name: "mcp-oauth-wrapping-keys",
                  mountPath: wrappingKeyMountPath,
                  readOnly: true,
                },
                {
                  name: "postgres-ca",
                  mountPath: postgresTrustMountPath,
                  readOnly: true,
                },
                ...artifacts.controllerMounts,
              ],
            },
            {
              name: "waltr-sandbox",
              image: workerImage,
              imagePullPolicy: "IfNotPresent",
              env: [
                { name: "WALTR_SANDBOX_SOCKET", value: sandboxSocket },
                { name: "WALTR_SANDBOX_WORKSPACE_ROOT", value: workspaceRoot },
              ],
              securityContext: {
                runAsNonRoot: true,
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ["ALL"] },
              },
              resources: {
                requests: { cpu: "100m", memory: "128Mi" },
                limits: { cpu: "500m", memory: "512Mi" },
              },
              volumeMounts: [
                { name: "sandbox-socket", mountPath: "/run/waltr-sandbox" },
                { name: "workspace", mountPath: workspaceRoot },
                { name: "worker-tmp", mountPath: "/tmp" },
              ],
            },
            artifacts.builder,
          ],
          volumes: [
            {
              name: "data",
              persistentVolumeClaim: { claimName: data.metadata.name },
            },
            { name: "tmp", emptyDir: { sizeLimit: "256Mi" } },
            { name: "server-private", emptyDir: { sizeLimit: "256Mi" } },
            { name: "sandbox-socket", emptyDir: {} },
            {
              name: "workspace",
              persistentVolumeClaim: { claimName: workspace.metadata.name },
            },
            { name: "worker-tmp", emptyDir: { sizeLimit: "256Mi" } },
            {
              name: "mcp-oauth-wrapping-keys",
              secret: {
                secretName: wrappingKeySecret.metadata.name,
                defaultMode: 0o440,
                items: [
                  { key: "keyring.json", path: "keyring.json", mode: 0o440 },
                ],
              },
            },
            {
              name: "postgres-ca",
              secret: {
                secretName: "waltr-postgres-ca",
                defaultMode: 0o444,
                items: [{ key: "ca.crt", path: "ca.crt", mode: 0o444 }],
              },
            },
            ...artifacts.volumes,
          ],
        },
      },
    },
  },
  { dependsOn: [appSecret, wrappingKeySecret, ...artifacts.dependencies] },
);

new k8s.networking.v1.NetworkPolicy("waltr-egress", {
  metadata: { name: "waltr-egress", namespace: namespace.metadata.name, labels },
  spec: {
    podSelector: { matchLabels: workloadLabels },
    policyTypes: ["Egress"],
    egress: [
      {
        to: [
          {
            namespaceSelector: {
              matchLabels: { "kubernetes.io/metadata.name": "kube-system" },
            },
          },
        ],
        ports: [
          { port: 53, protocol: "UDP" },
          { port: 53, protocol: "TCP" },
        ],
      },
      {
        ports: [
          { port: 443, protocol: "TCP" },
          { port: 4040, protocol: "TCP" },
          { port: 4318, protocol: "TCP" },
        ],
      },
      {
        to: [
          {
            podSelector: {
              matchLabels: { "cnpg.io/cluster": "waltr-postgres" },
            },
          },
        ],
        ports: [{ port: 5432, protocol: "TCP" }],
      },
    ],
  },
});

const service = new k8s.core.v1.Service("waltr", {
  metadata: { name: "waltr", namespace: namespace.metadata.name, labels },
  spec: {
    selector: workloadLabels,
    ports: [
      {
        name: "grpc-web",
        port: 14333,
        targetPort: "grpc-web",
        appProtocol: "kubernetes.io/h2c",
      },
    ],
  },
});

const route = new k8s.apiextensions.CustomResource("waltr-route", {
  apiVersion: "gateway.networking.k8s.io/v1",
  kind: "HTTPRoute",
  metadata: { name: "waltr", namespace: namespace.metadata.name, labels },
  spec: {
    parentRefs: [
      {
        group: "gateway.networking.k8s.io",
        kind: "Gateway",
        name: "default-gateway",
        namespace: "ingress",
      },
    ],
    hostnames: [hostname],
    rules: [
      {
        matches: [{ path: { type: "PathPrefix", value: "/" } }],
        backendRefs: [{ name: service.metadata.name, port: 14333 }],
        timeouts: { request: "0s" },
      },
    ],
  },
});

const appsService = new k8s.core.v1.Service("waltr-apps", {
  metadata: { name: "waltr-apps", namespace: namespace.metadata.name, labels },
  spec: {
    selector: workloadLabels,
    ports: [
      {
        name: "apps-http",
        port: 14334,
        targetPort: "apps-http",
        appProtocol: "http",
      },
    ],
  },
});

new k8s.apiextensions.CustomResource("waltr-apps-route", {
  apiVersion: "gateway.networking.k8s.io/v1",
  kind: "HTTPRoute",
  metadata: { name: "waltr-apps", namespace: namespace.metadata.name, labels },
  spec: {
    parentRefs: [
      {
        group: "gateway.networking.k8s.io",
        kind: "Gateway",
        name: "default-gateway",
        namespace: "ingress",
      },
    ],
    hostnames: [appsHostname],
    rules: [
      {
        matches: [{ path: { type: "PathPrefix", value: "/" } }],
        backendRefs: [{ name: appsService.metadata.name, port: 14334 }],
      },
    ],
  },
});

export const mcpOAuthIssuer = mcpIssuer;
export const mcpOAuthResource = mcpResource;
export const mcpOAuthMetadataUrl = `${publicUrl}/.well-known/oauth-authorization-server/oauth`;
export const mcpOAuthJwksUrl = `${mcpIssuer}/jwks.json`;
