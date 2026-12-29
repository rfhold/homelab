import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import * as pulumi from "@pulumi/pulumi";

interface ResourceRecord {
  type: string;
  name: string;
  inputs: Record<string, unknown>;
}

const resources: ResourceRecord[] = [];
const brandLookups: Record<string, unknown>[] = [];
const previousConfig = process.env.PULUMI_CONFIG;
let program: typeof import("./index");

before(async () => {
  process.env.PULUMI_CONFIG = JSON.stringify({
    "waltr:namespace": "waltr-test",
    "waltr:hostname": "waltr.example.test",
    "waltr:appsHostname": "waltr-apps.example.test",
    "waltr:artifactsHostname": "waltr-artifacts.example.test",
    "waltr:artifactsGatewaySection": "https-0",
    "waltr:artifactBuilderImage": `registry.example.test/waltr-builder@sha256:${"a".repeat(64)}`,
    "waltr:artifactBuilderAllowedRepository": "https://git.example.test/team/shell.git",
    "waltr:artifactBuilderNpmRegistry": "https://npm.example.test/",
    "waltr:artifactBuilderGitSecretName": "shell-repository-credential",
    "waltr:displayName": "Waltr Test",
    "waltr:slug": "waltr-test",
    "waltr:image": "registry.example.test/waltr:test",
    "waltr:workerImage": "registry.example.test/waltr-sandbox:test",
    "waltr:authentikBaseUrl": "https://auth.example.test",
    "waltr:androidNativeRedirectUri": "dev.waltr.app:/oauth2redirect",
    "waltr:protectData": "false",
    "waltr:storageClass": "test",
    "waltr:bucketStorageClass": "test-bucket",
    "waltr:dataStorageSize": "1Gi",
    "waltr:workspaceStorageSize": "2Gi",
    "waltr:databaseStorageSize": "1Gi",
    "waltr:s3Endpoint": "https://s3.example.test",
    "waltr:s3Prefix": "test/sessions",
    "waltr:datastoreS3Prefix": "test/data-stores",
    "waltr:datastoreS3AllowStaleOverwrite": "true",
    "waltr:apiAudience": "waltr-api",
    "waltr:apiScope": "waltr:use",
    "waltr:mcpScope": "mcp:use",
    "waltr:mcpOAuthAccessTokenTtl": "259200",
    "waltr:mcpOAuthRefreshTokenTtl": "86400",
    "waltr:mcpOAuthRefreshFamilyTtl": "2592000",
    "waltr:mcpOAuthCodeTtl": "300",
    "waltr:mcpOAuthAllowDcr": "true",
    "waltr:mcpOAuthAllowCimd": "true",
    "waltr:mcpOAuthWrappingKeyVersions": '["v1"]',
    "waltr:mcpOAuthActiveWrappingKeyVersion": "v1",
  });
  pulumi.runtime.setMocks(
    {
      newResource: (args) => {
        resources.push({
          type: args.type,
          name: args.name,
          inputs: args.inputs,
        });
        const outputs: Record<string, unknown> = { ...args.inputs };
        if (args.type === "random:index/randomBytes:RandomBytes") {
          outputs.base64 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
        }
        if (args.type === "tls:index/privateKey:PrivateKey") {
          outputs.privateKeyPem = "test-private-key";
        }
        if (args.type === "tls:index/selfSignedCert:SelfSignedCert") {
          outputs.certPem = "test-certificate";
        }
        if (
          args.type === "authentik:index/certificateKeyPair:CertificateKeyPair"
        ) {
          outputs.id = "signing-key";
        }
        if (args.name === "waltr-sessions-generated-config") {
          outputs.data = { BUCKET_NAME: "test-bucket" };
        }
        if (args.name === "waltr-artifacts-generated-config") {
          outputs.data = { BUCKET_NAME: "waltr-test-artifacts-generated" };
        }
        if (args.name === "waltr-sessions-generated-secret") {
          outputs.data = {
            AWS_ACCESS_KEY_ID: Buffer.from("access").toString("base64"),
            AWS_SECRET_ACCESS_KEY: Buffer.from("secret").toString("base64"),
          };
        }
        if (args.name === "waltr-postgres-generated-app") {
          outputs.data = {
            username: Buffer.from("app").toString("base64"),
            password: Buffer.from("password").toString("base64"),
          };
        }
        return { id: `${args.name}-id`, state: outputs };
      },
      call: (args) => {
        if (args.token === "authentik:index/getBrand:getBrand") {
          brandLookups.push(args.inputs);
          return {
            domain: args.inputs.domain,
            flowDeviceCode:
              args.inputs.domain === "auth.example.test"
                ? "35a0731a-55f8-46bd-b0b1-34cfc135dd26"
                : "",
          };
        }
        return {
          ...args.inputs,
          id: "lookup-id",
          propertyMappingProviderScopeId: "mapping-id",
          data: {
            BUCKET_NAME: "test-bucket",
            username: Buffer.from("app").toString("base64"),
            password: Buffer.from("password").toString("base64"),
            AWS_ACCESS_KEY_ID: Buffer.from("access").toString("base64"),
            AWS_SECRET_ACCESS_KEY: Buffer.from("secret").toString("base64"),
          },
        };
      },
    },
    "waltr",
    "test",
    false,
  );
  program = await import("./index");
  await pulumi.runtime.disconnect();
});

after(() => {
  if (previousConfig === undefined) delete process.env.PULUMI_CONFIG;
  else process.env.PULUMI_CONFIG = previousConfig;
});

describe("hosted MCP OAuth deployment", () => {
  test("owns a separate HTTP Apps listener in the same image without extra credentials", () => {
    const values = environment();
    assert.equal(values.WALTR_APP_CONTAINER_ADDR, "0.0.0.0:14334");
    assert.equal(
      values.WALTR_APP_CONTAINER_ORIGIN,
      "https://waltr-apps.example.test",
    );
    assert.equal(
      values.WALTR_APP_CONTAINER_HOST_ORIGINS,
      "https://waltr.example.test",
    );
    const pod = (resource("kubernetes:apps/v1:Deployment", "waltr").inputs.spec as any)
      .template.spec;
    assert.deepEqual(pod.containers.map((container: any) => container.name), [
      "waltr",
      "waltr-sandbox",
      "waltr-artifact-builder",
    ]);
    assert.deepEqual(pod.containers[0].ports, [
      { name: "grpc-web", containerPort: 14333, protocol: "TCP" },
      { name: "apps-http", containerPort: 14334, protocol: "TCP" },
      { name: "artifacts-http", containerPort: 14335, protocol: "TCP" },
    ]);
    const api = resource("kubernetes:core/v1:Service", "waltr").inputs.spec as any;
    const apps = resource("kubernetes:core/v1:Service", "waltr-apps").inputs.spec as any;
    assert.deepEqual(apps.selector, api.selector);
    assert.deepEqual(apps.ports, [
      {
        name: "apps-http",
        port: 14334,
        targetPort: "apps-http",
        appProtocol: "http",
      },
    ]);
    assert.equal(api.ports[0].port, 14333);
    assert.equal(api.ports[0].appProtocol, "kubernetes.io/h2c");
    const apiRoute = resourceByName("waltr-route").inputs.spec as any;
    const appsRoute = resourceByName("waltr-apps-route").inputs.spec as any;
    assert.deepEqual(appsRoute.parentRefs, apiRoute.parentRefs);
    assert.deepEqual(appsRoute.hostnames, ["waltr-apps.example.test"]);
    assert.deepEqual(apiRoute.hostnames, ["waltr.example.test"]);
    assert.deepEqual(appsRoute.rules, [
      {
        matches: [{ path: { type: "PathPrefix", value: "/" } }],
        backendRefs: [{ name: "waltr-apps", port: 14334 }],
      },
    ]);
  });
  test("creates separate Authentik browser and native access clients", () => {
    const browser = resource(
      "authentik:index/providerOauth2:ProviderOauth2",
      "waltr-browser-provider",
    );
    const native = resource(
      "authentik:index/providerOauth2:ProviderOauth2",
      "waltr-native-provider",
    );

    assert.equal(browser.inputs.clientType, "confidential");
    assert.notEqual(browser.inputs.clientSecret, undefined);
    assert.deepEqual(browser.inputs.allowedRedirectUris, [
      {
        matching_mode: "strict",
        url: "https://waltr.example.test/oidc/callback",
      },
    ]);
    assert.equal(native.inputs.clientType, "public");
    assert.equal(native.inputs.clientSecret, undefined);
    assert.deepEqual(native.inputs.allowedRedirectUris, [
      {
        matching_mode: "regex",
        url: "^http://127\\.0\\.0\\.1:[0-9]+/callback$",
      },
      {
        matching_mode: "strict",
        url: "dev.waltr.app:/oauth2redirect",
      },
    ]);

    const appSecret = environment();
    assert.equal(
      appSecret.WALTR_OIDC_ISSUER,
      "https://auth.example.test/application/o/waltr-test-browser/",
    );
    assert.equal(
      appSecret.WALTR_API_OIDC_ISSUER,
      "https://auth.example.test/application/o/waltr-test-native/",
    );
    assert.equal(appSecret.WALTR_API_OIDC_AUDIENCE, "waltr-api");
    assert.equal(appSecret.WALTR_API_OIDC_CLIENT_ID, "waltr-test-native");
    assert.equal(appSecret.WALTR_API_REQUIRED_SCOPES, "waltr:use");
  });

  test("checks the shared Authentik brand without creating a brand or flow", () => {
    assert.deepEqual(brandLookups, [{ domain: "auth.example.test" }]);
    assert.deepEqual(
      resources.filter(({ type }) =>
        /^authentik:index\/(?:brand|flow|flowStageBinding):/.test(type),
      ),
      [],
    );
  });

  test("rejects an Authentik brand without a device code flow", async () => {
    const { verifyDeviceCodeIssuer } = await import("./authentik");
    await assert.rejects(
      verifyDeviceCodeIssuer("https://no-device-flow.example.test"),
      /The Authentik brand for no-device-flow\.example\.test must specify a device code flow/,
    );
  });

  test("removes the Authentik MCP provider and direct verifier environment", () => {
    assert.equal(
      resources.some((resource) => resource.name.includes("waltr-mcp-provider")),
      false,
    );
    assert.equal(
      resources.some((resource) => resource.name.includes("waltr-mcp-scope")),
      false,
    );
    const values = environment();
    assert.equal(values.WALTR_MCP_OIDC_ISSUER, undefined);
    assert.equal(values.WALTR_MCP_OIDC_AUDIENCE, undefined);
    assert.equal(values.WALTR_MCP_SELF_OAUTH_CLIENT_ID, undefined);
    assert.equal(values.WALTR_MCP_SELF_OAUTH_REDIRECT_URI, undefined);
    assert.equal(
      values.WALTR_MCP_OAUTH_ISSUER,
      "https://waltr.example.test/oauth",
    );
    assert.equal(values.WALTR_MCP_REQUIRED_SCOPES, "mcp:use");
    assert.equal(values.WALTR_MCP_OAUTH_ACCESS_TOKEN_TTL, "259200");
    assert.equal(values.WALTR_MCP_OAUTH_ALLOW_CIMD, "true");
  });

  test("projects versioned wrapping keys only through a read-only Secret", () => {
    const keyring = resource(
      "kubernetes:core/v1:Secret",
      "waltr-mcp-oauth-wrapping-keys",
    );
    assert.notEqual(keyring.inputs.stringData, undefined);
    assert.ok(
      Object.keys(keyring.inputs.stringData as object).some((key) =>
        key.startsWith("4dabf181"),
      ),
      "keyring stringData must remain a Pulumi secret",
    );
    const keyringData = unwrapSecrets(keyring.inputs.stringData) as Record<
      string,
      string
    >;
    const parsed = JSON.parse(keyringData["keyring.json"]);
    assert.equal(parsed.schema_version, 1);
    assert.equal(parsed.active, "v1");
    assert.deepEqual(
      parsed.keys.map(({ id }: { id: string }) => id),
      ["v1"],
    );

    const deployment = resource("kubernetes:apps/v1:Deployment", "waltr");
    const spec = deployment.inputs.spec as any;
    assert.equal(spec.template.spec.securityContext.runAsNonRoot, true);
    assert.equal(spec.template.spec.securityContext.runAsUser, 65532);
    assert.equal(spec.template.spec.securityContext.runAsGroup, 65532);
    assert.equal(spec.template.spec.securityContext.fsGroup, 65532);
    assert.equal(spec.template.spec.automountServiceAccountToken, false);
    assert.equal(
      spec.template.spec.containers[0].securityContext.runAsNonRoot,
      true,
    );
    assert.equal(
      spec.template.spec.containers[0].securityContext.readOnlyRootFilesystem,
      true,
    );
    assert.deepEqual(
      spec.template.spec.containers[0].securityContext.capabilities.drop,
      ["ALL"],
    );
    assert.ok(
      spec.template.spec.volumes.some(
        (volume: any) =>
          volume.name === "mcp-oauth-wrapping-keys" &&
          volume.secret.defaultMode === 0o440,
      ),
    );
    assert.deepEqual(
      spec.template.spec.containers[0].volumeMounts.find(
        (mount: any) => mount.name === "mcp-oauth-wrapping-keys",
      ),
      {
        name: "mcp-oauth-wrapping-keys",
        mountPath: "/var/run/secrets/waltr/mcp-oauth",
        readOnly: true,
      },
    );
    assert.notEqual(
      spec.template.metadata.annotations[
        "waltr.holdenitdown.net/wrapping-key-checksum"
      ],
      undefined,
    );
    assert.equal(
      spec.template.spec.containers[0].readinessProbe.httpGet.path,
      "/ready",
    );
    assert.equal(
      spec.template.spec.containers[0].livenessProbe.httpGet.path,
      "/health",
    );
  });

  test("uses secret-projected credentials and verified PostgreSQL TLS for both schemas", () => {
    const appSecret = resource("kubernetes:core/v1:Secret", "waltr-app");
    assert.ok(
      Object.keys(appSecret.inputs.stringData as object).some((key) =>
        key.startsWith("4dabf181"),
      ),
      "application stringData must remain a Pulumi secret",
    );
    const values = environment();
    assert.equal(values.WALTR_DATABASE_URL, values.WALTR_MCP_DATABASE_URL);
    assert.match(values.WALTR_DATABASE_URL as string, /sslmode=verify-full/);
    assert.match(
      values.WALTR_DATABASE_URL as string,
      /sslrootcert=%2Fvar%2Frun%2Fsecrets%2Fwaltr%2Fpostgres%2Fca\.crt/,
    );
    assert.doesNotMatch(values.WALTR_DATABASE_URL as string, /sslmode=disable/);

    const deployment = resource("kubernetes:apps/v1:Deployment", "waltr");
    const podSpec = (deployment.inputs.spec as any).template.spec;
    assert.deepEqual(podSpec.containers[0].envFrom, [
      { secretRef: { name: "waltr-app" } },
    ]);
    assert.ok(
      podSpec.volumes.some(
        (volume: any) =>
          volume.name === "postgres-ca" &&
          volume.secret.secretName === "waltr-postgres-ca",
      ),
    );
    assert.ok(
      podSpec.containers[0].volumeMounts.some(
        (mount: any) => mount.name === "postgres-ca" && mount.readOnly === true,
      ),
    );
  });

  test("uses a separate datastore database and prefix on the existing services", () => {
    const values = environment();
    const applicationUrl = new URL(values.WALTR_DATABASE_URL as string);
    const datastoreUrl = new URL(values.WALTR_DATASTORE_DATABASE_URL as string);
    assert.equal(applicationUrl.pathname, "/waltr");
    assert.equal(datastoreUrl.pathname, "/waltr_datastore");
    datastoreUrl.pathname = applicationUrl.pathname;
    assert.equal(datastoreUrl.href, applicationUrl.href);

    const database = resourceByName("waltr-datastore-database").inputs;
    assert.equal(database.kind, "Database");
    assert.deepEqual(database.spec, {
      name: "waltr_datastore",
      owner: "app",
      cluster: { name: "waltr-postgres" },
      databaseReclaimPolicy: "retain",
    });
    assert.equal(
      (database.metadata as any).annotations["pulumi.com/waitFor"],
      "jsonpath={.status.applied}=true",
    );

    assert.equal(values.WALTR_DATASTORE_OBJECT_STORE, "s3");
    assert.equal(values.WALTR_SESSION_S3_PREFIX, "test/sessions");
    assert.equal(values.WALTR_DATASTORE_S3_PREFIX, "test/data-stores");
    assert.equal(values.WALTR_DATASTORE_S3_ALLOW_STALE_OVERWRITE, "true");
    for (const key of [
      "ENDPOINT",
      "REGION",
      "BUCKET",
      "ACCESS_KEY_ID",
      "SECRET_ACCESS_KEY",
      "FORCE_PATH_STYLE",
    ]) {
      assert.ok(values[`WALTR_DATASTORE_S3_${key}`]);
      assert.equal(
        values[`WALTR_DATASTORE_S3_${key}`],
        values[`WALTR_SESSION_S3_${key}`],
      );
    }
  });

  test("exports telemetry with the Pulumi stack as the deployment environment", () => {
    const values = environment();
    assert.equal(values.WALTR_OTEL_EXPORT, "true");
    assert.equal(
      values.OTEL_EXPORTER_OTLP_ENDPOINT,
      "https://telemetry.holdenitdown.net:4318",
    );
    assert.equal(values.OTEL_EXPORTER_OTLP_PROTOCOL, "http/protobuf");
    assert.equal(
      values.OTEL_RESOURCE_ATTRIBUTES,
      "deployment.environment.name=test",
    );
    assert.equal(
      values.WALTR_PYROSCOPE_URL,
      "https://telemetry.holdenitdown.net:4040",
    );
  });

  test("does not project wrapping material into non-Secret resources", () => {
    for (const candidate of resources.filter(
      (resource) =>
        resource.type !== "kubernetes:core/v1:Secret" &&
        resource.type !== "random:index/randomBytes:RandomBytes",
    )) {
      assert.doesNotMatch(
        JSON.stringify(candidate.inputs),
        /AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=/,
      );
      assert.doesNotMatch(
        JSON.stringify(candidate.inputs),
        /\"active\":\"v1\"/,
      );
    }
  });

  test("adds persistent storage, backup retention, and Secret-backed object credentials", () => {
    assert.equal(
      resourceByName("waltr-sessions-bucket").inputs.kind,
      "ObjectBucketClaim",
    );
    const cluster = resourceByName("waltr-postgres").inputs.spec as any;
    assert.equal(cluster.backup.retentionPolicy, "30d");
    assert.deepEqual(cluster.backup.barmanObjectStore.s3Credentials, {
      accessKeyId: { name: "waltr-sessions", key: "AWS_ACCESS_KEY_ID" },
      secretAccessKey: { name: "waltr-sessions", key: "AWS_SECRET_ACCESS_KEY" },
    });
    const backup = resourceByName("waltr-postgres-backup").inputs;
    assert.equal(backup.kind, "ScheduledBackup");
    assert.deepEqual(backup.spec, {
      schedule: "0 0 2 * * *",
      backupOwnerReference: "self",
      cluster: { name: "waltr-postgres" },
      immediate: true,
      method: "barmanObjectStore",
    });
    assert.notEqual(
      resource("kubernetes:core/v1:PersistentVolumeClaim", "waltr-data"),
      undefined,
    );
  });

  test("runs a credential-free sandbox worker beside the server with isolated workspace storage", () => {
    const claim = resource(
      "kubernetes:core/v1:PersistentVolumeClaim",
      "waltr-workspace",
    );
    assert.deepEqual(claim.inputs.spec, {
      accessModes: ["ReadWriteOnce"],
      storageClassName: "test",
      resources: { requests: { storage: "2Gi" } },
    });

    const deployment = resource("kubernetes:apps/v1:Deployment", "waltr");
    const spec = deployment.inputs.spec as any;
    assert.equal(spec.replicas, 1);
    assert.deepEqual(spec.strategy, { type: "Recreate" });
    const pod = spec.template.spec;
    assert.equal(pod.securityContext.runAsUser, 65532);
    assert.equal(pod.securityContext.runAsGroup, 65532);
    assert.deepEqual(
      pod.containers.map((container: any) => container.name),
      ["waltr", "waltr-sandbox", "waltr-artifact-builder"],
    );
    const [server, worker] = pod.containers;
    assert.equal(server.image, "registry.example.test/waltr:test");
    assert.equal(worker.image, "registry.example.test/waltr-sandbox:test");
    assert.deepEqual(server.envFrom, [{ secretRef: { name: "waltr-app" } }]);
    assert.deepEqual(server.env.slice(0, 1), [
      { name: "TMPDIR", value: "/run/waltr-private" },
    ]);
    assert.equal(
      environment().WALTR_SANDBOX_SOCKET,
      "/run/waltr-sandbox/gateway.sock",
    );
    assert.equal(environment().WALTR_WORKSPACE_ROOT, "/workspace");
    assert.deepEqual(worker.env, [
      { name: "WALTR_SANDBOX_SOCKET", value: "/run/waltr-sandbox/gateway.sock" },
      { name: "WALTR_SANDBOX_WORKSPACE_ROOT", value: "/workspace" },
    ]);
    assert.equal(worker.envFrom, undefined);
    assert.equal(worker.securityContext.runAsNonRoot, true);
    assert.equal(worker.securityContext.allowPrivilegeEscalation, false);
    assert.equal(worker.securityContext.readOnlyRootFilesystem, true);
    assert.deepEqual(worker.securityContext.capabilities.drop, ["ALL"]);
    assert.deepEqual(worker.resources, {
      requests: { cpu: "100m", memory: "128Mi" },
      limits: { cpu: "500m", memory: "512Mi" },
    });
    assert.equal(pod.automountServiceAccountToken, false);

    assert.deepEqual(
      pod.volumes.find((volume: any) => volume.name === "sandbox-socket"),
      { name: "sandbox-socket", emptyDir: {} },
    );
    assert.deepEqual(
      pod.volumes.find((volume: any) => volume.name === "workspace"),
      {
        name: "workspace",
        persistentVolumeClaim: { claimName: "waltr-workspace" },
      },
    );
    assert.deepEqual(
      pod.volumes.find((volume: any) => volume.name === "worker-tmp"),
      { name: "worker-tmp", emptyDir: { sizeLimit: "256Mi" } },
    );
    assert.deepEqual(
      server.volumeMounts.find((mount: any) => mount.name === "sandbox-socket"),
      { name: "sandbox-socket", mountPath: "/run/waltr-sandbox" },
    );
    assert.deepEqual(worker.volumeMounts, [
      { name: "sandbox-socket", mountPath: "/run/waltr-sandbox" },
      { name: "workspace", mountPath: "/workspace" },
      { name: "worker-tmp", mountPath: "/tmp" },
    ]);
    assert.equal(
      server.volumeMounts.some((mount: any) => mount.name === "workspace"),
      false,
    );
    assert.equal(
      worker.volumeMounts.some((mount: any) =>
        ["data", "mcp-oauth-wrapping-keys", "postgres-ca", "tmp", "server-private"].includes(
          mount.name,
        ),
      ),
      false,
    );
    assert.doesNotMatch(
      JSON.stringify(worker),
      /waltr-app|password|secret|access.key/i,
    );
  });

  test("prepares a private Routine temp parent as nonroot before the server starts", () => {
    const pod = (resource("kubernetes:apps/v1:Deployment", "waltr").inputs.spec as any)
      .template.spec;
    assert.deepEqual(pod.securityContext, {
      runAsNonRoot: true,
      runAsUser: 65532,
      runAsGroup: 65532,
      fsGroup: 65532,
      fsGroupChangePolicy: "OnRootMismatch",
      seccompProfile: { type: "RuntimeDefault" },
    });
    assert.equal(pod.initContainers.length, 1);
    const [init] = pod.initContainers;
    const [server, worker] = pod.containers;
    assert.equal(init.name, "waltr-private-init");
    assert.equal(init.image, server.image);
    assert.equal(init.imagePullPolicy, server.imagePullPolicy);
    assert.deepEqual(init.command, ["/usr/bin/install"]);
    assert.deepEqual(init.args, ["-d", "-m", "0700", "/private-volume/routines"]);
    assert.equal(init.workingDir, "/");
    assert.deepEqual(init.securityContext, {
      runAsNonRoot: true,
      runAsUser: 65532,
      runAsGroup: 65532,
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    });
    assert.equal(init.env, undefined);
    assert.equal(init.envFrom, undefined);
    assert.deepEqual(init.volumeMounts, [
      { name: "server-private", mountPath: "/private-volume" },
    ]);
    assert.deepEqual(
      pod.volumes.find((volume: any) => volume.name === "server-private"),
      { name: "server-private", emptyDir: { sizeLimit: "256Mi" } },
    );
    assert.deepEqual(server.env.slice(0, 1), [
      { name: "TMPDIR", value: "/run/waltr-private" },
    ]);
    assert.equal(server.command, undefined);
    assert.equal(server.args, undefined);
    assert.deepEqual(server.securityContext, {
      runAsNonRoot: true,
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    });
    assert.deepEqual(
      server.volumeMounts.filter((mount: any) => mount.name === "server-private"),
      [{ name: "server-private", mountPath: "/run/waltr-private", subPath: "routines" }],
    );
    assert.equal(
      worker.volumeMounts.some((mount: any) => mount.name === "server-private"),
      false,
    );
    assert.deepEqual(server.envFrom, [{ secretRef: { name: "waltr-app" } }]);
    assert.deepEqual(
      server.volumeMounts.filter((mount: any) =>
        mount.name !== "server-private" && !mount.name.startsWith("artifact-"),
      ),
      [
        { name: "data", mountPath: "/data" },
        { name: "tmp", mountPath: "/tmp" },
        { name: "sandbox-socket", mountPath: "/run/waltr-sandbox" },
        {
          name: "mcp-oauth-wrapping-keys",
          mountPath: "/var/run/secrets/waltr/mcp-oauth",
          readOnly: true,
        },
        { name: "postgres-ca", mountPath: "/var/run/secrets/waltr/postgres", readOnly: true },
      ],
    );
    assert.deepEqual(
      pod.volumes.find((volume: any) => volume.name === "tmp"),
      { name: "tmp", emptyDir: { sizeLimit: "256Mi" } },
    );
    assert.deepEqual(
      pod.volumes.find((volume: any) => volume.name === "data"),
      { name: "data", persistentVolumeClaim: { claimName: "waltr-data" } },
    );
  });

  test("runs Ceph session storage in single-writer mode", () => {
    const deployment = resource("kubernetes:apps/v1:Deployment", "waltr");
    const spec = deployment.inputs.spec as any;

    assert.equal(environment().WALTR_SESSION_S3_WRITE_MODE, "single-writer");
    assert.equal(spec.replicas, 1);
    assert.deepEqual(spec.strategy, { type: "Recreate" });
  });

  test("creates a service, streaming HTTPRoute, resources, readiness, and controlled egress", () => {
    const deployment = resource("kubernetes:apps/v1:Deployment", "waltr");
    const container = (deployment.inputs.spec as any).template.spec
      .containers[0];
    assert.deepEqual(container.resources, {
      requests: { cpu: "250m", memory: "512Mi" },
      limits: { cpu: "2", memory: "2Gi" },
    });
    assert.equal(container.readinessProbe.httpGet.path, "/ready");
    assert.equal(
      resource("kubernetes:core/v1:Service", "waltr").inputs.spec != null,
      true,
    );
    const route = resourceByName("waltr-route").inputs;
    assert.equal(route.kind, "HTTPRoute");
    assert.equal((route.spec as any).rules[0].timeouts.request, "0s");

    const policy = resource(
      "kubernetes:networking.k8s.io/v1:NetworkPolicy",
      "waltr-egress",
    );
    const egress = (policy.inputs.spec as any).egress;
    assert.deepEqual((policy.inputs.spec as any).policyTypes, ["Egress"]);
    assert.deepEqual(egress[0].to, [
      {
        namespaceSelector: {
          matchLabels: { "kubernetes.io/metadata.name": "kube-system" },
        },
      },
    ]);
    assert.deepEqual(
      egress.find((rule: any) => rule.to === undefined).ports,
      [
        { port: 443, protocol: "TCP" },
        { port: 4040, protocol: "TCP" },
        { port: 4318, protocol: "TCP" },
      ],
    );
    assert.ok(
      egress.some((rule: any) =>
        rule.ports?.some((port: any) => port.port === 5432),
      ),
    );
  });

  test("keeps application Secret values out of non-Secret resources and outputs", () => {
    for (const candidate of resources.filter(
      (resource) => resource.type !== "kubernetes:core/v1:Secret",
    )) {
      const inputs = structuredClone(candidate.inputs);
      if (candidate.type === "kubernetes:apps/v1:Deployment" && candidate.name === "waltr") {
        const [server, worker, builder] = (inputs.spec as any).template.spec.containers;
        assert.deepEqual(worker.env.map((env: any) => env.name), [
          "WALTR_SANDBOX_SOCKET",
          "WALTR_SANDBOX_WORKSPACE_ROOT",
        ]);
        delete worker.env;
        server.env = server.env.filter((item: any) => item.valueFrom === undefined);
        assert.ok(builder.env.every(({ name }: any) => name === "TMPDIR" || name.startsWith("WALTR_ARTIFACT_BUILDER_")));
        delete builder.env;
      }
      assert.doesNotMatch(
        JSON.stringify(inputs),
        /"WALTR_[A-Z0-9_]+"/,
      );
    }
    const source = readFileSync(join(__dirname, "index.ts"), "utf8");
    assert.doesNotMatch(source, /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/);
    assert.deepEqual(Object.keys(program).sort(), [
      "mcpOAuthIssuer",
      "mcpOAuthJwksUrl",
      "mcpOAuthMetadataUrl",
      "mcpOAuthResource",
    ]);
  });

  test("keeps stack configuration secret-free and requires pipeline-supplied images", () => {
    const preview = readFileSync(
      join(__dirname, "Pulumi.preview.yaml"),
      "utf8",
    );
    const production = readFileSync(
      join(__dirname, "Pulumi.prod.yaml"),
      "utf8",
    );
    for (const stack of [preview, production]) {
      assert.doesNotMatch(stack, /^\s*waltr:image:/m);
      assert.doesNotMatch(stack, /^\s*waltr:workerImage:/m);
      assert.doesNotMatch(stack, /^\s*waltr:artifactBuilderImage:/m);
      assert.doesNotMatch(stack, /^\s*waltr:artifactHost(?:Principal|S3SecretName):/m);
      assert.match(stack, /^\s*waltr:artifactBuilderNpmRegistry: https:\/\/mirrors\.holdenitdown\.net\/npm\/$/m);
      assert.match(stack, /^\s*waltr:workspaceStorageSize: 10Gi$/m);
      assert.doesNotMatch(
        stack,
        /(?:password|secret|privateKey|accessKeyId)\s*:/i,
      );
    }
    assert.match(preview, /^\s*waltr:protectData: false$/m);
    assert.match(preview, /^\s*waltr:datastoreS3Prefix: preview\/data-stores$/m);
    assert.match(preview, /^\s*waltr:datastoreS3AllowStaleOverwrite: "true"$/m);
    assert.match(
      preview,
      /^\s*waltr:appsHostname: preview-waltr-apps\.holdenitdown\.net$/m,
    );
    assert.match(
      production,
      /^\s*waltr:appsHostname: waltr-apps\.holdenitdown\.net$/m,
    );
    assert.match(preview, /^\s*waltr:artifactsHostname: preview-waltr-artifacts\.holdenitdown\.net$/m);
    assert.match(production, /^\s*waltr:artifactsHostname: waltr-artifacts\.holdenitdown\.net$/m);
    assert.match(production, /^\s*waltr:protectData: true$/m);
    assert.match(production, /^\s*waltr:datastoreS3Prefix: production\/data-stores$/m);
    assert.match(production, /^\s*waltr:datastoreS3AllowStaleOverwrite: "true"$/m);
    assert.match(
      preview,
      /^\s*waltr:androidNativeRedirectUri: dev\.waltr\.app:\/oauth2redirect$/m,
    );
    assert.match(
      production,
      /^\s*waltr:androidNativeRedirectUri: dev\.waltr\.app:\/oauth2redirect$/m,
    );
    assert.match(
      preview,
      /^\s*waltr:mcpOAuthAccessTokenTtl: "259200"$/m,
    );
    assert.match(
      production,
      /^\s*waltr:mcpOAuthAccessTokenTtl: "259200"$/m,
    );
  });
});

describe("hosted artifact shell deployment", () => {
  const host = "waltr-artifact-host";
  const builder = "waltr-artifact-builder";
  const pod = () => (resource("kubernetes:apps/v1:Deployment", "waltr").inputs.spec as any).template.spec;
  const vars = (name: string) => Object.fromEntries(
    pod().containers.find((container: any) => container.name === name).env.map(({ name, value, valueFrom }: any) =>
      [name, value ?? valueFrom.secretKeyRef],
    ),
  );

  test("keeps a retained SQL database and a private output bucket apart from sessions", () => {
    const db = resourceByName("waltr-artifacts-database").inputs;
    assert.equal(db.kind, "Database");
    assert.deepEqual(db.spec, {
      name: "waltr_artifacts",
      owner: "app",
      cluster: { name: "waltr-postgres" },
      databaseReclaimPolicy: "retain",
    });
    const apiEnv = environment();
    assert.equal(new URL(apiEnv.WALTR_ARTIFACTS_DATABASE_URL as string).pathname, "/waltr_artifacts");
    assert.match(apiEnv.WALTR_ARTIFACTS_DATABASE_URL as string, /sslmode=verify-full/);
    const bucket = resourceByName("waltr-artifacts-bucket").inputs;
    assert.equal(bucket.kind, "ObjectBucketClaim");
    assert.deepEqual(bucket.spec, { generateBucketName: "waltr-test-artifacts", storageClassName: "test-bucket" });
    assert.equal(apiEnv.WALTR_ARTIFACTS_S3_BUCKET, "waltr-test-artifacts-generated");
    assert.notEqual(apiEnv.WALTR_ARTIFACTS_S3_BUCKET, apiEnv.WALTR_SESSION_S3_BUCKET);
  });

  test("gives only the server the shared bucket identity and asset grant keys", () => {
    const [server, sandbox, sidecar] = pod().containers;
    assert.equal(pod().serviceAccountName, undefined);
    assert.equal(pod().enableServiceLinks, false);
    assert.equal(pod().automountServiceAccountToken, false);
    assert.equal(sidecar.name, builder);
    assert.equal(sidecar.securityContext.readOnlyRootFilesystem, true);
    assert.equal(sidecar.envFrom, undefined);
    assert.deepEqual(vars("waltr").WALTR_ARTIFACTS_S3_ACCESS_KEY_ID, {
      name: "waltr-artifacts-output", key: "AWS_ACCESS_KEY_ID",
    });
    assert.deepEqual(vars("waltr").WALTR_ARTIFACTS_S3_SECRET_ACCESS_KEY, {
      name: "waltr-artifacts-output", key: "AWS_SECRET_ACCESS_KEY",
    });
    assert.doesNotMatch(JSON.stringify(vars("waltr")), /WALTR_ARTIFACTS_HOST_S3_/);
    assert.deepEqual(server.volumeMounts.filter(({ name }: any) => name.startsWith("artifact-")), [
      { name: "artifact-builder-socket", mountPath: "/run/waltr-artifact-builder", readOnly: true },
      { name: "artifact-grant-signing", mountPath: "/var/run/secrets/waltr/artifact-signing", readOnly: true },
      { name: "artifact-grant-verification", mountPath: "/var/run/secrets/waltr/artifact-verification", readOnly: true },
    ]);
    assert.equal(environment().WALTR_ARTIFACTS_GRANT_VERIFY_KEY_FILE, "/var/run/secrets/waltr/artifact-verification/verify-key");
    assert.doesNotMatch(JSON.stringify(sandbox), /artifact/);
    const names = sidecar.volumeMounts.map(({ name }: any) => name);
    assert.deepEqual(pod().volumes.flatMap((volume: any) =>
      names.includes(volume.name) && volume.secret ? [volume.secret.secretName] : [],
    ), ["shell-repository-credential"]);
    assert.doesNotMatch(JSON.stringify(vars(builder)), /WALTR_ARTIFACTS_/);
    const deployment = resource("kubernetes:apps/v1:Deployment", "waltr").inputs.metadata as any;
    assert.equal(deployment.annotations["secret.reloader.stakater.com/reload"],
      "waltr-app,waltr-mcp-oauth-wrapping-keys,waltr-artifacts-output,waltr-artifact-grant-signing,waltr-artifact-grant-verification,shell-repository-credential");
  });

  test("routes asset requests to the Pod's separate asset port and shares only the builder Unix socket", () => {
    const service = (name: string) => resource("kubernetes:core/v1:Service", name).inputs.spec as any;
    assert.deepEqual(service(host).selector, service("waltr").selector);
    assert.deepEqual(service(host).ports, [{
      name: "artifacts-http", port: 14335, targetPort: "artifacts-http", appProtocol: "http",
    }]);
    assert.ok(pod().containers[0].ports.some((p: any) => p.containerPort === 14335 && p.name === "artifacts-http"));
    const socket = "/run/waltr-artifact-builder/builder.sock";
    assert.equal(environment().WALTR_ARTIFACT_BUILDER_SOCKET, socket);
    assert.equal(vars(builder).WALTR_ARTIFACT_BUILDER_SOCKET, socket);
    assert.deepEqual(pod().volumes.find(({ name }: any) => name === "artifact-builder-socket"),
      { name: "artifact-builder-socket", emptyDir: {} });
    const socketUsers = [...pod().containers, ...pod().initContainers].filter((container: any) =>
      container.volumeMounts.some(({ name }: any) => name === "artifact-builder-socket"));
    assert.deepEqual(socketUsers.map(({ name }: any) => name), ["waltr", builder]);
    assert.doesNotMatch(JSON.stringify([environment(), vars(builder), pod().volumes]),
      /WALTR_ARTIFACT_BUILDER_(?:TLS_|CLIENT_|CA_FILE|LISTEN|URL)|artifact-builder-(?:server|client)-tls/);
    assert.equal(environment().WALTR_ARTIFACTS_LISTEN, "0.0.0.0:14335");
    assert.equal(environment().WALTR_ARTIFACTS_PUBLIC_URL, "https://waltr-artifacts.example.test");
    assert.equal(environment().WALTR_ARTIFACTS_PARENT_ORIGIN, "https://waltr.example.test");
    const route = resourceByName("waltr-artifact-host-route").inputs.spec as any;
    assert.equal(route.parentRefs[0].sectionName, "https-0");
    assert.equal(route.parentRefs[0].port, 443);
    assert.deepEqual(route.hostnames, ["waltr-artifacts.example.test"]);
    assert.deepEqual(route.rules, [{
      matches: [{ path: { type: "PathPrefix", value: "/v1/shells" } }],
      backendRefs: [{ name: host, port: 14335 }],
    }]);
    assert.ok(resources.filter(({ inputs }) => inputs.kind === "HTTPRoute")
      .every(({ inputs }) => !JSON.stringify(inputs.spec).includes(builder)));
    assert.ok(!resources.some(({ name, type }) =>
      (name === builder && type.endsWith(":Service")) ||
      ([builder, host].includes(name) && type.endsWith(":Deployment"))));
  });

  test("pins the builder sidecar with its own scratch and no Kubernetes API access", () => {
    const container = pod().containers.find(({ name }: any) => name === builder);
    assert.equal(container.image, `registry.example.test/waltr-builder@sha256:${"a".repeat(64)}`);
    const builderEnv = vars(builder);
    assert.equal(builderEnv.WALTR_ARTIFACT_BUILDER_ALLOWED_REPOSITORY, "https://git.example.test/team/shell.git");
    assert.equal(builderEnv.WALTR_ARTIFACT_BUILDER_NPM_REGISTRY, "https://npm.example.test/");
    assert.equal(builderEnv.WALTR_ARTIFACT_BUILDER_GIT_AUTH_FILE, "/var/run/secrets/waltr/artifact-git/auth.json");
    assert.deepEqual(pod().volumes.find(({ name }: any) => name === "artifact-builder-git").secret.items,
      [{ key: "auth.json", path: "auth.json" }]);
    assert.equal(environment().WALTR_ARTIFACT_BUILDER_PROFILE_REVISION, container.image.split("@")[1]);
    assert.equal(builderEnv.WALTR_ARTIFACT_BUILDER_PROFILE_REVISION, container.image.split("@")[1]);
    assert.equal(environment().WALTR_ARTIFACTS_ADMIN_ACTORS, "");
    assert.ok(!resources.some(({ name, type }) => type.endsWith(":RoleBinding") || name.includes("artifact-builds")));
    assert.doesNotMatch(JSON.stringify(pod().volumes), /serviceAccountToken|kubeconfig/);
    assert.deepEqual(container.volumeMounts.find(({ mountPath }: any) => mountPath === "/tmp"),
      { name: "artifact-builder-tmp", mountPath: "/tmp" });
    assert.deepEqual(pod().volumes.find(({ name }: any) => name === "artifact-builder-tmp").emptyDir,
      { sizeLimit: "4Gi" });
  });

  test("rejects hostname collisions, unpinned images and noncanonical staging settings", async () => {
    const { artifactConfig } = await import("./artifacts");
    const current = process.env.PULUMI_CONFIG!;
    const settings = JSON.parse(current);
    try {
      for (const [key, value, error] of [
        ["artifactsHostname", "waltr.example.test", /separate from the API and MCP Apps/],
        ["artifactsHostname", "waltr-apps.example.test", /separate from the API and MCP Apps/],
        ["artifactBuilderImage", "registry.example.test/builder:latest", /immutable image digest/],
        ["artifactBuilderAllowedRepository", "https://user:pass@git.example.test/team/shell", /canonical HTTPS clone URL/],
        ["artifactBuilderAllowedRepository", "https://git.example.test:8443/team/shell.git", /canonical HTTPS clone URL/],
        ["artifactBuilderAllowedRepository", "https://git.example.test/team/%2Fshell.git", /canonical HTTPS clone URL/],
        ["artifactBuilderGitSecretName", "any/other", /artifactBuilderGitSecretName/],
        ["artifactBuilderNpmRegistry", "http://npm.example.test/", /canonical HTTPS registry/],
      ] as const) {
        pulumi.runtime.setAllConfig({ ...settings, [`waltr:${key}`]: value });
        assert.throws(() => artifactConfig(new pulumi.Config("waltr"), settings["waltr:hostname"], settings["waltr:appsHostname"]), error);
      }
    } finally {
      pulumi.runtime.setAllConfig(settings);
    }
  });
});

function resource(type: string, name: string): ResourceRecord {
  const match = resources.find(
    (candidate) => candidate.type === type && candidate.name === name,
  );
  if (!match) throw new Error(`missing mocked resource ${type}::${name}`);
  return match;
}

function resourceByName(name: string): ResourceRecord {
  const match = resources.find((candidate) => candidate.name === name);
  if (!match) throw new Error(`missing mocked resource ${name}`);
  return match;
}

function environment(): Record<string, unknown> {
  const appSecret = resource("kubernetes:core/v1:Secret", "waltr-app");
  return unwrapSecrets(appSecret.inputs.stringData) as Record<string, unknown>;
}

function unwrapSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unwrapSecrets);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => key.startsWith("4dabf181")) &&
    "value" in record
  ) {
    return unwrapSecrets(record.value);
  }
  return Object.fromEntries(
    Object.entries(record).map(([key, entry]) => [key, unwrapSecrets(entry)]),
  );
}
