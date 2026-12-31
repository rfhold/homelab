import assert from "node:assert/strict";
import { before, test } from "node:test";
import * as pulumi from "@pulumi/pulumi";
import { callback, httpsOrigin, ingressCidr, recallImage, validateClients, validateTarget } from "./policy";

const resources: pulumi.runtime.MockResourceArgs[] = [];
const image = `cr.holdenitdown.net/rfhold/recall@sha256:${"a".repeat(64)}`;
const mcpCallback = "http://127.0.0.1:19876/mcp/oauth/callback";
const providerIds: Record<string, string> = {
  "recall-spa": "11", "recall-mcp": "12", "recall-submit": "13",
};
const get = (name: string, type = "") => {
  const entry = resources.find(r => r.name === name && r.type.endsWith(type));
  assert.ok(entry, `${name} ${type}`);
  return entry.inputs;
};

before(async () => {
  const previous = process.env.PULUMI_CONFIG;
  process.env.PULUMI_CONFIG = JSON.stringify({
    "kubernetes:context": "pantheon", "recall:namespace": "recall", "recall:hostname": "recall.holdenitdown.net",
    "recall:image": image, "recall:authentikBaseUrl": "https://auth.holdenitdown.net",
    "recall:mcpCallback": mcpCallback, "recall:operatorGroup": "authentik Admins",
    "recall:databaseImage": `postgres@sha256:${"b".repeat(64)}`, "recall:databaseStorageSize": "20Gi",
    "recall:backupRetention": "30d", "recall:backupSchedule": "0 15 3 * * *",
    "recall:backupEndpoint": "https://s3.example.test", "recall:httpsIngressEgressCidr": "172.16.4.60/32",
  });
  try {
    await pulumi.runtime.setMocks({
      newResource(args) {
        resources.push(args);
        const state = { ...args.inputs };
        if (args.type.endsWith(":ProviderOauth2")) state.providerOauth2Id = providerIds[state.clientId];
        if (args.type.endsWith(":Application")) state.uuid = state.slug;
        if (args.type.endsWith(":RandomPassword")) state.result = `${args.name}-fixture`;
        if (args.type.endsWith(":PrivateKey")) state.privateKeyPem = "private-fixture";
        if (args.type.endsWith(":SelfSignedCert")) state.certPem = "certificate-fixture";
        if (args.name === "recall-backups-generated-config") state.data = { BUCKET_NAME: "backup-fixture" };
        if (args.name === "recall-postgres-generated-app") state.data = {
          username: Buffer.from("app").toString("base64"), password: Buffer.from("a/b").toString("base64"),
        };
        return { id: `${args.name}-id`, state };
      },
      call(args) {
        return { ...args.inputs, id: args.inputs.name ?? args.inputs.managed ?? args.inputs.slug };
      },
    }, "recall", "prod", false);
    const program = await import("./index");
    assert.deepEqual(Object.keys(program).sort(), ["mcpResource", "namespaceNameOutput", "publicUrlOutput"]);
    await pulumi.runtime.disconnect();
  } finally {
    if (previous === undefined) delete process.env.PULUMI_CONFIG;
    else process.env.PULUMI_CONFIG = previous;
  }
});

test("rejects incompatible configuration", () => {
  assert.throws(() => validateClients(["a", "b", "a"]));
  assert.throws(() => validateTarget("test", "pantheon", "recall", "recall.holdenitdown.net"));
  assert.throws(() => validateTarget("prod", "pantheon", "other", "recall.holdenitdown.net"));
  assert.throws(() => validateTarget("prod", "pantheon", "recall", "example.test"));
  for (const value of ["http://example.test", "https://user@example.test", "https://example.test/"]) {
    assert.throws(() => httpsOrigin(value));
  }
  for (const value of ["http://example.test/foo", `${mcpCallback}#bad`, "https://example.test/*"]) {
    assert.throws(() => callback(value));
  }
  assert.throws(() => ingressCidr("0.0.0.0/0"));
  assert.throws(() => recallImage(image.replace("recall", "other")));
  assert.throws(() => recallImage("cr.holdenitdown.net/rfhold/recall:main"));
});

test("restricts browser and MCP to operators and submit to its service account", () => {
  for (const [name, url] of [["recall-spa", "https://recall.holdenitdown.net/"], ["recall-mcp", mcpCallback]]) {
    const provider = get(`${name}-provider`);
    assert.equal(provider.clientType, "public");
    assert.ok(provider.clientSecret);
    assert.deepEqual(provider.allowedRedirectUris, [{ matching_mode: "strict", url }]);
    assert.equal(get(`${name}-binding`).group, "authentik Admins");
    assert.equal(get(`${name}-binding`).target, name);
    assert.ok(provider.propertyMappings.includes("recall-read-scope-id"));
  }
  assert.deepEqual(get("recall-submit-provider").propertyMappings, ["recall-submit-scope-id"]);
  assert.equal(get("recall-submit-provider").clientType, "confidential");
  assert.equal(get("recall-submit-application").metaLaunchUrl, "blank://blank");
  assert.equal(get("recall-submit-binding").policy, "recall-submit-access-id");
  assert.match(get("recall-submit-access").expression, /ak-recall-submit-client_credentials/);
  const secret = get("silverfish-recall-submit", ":Secret");
  assert.equal(secret.metadata.namespace, "silverfish");
  assert.deepEqual(secret.stringData.value ?? secret.stringData, { clientSecret: "recall-submit-secret-fixture" });
});

test("provisions CNPG, backups and secret references", () => {
  const cluster = get("recall-postgres").spec;
  assert.equal(cluster.enableSuperuserAccess, false);
  assert.deepEqual(cluster.bootstrap.initdb, { owner: "app", database: "recall" });
  assert.equal(cluster.backup.barmanObjectStore.destinationPath, "s3://backup-fixture/database");
  assert.equal(get("recall-postgres-backup").spec.immediate, true);
  const data = get("recall-server", ":Secret").stringData;
  const values = data.value ?? data;
  assert.match(values.DATABASE_URL, /app:a%2Fb@recall-postgres-rw.recall.svc:5432\/recall\?sslmode=verify-full/);
  for (const role of ["spa", "mcp", "submit"]) {
    assert.equal(values[`AUTHENTIK_${role.toUpperCase()}_SECRET`], `recall-${role}-secret-fixture`);
  }
});

test("single hardened server with internal probes and restricted ingress and egress", () => {
  const spec = get("recall", ":Deployment").spec;
  assert.equal(spec.replicas, 1);
  assert.equal(spec.strategy.type, "Recreate");
  assert.equal(spec.template.spec.automountServiceAccountToken, false);
  const container = spec.template.spec.containers[0];
  assert.equal(container.image, image);
  assert.equal(container.securityContext.readOnlyRootFilesystem, true);
  assert.equal(container.readinessProbe.httpGet.path, "/readyz");
  assert.equal(container.livenessProbe.httpGet.path, "/livez");
  const env = Object.fromEntries(container.env.map((item: { name: string }) => [item.name, item]));
  assert.equal(env.RECALL_BIND.value, "0.0.0.0:8078");
  for (const key of ["DATABASE_URL", "AUTHENTIK_SPA_SECRET", "AUTHENTIK_MCP_SECRET", "AUTHENTIK_SUBMIT_SECRET"]) {
    assert.deepEqual(env[key].valueFrom.secretKeyRef, { key, name: "recall-server" });
    assert.equal(env[key].value, undefined);
  }
  const policy = get("recall-server", ":NetworkPolicy").spec;
  assert.equal(policy.ingress[0].from[0].podSelector.matchLabels["gateway.networking.k8s.io/gateway-name"], "default-gateway");
  assert.equal(policy.egress.length, 3);
  assert.equal(policy.egress[2].to[0].ipBlock.cidr, "172.16.4.60/32");
  const [stream, ordinary] = get("recall-route").spec.rules;
  assert.equal(stream.matches[0].path.value, "/mcp");
  assert.equal(stream.timeouts.request, "0s");
  assert.equal(ordinary.timeouts.request, "30s");
  assert.equal(ordinary.matches[0].path.type, "Exact");
  assert.doesNotMatch(JSON.stringify(ordinary.matches), /livez|readyz/);
});
