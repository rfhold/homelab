import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import * as pulumi from "@pulumi/pulumi";
import { requireImmutableImage, validateHttpsBase } from "./policy";

interface ResourceRecord {
  type: string;
  name: string;
  inputs: Record<string, any>;
}

const resources: ResourceRecord[] = [];

before(async () => {
  process.env.PULUMI_CONFIG = JSON.stringify({
    "ftp-to-immich:namespace": "ftp-to-immich",
    "ftp-to-immich:hostname": "ftp.example.test",
    "ftp-to-immich:immichUrl": "https://immich.example.test/api",
    "ftp-to-immich:album": "Camera Uploads",
    "ftp-to-immich:deviceId": "test-camera",
    "ftp-to-immich:sourceRange": "172.16.0.0/16",
    "ftp-to-immich:maxUploadBytes": "134217728",
    "ftp-to-immich:immichRequestTimeout": "10m",
    "ftp-to-immich:image": `registry.example.test/app@sha256:${"a".repeat(64)}`,
  });
  process.env.PULUMI_CONFIG_SECRET_KEYS = "[]";
  process.env.IMMICH_API_KEY = "test-api-key";
  process.env.FTP_USERNAME = "test-user";
  process.env.FTP_PASSWORD = "test-password";
  pulumi.runtime.setMocks({
    newResource: (args) => {
      resources.push({ type: args.type, name: args.name, inputs: args.inputs });
      return {
        id: `${args.name}-id`,
        state: args.type === "pulumi:index:Stash" ? { ...args.inputs, output: args.inputs.input } : args.inputs,
      };
    },
    call: (args) => args.inputs,
  }, "ftp-to-immich", "test", false);
  await import("./index");
  await pulumi.runtime.disconnect();
});

describe("policy", () => {
  test("requires immutable images and HTTPS origins", () => {
    const image = `registry.example.test/app@sha256:${"b".repeat(64)}`;
    assert.equal(requireImmutableImage(image), image);
    assert.throws(() => requireImmutableImage("registry.example.test/app:latest"));
    assert.equal(validateHttpsBase("https://immich.example.test/api/", "immich"), "https://immich.example.test/api");
    assert.throws(() => validateHttpsBase("http://immich.example.test/api", "immich"));
  });

  test("keeps image and secrets out of the prod stack", () => {
    const stack = readFileSync(join(__dirname, "Pulumi.prod.yaml"), "utf8");
    assert.doesNotMatch(stack, /^\s*ftp-to-immich:image:/m);
    assert.doesNotMatch(stack, /(?:password|api.?key|secret)\s*:/i);
    assert.match(stack, /^\s*ftp-to-immich:sourceRange: 172\.16\.0\.0\/16$/m);
    assert.match(stack, /^\s*ftp-to-immich:maxUploadBytes: "134217728"$/m);
    assert.match(stack, /^\s*ftp-to-immich:immichRequestTimeout: 10m$/m);
  });

  const appTest = process.env.APP_SOURCE_DIR ? test : test.skip;
  appTest("identifies the source repository in the image", () => {
    const dockerfile = readFileSync(join(process.env.APP_SOURCE_DIR!, "Dockerfile"), "utf8");
    assert.match(dockerfile, /org\.opencontainers\.image\.source="https:\/\/git\.holdenitdown\.net\/rfhold\/ftp-to-immich"/);
  });
});

describe("resources", () => {
  test("stashes three seed credentials and projects them only through a Secret", () => {
    const stashes = resources.filter((candidate) => candidate.type === "pulumi:index:Stash");
    assert.deepEqual(stashes.map((stash) => stash.name).sort(), [
      "ftp-to-immich-ftp-password",
      "ftp-to-immich-ftp-username",
      "ftp-to-immich-immich-api-key",
    ]);
    const secret = resource("kubernetes:core/v1:Secret", "ftp-to-immich");
    assert.ok(secret.inputs.stringData);
    const environment = unwrapSecrets(secret.inputs.stringData) as Record<string, string>;
    assert.equal(environment.FTP_PUBLIC_HOST, "ftp.example.test");
    assert.equal(environment.MAX_UPLOAD_BYTES, "134217728");
    assert.equal(environment.IMMICH_REQUEST_TIMEOUT, "10m");
    for (const candidate of resources.filter((entry) => entry.type !== "kubernetes:core/v1:Secret" && entry.type !== "pulumi:index:Stash")) {
      assert.doesNotMatch(JSON.stringify(candidate.inputs), /test-(?:api-key|password|user)/);
    }
  });

  test("creates hardened Recreate workload with bounded temporary storage and TCP probes", () => {
    const deployment = resource("kubernetes:apps/v1:Deployment", "ftp-to-immich").inputs.spec;
    assert.equal(deployment.replicas, 1);
    assert.equal(deployment.strategy.type, "Recreate");
    const pod = deployment.template.spec;
    assert.equal(pod.automountServiceAccountToken, false);
    assert.equal(pod.securityContext.runAsUser, 65532);
    assert.equal(pod.securityContext.fsGroup, 65532);
    assert.equal(pod.securityContext.seccompProfile.type, "RuntimeDefault");
    const container = pod.containers[0];
    assert.match(container.image, /@sha256:[a-f0-9]{64}$/);
    assert.equal(container.securityContext.readOnlyRootFilesystem, true);
    assert.equal(container.securityContext.allowPrivilegeEscalation, false);
    assert.deepEqual(container.securityContext.capabilities.drop, ["ALL"]);
    assert.equal(container.startupProbe.tcpSocket.port, "ftps");
    assert.equal(container.readinessProbe.tcpSocket.port, "ftps");
    assert.equal(container.livenessProbe.tcpSocket.port, "ftps");
    assert.equal(container.resources.limits["ephemeral-storage"], "2Gi");
    assert.deepEqual(container.env.slice(0, 5), [
      { name: "OTEL_SERVICE_NAME", value: "ftp-to-immich" },
      { name: "OTEL_RESOURCE_ATTRIBUTES", value: "service.namespace=ftp-to-immich,deployment.environment.name=prod" },
      { name: "OTEL_EXPORTER_OTLP_ENDPOINT", value: "https://telemetry.holdenitdown.net:4318" },
      { name: "OTEL_EXPORTER_OTLP_PROTOCOL", value: "http/protobuf" },
      { name: "OTEL_TRACES_SAMPLER", value: "parentbased_always_on" },
    ]);
    assert.deepEqual(container.env.slice(5).map((entry: any) => [entry.name, entry.valueFrom.fieldRef.fieldPath]), [
      ["K8S_NAMESPACE_NAME", "metadata.namespace"],
      ["K8S_POD_NAME", "metadata.name"],
      ["K8S_POD_UID", "metadata.uid"],
    ]);
    assert.deepEqual(pod.volumes.find((volume: any) => volume.name === "tmp").emptyDir, { sizeLimit: "2Gi" });
  });

  test("creates certificate, constrained policies, and LAN LoadBalancer service", () => {
    const certificate = resourceByName("ftp-to-immich-certificate").inputs;
    assert.equal(certificate.kind, "Certificate");
    assert.equal(certificate.spec.issuerRef.name, "letsencrypt-prod");
    const policies = resources.filter((candidate) => candidate.type === "kubernetes:networking.k8s.io/v1:NetworkPolicy");
    assert.equal(policies.length, 2);
    const egress = policies.find((policy) => policy.name === "ftp-to-immich-egress")!.inputs.spec;
    const egressPorts = egress.egress.flatMap((rule: any) => rule.ports.map((port: any) => port.port));
    assert.deepEqual(egressPorts, [53, 53, 8443, 4318]);
    assert.equal(egressPorts.filter((port: number) => port === 4318).length, 1);
    const service = resource("kubernetes:core/v1:Service", "ftp-to-immich").inputs;
    assert.equal(service.spec.type, "LoadBalancer");
    assert.equal(service.spec.externalTrafficPolicy, "Local");
    assert.deepEqual(service.spec.loadBalancerSourceRanges, ["172.16.0.0/16"]);
    assert.equal(service.spec.ports[0].port, 21);
    assert.equal(service.spec.ports.length, 11);
    assert.equal(service.metadata.annotations["metallb.universe.tf/address-pool"], "default-pool");
  });
});

function resource(type: string, name: string): ResourceRecord {
  const match = [...resources].reverse().find((candidate) => candidate.type === type && candidate.name === name);
  if (!match) throw new Error(`missing mocked resource ${type}::${name}`);
  return match;
}

function resourceByName(name: string): ResourceRecord {
  const match = [...resources].reverse().find((candidate) => candidate.name === name);
  if (!match) throw new Error(`missing mocked resource ${name}`);
  return match;
}

function unwrapSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unwrapSecrets);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if ("value" in record && Object.keys(record).some((key) => key.startsWith("4dabf181"))) {
    return unwrapSecrets(record.value);
  }
  return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, unwrapSecrets(entry)]));
}
