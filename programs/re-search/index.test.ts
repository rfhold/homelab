import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import * as pulumi from "@pulumi/pulumi";
import { requireImmutableImage, requireSingleHostCidr, telemetrySettings, validateHttpsOrigin, validateNatsCredentials, validateWrappingKeyVersions } from "./policy";

interface ResourceRecord {
  type: string;
  name: string;
  inputs: Record<string, unknown>;
}
const resources: ResourceRecord[] = [];
const calls: ResourceRecord[] = [];
const previousConfig = process.env.PULUMI_CONFIG;
const previousSecretKeys = process.env.PULUMI_CONFIG_SECRET_KEYS;
const previousNatsCredentials = process.env.PULUMI_NATS_CREDENTIALS;
const mockNatsCredentials = "-----BEGIN NATS USER JWT-----\nmock.jwt.value\n------END NATS USER JWT------\n" +
  "-----BEGIN USER NKEY SEED-----\nSUFAKE\n------END USER NKEY SEED------\n";
let program: typeof import("./index");

before(async () => {
  process.env.PULUMI_NATS_CREDENTIALS = mockNatsCredentials;
  process.env.PULUMI_CONFIG = JSON.stringify({
    "re-search:namespace": "re-search-test",
    "re-search:hostname": "re-search.example.test",
    "re-search:displayName": "Re-search Test",
    "re-search:slug": "re-search-test",
    "re-search:image": `registry.example.test/re-search@sha256:${"a".repeat(64)}`,
    "re-search:workerImage": `registry.example.test/re-search-worker@sha256:${"b".repeat(64)}`,
    "re-search:workerReplicas": "1",
    "re-search:workerQueueName": "scrape.custom",
    "re-search:workerCacheStorageClass": "test-bucket",
    "re-search:authentikBaseUrl": "https://auth.example.test",
    "re-search:searxngUrl": "https://searxng.example.test",
    "re-search:httpsIngressEgressCidr": "172.16.4.60/32",
    "re-search:protectData": "true",
    "re-search:storageClass": "test-storage",
    "re-search:databaseStorageSize": "2Gi",
    "re-search:backupStorageClass": "test-bucket",
    "re-search:backupEndpoint": "https://s3.example.test",
    "re-search:backupRetention": "7d",
    "re-search:backupSchedule": "0 30 1 * * *",
    "re-search:mcpOAuthAccessTokenTtl": "259200",
    "re-search:mcpOAuthRefreshTokenTtl": "86400",
    "re-search:mcpOAuthRefreshFamilyTtl": "2592000",
    "re-search:mcpOAuthCodeTtl": "300",
    "re-search:mcpOAuthCimdTrustedPrivateOrigins": '["https://waltr.internal.example"]',
    "re-search:mcpOAuthWrappingKeyVersions": '["v1"]',
    "re-search:mcpOAuthActiveWrappingKeyVersion": "v1",
  });
  process.env.PULUMI_CONFIG_SECRET_KEYS = "[]";
  pulumi.runtime.setMocks({
    newResource: (args) => {
      resources.push({ type: args.type, name: args.name, inputs: args.inputs });
      const outputs: Record<string, unknown> = { ...args.inputs };
      if (args.type === "pulumi:index:Stash") outputs.output = args.inputs.input;
      if (args.type === "random:index/randomBytes:RandomBytes") outputs.base64 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
      if (args.type === "random:index/randomPassword:RandomPassword") outputs.result = "test-client-secret";
      if (args.type === "tls:index/privateKey:PrivateKey") outputs.privateKeyPem = "test-private-key";
      if (args.type === "tls:index/selfSignedCert:SelfSignedCert") outputs.certPem = "test-certificate";
      if (args.type === "authentik:index/certificateKeyPair:CertificateKeyPair") outputs.id = "signing-key";
      if (args.name === "re-search-backups-generated-config") outputs.data = { BUCKET_NAME: "test-backup-bucket" };
      if (args.name === "re-search-worker-cache-generated-config") outputs.data = { BUCKET_NAME: "test-worker-cache" };
      if (args.name === "re-search-worker-cache-generated-secret") outputs.data = {
        AWS_ACCESS_KEY_ID: Buffer.from("worker-access").toString("base64"),
        AWS_SECRET_ACCESS_KEY: Buffer.from("worker-secret").toString("base64"),
      };
      if (args.name === "re-search-postgres-generated-app") outputs.data = {
        username: Buffer.from("app").toString("base64"),
        password: Buffer.from("password").toString("base64"),
      };
      return { id: `${args.name}-id`, state: outputs };
    },
    call: (args) => {
      calls.push({ type: args.token, name: args.token, inputs: args.inputs });
      return { ...args.inputs, id: "lookup-id", propertyMappingProviderScopeId: "mapping-id" };
    },
  }, "re-search", "test", false);
  program = await import("./index");
  await pulumi.runtime.disconnect();
});

after(() => {
  restoreEnv("PULUMI_CONFIG", previousConfig);
  restoreEnv("PULUMI_CONFIG_SECRET_KEYS", previousSecretKeys);
  restoreEnv("PULUMI_NATS_CREDENTIALS", previousNatsCredentials);
});

describe("local validation", () => {
  test("rejects missing or malformed NATS credentials without echoing them", () => {
    assert.equal(validateNatsCredentials(mockNatsCredentials), mockNatsCredentials);
    for (const invalid of [undefined, "", "do-not-echo", mockNatsCredentials.split("-----BEGIN USER NKEY SEED-----")[0], `${mockNatsCredentials}\0`, mockNatsCredentials + "x".repeat(16_384)]) {
      assert.throws(() => validateNatsCredentials(invalid), { message: "Missing or invalid NATS credentials" });
    }
  });

  test("requires immutable image references", () => {
    const image = `registry.example.test/re-search@sha256:${"b".repeat(64)}`;
    assert.equal(requireImmutableImage(image), image);
    for (const invalid of ["registry.example.test/re-search:main", "registry.example.test/re-search@sha256:abc", `registry.example.test/re-search@sha256:${"A".repeat(64)}`]) {
      assert.throws(() => requireImmutableImage(invalid));
    }
  });

  test("rejects credentialed or non-origin URLs and broad egress", () => {
    assert.equal(validateHttpsOrigin("https://searxng.example.test/", "searxngUrl"), "https://searxng.example.test");
    for (const invalid of ["http://searxng.example.test", "https://u:p@searxng.example.test", "https://@searxng.example.test", "https://searxng.example.test/search", "https://searxng.example.test/path/../", "https://searxng.example.test/?q=x", "https://searxng.example.test/#x", "https://searxng.example.test/?", "https://searxng.example.test/#", "not a url"]) {
      assert.throws(() => validateHttpsOrigin(invalid, "searxngUrl"), invalid);
    }
    assert.equal(requireSingleHostCidr("172.16.4.60/32"), "172.16.4.60/32");
    for (const invalid of ["0.0.0.0/0", "172.16.4.0/24", "999.16.4.60/32"]) {
      assert.throws(() => requireSingleHostCidr(invalid));
    }
    assert.doesNotThrow(() => validateWrappingKeyVersions(["v1", "v2"], "v2"));
    for (const versions of [[], ["v1", "v1"], ["not_valid"]]) {
      assert.throws(() => validateWrappingKeyVersions(versions, "v1"));
    }
  });

  test("declares fixed hosted exporters and port-only egress", () => {
    assert.deepEqual(telemetrySettings(), {
      env: {
        RE_SEARCH_PYROSCOPE_URL: "https://telemetry.holdenitdown.net:4040",
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://telemetry.holdenitdown.net:4318",
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
      },
      egress: [{
        ports: [{ port: 4040, protocol: "TCP" }, { port: 4318, protocol: "TCP" }],
      }],
    });
  });

  test("trusts only the environment-specific Waltr private CIMD origin", () => {
    for (const [stack, origin] of [
      ["preview", "https://preview-waltr.holdenitdown.net"],
      ["prod", "https://waltr.holdenitdown.net"],
    ] as const) {
      const declaration = stackFile(stack);
      const keys = declaration.match(/^  re-search:mcpOAuthCimdTrustedPrivateOrigins:.*$/gm);
      assert.deepEqual(keys, ["  re-search:mcpOAuthCimdTrustedPrivateOrigins:"]);
      const origins = declaration.match(/^  re-search:mcpOAuthCimdTrustedPrivateOrigins:\n((?:    .+\n)*)/m);
      assert.equal(origins?.[1], `    - ${origin}\n`);
    }
  });

  test("keeps stack identities, data retention and origin separate without checked-in images or credentials", () => {
    const preview = stackFile("preview");
    const prod = stackFile("prod");
    assert.match(preview, /^\s*re-search:namespace: re-search-preview$/m);
    assert.match(preview, /^\s*re-search:hostname: preview-re-search\.holdenitdown\.net$/m);
    assert.match(preview, /^\s*re-search:slug: re-search-preview$/m);
    assert.match(preview, /^\s*re-search:protectData: "false"$/m);
    assert.match(preview, /^\s*re-search:backupRetention: 14d$/m);
    assert.match(prod, /^\s*re-search:namespace: re-search$/m);
    assert.match(prod, /^\s*re-search:hostname: re-search\.holdenitdown\.net$/m);
    assert.match(prod, /^\s*re-search:slug: re-search$/m);
    assert.match(prod, /^\s*re-search:protectData: "true"$/m);
    assert.match(prod, /^\s*re-search:backupRetention: 30d$/m);
    assert.match(preview, /^\s*re-search:workerReplicas: "1"$/m);
    assert.match(prod, /^\s*re-search:workerReplicas: "5"$/m);
    assert.match(preview, /^\s*re-search:workerQueueName: scrape\.preview$/m);
    assert.match(prod, /^\s*re-search:workerQueueName: scrape\.prod$/m);
    for (const stack of [preview, prod]) {
      assert.match(stack, /^\s*re-search:workerCacheStorageClass: default-bucket$/m);
      assert.doesNotMatch(stack, /^\s*re-search:workerImage:/m);
    }
    for (const stack of [preview, prod]) {
      assert.match(stack, /^\s*kubernetes:context: pantheon$/m);
      assert.match(stack, /^\s*kubernetes:enableSecretMutable: "true"$/m);
      assert.match(stack, /^\s*re-search:searxngUrl: https:\/\/searxng\.holdenitdown\.net$/m);
      assert.match(stack, /^\s*re-search:httpsIngressEgressCidr: 172\.16\.4\.60\/32$/m);
      assert.doesNotMatch(stack, /(?:re-search:image|secret|password|privateKey|accessKeyId)\s*:/i);
    }
  });
});

describe("mocked Pantheon declarations", () => {
  test("declares isolated namespace, CNPG cluster, database and backups", () => {
    assert.equal((resource("kubernetes:core/v1:Namespace", "re-search-namespace").inputs.metadata as any).name, "re-search-test");
    const bucket = resourceByName("re-search-backups-bucket").inputs;
    assert.equal(bucket.kind, "ObjectBucketClaim");
    assert.equal((bucket.spec as any).storageClassName, "test-bucket");
    assert.equal((bucket.spec as any).generateBucketName, "re-search-test-backups");
    const cluster = resourceByName("re-search-postgres").inputs;
    assert.equal(cluster.kind, "Cluster");
    assert.equal((cluster.spec as any).storage.size, "2Gi");
    assert.equal((cluster.spec as any).backup.retentionPolicy, "7d");
    assert.equal((cluster.spec as any).backup.barmanObjectStore.destinationPath, "s3://test-backup-bucket/database");
    assert.deepEqual((cluster.spec as any).backup.barmanObjectStore.s3Credentials, {
      accessKeyId: { name: "re-search-backups", key: "AWS_ACCESS_KEY_ID" },
      secretAccessKey: { name: "re-search-backups", key: "AWS_SECRET_ACCESS_KEY" },
    });
    assert.equal((resourceByName("re-search-database").inputs.spec as any).name, "re_search");
    assert.equal((resourceByName("re-search-postgres-backup").inputs.spec as any).method, "barmanObjectStore");
  });

  test("declares one confidential Authentik browser client with strict callback", () => {
    const providers = resources.filter((candidate) => candidate.type === "authentik:index/providerOauth2:ProviderOauth2");
    assert.equal(providers.length, 1);
    assert.equal(providers[0].inputs.clientType, "confidential");
    assert.equal(providers[0].inputs.clientId, "re-search-test-browser");
    assert.deepEqual(providers[0].inputs.allowedRedirectUris, [{ matching_mode: "strict", url: "https://re-search.example.test/oidc/callback" }]);
    assert.equal(resources.some((candidate) => candidate.name.includes("native")), false);
    assert.deepEqual(calls.filter((call) => String(call.inputs.managed).startsWith("goauthentik.io/providers/oauth2/scope-"))
      .map((call) => call.inputs.managed).sort(), [
        "goauthentik.io/providers/oauth2/scope-email",
        "goauthentik.io/providers/oauth2/scope-openid",
        "goauthentik.io/providers/oauth2/scope-profile",
      ]);
  });

  test("seals all runtime settings into a Secret with valid OAuth and upstream values", () => {
    const env = environment();
    assert.match(env.RE_SEARCH_DATABASE_URL as string, /sslmode=verify-full&sslrootcert=%2Fvar%2Frun%2Fsecrets%2Fre-search%2Fpostgres%2Fca\.crt/);
    assert.equal(env.RE_SEARCH_PUBLIC_URL, "https://re-search.example.test/");
    assert.equal(env.RE_SEARCH_OIDC_ISSUER, "https://auth.example.test/application/o/re-search-test-browser/");
    assert.equal(env.RE_SEARCH_OIDC_CLIENT_ID, "re-search-test-browser");
    assert.equal(env.RE_SEARCH_OIDC_CLIENT_SECRET, "test-client-secret");
    assert.equal(env.RE_SEARCH_OIDC_REDIRECT_URI, "https://re-search.example.test/oidc/callback");
    assert.equal(env.RE_SEARCH_OIDC_SCOPES, "openid profile email");
    assert.equal(env.RE_SEARCH_OAUTH_ISSUER, "https://re-search.example.test/oauth");
    assert.equal(env.RE_SEARCH_OAUTH_RESOURCE, "https://re-search.example.test/mcp");
    assert.equal(env.RE_SEARCH_OAUTH_REQUIRED_SCOPE, "mcp:use");
    assert.equal(env.RE_SEARCH_OAUTH_ACCESS_TOKEN_TTL, "259200");
    assert.equal(env.RE_SEARCH_OAUTH_REFRESH_TOKEN_TTL, "86400");
    assert.equal(env.RE_SEARCH_OAUTH_REFRESH_FAMILY_TTL, "2592000");
    assert.equal(env.RE_SEARCH_OAUTH_CODE_TTL, "300");
    assert.equal(env.RE_SEARCH_OAUTH_ALLOW_DCR, "true");
    assert.equal(env.RE_SEARCH_OAUTH_ALLOW_CIMD, "true");
    assert.equal(env.RE_SEARCH_OAUTH_ALLOW_LOOPBACK_REDIRECTS, "true");
    assert.equal(env.RE_SEARCH_OAUTH_CIMD_TRUSTED_PRIVATE_ORIGINS, "https://waltr.internal.example");
    assert.equal(env.RE_SEARCH_OAUTH_WRAPPING_KEYS_FILE, "/var/run/secrets/re-search/oauth/keyring.json");
    assert.equal(env.RE_SEARCH_SEARXNG_URL, "https://searxng.example.test");
    assert.equal(env.RE_SEARCH_DEPLOYMENT_ENVIRONMENT, "test");
    assert.equal(env.RE_SEARCH_SCRAPE_WORKER_URL, "http://re-search-worker.re-search-test.svc.cluster.local:50051");
    for (const [key, value] of Object.entries(telemetrySettings().env)) assert.equal(env[key], value);
    assert.equal(env.OTEL_SERVICE_NAME, "re-search");
    for (const candidate of resources.filter((entry) => entry.type !== "kubernetes:core/v1:Secret")) {
      assert.doesNotMatch(JSON.stringify(candidate.inputs), /RE_SEARCH_(?:DATABASE_URL|OIDC_CLIENT_SECRET)/);
    }
  });

  test("mounts versioned secret keyring and CNPG trust, and rolls on key changes", () => {
    assert.equal(resource("random:index/randomBytes:RandomBytes", "re-search-oauth-wrapping-key-v1").inputs.length, 32);
    const keyringSecret = resource("kubernetes:core/v1:Secret", "re-search-oauth-wrapping-keys");
    assert.ok(isSecret(keyringSecret.inputs.stringData));
    const keyring = JSON.parse((unwrapSecrets(keyringSecret.inputs.stringData) as any)["keyring.json"]);
    assert.equal(keyring.schema_version, 1);
    assert.equal(keyring.active, "v1");
    assert.deepEqual(keyring.keys.map((key: any) => key.id), ["v1"]);
    const podTemplate = (unwrapSecrets(resource("kubernetes:apps/v1:Deployment", "re-search").inputs.spec) as any).template;
    assert.match(podTemplate.metadata.annotations["re-search.holdenitdown.net/wrapping-key-checksum"], /^[a-f0-9]{64}$/);
    assert.deepEqual(podTemplate.spec.containers[0].volumeMounts, [
      { name: "tmp", mountPath: "/tmp" },
      { name: "oauth-wrapping-keys", mountPath: "/var/run/secrets/re-search/oauth", readOnly: true },
      { name: "postgres-ca", mountPath: "/var/run/secrets/re-search/postgres", readOnly: true },
    ]);
    assert.equal(podTemplate.spec.volumes.find((volume: any) => volume.name === "postgres-ca").secret.secretName, "re-search-postgres-ca");
    assert.equal(podTemplate.spec.volumes.find((volume: any) => volume.name === "oauth-wrapping-keys").secret.defaultMode, 0o440);
  });

  test("worker has pod identity and hosted exporter configuration", () => {
    const secret = unwrapSecrets(resource("kubernetes:core/v1:Secret", "re-search-worker").inputs.stringData) as any;
    assert.equal(secret.RE_SEARCH_WORKER_QUEUE_NAME, "scrape.custom");
    assert.equal(secret.RE_SEARCH_WORKER_TELEMETRY_ENVIRONMENT, "test");
    assert.equal(secret.RE_SEARCH_WORKER_LOCAL_MODE, undefined);
    assert.equal(secret.RE_SEARCH_WORKER_DEPLOYMENT_ENVIRONMENT, undefined);
    for (const [key, value] of Object.entries(telemetrySettings().env)) assert.equal(secret[key], value);
    const template = (unwrapSecrets(resource("kubernetes:apps/v1:Deployment", "re-search-worker").inputs.spec) as any).template;
    assert.deepEqual(template.metadata.annotations, {
      "resource.opentelemetry.io/service.name": "re-search-worker",
      "resource.opentelemetry.io/service.namespace": "re-search",
      "resource.opentelemetry.io/deployment.environment.name": "test",
    });
    assert.deepEqual(template.spec.containers[0].envFrom, [{ secretRef: { name: "re-search-worker" } }]);
    assert.deepEqual(template.spec.containers[0].env, [
      { name: "RE_SEARCH_WORKER_NATS_CREDENTIALS_FILE", value: "/var/run/secrets/re-search/nats/nats.creds" },
      { name: "POD_NAMESPACE", valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } } },
      { name: "POD_NAME", valueFrom: { fieldRef: { fieldPath: "metadata.name" } } },
      { name: "POD_UID", valueFrom: { fieldRef: { fieldPath: "metadata.uid" } } },
    ]);
    const egress = (resource("kubernetes:networking.k8s.io/v1:NetworkPolicy", "re-search-worker-network").inputs.spec as any).egress;
    assert.equal(egress.length, 4);
    assert.deepEqual(egress.at(-1), telemetrySettings().egress[0]);
    assert.equal(Object.prototype.hasOwnProperty.call(egress.at(-1), "to"), false);
  });

  test("keeps NATS credentials secret and mounts them on the worker alone", () => {
    const stash = resource("pulumi:index:Stash", "nats-credentials");
    assert.ok(isSecret(stash.inputs.input));
    const secret = resource("kubernetes:core/v1:Secret", "re-search-worker-nats");
    assert.ok(isSecret(secret.inputs.stringData));
    assert.deepEqual(unwrapSecrets(secret.inputs.stringData), { "nats.creds": mockNatsCredentials });
    const worker = resource("kubernetes:apps/v1:Deployment", "re-search-worker").inputs;
    assert.equal((worker.metadata as any).annotations["secret.reloader.stakater.com/reload"], "re-search-worker,re-search-worker-nats");
    const pod = (unwrapSecrets(worker.spec) as any).template.spec;
    assert.equal(pod.securityContext.fsGroup, 65532);
    assert.deepEqual(pod.containers[0].volumeMounts.find((mount: any) => mount.name === "nats-credentials"), {
      name: "nats-credentials", mountPath: "/var/run/secrets/re-search/nats", readOnly: true,
    });
    assert.deepEqual(pod.volumes.find((volume: any) => volume.name === "nats-credentials").secret, {
      secretName: "re-search-worker-nats", defaultMode: 0o440, items: [{ key: "nats.creds", path: "nats.creds" }],
    });
    for (const candidate of resources.filter((entry) => entry !== stash && entry !== secret)) {
      assert.doesNotMatch(JSON.stringify(candidate.inputs), /SUFAKE|mock\.jwt\.value/);
      if (candidate.inputs !== worker) assert.doesNotMatch(JSON.stringify(candidate.inputs), /re-search-worker-nats|RE_SEARCH_WORKER_NATS_CREDENTIALS_FILE/);
    }
  });

  test("hardens the single-replica workload and probes on the runtime port", () => {
    const deployment = resource("kubernetes:apps/v1:Deployment", "re-search");
    assert.equal((deployment.inputs.metadata as any).annotations["secret.reloader.stakater.com/reload"], "re-search-app,re-search-oauth-wrapping-keys");
    const spec = unwrapSecrets(deployment.inputs.spec) as any;
    assert.equal(spec.replicas, 1);
    assert.equal(spec.strategy.type, "Recreate");
    const pod = spec.template.spec;
    assert.equal(pod.automountServiceAccountToken, false);
    assert.equal(pod.securityContext.runAsUser, 65532);
    assert.equal(pod.securityContext.runAsGroup, 65532);
    assert.equal(pod.securityContext.fsGroup, 65532);
    assert.equal(pod.securityContext.seccompProfile.type, "RuntimeDefault");
    const container = pod.containers[0];
    assert.match(container.image, /@sha256:[a-f0-9]{64}$/);
    assert.equal(container.ports[0].containerPort, 14335);
    assert.deepEqual(container.envFrom, [{ secretRef: { name: "re-search-app" } }]);
    assert.deepEqual(container.env.map((item: any) => item.name), ["RE_SEARCH_K8S_NAMESPACE", "RE_SEARCH_K8S_POD_NAME", "RE_SEARCH_K8S_POD_UID"]);
    assert.equal(container.securityContext.allowPrivilegeEscalation, false);
    assert.equal(container.securityContext.readOnlyRootFilesystem, true);
    assert.deepEqual(container.securityContext.capabilities.drop, ["ALL"]);
    assert.equal(container.startupProbe.httpGet.path, "/health");
    assert.equal(container.livenessProbe.httpGet.path, "/health");
    assert.equal(container.readinessProbe.httpGet.path, "/ready");
    assert.deepEqual(container.resources, {
      requests: { cpu: "50m", memory: "64Mi" }, limits: { cpu: "500m", memory: "256Mi" },
    });
    assert.equal(pod.volumes.find((volume: any) => volume.name === "tmp").emptyDir.sizeLimit, "64Mi");
  });

  test("egress preserves DNS, local CNPG, ingress HTTPS, local worker, and telemetry beside public HTTPS", () => {
    const spec = resource("kubernetes:networking.k8s.io/v1:NetworkPolicy", "re-search-egress").inputs.spec as any;
    assert.deepEqual(spec.policyTypes, ["Egress"]);
    assert.deepEqual(spec.egress, [
      {
        to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } } }],
        ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }],
      },
      {
        to: [{ podSelector: { matchLabels: { "cnpg.io/cluster": "re-search-postgres" } } }],
        ports: [{ port: 5432, protocol: "TCP" }],
      },
      {
        to: [{ ipBlock: { cidr: "172.16.4.60/32" } }],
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
        to: [{ podSelector: { matchLabels: {
          "app.kubernetes.io/name": "re-search",
          "app.kubernetes.io/instance": "re-search-test",
          "app.kubernetes.io/part-of": "re-search",
          "app.kubernetes.io/managed-by": "pulumi",
          "app.kubernetes.io/component": "scrape-worker",
        } } }],
        ports: [{ port: 50051, protocol: "TCP" }],
      },
      { ports: [{ port: 4040, protocol: "TCP" }, { port: 4318, protocol: "TCP" }] },
    ]);
    assert.equal(Object.prototype.hasOwnProperty.call(spec.egress.at(-1), "to"), false);
  });

  test("public CIMD egress permits OpenCode HTTPS but denies special IPv4 ranges and other ports", () => {
    const spec = resource("kubernetes:networking.k8s.io/v1:NetworkPolicy", "re-search-egress").inputs.spec as any;
    const rule = spec.egress.find((entry: any) => entry.to?.some((peer: any) => peer.ipBlock?.cidr === "0.0.0.0/0"));
    assert.ok(rule);
    const permits = (ip: string, port = 443, protocol = "TCP") =>
      rule.ports.some((entry: any) => entry.port === port && entry.protocol === protocol) &&
      rule.to.some((peer: any) => cidrContains(peer.ipBlock.cidr, ip) &&
        !peer.ipBlock.except.some((cidr: string) => cidrContains(cidr, ip)));
    for (const ip of ["172.65.90.20", "172.65.90.21", "172.65.90.22", "172.65.90.23"]) {
      assert.equal(permits(ip), true, ip);
    }
    for (const ip of [
      "0.0.0.0", "0.255.255.255", "10.0.0.1", "10.255.255.255",
      "100.64.0.1", "100.127.255.255", "127.0.0.1", "127.255.255.255",
      "169.254.169.254", "172.16.4.60", "172.31.255.255", "192.0.0.1",
      "192.0.2.1", "192.88.99.1", "192.168.1.1", "192.168.255.255",
      "198.18.0.1", "198.19.255.255", "198.51.100.1", "203.0.113.1",
      "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255",
    ]) assert.equal(permits(ip), false, ip);
    for (const port of [22, 53, 80, 444, 4040, 4318, 50051]) {
      assert.equal(permits("172.65.90.20", port), false, String(port));
    }
    assert.equal(permits("172.65.90.20", 443, "UDP"), false);
  });

  test("routes to ClusterIP through ingress/default-gateway and exposes no sensitive outputs", () => {
    const service = resource("kubernetes:core/v1:Service", "re-search").inputs;
    assert.equal((service.spec as any).type, "ClusterIP");
    assert.equal((service.spec as any).ports[0].port, 14335);
    const route = resourceByName("re-search-route").inputs;
    assert.equal(route.kind, "HTTPRoute");
    assert.deepEqual((route.spec as any).parentRefs[0], {
      group: "gateway.networking.k8s.io", kind: "Gateway", name: "default-gateway", namespace: "ingress",
    });
    assert.deepEqual((route.spec as any).hostnames, ["re-search.example.test"]);
    assert.equal((route.spec as any).rules[0].backendRefs[0].port, 14335);
    assert.equal((route.spec as any).rules[0].timeouts.request, "0s");
    assert.deepEqual(Object.keys(program).sort(), [
      "mcpOAuthIssuer", "mcpOAuthJwksUrl", "mcpOAuthMetadataUrl", "mcpOAuthResource", "namespaceNameOutput", "publicUrlOutput",
    ]);
    assert.equal(program.publicUrlOutput, "https://re-search.example.test/");
  });
});

function resource(type: string, name: string): ResourceRecord {
  const match = [...resources].reverse().find((entry) => entry.type === type && entry.name === name);
  if (!match) throw new Error(`missing mocked resource ${type}::${name}`);
  return match;
}
function cidrContains(cidr: string, ip: string): boolean {
  const [network, prefix] = cidr.split("/");
  const asNumber = (address: string) => address.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
  const blockSize = 2 ** (32 - Number(prefix));
  return Math.floor(asNumber(network) / blockSize) === Math.floor(asNumber(ip) / blockSize);
}
function resourceByName(name: string): ResourceRecord {
  const match = [...resources].reverse().find((entry) => entry.name === name);
  if (!match) throw new Error(`missing mocked resource ${name}`);
  return match;
}
function environment(): Record<string, unknown> {
  const app = resource("kubernetes:core/v1:Secret", "re-search-app");
  assert.ok(isSecret(app.inputs.stringData));
  return unwrapSecrets(app.inputs.stringData) as Record<string, unknown>;
}
function isSecret(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && Object.keys(value as object).some((key) => key.startsWith("4dabf181")));
}
function unwrapSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unwrapSecrets);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (isSecret(record) && "value" in record) return unwrapSecrets(record.value);
  return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, unwrapSecrets(entry)]));
}
function stackFile(stack: "preview" | "prod"): string {
  return readFileSync(join(__dirname, `Pulumi.${stack}.yaml`), "utf8");
}
function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
