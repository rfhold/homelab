import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { after, before, describe, test } from "node:test";
import * as pulumi from "@pulumi/pulumi";
import { cimdTrustedPrivateOrigins, requireImmutableImage, validateHttpsOrigin } from "./policy";

interface ResourceRecord { type: string; name: string; inputs: Record<string, any>; rawInputs: Record<string, any>; }
const resources: ResourceRecord[] = [];
const privateOrigins: string[] = JSON.parse(process.env.FAKTORY_INFRA_TEST_CIMD_ORIGINS ?? "[]");
const previousConfig = process.env.PULUMI_CONFIG;
let program: typeof import("./index");

before(async () => {
  process.env.PULUMI_CONFIG = JSON.stringify({
    "faktory:namespace": "faktory-test",
    "faktory:hostname": "faktory.example.test",
    "faktory:displayName": "Faktory Test",
    "faktory:slug": "faktory-test",
    "faktory:image": `registry.example.test/faktory@sha256:${"a".repeat(64)}`,
    "faktory:visualRendererImage": `registry.example.test/faktory-visual-renderer@sha256:${"b".repeat(64)}`,
    "faktory:authentikBaseUrl": "https://auth.example.test",
    "faktory:s3Endpoint": "https://app-s3.example.test",
    "faktory:backupEndpoint": "https://backup-s3.example.test",
    "faktory:storageClass": "test-storage",
    "faktory:bucketStorageClass": "test-app-bucket",
    "faktory:backupStorageClass": "test-backup-bucket",
    "faktory:backupRetention": "7d",
    "faktory:databaseStorageSize": "2Gi",
    "faktory:protectData": "false",
    "faktory:oauthWrappingKeyVersions": '["v1","v2"]',
    "faktory:oauthActiveWrappingKeyVersion": "v2",
    ...(privateOrigins.length ? { "faktory:mcpOAuthCimdTrustedPrivateOrigins": JSON.stringify(privateOrigins) } : {}),
  });
  pulumi.runtime.setMocks({
    newResource: (args) => {
      resources.push({ type: args.type, name: args.name, inputs: unwrap(args.inputs), rawInputs: args.inputs });
      const state: Record<string, unknown> = { ...args.inputs };
      if (args.type === "random:index/randomBytes:RandomBytes") state.base64 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
      if (args.type === "random:index/randomPassword:RandomPassword") state.result = "test-authentik-client-secret";
      if (args.type === "tls:index/privateKey:PrivateKey") state.privateKeyPem = "test-private-key";
      if (args.type === "tls:index/selfSignedCert:SelfSignedCert") state.certPem = "test-certificate";
      if (args.type === "authentik:index/certificateKeyPair:CertificateKeyPair") state.id = "signing-key";
      if (args.name === "faktory-artifacts-generated-config") state.data = { BUCKET_NAME: "test-artifacts" };
      if (args.name === "faktory-artifacts-generated-secret") state.data = {
        AWS_ACCESS_KEY_ID: Buffer.from("generated-access").toString("base64"),
        AWS_SECRET_ACCESS_KEY: Buffer.from("generated-secret").toString("base64"),
      };
      if (args.name === "faktory-backups-generated-config") state.data = { BUCKET_NAME: "test-backups" };
      if (args.name === "faktory-postgres-generated-app") state.data = {
        username: Buffer.from("app").toString("base64"),
        password: Buffer.from("password").toString("base64"),
      };
      return { id: `${args.name}-id`, state };
    },
    call: (args) => ({
      ...args.inputs,
      id: "lookup-id",
      propertyMappingProviderScopeId: "mapping-id",
      data: {
        BUCKET_NAME: args.inputs.name?.includes("backups") ? "test-backups" : "test-artifacts",
        AWS_ACCESS_KEY_ID: Buffer.from("generated-access").toString("base64"),
        AWS_SECRET_ACCESS_KEY: Buffer.from("generated-secret").toString("base64"),
        username: Buffer.from("app").toString("base64"),
        password: Buffer.from("password").toString("base64"),
      },
    }),
  }, "faktory", "test", false);
  program = await import("./index");
  await pulumi.runtime.disconnect();
});

after(() => {
  restore("PULUMI_CONFIG", previousConfig);
});

describe("configuration policy", () => {
  test("requires immutable images and credential-free HTTPS origins", () => {
    assert.equal(requireImmutableImage(`registry.test/faktory@sha256:${"b".repeat(64)}`).includes("@sha256:"), true);
    assert.throws(() => requireImmutableImage("registry.test/faktory:main"));
    assert.equal(validateHttpsOrigin("https://s3.example.test/", "s3"), "https://s3.example.test");
    assert.throws(() => validateHttpsOrigin("http://s3.example.test", "s3"));
  });

  test("private CIMD trust defaults off and validates bounded exact origins", () => {
    assert.deepEqual(cimdTrustedPrivateOrigins(undefined), []);
    assert.deepEqual(cimdTrustedPrivateOrigins([]), []);
    assert.deepEqual(cimdTrustedPrivateOrigins([" https://waltr.example/ ", "https://waltr.example"]), ["https://waltr.example"]);
    for (const invalid of [null, "https://client.example", [42], [""], ["https://*.example"], ["https://%2A.example"],
      ["http://client.example"], ["https://user@client.example"], ["https://client.example/path/../"],
      ["https://client.example/?"], ["https://client.example/#"], ["https://client.example\\\\evil"],
      Array(17).fill("https://client.example"), [`https://${"a".repeat(504)}`],
      Array.from({ length: 16 }, (_, index) => `https://${index}.${"a".repeat(250)}.example`)]) {
      assert.throws(() => cimdTrustedPrivateOrigins(invalid), /CIMD requires/);
    }
  });

  test("configured private CIMD origins reach appSecret and the server envFrom", () => {
    if (privateOrigins.length) return;
    const child = spawnSync(process.execPath, ["test", __filename], {
      env: { ...process.env, FAKTORY_INFRA_TEST_CIMD_ORIGINS: JSON.stringify(["https://waltr.holdenitdown.net/", "https://waltr.holdenitdown.net"]) },
      encoding: "utf8", timeout: 30_000,
    });
    assert.equal(child.status, 0, `${child.stdout}${child.stderr}`);
  });

  test("validates bounded wrapping-key configuration", () => {
    assert.doesNotThrow(() => program.validateOAuthWrappingKeyConfiguration(["v1"], "v1"));
    assert.throws(() => program.validateOAuthWrappingKeyConfiguration("v1", "v1"));
    assert.throws(() => program.validateOAuthWrappingKeyConfiguration([], "v1"));
    assert.throws(() => program.validateOAuthWrappingKeyConfiguration(Array(33).fill(0).map((_, index) => `v${index}`), "v1"));
    assert.throws(() => program.validateOAuthWrappingKeyConfiguration(["v1", "v1"], "v1"));
    assert.throws(() => program.validateOAuthWrappingKeyConfiguration(["Invalid"], "Invalid"));
    assert.throws(() => program.validateOAuthWrappingKeyConfiguration(["v1-"], "v1-"));
    assert.throws(() => program.validateOAuthWrappingKeyConfiguration([`v${"1".repeat(63)}`], `v${"1".repeat(63)}`));
    assert.throws(() => program.validateOAuthWrappingKeyConfiguration(["v1"], "v2"));
  });

  test("defines secret-free preview and production stacks", () => {
    const project = readFileSync(join(process.cwd(), "Pulumi.yaml"), "utf8");
    const preview = stackFile("preview");
    const production = stackFile("prod");
    assert.doesNotMatch(project, /^\s*(?:s3Region|externalHttpsCidrs):/m);
    assert.match(preview, /^\s*faktory:namespace: faktory-preview$/m);
    assert.match(preview, /^\s*faktory:databaseStorageSize: 10Gi$/m);
    assert.match(preview, /^\s*faktory:backupRetention: 14d$/m);
    assert.match(preview, /^\s*faktory:protectData: (?:"false"|false)$/m);
    assert.match(production, /^\s*faktory:namespace: faktory$/m);
    assert.match(production, /^\s*faktory:hostname: faktory\.holdenitdown\.net$/m);
    assert.match(production, /^\s*faktory:databaseStorageSize: 20Gi$/m);
    assert.match(production, /^\s*faktory:backupRetention: 30d$/m);
    assert.match(production, /^\s*faktory:protectData: (?:"true"|true)$/m);
    assert.deepEqual(preview.match(/^\s*faktory:mcpOAuthCimdTrustedPrivateOrigins:.*$/gm)?.map(line => line.trim()),
      ["faktory:mcpOAuthCimdTrustedPrivateOrigins: [https://preview-waltr.holdenitdown.net]"]);
    assert.deepEqual(production.match(/^\s*faktory:mcpOAuthCimdTrustedPrivateOrigins:.*$/gm)?.map(line => line.trim()),
      ["faktory:mcpOAuthCimdTrustedPrivateOrigins: [https://waltr.holdenitdown.net]"]);
    for (const stack of [preview, production]) {
      assert.match(stack, /^\s*kubernetes:context: pantheon$/m);
      assert.match(stack, /^\s*faktory:s3Endpoint: https:\/\/s3\.pantheon\.holdenitdown\.net$/m);
      assert.match(stack, /^\s*faktory:backupEndpoint: https:\/\/s3\.pantheon\.holdenitdown\.net$/m);
      assert.match(stack, /^\s*faktory:bucketStorageClass: default-bucket$/m);
      assert.match(stack, /^\s*faktory:backupStorageClass: default-bucket$/m);
      assert.doesNotMatch(stack, /^\s*faktory:(?:s3Region|externalHttpsCidrs):/m);
      assert.doesNotMatch(stack, /^\s*faktory:image:/m);
      assert.doesNotMatch(stack, /^\s*faktory:visualRendererImage:/m);
      assert.match(stack, /^\s*faktory:oauthWrappingKeyVersions: \[v1\]$/m);
      assert.match(stack, /^\s*faktory:oauthActiveWrappingKeyVersion: v1$/m);
      assert.doesNotMatch(stack, /(?:accessKey|secretKey|password|clientSecret)\s*:/i);
    }
    const program = readFileSync(join(process.cwd(), "index.ts"), "utf8");
    assert.equal((program.match(/protect: protectData/g) ?? []).length, 4);
    assert.doesNotMatch(program, /process\.env\.FAKTORY_S3_(?:ACCESS_KEY|SECRET_KEY)/);
  });
});

describe("preview declarations", () => {
  test("creates a deterministic retained wrapping-key ring", () => {
    const generatedKeys = resources.filter((candidate) => candidate.type === "random:index/randomBytes:RandomBytes");
    assert.deepEqual(generatedKeys.map(({ name }) => name), [
      "faktory-oauth-wrapping-key-v1",
      "faktory-oauth-wrapping-key-v2",
    ]);
    assert.deepEqual(generatedKeys.map(({ inputs }) => inputs.length), [32, 32]);

    const secret = resource("kubernetes:core/v1:Secret", "faktory-oauth-wrapping-keys");
    assert.notEqual(secret.inputs.stringData, undefined);
    assert.ok(
      Object.keys(secret.rawInputs.stringData).some((key) => key.startsWith("4dabf181")),
      "keyring stringData must remain a Pulumi secret",
    );
    const keyring = JSON.parse(unwrap(secret.inputs.stringData)["keyring.json"]);
    assert.equal(keyring.schema_version, 1);
    assert.equal(keyring.active, "v2");
    assert.deepEqual(keyring.keys.map(({ id }: { id: string }) => id), ["v1", "v2"]);

    const deployment = resource("kubernetes:apps/v1:Deployment", "faktory").inputs.spec;
    assert.match(deployment.template.metadata.annotations["faktory.holdenitdown.net/wrapping-key-checksum"], /^[a-f0-9]{64}$/);
    const programSource = readFileSync(join(process.cwd(), "index.ts"), "utf8");
    assert.match(programSource, /`faktory-oauth-wrapping-key-\$\{version\}`,[\s\S]*?\{ protect: protectData \}/);
  });

  test("declares one hardened server and externalized runtime secrets", () => {
    const deployment = resource("kubernetes:apps/v1:Deployment", "faktory").inputs.spec;
    assert.equal(deployment.replicas, 1);
    assert.equal(deployment.strategy.type, "Recreate");
    const pod = deployment.template.spec;
    assert.equal(pod.automountServiceAccountToken, false);
    assert.equal(pod.nodeSelector, undefined);
    assert.equal(pod.securityContext.seccompProfile.type, "RuntimeDefault");
    const container = pod.containers[0];
    assert.equal(container.securityContext.seccompProfile, undefined);
    assert.equal(container.securityContext.readOnlyRootFilesystem, true);
    assert.deepEqual(container.envFrom, [{ secretRef: { name: "faktory-app" } }]);
    assert.deepEqual(container.securityContext.capabilities.drop, ["ALL"]);
    assert.equal(container.startupProbe.httpGet.path, "/health");
    assert.equal(container.readinessProbe.httpGet.path, "/ready");
    const secret = resource("kubernetes:core/v1:Secret", "faktory-app").inputs.stringData;
    assert.equal(secret.FAKTORY_AUTH_MODE, "production");
    assert.equal(secret.FAKTORY_STATIC_DIR, undefined);
    assert.equal(secret.FAKTORY_SESSION_TTL_SECONDS, undefined);
    assert.equal(secret.FAKTORY_COMPANION_ORIGIN, undefined);
    assert.equal(
      secret.FAKTORY_RENDER_COMMAND_JSON,
      '["/opt/faktory/env/bin/python","-m","renderer"]',
    );
    assert.equal(secret.FAKTORY_OAUTH_ACCESS_TOKEN_TTL_SECONDS, "900");
    assert.equal(secret.FAKTORY_OAUTH_REFRESH_FAMILY_TTL_SECONDS, "2592000");
    assert.equal(secret.FAKTORY_OAUTH_WRAPPING_KEYS_FILE, "/var/run/secrets/faktory/oauth/keyring.json");
    assert.equal(secret.FAKTORY_OAUTH_ALLOW_DCR, "true");
    assert.equal(secret.FAKTORY_OAUTH_ALLOW_CIMD, "true");
    assert.equal(secret.FAKTORY_OAUTH_CIMD_TRUSTED_PRIVATE_ORIGINS,
      privateOrigins.length ? cimdTrustedPrivateOrigins(privateOrigins).join(",") : undefined);
    assert.equal(secret.FAKTORY_OAUTH_ALLOW_LOOPBACK_REDIRECTS, "true");
    assert.equal(secret.FAKTORY_S3_BUCKET, "test-artifacts");
    assert.equal(secret.FAKTORY_S3_ENDPOINT, "https://app-s3.example.test");
    assert.equal(secret.FAKTORY_S3_ACCESS_KEY, "generated-access");
    assert.equal(secret.FAKTORY_S3_SECRET_KEY, "generated-secret");
    assert.equal(secret.FAKTORY_S3_REGION, "us-east-1");
    assert.equal(secret.FAKTORY_VISUAL_RENDERER_URL, "http://visual-renderer.faktory-test.svc.cluster.local:8081");
    assert.equal(secret.FAKTORY_VISUAL_RENDER_TIMEOUT_SECONDS, "70");
    assert.deepEqual(
      container.volumeMounts.find(({ name }: { name: string }) => name === "tmp"),
      { name: "tmp", mountPath: "/tmp" },
    );
    assert.deepEqual(
      pod.volumes.find(({ name }: { name: string }) => name === "tmp"),
      { name: "tmp", emptyDir: { sizeLimit: "512Mi" } },
    );
  });

  test("declares one isolated amd64 visual renderer", () => {
    const deployment = resource("kubernetes:apps/v1:Deployment", "faktory-visual-renderer").inputs.spec;
    assert.equal(deployment.replicas, 1);
    assert.equal(deployment.strategy.type, "Recreate");
    const pod = deployment.template.spec;
    assert.equal(pod.automountServiceAccountToken, false);
    assert.deepEqual(pod.nodeSelector, { "kubernetes.io/arch": "amd64" });
    assert.equal(pod.securityContext.runAsNonRoot, true);
    assert.equal(pod.securityContext.runAsUser, 65532);
    assert.equal(pod.securityContext.runAsGroup, 65532);
    assert.equal(pod.securityContext.seccompProfile.type, "Unconfined");
    assert.deepEqual(
      pod.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms,
      [{ matchExpressions: [{ key: "kubernetes.io/hostname", operator: "NotIn", values: ["jupiter"] }] }],
    );
    const container = pod.containers[0];
    assert.equal(container.image, `registry.example.test/faktory-visual-renderer@sha256:${"b".repeat(64)}`);
    assert.equal(container.securityContext.runAsNonRoot, true);
    assert.equal(container.securityContext.runAsUser, 65532);
    assert.equal(container.securityContext.runAsGroup, 65532);
    assert.equal(container.securityContext.allowPrivilegeEscalation, false);
    assert.equal(container.securityContext.readOnlyRootFilesystem, true);
    assert.deepEqual(container.securityContext.capabilities.drop, ["ALL"]);
    assert.equal(container.securityContext.seccompProfile.type, "Unconfined");
    assert.deepEqual(container.resources, {
      requests: { cpu: "500m", memory: "512Mi" },
      limits: { cpu: "2", memory: "1Gi" },
    });
    assert.deepEqual(container.volumeMounts, [{ name: "tmp", mountPath: "/tmp" }]);
    assert.deepEqual(pod.volumes, [{ name: "tmp", emptyDir: { medium: "Memory", sizeLimit: "256Mi" } }]);
    assert.equal(container.startupProbe.httpGet.path, "/health/ready");
    assert.equal(container.readinessProbe.httpGet.path, "/health/ready");
    assert.equal(container.livenessProbe.httpGet.path, "/health/live");

    const service = resource("kubernetes:core/v1:Service", "faktory-visual-renderer").inputs.spec;
    assert.equal(service.type, "ClusterIP");
    assert.equal(service.externalIPs, undefined);
    assert.equal(service.externalName, undefined);
    assert.equal(service.loadBalancerIP, undefined);
    assert.equal(service.ports[0].port, 8081);
    assert.equal(service.ports[0].nodePort, undefined);
    for (const candidate of resources.filter(({ type }) => type === "kubernetes:apps/v1:Deployment")) {
      if (candidate.name === "faktory-visual-renderer") continue;
      assert.doesNotMatch(JSON.stringify(candidate.inputs), /Unconfined/);
    }
    assert.equal(resources.some(({ inputs }) => inputs.kind === "HTTPRoute"
      && inputs.spec?.rules?.some((rule: any) => rule.backendRefs?.some((backend: any) => backend.name === "visual-renderer"))), false);
  });

  test("declares separate artifact and backup buckets with CNPG backups", () => {
    const claims = resources.filter((candidate) => candidate.inputs.kind === "ObjectBucketClaim");
    assert.equal(claims.length, 2);
    assert.deepEqual(resourceByName("faktory-artifacts-bucket").inputs.spec, {
      storageClassName: "test-app-bucket",
      generateBucketName: "faktory-test-artifacts",
    });
    assert.equal(resourceByName("faktory-artifacts-bucket").inputs.metadata.name, "faktory-artifacts");
    assert.deepEqual(resourceByName("faktory-backups-bucket").inputs.spec, {
      storageClassName: "test-backup-bucket",
      generateBucketName: "faktory-test-backups",
    });
    assert.equal(resourceByName("faktory-backups-bucket").inputs.metadata.name, "faktory-backups");

    const cluster = resourceByName("faktory-postgres").inputs;
    assert.equal(cluster.kind, "Cluster");
    assert.equal(cluster.spec.backup.retentionPolicy, "7d");
    assert.equal(cluster.spec.backup.barmanObjectStore.destinationPath, "s3://test-backups/database");
    assert.equal(cluster.spec.backup.barmanObjectStore.endpointURL, "https://backup-s3.example.test");
    assert.deepEqual(cluster.spec.backup.barmanObjectStore.s3Credentials, {
      accessKeyId: { name: "faktory-backups", key: "AWS_ACCESS_KEY_ID" },
      secretAccessKey: { name: "faktory-backups", key: "AWS_SECRET_ACCESS_KEY" },
    });
    assert.deepEqual(cluster.spec.backup.barmanObjectStore.wal, { compression: "gzip" });
    assert.deepEqual(cluster.spec.backup.barmanObjectStore.data, { compression: "gzip" });
    assert.deepEqual(resourceByName("faktory-postgres-backup").inputs.spec, {
      schedule: "0 0 2 * * *",
      backupOwnerReference: "self",
      cluster: { name: "faktory-postgres" },
      immediate: true,
      method: "barmanObjectStore",
    });
  });

  test("declares PostgreSQL, Authentik, routing, and network policy", () => {
    assert.equal(resourceByName("faktory-database").inputs.kind, "Database");
    const provider = resource("authentik:index/providerOauth2:ProviderOauth2", "faktory-browser-provider");
    assert.equal(provider.inputs.clientId, "faktory-test");
    assert.equal(provider.inputs.clientType, "confidential");
    assert.deepEqual(provider.inputs.allowedRedirectUris, [
      { matching_mode: "strict", url: "https://faktory.example.test/oauth/oidc/callback" },
    ]);
    assert.equal(resourceByName("faktory-browser-application").inputs.metaLaunchUrl, "blank://blank");
    assert.equal(resourceByName("faktory-route").inputs.kind, "HTTPRoute");
    const network = resource("kubernetes:networking.k8s.io/v1:NetworkPolicy", "faktory-network").inputs.spec;
    assert.deepEqual(network.policyTypes, ["Ingress", "Egress"]);
    assert.deepEqual(network.ingress, [{
      from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ingress" } } }],
      ports: [{ port: 8080, protocol: "TCP" }],
    }]);
    assert.deepEqual(network.egress, [
      {
        to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } } }],
        ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }],
      },
      {
        ports: [
          { port: 443, protocol: "TCP" },
          { port: 4040, protocol: "TCP" },
          { port: 4318, protocol: "TCP" },
        ],
      },
      {
        to: [{ podSelector: { matchLabels: { "cnpg.io/cluster": "faktory-postgres" } } }],
        ports: [{ port: 5432, protocol: "TCP" }],
      },
      {
        to: [{ podSelector: { matchLabels: {
          "app.kubernetes.io/name": "faktory",
          "app.kubernetes.io/instance": "faktory-test",
          "app.kubernetes.io/managed-by": "pulumi",
          "app.kubernetes.io/component": "visual-renderer",
        } } }],
        ports: [{ port: 8081, protocol: "TCP" }],
      },
    ]);

    const rendererNetwork = resource(
      "kubernetes:networking.k8s.io/v1:NetworkPolicy",
      "faktory-visual-renderer-network",
    ).inputs.spec;
    assert.deepEqual(rendererNetwork.policyTypes, ["Ingress", "Egress"]);
    assert.deepEqual(rendererNetwork.ingress, [{
      from: [{ podSelector: { matchLabels: {
        "app.kubernetes.io/name": "faktory",
        "app.kubernetes.io/instance": "faktory-test",
        "app.kubernetes.io/managed-by": "pulumi",
        "app.kubernetes.io/component": "server",
      } } }],
      ports: [{ port: 8081, protocol: "TCP" }],
    }]);
    assert.deepEqual(rendererNetwork.egress, []);
  });

  test("wires stack-aware telemetry and Kubernetes identity metadata", () => {
    const secret = resource("kubernetes:core/v1:Secret", "faktory-app").inputs.stringData;
    assert.equal(secret.FAKTORY_DEPLOYMENT_ENVIRONMENT, "test");
    assert.equal(secret.FAKTORY_PYROSCOPE_URL, "https://telemetry.holdenitdown.net:4040");
    assert.equal(secret.OTEL_EXPORTER_OTLP_ENDPOINT, "https://telemetry.holdenitdown.net:4318");
    assert.equal(secret.OTEL_EXPORTER_OTLP_PROTOCOL, "http/protobuf");
    assert.equal(secret.OTEL_SERVICE_NAME, "faktory");
    assert.equal(secret.OTEL_RESOURCE_ATTRIBUTES, "service.namespace=faktory,deployment.environment.name=test");

    const deployment = resource("kubernetes:apps/v1:Deployment", "faktory").inputs.spec;
    assert.deepEqual(deployment.template.metadata.annotations, {
      "faktory.holdenitdown.net/wrapping-key-checksum": deployment.template.metadata.annotations["faktory.holdenitdown.net/wrapping-key-checksum"],
      "resource.opentelemetry.io/service.name": "faktory",
      "resource.opentelemetry.io/service.namespace": "faktory",
      "resource.opentelemetry.io/deployment.environment.name": "test",
    });
    assert.deepEqual(deployment.template.spec.containers[0].env, [
      { name: "FAKTORY_K8S_NAMESPACE", valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } } },
      { name: "FAKTORY_K8S_POD_NAME", valueFrom: { fieldRef: { fieldPath: "metadata.name" } } },
      { name: "FAKTORY_K8S_POD_UID", valueFrom: { fieldRef: { fieldPath: "metadata.uid" } } },
    ]);
  });
});

function resource(type: string, name: string): ResourceRecord {
  const match = resources.find((candidate) => candidate.type === type && candidate.name === name);
  assert.ok(match, `missing ${type} ${name}`);
  return match;
}

function resourceByName(name: string): ResourceRecord {
  const match = resources.find((candidate) => candidate.name === name);
  assert.ok(match, `missing ${name}`);
  return match;
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function stackFile(stack: string): string {
  return readFileSync(join(process.cwd(), `Pulumi.${stack}.yaml`), "utf8");
}

function unwrap(value: any): any {
  if (Array.isArray(value)) return value.map(unwrap);
  if (value && typeof value === "object") {
    if ("4dabf18193072939515e22adb298388d" in value && "value" in value) return unwrap(value.value);
    return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, unwrap(nested)]));
  }
  return value;
}
