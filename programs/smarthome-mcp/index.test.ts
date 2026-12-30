import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import * as pulumi from "@pulumi/pulumi";
import {
  requireImmutableImage,
  validateHttpsOrigin,
  validatePolicyJson,
  validateWrappingKeyVersions,
} from "./policy";

interface ResourceRecord {
  type: string;
  name: string;
  inputs: Record<string, unknown>;
}

const resources: ResourceRecord[] = [];
const calls: ResourceRecord[] = [];
const seeded: ResourceRecord[] = [];
const retained: ResourceRecord[] = [];
const policyKey = "smarthome-mcp:policyJson";
const testPolicy = JSON.stringify({
  revision: 1,
  scopedClients: ["private-test-client"],
  bindings: [{
    sub: "private-test-subject",
    client_id: "private-test-client",
    grant_id: "private-test-grant",
    app: "home",
    version: "1",
    environment: "test",
    purpose: "test",
    expires_at: "2030-01-01T00:00:00Z",
    permissions: [{ action: "entity.read", targets: ["light.example"] }],
  }],
});
const previousConfig = process.env.PULUMI_CONFIG;
const previousSecretKeys = process.env.PULUMI_CONFIG_SECRET_KEYS;
const previousHomeAssistantUrl = process.env.HOME_ASSISTANT_URL;
const previousHomeAssistantToken = process.env.HOME_ASSISTANT_TOKEN;
const previousHomeAssistantSshPassword =
  process.env.HOME_ASSISTANT_SSH_PASSWORD;
const previousHomeAssistantSshHostPublicKey =
  process.env.HOME_ASSISTANT_SSH_HOST_PUBLIC_KEY;
let program: typeof import("./index");

before(async () => {
  process.env.PULUMI_CONFIG = JSON.stringify({
    "smarthome-mcp:namespace": "smarthome-mcp-test",
    "smarthome-mcp:hostname": "smarthome-mcp.example.test",
    "smarthome-mcp:displayName": "Smarthome MCP Test",
    "smarthome-mcp:slug": "smarthome-mcp-test",
    "smarthome-mcp:image":
      "registry.example.test/smarthome-mcp@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "smarthome-mcp:authentikBaseUrl": "https://auth.example.test",
    "smarthome-mcp:homeAssistantSshHost": "172.16.1.10",
    "smarthome-mcp:homeAssistantSshPort": "2200",
    "smarthome-mcp:homeAssistantSshUsername": "root",
    "smarthome-mcp:homeAssistantSshConfigRoot": "/homeassistant",
    "smarthome-mcp:homeAssistantSshEgressCidr": "172.16.1.10/32",
    "smarthome-mcp:protectData": "true",
    "smarthome-mcp:storageClass": "test-storage",
    "smarthome-mcp:databaseStorageSize": "2Gi",
    "smarthome-mcp:backupStorageClass": "test-bucket",
    "smarthome-mcp:backupEndpoint": "https://s3.example.test",
    "smarthome-mcp:backupRetention": "7d",
    "smarthome-mcp:backupSchedule": "0 30 1 * * *",
    "smarthome-mcp:mcpOAuthAccessTokenTtl": "259200",
    "smarthome-mcp:mcpOAuthRefreshTokenTtl": "86400",
    "smarthome-mcp:mcpOAuthRefreshFamilyTtl": "2592000",
    "smarthome-mcp:mcpOAuthCodeTtl": "300",
    "smarthome-mcp:mcpOAuthCimdTrustedPrivateOrigins":
      '["https://waltr.internal.example"]',
    "smarthome-mcp:mcpOAuthWrappingKeyVersions": '["v1"]',
    "smarthome-mcp:mcpOAuthActiveWrappingKeyVersion": "v1",
  });
  process.env.PULUMI_CONFIG_SECRET_KEYS = JSON.stringify([]);
  process.env.HOME_ASSISTANT_URL = "https://home-assistant.example.test";
  process.env.HOME_ASSISTANT_TOKEN = "test-home-assistant-token";
  process.env.HOME_ASSISTANT_SSH_PASSWORD = "test-home-assistant-ssh-password";
  process.env.HOME_ASSISTANT_SSH_HOST_PUBLIC_KEY =
    "ssh-ed25519 test-home-assistant-host-public-key";

  await assert.rejects(runProgram("plaintext", []), /requires Pulumi secret/);
  await runProgram("seed", seeded);
  await runProgram("retained", retained);
  program = await runProgram("default", resources);
});

async function runProgram(
  mode: "plaintext" | "seed" | "retained" | "default",
  records: ResourceRecord[],
): Promise<typeof import("./index")> {
  const config = JSON.parse(process.env.PULUMI_CONFIG!);
  if (mode === "seed" || mode === "plaintext") config[policyKey] = testPolicy;
  const secretKeys = mode === "seed" ? [policyKey] : [];
  process.env.PULUMI_CONFIG_SECRET_KEYS = JSON.stringify(secretKeys);
  await pulumi.runtime.setMocks(
    {
      newResource: (args) => {
        records.push({
          type: args.type,
          name: args.name,
          inputs: args.inputs,
        });
        const outputs: Record<string, unknown> = { ...args.inputs };
        if (args.type === "random:index/randomBytes:RandomBytes") {
          outputs.base64 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
        }
        if (args.type === "random:index/randomPassword:RandomPassword") {
          outputs.result = "test-client-secret";
        }
        if (args.type === "tls:index/privateKey:PrivateKey") {
          outputs.privateKeyPem = "test-private-key";
        }
        if (args.type === "tls:index/selfSignedCert:SelfSignedCert") {
          outputs.certPem = "test-certificate";
        }
        if (args.type === "pulumi:index:Stash") {
          outputs.output = mode === "retained" && args.name === "household-policy"
            ? seeded.find((entry) => entry.name === args.name)!.inputs.input
            : args.inputs.input;
        }
        if (
          args.type === "authentik:index/certificateKeyPair:CertificateKeyPair"
        ) {
          outputs.id = "signing-key";
        }
        if (args.name === "smarthome-mcp-backups-generated-config") {
          outputs.data = { BUCKET_NAME: "test-backup-bucket" };
        }
        if (args.name === "smarthome-mcp-postgres-generated-app") {
          outputs.data = {
            username: Buffer.from("app").toString("base64"),
            password: Buffer.from("password").toString("base64"),
          };
        }
        return { id: `${args.name}-id`, state: outputs };
      },
      call: (args) => {
        if (mode === "default") {
          calls.push({ type: args.token, name: args.token, inputs: args.inputs });
        }
        return {
          ...args.inputs,
          id: "lookup-id",
          propertyMappingProviderScopeId: "mapping-id",
          data: {
            BUCKET_NAME: "test-backup-bucket",
            username: Buffer.from("app").toString("base64"),
            password: Buffer.from("password").toString("base64"),
          },
        };
      },
    },
    "smarthome-mcp",
    "test",
    false,
  );
  pulumi.runtime.setAllConfig(config, secretKeys);
  try {
    return await import(`./index.ts?policy=${mode}`);
  } finally {
    await pulumi.runtime.disconnect();
  }
}

after(() => {
  restoreEnv("PULUMI_CONFIG", previousConfig);
  restoreEnv("PULUMI_CONFIG_SECRET_KEYS", previousSecretKeys);
  restoreEnv("HOME_ASSISTANT_URL", previousHomeAssistantUrl);
  restoreEnv("HOME_ASSISTANT_TOKEN", previousHomeAssistantToken);
  restoreEnv("HOME_ASSISTANT_SSH_PASSWORD", previousHomeAssistantSshPassword);
  restoreEnv(
    "HOME_ASSISTANT_SSH_HOST_PUBLIC_KEY",
    previousHomeAssistantSshHostPublicKey,
  );
});

describe("configuration policy", () => {
  test("validates policy size and structure without disclosing invalid JSON", () => {
    const revoked = '{"revision":2,"bindings":[]}';
    assert.equal(validatePolicyJson(revoked), revoked);
    for (const value of [
      "", "private-test-invalid", null, "null", false, "{}",
      '{"revision":0,"bindings":[]}', '{"revision":1,"bindings":{}}',
      '{"revision":1,"bindings":[],"extra":"private-test-invalid"}',
      JSON.stringify({ revision: 1, bindings: ["é".repeat(524288)] }),
    ]) {
      assert.throws(() => validatePolicyJson(value), {
        message: "policyJson must be a JSON policy up to 1 MiB with a positive revision and bindings array",
      });
    }
  });

  test("validates selective policy membership before seeding or reusing a Stash", () => {
    const { revision, bindings, scopedClients } = JSON.parse(testPolicy);
    const binding = bindings[0];
    const legacy = { ...binding, legacy: true, permissions: [] };
    for (const policy of [
      { revision, bindings },
      { revision, bindings: [legacy] },
      { revision, scopedClients, bindings },
      { revision, scopedClients: [...scopedClients, "other"], bindings: [] },
    ]) {
      const text = JSON.stringify(policy);
      assert.equal(validatePolicyJson(text), text);
    }
    for (const policy of [
      ...[null, false, [], "client", [1], [null], [""], [" "], ["client "], ["*"],
        ["private-test-client", "private-test-client"]].map((ids) => ({
        revision, bindings: [], scopedClients: ids,
      })),
      { revision, scopedClients, bindings: [legacy] },
      { revision, scopedClients: ["other"], bindings },
      { revision, scopedClients, bindings: [binding, binding] },
      { revision, scopedClients, bindings: [{ ...binding, expires_at: "invalid" }] },
      { revision, scopedClients, bindings: [{ ...binding, permissions: [null] }] },
      { revision, scopedClients, bindings: [{ ...binding, legacy: "false" }] },
      { revision, scopedClients, bindings: [null] },
      { revision, scopedClients, bindings: [{}] },
    ]) {
      assert.throws(() => validatePolicyJson(JSON.stringify(policy)), {
        message: "policyJson must be a JSON policy up to 1 MiB with a positive revision and bindings array",
      });
    }
  });

  test("accepts only immutable sha256 image references", () => {
    const digest = `registry.example.test/app@sha256:${"b".repeat(64)}`;
    assert.equal(requireImmutableImage(digest), digest);
    assert.throws(() => requireImmutableImage("registry.example.test/app:main"));
    assert.throws(() => requireImmutableImage("registry.example.test/app@sha256:abc"));
  });

  test("validates HTTPS origins and versioned wrapping keys", () => {
    assert.equal(
      validateHttpsOrigin("https://auth.example.test/", "auth"),
      "https://auth.example.test",
    );
    assert.throws(() => validateHttpsOrigin("http://auth.example.test", "auth"));
    assert.throws(() => validateHttpsOrigin("https://auth.example.test/path", "auth"));
    assert.doesNotThrow(() => validateWrappingKeyVersions(["v1"], "v1"));
    assert.throws(() => validateWrappingKeyVersions([], "v1"));
    assert.throws(() => validateWrappingKeyVersions(["v1", "v1"], "v1"));
    assert.throws(() => validateWrappingKeyVersions(["v1"], "v2"));
  });

  test("defines targets without images or deployment secrets", () => {
    const preview = stackFile("preview");
    const production = stackFile("prod");
    assert.match(preview, /^\s*smarthome-mcp:namespace: smarthome-mcp-preview$/m);
    assert.match(
      preview,
      /^\s*smarthome-mcp:hostname: preview-smarthome-mcp\.holdenitdown\.net$/m,
    );
    assert.match(production, /^\s*smarthome-mcp:namespace: smarthome-mcp$/m);
    assert.match(
      production,
      /^\s*smarthome-mcp:hostname: smarthome-mcp\.holdenitdown\.net$/m,
    );
    assert.match(preview, /^\s*smarthome-mcp:protectData: (?:"false"|false)$/m);
    assert.match(production, /^\s*smarthome-mcp:protectData: (?:"true"|true)$/m);
    assert.match(production, /^\s*smarthome-mcp:databaseStorageSize: 20Gi$/m);
    assert.match(production, /^\s*smarthome-mcp:backupRetention: 30d$/m);
    assert.match(
      preview,
      /^\s*smarthome-mcp:homeAssistantSshHost: 172\.16\.1\.10$/m,
    );
    assert.match(
      preview,
      /^\s*smarthome-mcp:homeAssistantSshPort: "2200"$/m,
    );
    assert.match(
      preview,
      /^\s*smarthome-mcp:homeAssistantSshUsername: root$/m,
    );
    assert.match(
      preview,
      /^\s*smarthome-mcp:homeAssistantSshConfigRoot: \/homeassistant$/m,
    );
    assert.match(
      preview,
      /^\s*smarthome-mcp:homeAssistantSshEgressCidr: 172\.16\.1\.10\/32$/m,
    );
    assert.match(
      production,
      /^\s*smarthome-mcp:homeAssistantSshHost: 172\.16\.1\.10$/m,
    );
    assert.match(
      production,
      /^\s*smarthome-mcp:homeAssistantSshPort: "2200"$/m,
    );
    assert.match(
      production,
      /^\s*smarthome-mcp:homeAssistantSshUsername: root$/m,
    );
    assert.match(
      production,
      /^\s*smarthome-mcp:homeAssistantSshConfigRoot: \/homeassistant$/m,
    );
    assert.match(
      production,
      /^\s*smarthome-mcp:homeAssistantSshEgressCidr: 172\.16\.1\.10\/32$/m,
    );
    for (const stack of [preview, production]) {
      assert.match(stack, /^\s*kubernetes:context: pantheon$/m);
      assert.match(
        stack,
        /^\s*smarthome-mcp:mcpOAuthAccessTokenTtl: "259200"$/m,
      );
      assert.doesNotMatch(stack, /^\s*smarthome-mcp:image:/m);
      assert.doesNotMatch(stack, /^\s*smarthome-mcp:policyJson:/m);
      assert.doesNotMatch(
        stack,
        /(?:password|secret|privateKey|accessKeyId|HOME_ASSISTANT_(?:TOKEN|SSH_PASSWORD|SSH_HOST_PUBLIC_KEY))\s*:/i,
      );
      assert.match(
        stack,
        /^\s*smarthome-mcp:mcpOAuthWrappingKeyVersions: \[v1\]$/m,
      );
    }
  });

  test("protects all process-seeded Home Assistant Stashes", () => {
    const stashes = resources.filter(
      (candidate) => candidate.type === "pulumi:index:Stash" &&
        candidate.name.startsWith("home-assistant-"),
    );
    assert.equal(stashes.length, 4);
    const url = stashes.find((stash) => stash.name === "home-assistant-url");
    const token = stashes.find((stash) => stash.name === "home-assistant-token");
    const sshPassword = stashes.find(
      (stash) => stash.name === "home-assistant-ssh-password",
    );
    const sshHostPublicKey = stashes.find(
      (stash) => stash.name === "home-assistant-ssh-host-public-key",
    );
    assert.ok(url);
    assert.ok(token);
    assert.ok(sshPassword);
    assert.ok(sshHostPublicKey);
    const urlInput = url.inputs.input as Record<string, unknown>;
    const tokenInput = token.inputs.input as Record<string, unknown>;
    const sshPasswordInput = sshPassword.inputs.input as Record<string, unknown>;
    const sshHostPublicKeyInput = sshHostPublicKey.inputs.input as Record<
      string,
      unknown
    >;
    assert.equal(urlInput.value, "https://home-assistant.example.test");
    assert.equal(tokenInput.value, "test-home-assistant-token");
    assert.equal(sshPasswordInput.value, "test-home-assistant-ssh-password");
    assert.equal(
      sshHostPublicKeyInput.value,
      "ssh-ed25519 test-home-assistant-host-public-key",
    );
    assert.equal(Object.keys(urlInput).length, 2);
    assert.equal(Object.keys(tokenInput).length, 2);
    assert.equal(Object.keys(sshPasswordInput).length, 2);
    assert.equal(Object.keys(sshHostPublicKeyInput).length, 2);

    const source = readFileSync(join(__dirname, "index.ts"), "utf8");
    assert.equal((source.match(/new pulumi\.Stash/g) ?? []).length, 5);
    assert.equal((source.match(/protect:\s*true/g) ?? []).length, 4);
    assert.match(
      source,
      /process\.env\.HOME_ASSISTANT_SSH_PASSWORD \?\? unseededStashValue/,
    );
    assert.match(
      source,
      /process\.env\.HOME_ASSISTANT_SSH_HOST_PUBLIC_KEY \?\? unseededStashValue/,
    );
    assert.match(
      source,
      /HOME_ASSISTANT_SSH_PASSWORD stash must be seeded before deployment/,
    );
    assert.match(
      source,
      /HOME_ASSISTANT_SSH_HOST_PUBLIC_KEY stash must be seeded before deployment/,
    );
  });
});

describe("standalone resource topology", () => {
  test("leaves legacy grants unchanged before the first policy seed", () => {
    const stash = resource("pulumi:index:Stash", "household-policy");
    assert.ok(isSecret(stash.inputs.input));
    assert.equal(unwrapSecrets(stash.inputs.input), false);
    assert.equal(resources.some((r) => r.name === "smarthome-mcp-policy"), false);
    assert.doesNotMatch(
      JSON.stringify(resource("kubernetes:apps/v1:Deployment", "smarthome-mcp")),
      /SMARTHOME_MCP_POLICY_FILE|household-policy|smarthome-mcp-policy/,
    );
    assert.equal(environment().SMARTHOME_MCP_POLICY_FILE, undefined);
  });

  for (const [mode, records] of [["seed", seeded], ["retained", retained]] as const) {
    test(`mounts only the private policy file on ${mode} deploys`, () => {
      const stash = records.find((r) => r.name === "household-policy")!;
      assert.ok(isSecret(stash.inputs.input));
      assert.equal(unwrapSecrets(stash.inputs.input), mode === "seed" ? testPolicy : false);
      const secret = records.find((r) => r.name === "smarthome-mcp-policy")!;
      assert.equal(secret.type, "kubernetes:core/v1:Secret");
      assert.equal((secret.inputs.metadata as any).namespace, "smarthome-mcp-test");
      assert.ok(isSecret(secret.inputs.stringData));
      assert.deepEqual(unwrapSecrets(secret.inputs.stringData), { "policy.json": testPolicy });
      const deployment = records.find((r) => r.type === "kubernetes:apps/v1:Deployment")!;
      const pod = (unwrapSecrets(deployment.inputs.spec) as any).template.spec;
      const container = pod.containers[0];
      assert.deepEqual(container.envFrom, [{ secretRef: { name: "smarthome-mcp-app" } }]);
      assert.deepEqual(container.env.filter((e: any) => e.name === "SMARTHOME_MCP_POLICY_FILE"), [{
        name: "SMARTHOME_MCP_POLICY_FILE",
        value: "/var/run/secrets/smarthome-mcp/policy/policy.json",
      }]);
      assert.deepEqual(container.volumeMounts.find((v: any) => v.name === "household-policy"), {
        name: "household-policy",
        mountPath: "/var/run/secrets/smarthome-mcp/policy",
        readOnly: true,
      });
      assert.deepEqual(pod.volumes.find((v: any) => v.name === "household-policy").secret, {
        secretName: "smarthome-mcp-policy",
        defaultMode: 0o440,
        items: [{ key: "policy.json", path: "policy.json", mode: 0o440 }],
      });
      for (const record of records) {
        const inputs = { ...record.inputs };
        if (record === stash) delete inputs.input;
        if (record === secret) delete inputs.stringData;
        assert.doesNotMatch(JSON.stringify(inputs), /private-test-|light\.example/);
      }
    });
  }

  test("creates the namespace and protected CNPG database backups", () => {
    assert.equal(
      resource("kubernetes:core/v1:Namespace", "smarthome-mcp-namespace").inputs
        .metadata != null,
      true,
    );
    const bucket = resourceByName("smarthome-mcp-backups-bucket");
    assert.equal(bucket.inputs.kind, "ObjectBucketClaim");
    assert.equal((bucket.inputs.spec as any).storageClassName, "test-bucket");

    const cluster = resourceByName("smarthome-mcp-postgres");
    assert.equal(cluster.inputs.kind, "Cluster");
    const clusterSpec = cluster.inputs.spec as any;
    assert.equal(clusterSpec.storage.storageClass, "test-storage");
    assert.equal(clusterSpec.storage.size, "2Gi");
    assert.equal(clusterSpec.backup.retentionPolicy, "7d");
    assert.equal(
      clusterSpec.backup.barmanObjectStore.destinationPath,
      "s3://test-backup-bucket/database",
    );
    assert.deepEqual(clusterSpec.backup.barmanObjectStore.s3Credentials, {
      accessKeyId: {
        name: "smarthome-mcp-backups",
        key: "AWS_ACCESS_KEY_ID",
      },
      secretAccessKey: {
        name: "smarthome-mcp-backups",
        key: "AWS_SECRET_ACCESS_KEY",
      },
    });

    const database = resourceByName("smarthome-mcp-database").inputs;
    assert.equal(database.kind, "Database");
    assert.equal((database.spec as any).name, "smarthome_mcp");
    const backup = resourceByName("smarthome-mcp-postgres-backup").inputs;
    assert.equal(backup.kind, "ScheduledBackup");
    assert.equal((backup.spec as any).schedule, "0 30 1 * * *");
    assert.equal((backup.spec as any).method, "barmanObjectStore");
  });

  test("creates one strict confidential Authentik browser application", () => {
    const oauthProviders = resources.filter(
      (candidate) =>
        candidate.type === "authentik:index/providerOauth2:ProviderOauth2",
    );
    assert.equal(oauthProviders.length, 1);
    const provider = oauthProviders[0].inputs;
    assert.equal(provider.clientType, "confidential");
    assert.notEqual(provider.clientSecret, undefined);
    assert.deepEqual(provider.propertyMappings, [
      "lookup-id",
      "lookup-id",
      "lookup-id",
    ]);
    assert.deepEqual(
      calls
        .filter((call) =>
          String(call.inputs.managed).startsWith(
            "goauthentik.io/providers/oauth2/scope-",
          ),
        )
        .map((call) => call.inputs.managed)
        .sort(),
      [
        "goauthentik.io/providers/oauth2/scope-email",
        "goauthentik.io/providers/oauth2/scope-openid",
        "goauthentik.io/providers/oauth2/scope-profile",
      ],
    );
    assert.deepEqual(provider.allowedRedirectUris, [
      {
        matching_mode: "strict",
        url: "https://smarthome-mcp.example.test/oidc/callback",
      },
    ]);
    assert.equal(
      resources.some((candidate) => candidate.name.includes("native")),
      false,
    );
  });

  test("keeps runtime credentials and hosted OAuth settings in Secrets", () => {
    const app = environment();
    assert.match(app.SMARTHOME_MCP_DATABASE_URL as string, /sslmode=verify-full/);
    assert.match(
      app.SMARTHOME_MCP_DATABASE_URL as string,
      /sslrootcert=%2Fvar%2Frun%2Fsecrets%2Fsmarthome-mcp%2Fpostgres%2Fca\.crt/,
    );
    assert.equal(
      app.SMARTHOME_MCP_OIDC_ISSUER,
      "https://auth.example.test/application/o/smarthome-mcp-test-browser/",
    );
    assert.equal(app.SMARTHOME_MCP_OIDC_CLIENT_SECRET, "test-client-secret");
    assert.equal(app.SMARTHOME_MCP_OIDC_SCOPES, "openid profile email");
    assert.equal(app.SMARTHOME_MCP_OAUTH_ISSUER, "https://smarthome-mcp.example.test/oauth");
    assert.equal(app.SMARTHOME_MCP_OAUTH_RESOURCE, "https://smarthome-mcp.example.test/mcp");
    assert.equal(app.SMARTHOME_MCP_OAUTH_REQUIRED_SCOPE, "mcp:use");
    assert.equal(app.SMARTHOME_MCP_OAUTH_ACCESS_TOKEN_TTL, "259200");
    assert.equal(app.SMARTHOME_MCP_OAUTH_CODE_TTL, "300");
    assert.equal(app.SMARTHOME_MCP_OAUTH_REFRESH_TOKEN_TTL, "86400");
    assert.equal(app.SMARTHOME_MCP_OAUTH_REFRESH_FAMILY_TTL, "2592000");
    assert.equal(app.SMARTHOME_MCP_OAUTH_ALLOW_DCR, "true");
    assert.equal(app.SMARTHOME_MCP_OAUTH_ALLOW_CIMD, "true");
    assert.equal(
      app.SMARTHOME_MCP_OAUTH_CIMD_TRUSTED_PRIVATE_ORIGINS,
      "https://waltr.internal.example",
    );
    assert.equal(app.SMARTHOME_MCP_OAUTH_ALLOW_LOOPBACK_REDIRECTS, "true");
    assert.equal(
      app.SMARTHOME_MCP_OAUTH_WRAPPING_KEYS_FILE,
      "/var/run/secrets/smarthome-mcp/oauth/keyring.json",
    );
    assert.equal(
      app.SMARTHOME_MCP_HOME_ASSISTANT_URL,
      "https://home-assistant.example.test",
    );
    assert.equal(
      app.SMARTHOME_MCP_HOME_ASSISTANT_TOKEN,
      "test-home-assistant-token",
    );
    assert.equal(app.SMARTHOME_MCP_HOME_ASSISTANT_ALLOW_INSECURE_HTTP, "false");
    assert.equal(app.SMARTHOME_MCP_HOME_ASSISTANT_SSH_HOST, "172.16.1.10");
    assert.equal(app.SMARTHOME_MCP_HOME_ASSISTANT_SSH_PORT, "2200");
    assert.equal(app.SMARTHOME_MCP_HOME_ASSISTANT_SSH_USERNAME, "root");
    assert.equal(
      app.SMARTHOME_MCP_HOME_ASSISTANT_SSH_CONFIG_ROOT,
      "/homeassistant",
    );
    assert.equal(
      app.SMARTHOME_MCP_HOME_ASSISTANT_SSH_PASSWORD_FILE,
      "/var/run/secrets/smarthome-mcp/home-assistant-ssh/password",
    );
    assert.equal(
      app.SMARTHOME_MCP_HOME_ASSISTANT_SSH_HOST_PUBLIC_KEY_FILE,
      "/var/run/secrets/smarthome-mcp/home-assistant-ssh/host_public_key",
    );
    assert.equal(app.SMARTHOME_MCP_HOME_ASSISTANT_SSH_PASSWORD, undefined);
    assert.equal(app.SMARTHOME_MCP_HOME_ASSISTANT_SSH_HOST_PUBLIC_KEY, undefined);
    assert.equal(app.SMARTHOME_MCP_DEPLOYMENT_ENVIRONMENT, "test");
    assert.equal(app.SMARTHOME_MCP_SERVICE_NAMESPACE, "smarthome");
    assert.equal(
      app.SMARTHOME_MCP_PYROSCOPE_URL,
      "https://telemetry.holdenitdown.net:4040",
    );
    assert.equal(
      app.OTEL_EXPORTER_OTLP_ENDPOINT,
      "https://telemetry.holdenitdown.net:4318",
    );
    assert.equal(app.OTEL_EXPORTER_OTLP_PROTOCOL, "http/protobuf");
    assert.equal(app.OTEL_SERVICE_NAME, "smarthome-mcp");
    assert.equal(
      app.OTEL_RESOURCE_ATTRIBUTES,
      "service.namespace=smarthome,deployment.environment.name=test",
    );

    for (const candidate of resources.filter(
      (entry) =>
        entry.type !== "kubernetes:core/v1:Secret" &&
        entry.type !== "pulumi:index:Stash",
    )) {
      assert.doesNotMatch(
        JSON.stringify(candidate.inputs),
        /SMARTHOME_MCP_(?:DATABASE_URL|OIDC_CLIENT_SECRET|HOME_ASSISTANT_TOKEN)/,
      );
      assert.doesNotMatch(
        JSON.stringify(candidate.inputs),
        /test-home-assistant-token/,
      );
    }
  });

  test("keeps SSH credentials only in protected Stashes and a file Secret", () => {
    const sshSecret = resource(
      "kubernetes:core/v1:Secret",
      "smarthome-mcp-home-assistant-ssh",
    );
    assert.ok(isSecret(sshSecret.inputs.stringData));
    assert.deepEqual(unwrapSecrets(sshSecret.inputs.stringData), {
      password: "test-home-assistant-ssh-password",
      host_public_key: "ssh-ed25519 test-home-assistant-host-public-key",
    });

    for (const value of [
      "test-home-assistant-ssh-password",
      "ssh-ed25519 test-home-assistant-host-public-key",
    ]) {
      assert.deepEqual(
        resources
          .filter((candidate) => JSON.stringify(candidate.inputs).includes(value))
          .map((candidate) => candidate.name)
          .sort(),
        [
          value.includes("password")
            ? "home-assistant-ssh-password"
            : "home-assistant-ssh-host-public-key",
          "smarthome-mcp-home-assistant-ssh",
        ].sort(),
      );
    }

    const app = environment();
    assert.doesNotMatch(
      JSON.stringify(app),
      /test-home-assistant-ssh-password|ssh-ed25519 test-home-assistant-host-public-key/,
    );
  });

  test("creates a versioned 32-byte keyring with checksum rollout", () => {
    const randomBytes = resource(
      "random:index/randomBytes:RandomBytes",
      "smarthome-mcp-oauth-wrapping-key-v1",
    );
    assert.equal(randomBytes.inputs.length, 32);
    const keyringSecret = resource(
      "kubernetes:core/v1:Secret",
      "smarthome-mcp-oauth-wrapping-keys",
    );
    assert.ok(isSecret(keyringSecret.inputs.stringData));
    const data = unwrapSecrets(keyringSecret.inputs.stringData) as Record<
      string,
      string
    >;
    const keyring = JSON.parse(data["keyring.json"]);
    assert.equal(keyring.schema_version, 1);
    assert.equal(keyring.active, "v1");
    assert.deepEqual(keyring.keys.map((key: any) => key.id), ["v1"]);

    const deployment = resource(
      "kubernetes:apps/v1:Deployment",
      "smarthome-mcp",
    );
    const podTemplate = (unwrapSecrets(deployment.inputs.spec) as any).template;
    assert.notEqual(
      podTemplate.metadata.annotations[
        "smarthome-mcp.holdenitdown.net/wrapping-key-checksum"
      ],
      undefined,
    );
    assert.deepEqual(
      podTemplate.spec.containers[0].volumeMounts.find(
        (mount: any) => mount.name === "oauth-wrapping-keys",
      ),
      {
        name: "oauth-wrapping-keys",
        mountPath: "/var/run/secrets/smarthome-mcp/oauth",
        readOnly: true,
      },
    );
  });

  test("hardens the one-replica Recreate workload and configures probes", () => {
    const deployment = resource(
      "kubernetes:apps/v1:Deployment",
      "smarthome-mcp",
    );
    const spec = unwrapSecrets(deployment.inputs.spec) as any;
    assert.equal(spec.replicas, 1);
    assert.equal(spec.strategy.type, "Recreate");
    assert.equal(
      deployment.inputs.metadata &&
        (deployment.inputs.metadata as any).annotations[
          "secret.reloader.stakater.com/reload"
        ],
      "smarthome-mcp-app,smarthome-mcp-oauth-wrapping-keys,smarthome-mcp-home-assistant-ssh",
    );
    const pod = spec.template.spec;
    assert.deepEqual(spec.template.metadata.annotations, {
      "smarthome-mcp.holdenitdown.net/wrapping-key-checksum":
        spec.template.metadata.annotations[
          "smarthome-mcp.holdenitdown.net/wrapping-key-checksum"
        ],
      "resource.opentelemetry.io/service.name": "smarthome-mcp",
      "resource.opentelemetry.io/service.namespace": "smarthome",
      "resource.opentelemetry.io/deployment.environment.name": "test",
    });
    assert.equal(pod.automountServiceAccountToken, false);
    assert.equal(pod.securityContext.runAsUser, 65532);
    assert.equal(pod.securityContext.runAsGroup, 65532);
    assert.equal(pod.securityContext.seccompProfile.type, "RuntimeDefault");
    const container = pod.containers[0];
    assert.match(container.image, /@sha256:[a-f0-9]{64}$/);
    assert.equal(container.ports[0].containerPort, 14334);
    assert.deepEqual(container.envFrom, [
      { secretRef: { name: "smarthome-mcp-app" } },
    ]);
    assert.deepEqual(container.env, [
      {
        name: "SMARTHOME_MCP_K8S_NAMESPACE",
        valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } },
      },
      {
        name: "SMARTHOME_MCP_K8S_POD_NAME",
        valueFrom: { fieldRef: { fieldPath: "metadata.name" } },
      },
      {
        name: "SMARTHOME_MCP_K8S_POD_UID",
        valueFrom: { fieldRef: { fieldPath: "metadata.uid" } },
      },
    ]);
    assert.equal(container.securityContext.allowPrivilegeEscalation, false);
    assert.equal(container.securityContext.readOnlyRootFilesystem, true);
    assert.deepEqual(container.securityContext.capabilities.drop, ["ALL"]);
    assert.equal(container.startupProbe.httpGet.path, "/health");
    assert.equal(container.livenessProbe.httpGet.path, "/health");
    assert.equal(container.readinessProbe.httpGet.path, "/ready");
    assert.deepEqual(container.resources, {
      requests: { cpu: "50m", memory: "64Mi" },
      limits: { cpu: "500m", memory: "256Mi" },
    });
    assert.deepEqual(
      container.volumeMounts.find(
        (mount: any) => mount.name === "home-assistant-ssh",
      ),
      {
        name: "home-assistant-ssh",
        mountPath: "/var/run/secrets/smarthome-mcp/home-assistant-ssh",
        readOnly: true,
      },
    );
    assert.equal(pod.securityContext.fsGroup, 65532);
    const sshVolume = pod.volumes.find(
      (volume: any) => volume.name === "home-assistant-ssh",
    );
    assert.equal(sshVolume.secret.secretName, "smarthome-mcp-home-assistant-ssh");
    assert.equal(sshVolume.secret.defaultMode, 0o440);
    assert.deepEqual(sshVolume.secret.items, [
      { key: "password", path: "password", mode: 0o440 },
      {
        key: "host_public_key",
        path: "host_public_key",
        mode: 0o440,
      },
    ]);
  });

  test("allows existing egress plus only the exact Home Assistant SSH endpoint", () => {
    const policy = resource(
      "kubernetes:networking.k8s.io/v1:NetworkPolicy",
      "smarthome-mcp-egress",
    );
    const spec = policy.inputs.spec as any;
    assert.deepEqual(spec.policyTypes, ["Egress"]);
    assert.deepEqual(spec.egress, [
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
            namespaceSelector: {
              matchLabels: { "kubernetes.io/metadata.name": "ingress" },
            },
            podSelector: {
              matchLabels: {
                "app.kubernetes.io/name": "traefik",
                "app.kubernetes.io/instance":
                  "cluster-ingress-ingress-chart-ingress",
              },
            },
          },
        ],
        ports: [{ port: 8443, protocol: "TCP" }],
      },
      {
        to: [
          {
            podSelector: {
              matchLabels: { "cnpg.io/cluster": "smarthome-mcp-postgres" },
            },
          },
        ],
        ports: [{ port: 5432, protocol: "TCP" }],
      },
      {
        to: [{ ipBlock: { cidr: "172.16.1.10/32" } }],
        ports: [{ port: 2200, protocol: "TCP" }],
      },
    ]);
  });

  test("creates the ClusterIP service and streaming Gateway API route", () => {
    const service = resource("kubernetes:core/v1:Service", "smarthome-mcp");
    assert.equal((service.inputs.spec as any).type, "ClusterIP");
    assert.equal((service.inputs.spec as any).ports[0].port, 14334);
    assert.equal((service.inputs.spec as any).ports[0].appProtocol, undefined);
    const route = resourceByName("smarthome-mcp-route").inputs;
    assert.equal(route.kind, "HTTPRoute");
    assert.deepEqual((route.spec as any).parentRefs[0], {
      group: "gateway.networking.k8s.io",
      kind: "Gateway",
      name: "default-gateway",
      namespace: "ingress",
    });
    assert.deepEqual((route.spec as any).hostnames, [
      "smarthome-mcp.example.test",
    ]);
    assert.equal((route.spec as any).rules[0].timeouts.request, "0s");
  });

  test("exports only secret-safe discovery and location values", () => {
    assert.deepEqual(Object.keys(program).sort(), [
      "mcpOAuthIssuer",
      "mcpOAuthJwksUrl",
      "mcpOAuthMetadataUrl",
      "mcpOAuthResource",
      "namespaceNameOutput",
      "publicUrlOutput",
    ]);
    const source = readFileSync(join(__dirname, "index.ts"), "utf8");
    assert.doesNotMatch(source, /export const .*?(?:token|password|secret|key)/i);
  });

  const appTest = process.env.APP_SOURCE_DIR ? test : test.skip;
  appTest("publishes the preview image without deployment credentials", () => {
    const pipeline = readFileSync(
      join(process.env.APP_SOURCE_DIR!, ".tekton", "smarthome-mcp-preview.yaml"),
      "utf8",
    );
    assert.doesNotMatch(pipeline, /policyJson|VAULT_TOKEN|BAO_TOKEN|serviceAccountToken:/i);
    assert.doesNotMatch(pipeline, /service-pulumi-up|deploy-preview|openbao-enabled|authentik-enabled/);
    assert.match(pipeline, /name: published-images/);
    assert.match(pipeline, /\{"image":"\$\(tasks\.create-manifest\.results\.image\)"\}/);
  });

  test("trusts only the environment-specific Waltr CIMD origin", () => {
    for (const [stack, origin] of [
      ["preview", "https://preview-waltr.holdenitdown.net"],
      ["prod", "https://waltr.holdenitdown.net"],
    ] as const) {
      const origins = stackFile(stack).match(
        /smarthome-mcp:mcpOAuthCimdTrustedPrivateOrigins:\n((?:    - .*\n)+)/,
      );
      assert.equal(origins?.[1], `    - ${origin}\n`, stack);
    }
  });

  test("removes obsolete release and OpenBao source", () => {
    for (const file of [
      "index.ts",
      "package.json",
      "bun.lock",
      "Pulumi.preview.yaml",
      "Pulumi.prod.yaml",
    ]) {
      const source = readFileSync(join(__dirname, file), "utf8");
      assert.doesNotMatch(
        source,
        /@pulumi\/vault|releaseInfrastructureEnabled|openbao|smarthome-mcp-release-v1/i,
      );
    }
  });
});

function resource(type: string, name: string): ResourceRecord {
  const match = [...resources].reverse().find(
    (candidate) => candidate.type === type && candidate.name === name,
  );
  if (!match) throw new Error(`missing mocked resource ${type}::${name}`);
  return match;
}

function resourceByName(name: string): ResourceRecord {
  const match = [...resources]
    .reverse()
    .find((candidate) => candidate.name === name);
  if (!match) throw new Error(`missing mocked resource ${name}`);
  return match;
}

function environment(): Record<string, unknown> {
  const appSecret = resource("kubernetes:core/v1:Secret", "smarthome-mcp-app");
  assert.ok(isSecret(appSecret.inputs.stringData));
  return unwrapSecrets(appSecret.inputs.stringData) as Record<string, unknown>;
}

function isSecret(value: unknown): boolean {
  return Boolean(
    value &&
      typeof value === "object" &&
      Object.keys(value as object).some((key) => key.startsWith("4dabf181")),
  );
}

function unwrapSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unwrapSecrets);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (isSecret(record) && "value" in record) return unwrapSecrets(record.value);
  return Object.fromEntries(
    Object.entries(record).map(([key, entry]) => [key, unwrapSecrets(entry)]),
  );
}

function stackFile(stack: "preview" | "prod"): string {
  return readFileSync(join(__dirname, `Pulumi.${stack}.yaml`), "utf8");
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
