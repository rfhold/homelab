import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, before, test } from "node:test";
import * as pulumi from "@pulumi/pulumi";

const previous = process.env.PULUMI_CONFIG;
const config = {
  "silverfish:namespace": "silverfish-test",
  "silverfish:hostname": "silverfish.example.test",
  "silverfish:image": `registry.example.test/silverfish@sha256:${"a".repeat(64)}`,
  "silverfish:protectData": "true",
  "silverfish:hardcoverToken": "mock-provider-token",
  "silverfish:workloadLabels": JSON.stringify({
    "rholden.dev/workload-layer": "test", "app.kubernetes.io/component": "override",
  }),
  "silverfish:databaseImage": "postgres-test",
  "silverfish:storageClass": "database",
  "silverfish:databaseStorageSize": "20Gi",
  "silverfish:bucketStorageClass": "default-bucket",
  "silverfish:backupRetention": "30d",
  "silverfish:backupSchedule": "0 45 2 * * *",
  "silverfish:s3Endpoint": "https://s3.example.test",
};
const resources = new Map<string, Record<string, any>>();
const protectedResources = new Set<string>();
const resource = (name: string) => {
  const value = resources.get(name);
  assert.ok(value, `Missing ${name}`);
  return value;
};

before(async () => {
  process.env.PULUMI_CONFIG = JSON.stringify(config);
  pulumi.runtime.setMocks({
    newResource: ({ type, name, inputs }) => {
      resources.set(`${type}:${name}`, inputs);
      const state = { ...inputs };
      if (name === "silverfish-backups-generated-config") state.data = { BUCKET_NAME: "test-bucket" };
      if (name === "silverfish-postgres-generated-app") state.data = {
        username: Buffer.from("app").toString("base64"),
        password: Buffer.from("mock@/").toString("base64"),
      };
      if (type === "random:index/randomPassword:RandomPassword") state.result = "mock-invite";
      return { id: `${name}-id`, state };
    },
    call: ({ inputs }) => inputs,
  }, "silverfish", "prod", false);
  await pulumi.runtime.runInPulumiStack(async () => {
    pulumi.runtime.registerStackTransformation(({ name, type, opts }) => {
      if (opts.protect) protectedResources.add(`${type}:${name}`);
      return undefined;
    });
    await import("./index");
  });
  await pulumi.runtime.disconnect();
});

after(() => {
  if (previous === undefined) delete process.env.PULUMI_CONFIG;
  else process.env.PULUMI_CONFIG = previous;
});

test("rejects a missing image or mutable tag before provisioning", () => {
  for (const image of [undefined, "registry.example.test/silverfish:latest"]) {
    const result = spawnSync(process.execPath, ["-e", 'import("./index.ts")'], {
      cwd: __dirname, encoding: "utf8",
      env: { ...process.env, PULUMI_CONFIG: JSON.stringify({ ...config, "silverfish:image": image }) },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /silverfish:image/);
  }
});

test("protects the namespace, database, backups and invite", () => {
  for (const key of [
    "kubernetes:core/v1:Namespace:silverfish-namespace",
    "kubernetes:objectbucket.io/v1alpha1:ObjectBucketClaim:silverfish-backups",
    "kubernetes:postgresql.cnpg.io/v1:Cluster:silverfish-postgres",
    "kubernetes:postgresql.cnpg.io/v1:ScheduledBackup:silverfish-postgres-backup",
    "random:index/randomPassword:RandomPassword:silverfish-invite",
    "kubernetes:core/v1:Secret:silverfish-invite",
    "kubernetes:core/v1:Secret:silverfish-hardcover",
  ]) assert.ok(protectedResources.has(key), key);
  const bucket = resource("kubernetes:objectbucket.io/v1alpha1:ObjectBucketClaim:silverfish-backups");
  assert.equal(bucket.spec.storageClassName, "default-bucket");
  assert.equal(bucket.metadata.annotations["pulumi.com/waitFor"], "jsonpath={.status.phase}=Bound");
  const db = resource("kubernetes:postgresql.cnpg.io/v1:Cluster:silverfish-postgres");
  assert.equal(db.metadata.annotations["pulumi.com/waitFor"], "condition=Ready");
  assert.equal(db.spec.enableSuperuserAccess, false);
  assert.equal(db.spec.imageName, "postgres-test");
  assert.deepEqual(db.spec.inheritedMetadata.labels, db.metadata.labels);
  assert.equal(db.metadata.labels["rholden.dev/workload-layer"], "test");
  assert.equal(db.metadata.labels["app.kubernetes.io/component"], "database");
  assert.deepEqual(db.spec.bootstrap.initdb, { database: "silverfish", owner: "app" });
  assert.deepEqual(db.spec.storage, { storageClass: "database", size: "20Gi" });
  assert.equal(db.spec.backup.retentionPolicy, "30d");
  const store = db.spec.backup.barmanObjectStore;
  assert.equal(store.destinationPath, "s3://test-bucket/database");
  assert.equal(store.endpointURL, "https://s3.example.test");
  assert.equal(store.s3Credentials.secretAccessKey.name, bucket.metadata.name);
  const backup = resource("kubernetes:postgresql.cnpg.io/v1:ScheduledBackup:silverfish-postgres-backup");
  assert.equal(backup.spec.cluster.name, db.metadata.name);
  assert.equal(backup.spec.schedule, config["silverfish:backupSchedule"]);
  assert.equal(backup.spec.method, "barmanObjectStore");
});

const deployment = () => resource("kubernetes:apps/v1:Deployment:silverfish");
test("runs the hardened server with database-aware readiness", () => {
  const { metadata, spec } = deployment();
  assert.equal(metadata.namespace, "silverfish-test");
  assert.equal(spec.replicas, 1);
  assert.deepEqual(metadata.labels, spec.template.metadata.labels);
  assert.equal(metadata.labels["app.kubernetes.io/component"], "server");
  assert.equal(metadata.labels["rholden.dev/workload-layer"], "test");
  assert.deepEqual({ ...spec.selector.matchLabels, "rholden.dev/workload-layer": "test" }, metadata.labels);
  const pod = spec.template.spec;
  assert.equal(pod.automountServiceAccountToken, false);
  assert.deepEqual(pod.securityContext, {
    runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001,
    seccompProfile: { type: "RuntimeDefault" },
  });
  const server = pod.containers[0];
  assert.equal(server.image, config["silverfish:image"]);
  assert.deepEqual(server.securityContext, {
    allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] },
  });
  assert.ok(server.resources.limits.cpu && server.resources.limits.memory);
  assert.equal(server.startupProbe.httpGet.path, "/healthz");
  assert.equal(server.readinessProbe.httpGet.path, "/healthz");
  assert.equal(server.livenessProbe.tcpSocket.port, "http");
  assert.deepEqual(server.env, [
    { name: "LISTEN_ADDR", value: "0.0.0.0:8080" },
    { name: "PUBLIC_ORIGIN", value: "https://silverfish.example.test" },
    { name: "RECALL_SUBMIT_SECRET", valueFrom: { secretKeyRef: { name: "recall-submit", key: "clientSecret" } } },
    { name: "DATABASE_URL", valueFrom: { secretKeyRef: { name: "silverfish-db", key: "database-url" } } },
    { name: "INVITE_CODE", valueFrom: { secretKeyRef: { name: "silverfish-invite", key: "invite-code" } } },
    { name: "HARDCOVER_TOKEN", valueFrom: { secretKeyRef: { name: "silverfish-hardcover", key: "token" } } },
  ]);
  const invite = resource("kubernetes:core/v1:Secret:silverfish-invite");
  assert.equal(invite.stringData.value["invite-code"], "mock-invite");
  const db = resource("kubernetes:core/v1:Secret:silverfish-db");
  const url = new URL(db.stringData.value["database-url"]);
  assert.equal(url.host, "silverfish-postgres-rw.silverfish-test.svc:5432");
  assert.equal(url.pathname, "/silverfish");
  assert.equal(decodeURIComponent(url.password), "mock@/");
  assert.equal(url.searchParams.get("sslmode"), "verify-full");
  assert.equal(url.searchParams.get("sslrootcert"), `${server.volumeMounts[0].mountPath}/ca.crt`);
  assert.equal(server.volumeMounts[0].readOnly, true);
  assert.deepEqual(pod.volumes[0].secret, {
    secretName: "silverfish-postgres-ca", items: [{ key: "ca.crt", path: "ca.crt" }],
  });
});

test("serves all paths through the private HTTPS gateway", () => {
  const service = resource("kubernetes:core/v1:Service:silverfish");
  assert.deepEqual(service.spec.selector, deployment().spec.selector.matchLabels);
  assert.deepEqual(service.spec.ports, [{ name: "http", port: 8080, targetPort: "http" }]);
  const route = resource("kubernetes:gateway.networking.k8s.io/v1:HTTPRoute:silverfish-route");
  assert.deepEqual(route.spec.parentRefs, [{
    group: "gateway.networking.k8s.io", kind: "Gateway",
    namespace: "ingress", name: "default-gateway", sectionName: "https-0",
  }]);
  assert.deepEqual(route.spec.hostnames, ["silverfish.example.test"]);
  assert.deepEqual(route.spec.rules[0].backendRefs, [{ name: service.metadata.name, port: 8080 }]);
  assert.deepEqual(route.spec.rules[0].matches, [{ path: { type: "PathPrefix", value: "/" } }]);
});

test("limits traffic to gateway ingress, DNS, PostgreSQL and public HTTPS for Open Library", () => {
  const { spec } = resource("kubernetes:networking.k8s.io/v1:NetworkPolicy:silverfish-server");
  assert.deepEqual(spec.podSelector, deployment().spec.selector);
  assert.deepEqual(spec.policyTypes, ["Ingress", "Egress"]);
  assert.deepEqual(spec.ingress, [{
    from: [{
      namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ingress" } },
      podSelector: { matchLabels: { "gateway.networking.k8s.io/gateway-name": "default-gateway" } },
    }],
    ports: [{ port: 8080, protocol: "TCP" }],
  }]);
  assert.equal(spec.egress.length, 3);
  const [dns, postgres, https] = spec.egress;
  assert.deepEqual(dns.to, [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } } }]);
  assert.deepEqual(dns.ports, [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }]);
  assert.deepEqual(postgres.to, [{ podSelector: { matchLabels: { "cnpg.io/cluster": "silverfish-postgres" } } }]);
  assert.deepEqual(postgres.ports, [{ port: 5432, protocol: "TCP" }]);
  assert.deepEqual(https.ports, [{ port: 443, protocol: "TCP" }]);
  assert.equal(https.to[0].ipBlock.cidr, "0.0.0.0/0");
  assert.deepEqual(https.to.slice(1, 3).map((peer: any) => peer.ipBlock.cidr), ["172.16.4.60/32", "172.16.3.53/32"]);
  assert.ok(https.to[0].ipBlock.except.includes("172.16.0.0/12"));
});
