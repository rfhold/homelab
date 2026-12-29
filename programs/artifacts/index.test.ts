import { expect, mock, test } from "bun:test";
import * as pulumi from "@pulumi/pulumi";

const providers: Record<string, unknown>[] = [];
mock.module("@pulumi/authentik", () => ({
  getFlowOutput: ({ slug }: { slug: string }) => ({ id: slug }),
  getPropertyMappingProviderScopeOutput: ({ managed }: { managed: string }) => ({ id: managed }),
  CertificateKeyPair: class { id = "test-key"; },
  ProviderOauth2: class {
    providerOauth2Id = pulumi.output("42");
    constructor(name: string, args: Record<string, unknown>) { providers.push(args); }
  },
  Application: class extends pulumi.CustomResource {
    constructor(name: string, args: pulumi.Inputs) { super("test:oidc:Application", name, args); }
  },
}));
mock.module("@pulumi/random", () => ({ RandomPassword: class { result = pulumi.secret("fixture-secret"); } }));
mock.module("@pulumi/tls", () => ({
  PrivateKey: class { privateKeyPem = pulumi.secret("fixture-key"); },
  SelfSignedCert: class { certPem = "fixture-cert"; },
}));

test("rejects an insecure issuer, issuer path, or ambiguous slug before provisioning", async () => {
  const { browserApplication } = await import("./authentik");
  const origin = "https://app.example.test";
  for (const url of ["http://id.test", "https://id.test/path", "https://user@id.test", "https://id.test/?x"]) {
    expect(() => browserApplication(origin, url, "test")).toThrow();
  }
  expect(() => browserApplication(origin, "https://id.test", "../other")).toThrow();
  expect(providers).toHaveLength(0);
});

test("only web gets browser credentials and the browser callback is distinct from MCP", async () => {
  process.env.PULUMI_NATS_CREDENTIALS = `-----BEGIN NATS USER JWT-----
fixture.jwt.test
------END NATS USER JWT------
-----BEGIN USER NKEY SEED-----
SUFIXTURE
------END USER NKEY SEED------`;
  const resources = new Map<string, pulumi.Inputs>();
  const image = `example.test/image@sha256:${"0".repeat(64)}`;
  pulumi.runtime.setAllConfig(Object.fromEntries(Object.entries({
    hostname: "app.example.test", authentikBaseUrl: "https://id.test/", slug: "demo", platformAdminSubject: "fixture-admin",
    namespace: "demo", storageClass: "test", s3Endpoint: "https://bucket.test", protectData: "true",
    bucketStorageClass: "test", databaseStorageSize: "1Gi", image, workerImage: image, postgresImage: image,
  }).map(([key, value]) => [`artifacts:${key}`, value])));
  await pulumi.runtime.setMocks({
    newResource: ({ type, name, inputs }) => {
      resources.set(`${type}:${name}`, inputs);
      const state = { ...inputs };
      if (type === "pulumi:index:Stash") state.output = inputs.input;
      if (name === "artifacts-nats") state.metadata = { ...inputs.metadata, name: "fixture-nats" };
      if (name === "backup-settings") state.data = { BUCKET_NAME: "fixture" };
      if (name === "artifacts-oidc") state.metadata = { ...inputs.metadata, name: "fixture-oidc" };
      return { id: `${name}-id`, state };
    },
    call: args => args.inputs,
  }, "artifacts", "test", false);
  await import("./index");
  await pulumi.runtime.disconnect();
  expect(providers).toHaveLength(1);
  expect(providers[0]).toMatchObject({
    clientType: "confidential", clientId: "demo-browser",
    allowedRedirectUris: [{ matching_mode: "strict", url: "https://app.example.test/auth/callback" }],
  });
  const env = (name: string) => resources.get(`kubernetes:apps/v1:Deployment:${name}`)!.spec.template.spec.containers[0].env;
  const web = env("artifacts");
  expect(resources.get("kubernetes:apps/v1:Deployment:artifacts")!.spec.replicas).toBe(1);
  expect(resources.get("kubernetes:apps/v1:Deployment:artifacts-builder")!.spec.replicas).toBe(1);
  const db = resources.get("kubernetes:postgresql.cnpg.io/v1:Cluster:artifacts-postgres")!.spec;
  expect(db).toMatchObject({ postgresUID: 26, postgresGID: 102, backup: {
    retentionPolicy: "30d", barmanObjectStore: { destinationPath: "s3://fixture/database" },
  } });
  for (const name of ["artifacts", "artifacts-builder"]) {
    const pod = resources.get(`kubernetes:apps/v1:Deployment:${name}`)!.spec.template.spec;
    expect(pod.volumes).toContainEqual({ name: "nats", secret: { secretName: "fixture-nats", defaultMode: 0o440 } });
    expect(env(name)).toContainEqual({ name: "NATS_CREDENTIALS_FILE", value: "/etc/nats/nats.creds" });
    expect(JSON.stringify(pod)).not.toContain("SUFIXTURE");
    const sandbox = pod.containers[1];
    expect(sandbox.name).toBe("runtime");
    expect(sandbox.volumeMounts).toBeUndefined();
    expect(sandbox.env).toBeUndefined();
    expect(sandbox.securityContext.runAsUser).toBe(65531);
    expect(sandbox.securityContext.allowPrivilegeEscalation).toBe(false);
  }
  expect(web).toContainEqual({ name: "PLATFORM_ADMIN_SUBJECT", value: "fixture-admin" });
  expect(web).toEqual(expect.arrayContaining([
    { name: "ARTIFACTS_ORIGIN", value: "https://app.example.test" },
    { name: "OIDC_ISSUER", value: "https://id.test/application/o/demo-browser/" },
    { name: "OIDC_CLIENT_ID", value: "demo-browser" },
    { name: "OIDC_CLIENT_SECRET", valueFrom: { secretKeyRef: { name: "fixture-oidc", key: "OIDC_CLIENT_SECRET" } } },
    { name: "OAUTH_CALLBACK_URL", value: "https://app.example.test/oauth/callback" },
  ]));
  expect(JSON.stringify(web)).not.toMatch(/fixture-secret|ARTIFACTS_LEGACY_SUBJECT/);
  expect(JSON.stringify(env("artifacts-builder"))).not.toMatch(/fixture-secret|OIDC_|ARTIFACTS_(?!SIDECAR|ENDPOINTS)|PLATFORM_ADMIN/);
});
