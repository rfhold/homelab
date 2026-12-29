import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, after, test } from "node:test";
import * as pulumi from "@pulumi/pulumi";
import { readDeploymentConfig, requireImmutableImage } from "./policy";

import { telemetryEnvironment } from "./telemetry";

test("validates the stack-derived deployment environment", () => {
  assert.equal(telemetryEnvironment("whispers", "prod")[1].value, "prod");
  for (const stack of ["", "Prod", "a/b", "prod\n", "a".repeat(65)]) {
    assert.throws(() => telemetryEnvironment("whispers", stack), /deployment environment/);
  }
});

const image = `cr.holdenitdown.net/rfhold/whispers@sha256:${"a".repeat(64)}`;
const valid = {
  namespace: "whispers", image,
  cpuRequest: "50m", cpuLimit: "500m", memoryRequest: "64Mi", memoryLimit: "256Mi",
};
function reader(values: Record<string, string>) {
  return { require(key: string) {
    if (!(key in values)) throw new Error(`missing required ${key}`);
    return values[key];
  } };
}
function validate(values: Record<string, string> = valid, context = "pantheon") {
  return readDeploymentConfig(reader(values), reader({ context }));
}

interface ResourceRecord {
  type: string;
  name: string;
  inputs: Record<string, any>;
}
const resources: ResourceRecord[] = [];
const options = new Map<string, pulumi.ResourceOptions>();
const previousConfig = process.env.PULUMI_CONFIG;
const previousSecretKeys = process.env.PULUMI_CONFIG_SECRET_KEYS;
before(async () => {
  process.env.PULUMI_CONFIG = JSON.stringify({
    "kubernetes:context": "pantheon",
    ...Object.fromEntries(Object.entries(valid).map(([key, value]) => [`whispers:${key}`, value])),
  });
  process.env.PULUMI_CONFIG_SECRET_KEYS = "[]";
  await pulumi.runtime.setMocks({
    newResource: (args) => {
      resources.push({ type: args.type, name: args.name, inputs: args.inputs });
      return { id: `${args.name}-id`, state: args.inputs };
    },
    call: () => { throw new Error("the router must not invoke live lookups"); },
  }, "whispers", "prod", false);
  await pulumi.runtime.runInPulumiStack(async () => {
    pulumi.runtime.registerStackTransformation((args) => {
      options.set(`${args.type}::${args.name}`, args.opts);
      return undefined;
    });
    return await import("./index");
  });
  await pulumi.runtime.disconnect();
});
after(() => {
  for (const [key, value] of [["PULUMI_CONFIG", previousConfig], ["PULUMI_CONFIG_SECRET_KEYS", previousSecretKeys]]) {
    if (value === undefined) delete process.env[key!];
    else process.env[key!] = value;
  }
});
function resource(type: string, name: string): Record<string, any> {
  const result = resources.find((entry) => entry.type === type && entry.name === name);
  assert.ok(result, `${type}::${name}`);
  return result.inputs;
}
function pod() {
  return resource("kubernetes:apps/v1:Deployment", "whispers").spec.template.spec;
}

test("requires every deployment input without image or resource defaults", () => {
  assert.equal(validate().image, image);
  for (const key of Object.keys(valid)) {
    const values: Record<string, string> = { ...valid };
    delete values[key];
    assert.throws(() => validate(values), new RegExp(key));
  }
  assert.throws(() => readDeploymentConfig(reader(valid), reader({})), /context/);
  assert.throws(() => validate(valid, "romulus"), /pantheon/);
  assert.throws(() => validate({ ...valid, namespace: "other" }), /namespace must be whispers/);
  assert.doesNotMatch(readFileSync(`${__dirname}/Pulumi.yaml`, "utf8"), /\bdefault:|\bbackend:/);
});

test("validates explicit production configuration with deployment policy", () => {
  const source = readFileSync(`${__dirname}/Pulumi.prod.yaml`, "utf8");
  const stack = require("js-yaml").load(source) as { config: Record<string, unknown> };
  const config = (prefix: string) => ({ require(key: string): string {
    const value = stack.config[`${prefix}:${key}`];
    assert.equal(typeof value, "string", `${prefix}:${key} must be explicit string config`);
    return value as string;
  } });
  const deployment = readDeploymentConfig(config("whispers"), config("kubernetes"));
  assert.equal(deployment.context, "pantheon");
  assert.equal(deployment.namespace, "whispers");
  assert.deepEqual(deployment.resources, {
    requests: { cpu: "100m", memory: "256Mi" }, limits: { cpu: "1", memory: "512Mi" },
  });
  assert.doesNotMatch(source, /\bbackend:|\borganization:/);
});

test("accepts only the exact registry repository and immutable lowercase digest", () => {
  assert.equal(requireImmutableImage(image), image);
  for (const invalid of [
    "", "cr.holdenitdown.net/rfhold/whispers:latest", image.replace("@", ":prod@"),
    image.replace("whispers@", "kyutai-stt@"), image.replace("cr.holdenitdown.net", "example.test"),
    image.replace(/a{64}$/, "A".repeat(64)), image.slice(0, -1), `${image}\n`, ` ${image}`,
  ]) assert.throws(() => requireImmutableImage(invalid), /image must/);
});

test("validates positive Kubernetes quantities and exact request-limit ordering", () => {
  assert.doesNotThrow(() => validate({ ...valid, cpuRequest: "0.125", cpuLimit: "125m", memoryRequest: "1Gi", memoryLimit: "1073741824" }));
  assert.doesNotThrow(() => validate({ ...valid, cpuRequest: "1", cpuLimit: "2", memoryRequest: "1G", memoryLimit: "1Gi" }));
  assert.doesNotThrow(() => validate({ ...valid, memoryRequest: "1Ei", memoryLimit: "2Ei" }));
  for (const key of ["cpuRequest", "cpuLimit"]) {
    for (const value of ["", "0", "0m", "-1", "1e3", "NaN", "1Mi", "0.0001", "1.5m", " 1", "1\n"]) {
      assert.throws(() => validate({ ...valid, [key]: value }), new RegExp(key));
    }
  }
  for (const key of ["memoryRequest", "memoryLimit"]) {
    for (const value of ["", "0", "0Mi", "-1Gi", "1m", "1mi", "1.5Gi", "1e9", "Infinity", " 1Gi", "1Gi\n"]) {
      assert.throws(() => validate({ ...valid, [key]: value }), new RegExp(key));
    }
  }
  assert.throws(() => validate({ ...valid, cpuRequest: "501m" }), /cpuRequest must not exceed/);
  assert.throws(() => validate({ ...valid, memoryRequest: "257Mi" }), /memoryRequest must not exceed/);
});

test("owns exactly one retained namespace with the explicit Pantheon provider", () => {
  assert.equal(resource("pulumi:providers:kubernetes", "whispers-kubernetes").context, "pantheon");
  const namespaces = resources.filter((entry) => entry.type === "kubernetes:core/v1:Namespace");
  assert.equal(namespaces.length, 1);
  assert.equal(namespaces[0].inputs.metadata.name, "whispers");
  assert.equal(options.get("kubernetes:core/v1:Namespace::whispers-namespace")?.retainOnDelete, true);
  assert.equal((options.get("kubernetes:core/v1:Namespace::whispers-namespace") as pulumi.CustomResourceOptions)?.import, undefined);
  for (const entry of resources.filter((entry) => entry.type.startsWith("kubernetes:"))) {
    assert.ok(options.get(`${entry.type}::${entry.name}`)?.provider);
    if (entry.type !== "kubernetes:core/v1:Namespace") assert.equal(entry.inputs.metadata.namespace, "whispers");
  }
  assert.equal(resources.filter((entry) => entry.type === "kubernetes:apps/v1:Deployment").length, 1);
});

test("places one ordinary router on Mars without GPU runtime, quantities, or environment", () => {
  const deployment = resource("kubernetes:apps/v1:Deployment", "whispers");
  assert.equal(deployment.spec.replicas, 1);
  assert.deepEqual(deployment.spec.strategy, { type: "Recreate" });
  assert.deepEqual(pod().nodeSelector, { "kubernetes.io/hostname": "mars" });
  assert.deepEqual(pod().tolerations, [{ key: "workload-type", operator: "Equal", value: "gpu-inference", effect: "NoSchedule" }]);
  assert.equal(pod().runtimeClassName, undefined);
  assert.equal(pod().hostNetwork, undefined);
  assert.equal(pod().containers.length, 1);
  const container = pod().containers[0];
  assert.equal(container.image, image);
  assert.deepEqual(container.env, [
    { name: "TOKIO_WORKER_THREADS", value: "2" },
    { name: "OTEL_SERVICE_NAME", value: "whispers" },
    { name: "WHISPERS_DEPLOYMENT_ENVIRONMENT", value: "prod" },
    { name: "OTEL_EXPORTER_OTLP_ENDPOINT", value: "https://telemetry.holdenitdown.net:4318" },
    { name: "OTEL_EXPORTER_OTLP_PROTOCOL", value: "http/protobuf" },
    ...Object.entries({ K8S_NAMESPACE: "metadata.namespace", K8S_POD_NAME: "metadata.name", K8S_POD_UID: "metadata.uid" })
      .map(([name, fieldPath]) => ({ name, valueFrom: { fieldRef: { fieldPath } } })),
  ]);
  assert.equal(container.envFrom, undefined);
  assert.deepEqual(container.resources, {
    requests: { cpu: "50m", memory: "64Mi" }, limits: { cpu: "500m", memory: "256Mi" },
  });
  assert.doesNotMatch(JSON.stringify(pod()), /nvidia|NVIDIA|hostPath|devicePath/);
});

test("hardens the router and bounds its only writable volume", () => {
  assert.equal(pod().automountServiceAccountToken, false);
  assert.equal(pod().terminationGracePeriodSeconds, 30);
  assert.deepEqual(pod().securityContext, {
    runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, fsGroup: 65532,
    fsGroupChangePolicy: "OnRootMismatch", seccompProfile: { type: "RuntimeDefault" },
  });
  assert.deepEqual(pod().containers[0].securityContext, {
    runAsNonRoot: true, privileged: false, allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] },
  });
  assert.deepEqual(pod().containers[0].volumeMounts, [
    { name: "config", mountPath: "/etc/whispers", readOnly: true }, { name: "tmp", mountPath: "/tmp" },
  ]);
  assert.deepEqual(pod().volumes, [
    { name: "config", configMap: { name: "whispers-config", defaultMode: 0o444 } },
    { name: "tmp", emptyDir: { sizeLimit: "64Mi" } },
  ]);
});

test("uses the source-supported config and health CLI for all probes", () => {
  const container = pod().containers[0];
  assert.deepEqual(container.command, ["whispers-server"]);
  assert.deepEqual(container.args, ["--config", "/etc/whispers/config.yaml"]);
  for (const key of ["startupProbe", "readinessProbe", "livenessProbe"]) {
    assert.deepEqual(container[key].exec.command, ["whispers-server", "health", "--endpoint", "http://127.0.0.1:50051"]);
    assert.equal(container[key].timeoutSeconds, 5);
  }
  const config = resource("kubernetes:core/v1:ConfigMap", "whispers-config").data["config.yaml"];
  assert.equal(config, `bind: 0.0.0.0:50051
routes:
  stt:
    kyutai-stt-2.6b-en: http://kyutai-stt:50051
  tts:
    kyutai-tts-1.6b-en-fr: http://kyutai-tts:50051
limits:
  max_message_bytes: 4194304
  max_concurrent_calls: 64
  stream_buffer_capacity: 8
  connect_timeout_ms: 3000
  default_timeout_ms: 300000
  shutdown_timeout_ms: 10000
`);
  assert.match(resource("kubernetes:apps/v1:Deployment", "whispers").spec.template.metadata.annotations["whispers.holdenitdown.net/config-checksum"], /^[a-f0-9]{64}$/);
});

test("routes native gRPC through the shared gateway without public service ports or new auth", () => {
  const selector = { "app.kubernetes.io/name": "whispers", "app.kubernetes.io/part-of": "whispers" };
  assert.deepEqual(resource("kubernetes:core/v1:Service", "whispers").spec, {
    type: "ClusterIP", selector,
    ports: [{ name: "grpc", port: 50051, targetPort: "grpc", protocol: "TCP", appProtocol: "kubernetes.io/h2c" }],
  });
  const route = resource("kubernetes:gateway.networking.k8s.io/v1:HTTPRoute", "whispers-route");
  assert.equal(route.apiVersion, "gateway.networking.k8s.io/v1");
  assert.equal(route.kind, "HTTPRoute");
  assert.deepEqual(route.spec, {
    parentRefs: [{ group: "gateway.networking.k8s.io", kind: "Gateway", name: "default-gateway", namespace: "ingress" }],
    hostnames: ["whispers.holdenitdown.net"],
    rules: [{ matches: [{ path: { type: "PathPrefix", value: "/" } }], backendRefs: [{ name: "whispers", port: 50051 }], timeouts: { request: "0s" } }],
  });
  assert.deepEqual(pod().containers[0].ports, [{ name: "grpc", containerPort: 50051, protocol: "TCP" }]);
  assert.deepEqual(resources.map((entry) => entry.type).sort(), [
    "pulumi:pulumi:Stack", "pulumi:providers:kubernetes", "kubernetes:core/v1:Namespace", "kubernetes:core/v1:ConfigMap",
    "kubernetes:apps/v1:Deployment", "kubernetes:core/v1:Service", "kubernetes:gateway.networking.k8s.io/v1:HTTPRoute",
    "kubernetes:networking.k8s.io/v1:NetworkPolicy",
  ].sort());
});

test("allows gateway ingress, model egress, cluster DNS, and only TCP4318 telemetry egress", () => {
  assert.deepEqual(resource("kubernetes:networking.k8s.io/v1:NetworkPolicy", "whispers-network").spec, {
    podSelector: { matchLabels: { "app.kubernetes.io/name": "whispers", "app.kubernetes.io/part-of": "whispers" } },
    policyTypes: ["Ingress", "Egress"],
    ingress: [{ from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ingress" } } }], ports: [{ port: 50051, protocol: "TCP" }] }],
    egress: [
      { to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } } }], ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }] },
      { to: ["kyutai-stt", "kyutai-tts"].map((name) => ({ podSelector: { matchLabels: { "app.kubernetes.io/name": name, "app.kubernetes.io/part-of": "whispers" } } })), ports: [{ port: 50051, protocol: "TCP" }] },
      { ports: [{ port: 4318, protocol: "TCP" }] },
    ],
  });
});
