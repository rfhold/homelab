import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { after, before, describe, test } from "node:test";
import * as pulumi from "@pulumi/pulumi";

interface ResourceRecord {
  type: string;
  name: string;
  inputs: Record<string, any>;
}

const resources: ResourceRecord[] = [];
const previousConfig = process.env.PULUMI_CONFIG;

before(async () => {
  process.env.PULUMI_CONFIG = JSON.stringify({
    "claude-proxy:namespace": "claude-proxy",
    "claude-proxy:hostname": "claude-proxy.holdenitdown.net",
    "claude-proxy:image": "registry.example.test/claude-proxy@sha256:deadbeef",
    "claude-proxy:storageClass": "shared-fs",
    "claude-proxy:dataStorageSize": "10Gi",
    "claude-proxy:protectData": "true",
  });
  pulumi.runtime.setMocks(
    {
      newResource: (args) => {
        resources.push({ type: args.type, name: args.name, inputs: args.inputs });
        return { id: `${args.name}-id`, state: args.inputs };
      },
      call: (args) => args.inputs,
    },
    "claude-proxy",
    "pantheon",
    false,
  );
  await import("./index");
  await pulumi.runtime.disconnect();
});

after(() => {
  if (previousConfig === undefined) delete process.env.PULUMI_CONFIG;
  else process.env.PULUMI_CONFIG = previousConfig;
});

describe("claude-proxy deployment", () => {
  test("requires a pipeline-supplied image absent from stack configuration", () => {
    const stack = readFileSync(join(__dirname, "Pulumi.prod.yaml"), "utf8");
    assert.doesNotMatch(stack, /^\s*claude-proxy:image:/m);

    const configWithoutImage = {
      "claude-proxy:namespace": "claude-proxy",
      "claude-proxy:hostname": "claude-proxy.example.test",
      "claude-proxy:storageClass": "shared-fs",
      "claude-proxy:dataStorageSize": "10Gi",
      "claude-proxy:protectData": "true",
    };
    const result = spawnSync(process.execPath, ["-e", 'import("./index.ts")'], {
      cwd: __dirname,
      encoding: "utf8",
      env: { ...process.env, PULUMI_CONFIG: JSON.stringify(configWithoutImage) },
    });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}${result.stderr}`, /claude-proxy:image/);
  });

  test("creates the namespace and protected RWX data claim", () => {
    const namespace = resource("kubernetes:core/v1:Namespace", "claude-proxy-namespace");
    assert.equal(namespace.inputs.metadata.name, "claude-proxy");
    assert.equal(namespace.inputs.metadata.labels["app.kubernetes.io/managed-by"], "pulumi");

    const pvc = resource("kubernetes:core/v1:PersistentVolumeClaim", "claude-proxy-data");
    assert.equal(pvc.inputs.metadata.name, "claude-proxy-data");
    assert.deepEqual(pvc.inputs.spec.accessModes, ["ReadWriteMany"]);
    assert.equal(pvc.inputs.spec.storageClassName, "shared-fs");
    assert.equal(pvc.inputs.spec.resources.requests.storage, "10Gi");
  });

  test("uses the immutable image, telemetry contract, and hardened pod context", () => {
    const deployment = resource("kubernetes:apps/v1:Deployment", "claude-proxy");
    const spec = deployment.inputs.spec;
    const pod = spec.template.spec;
    const container = pod.containers[0];
    assert.equal(container.image, "registry.example.test/claude-proxy@sha256:deadbeef");
    assert.equal(spec.replicas, 1);
    assert.deepEqual(spec.strategy, { type: "Recreate" });
    assert.equal(pod.automountServiceAccountToken, false);
    assert.deepEqual(pod.securityContext, {
      runAsNonRoot: true,
      runAsUser: 65532,
      runAsGroup: 65532,
      fsGroup: 65532,
      fsGroupChangePolicy: "OnRootMismatch",
      seccompProfile: { type: "RuntimeDefault" },
    });
    assert.equal(pod.terminationGracePeriodSeconds, 30);
    assert.deepEqual(container.securityContext, {
      runAsNonRoot: true,
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    });
    assert.deepEqual(container.resources, {
      requests: { cpu: "50m", memory: "128Mi" },
      limits: { cpu: "500m", memory: "512Mi" },
    });

    const env = Object.fromEntries(container.env.map(({ name, value }: any) => [name, value]));
    assert.deepEqual(env, {
      CLAUDE_PROXY_ADDR: "0.0.0.0:8080",
      CLAUDE_PROXY_DATA_DIR: "/app/data/credentials",
      CLAUDE_PROXY_MANAGEMENT_ORIGIN: "https://claude-proxy.holdenitdown.net",
      CLAUDE_PROXY_OTEL_EXPORT: "true",
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://telemetry.holdenitdown.net:4318",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
      OTEL_RESOURCE_ATTRIBUTES: "deployment.environment.name=pantheon",
      CLAUDE_PROXY_PYROSCOPE_URL: "https://telemetry.holdenitdown.net:4040",
    });
  });

  test("mounts storage and retains Kuri probe conventions", () => {
    const deployment = resource("kubernetes:apps/v1:Deployment", "claude-proxy");
    const pod = deployment.inputs.spec.template.spec;
    const container = pod.containers[0];
    assert.deepEqual(container.startupProbe, {
      httpGet: { path: "/health", port: "http" },
      periodSeconds: 2,
      failureThreshold: 60,
    });
    assert.equal(container.readinessProbe.httpGet.path, "/ready");
    assert.equal(container.livenessProbe.httpGet.path, "/health");
    assert.deepEqual(container.volumeMounts, [
      { name: "data", mountPath: "/app/data" },
      { name: "tmp", mountPath: "/tmp" },
    ]);
    assert.deepEqual(pod.volumes, [
      { name: "data", persistentVolumeClaim: { claimName: "claude-proxy-data" } },
      { name: "tmp", emptyDir: { sizeLimit: "256Mi" } },
    ]);
  });

  test("publishes the stable service DNS and streaming UI route", () => {
    const service = resource("kubernetes:core/v1:Service", "claude-proxy");
    assert.equal(service.inputs.metadata.name, "claude-proxy");
    assert.equal(service.inputs.metadata.namespace, "claude-proxy");
    assert.deepEqual(service.inputs.spec.ports, [
      {
        name: "http",
        port: 8080,
        targetPort: "http",
      },
    ]);
    assert.equal("appProtocol" in service.inputs.spec.ports[0], false);
    assert.equal(
      `${service.inputs.metadata.name}.${service.inputs.metadata.namespace}.svc.cluster.local:${service.inputs.spec.ports[0].port}`,
      "claude-proxy.claude-proxy.svc.cluster.local:8080",
    );

    const route = resourceByName("claude-proxy-route");
    assert.equal(route.inputs.kind, "HTTPRoute");
    assert.deepEqual(route.inputs.spec.parentRefs, [
      {
        group: "gateway.networking.k8s.io",
        kind: "Gateway",
        name: "default-gateway",
        namespace: "ingress",
      },
    ]);
    assert.deepEqual(route.inputs.spec.hostnames, ["claude-proxy.holdenitdown.net"]);
    assert.deepEqual(route.inputs.spec.rules[0].matches, [
      { path: { type: "PathPrefix", value: "/" } },
    ]);
    assert.equal(route.inputs.spec.rules[0].timeouts.request, "0s");
  });

  test("restricts ingress and permits only required outbound ports", () => {
    const egress = resource("kubernetes:networking.k8s.io/v1:NetworkPolicy", "claude-proxy-egress").inputs.spec;
    assert.deepEqual(egress.policyTypes, ["Egress"]);
    assert.deepEqual(egress.egress[0].ports, [
      { port: 53, protocol: "UDP" },
      { port: 53, protocol: "TCP" },
    ]);
    assert.deepEqual(egress.egress[1].ports, [
      { port: 443, protocol: "TCP" },
      { port: 4040, protocol: "TCP" },
      { port: 4318, protocol: "TCP" },
    ]);

    const ingress = resource("kubernetes:networking.k8s.io/v1:NetworkPolicy", "claude-proxy-ingress").inputs.spec;
    assert.deepEqual(ingress.policyTypes, ["Ingress"]);
    assert.deepEqual(
      ingress.ingress[0].from.map((entry: any) => entry.namespaceSelector.matchLabels["kubernetes.io/metadata.name"]),
      ["agentgateway-system", "ingress"],
    );
    assert.deepEqual(ingress.ingress[0].ports, [{ port: 8080, protocol: "TCP" }]);
  });

  const appTest = process.env.APP_SOURCE_DIR ? test : test.skip;
  appTest("builds and verifies the private credential directory in immutable images", () => {
    const dockerfile = readFileSync(join(process.env.APP_SOURCE_DIR!, "Dockerfile"), "utf8");
    assert.match(
      dockerfile,
      /^ENV CLAUDE_PROXY_DATA_DIR=\/app\/data\/credentials$/m,
    );

    const pipeline = readFileSync(
      join(process.env.APP_SOURCE_DIR!, ".tekton", "claude-proxy.yaml"),
      "utf8",
    );
    assert.match(pipeline, /grep -Fq '\"User\":\"65532:65532\"'/);
    assert.match(
      pipeline,
      /grep -Fq '\"org\.opencontainers\.image\.revision\":\"\$\(params\.revision\)\"'/,
    );
    assert.match(
      pipeline,
      /grep -Fq '\"CLAUDE_PROXY_DATA_DIR=\/app\/data\/credentials\"'/,
    );
  });
});

function resource(type: string, name: string): ResourceRecord {
  const match = resources.find((candidate) => candidate.type === type && candidate.name === name);
  if (!match) throw new Error(`missing mocked resource ${type}::${name}`);
  return match;
}

function resourceByName(name: string): ResourceRecord {
  const match = resources.find((candidate) => candidate.name === name);
  if (!match) throw new Error(`missing mocked resource ${name}`);
  return match;
}
