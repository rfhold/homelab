import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { before, after, test } from "node:test";
import * as pulumi from "@pulumi/pulumi";
import { readDeploymentConfig, requireImmutableImage } from "./policy";
import { createHash } from "node:crypto";
import { name, revision, diarizationRevision, diarizationConfigToml, configPath, configToml, startupSeconds, prepareCommand, verifyScript, extraData } from "./model";
import { preparationScript } from "./preparation";

import { telemetryEnvironment } from "./telemetry";

test("validates the stack-derived deployment environment", () => {
  assert.equal(telemetryEnvironment(name, "prod")[1].value, "prod");
  for (const stack of ["", "Prod", "a/b", "prod\n", "a".repeat(65)]) {
    assert.throws(() => telemetryEnvironment(name, stack), /deployment environment/);
  }
});

const phase = process.env.TEST_PHASE ?? "serve";
const image = `cr.holdenitdown.net/rfhold/${name}@sha256:${"a".repeat(64)}`;
const diarization = process.env.TEST_DIARIZATION === "true";
const diarizationValues = {
  diarizationEnabled: "true", diarizationModelPath: `pyannote-diarization/${diarizationRevision}/test-set`, diarizationArtifactsVerified: "true",
};
const valid = {
  namespace: "whispers", image, phase, artifactsVerified: "true", artifactSet: process.env.TEST_ARTIFACT_SET ?? "test-set", storage: "20Gi",
  serveCpuRequest: "100m", serveCpuLimit: "1", serveMemoryRequest: "1Gi", serveMemoryLimit: "2Gi",
  prepareCpuRequest: "50m", prepareCpuLimit: "500m", prepareMemoryRequest: "128Mi", prepareMemoryLimit: "1Gi",
};
function reader(values: Record<string, string>) {
  return { get(key: string) { return values[key]; }, require(key: string) { if (!(key in values)) throw new Error(`missing required ${key}`); return values[key]; } };
}
function validate(values: Record<string, string> = valid, context = "pantheon") {
  return readDeploymentConfig(reader(values), reader({ context }));
}
const records: { type: string; name: string; inputs: Record<string, any>; id?: string }[] = [];
const options = new Map<string, pulumi.ResourceOptions>();
const previous = { config: process.env.PULUMI_CONFIG, secrets: process.env.PULUMI_CONFIG_SECRET_KEYS };
before(async () => {
  process.env.PULUMI_CONFIG = JSON.stringify({ "kubernetes:context": "pantheon", ...Object.fromEntries(Object.entries({ ...valid, ...(diarization ? diarizationValues : {}) }).map(([key, value]) => [`${name}:${key}`, value])) });
  process.env.PULUMI_CONFIG_SECRET_KEYS = "[]";
  await pulumi.runtime.setMocks({
    newResource(args) {
      records.push({ type: args.type, name: args.name, inputs: args.inputs, id: args.id });
      return { id: args.id ?? `${args.name}-id`, state: args.type === "kubernetes:core/v1:Namespace" ? { metadata: { name: "whispers" } } : args.inputs };
    },
    call() { throw new Error("no live calls allowed"); },
  }, name, "prod", false);
  await pulumi.runtime.runInPulumiStack(async () => {
    pulumi.runtime.registerStackTransformation((args) => { options.set(`${args.type}::${args.name}`, args.opts); return undefined; });
    return await import("./index");
  });
  await pulumi.runtime.disconnect();
});
after(() => {
  for (const [key, value] of [["PULUMI_CONFIG", previous.config], ["PULUMI_CONFIG_SECRET_KEYS", previous.secrets]]) {
    if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
  }
});
function resource(type: string, suffix: string) {
  const result = records.find((r) => r.type === type && r.name === `${name}${suffix}`);
  assert.ok(result, `${type} ${name}${suffix}`);
  return result.inputs;
}
function pod() {
  return phase === "serve" ? resource("kubernetes:apps/v1:Deployment", "").spec.template.spec : resource("kubernetes:batch/v1:Job", `-prepare-${valid.artifactSet}-job`).spec.template.spec;
}
test("requires fixed target, digest, explicit phase, artifact selection, storage and both budgets", () => {
  assert.equal(validate().artifactPath, `${name}/${revision}/${valid.artifactSet}`);
  for (const key of Object.keys(valid).filter((key) => phase === "serve" || key !== "artifactsVerified")) {
    const missing: Record<string, string> = { ...valid }; delete missing[key];
    assert.throws(() => validate(missing), new RegExp(key));
  }
  assert.throws(() => validate(valid, "other"), /pantheon/);
  assert.throws(() => validate({ ...valid, namespace: "other" }), /namespace/);
  for (const bad of ["", "off", "Prepare", "prepare\n"]) assert.throws(() => validate({ ...valid, phase: bad }), /phase/);
  assert.throws(() => validate({ ...valid, phase: "serve", artifactsVerified: "false" }), /artifactsVerified/);
  for (const bad of ["", "..", "a/b", "a.b", "a_b", "-a", "A", "a;touch x", "a\n", "a".repeat(41)]) assert.throws(() => validate({ ...valid, artifactSet: bad }), /artifactSet/);
  for (const bad of ["", "0", "0Gi", "-1", "1.5Gi", "1e3", "1Gi\n"]) assert.throws(() => validate({ ...valid, storage: bad }), /storage/);
  for (const bad of [image.replace("@sha256:", ":latest@sha256:"), image.replace(name, "wrong"), image.replace(/a{64}$/, "A".repeat(64)), `${image}\n`, image.slice(0, -1), "alpine:latest"]) assert.throws(() => requireImmutableImage(bad), /image/);
  for (const prefix of ["serve", "prepare"]) {
    for (const key of ["CpuRequest", "CpuLimit"]) for (const bad of ["0", "-1", "1.5m", "1Mi", "0.0001", "1\n"]) assert.throws(() => validate({ ...valid, [`${prefix}${key}`]: bad }), new RegExp(`${prefix}${key}`));
    for (const key of ["MemoryRequest", "MemoryLimit"]) for (const bad of ["0", "-1", "1.5Gi", "1m", "1Gi\n"]) assert.throws(() => validate({ ...valid, [`${prefix}${key}`]: bad }), new RegExp(`${prefix}${key}`));
    assert.throws(() => validate({ ...valid, [`${prefix}CpuRequest`]: "2" }), /must not exceed/);
    assert.throws(() => validate({ ...valid, [`${prefix}MemoryRequest`]: "3Gi" }), /must not exceed/);
    assert.doesNotThrow(() => validate({ ...valid, [`${prefix}CpuRequest`]: "0.5", [`${prefix}CpuLimit`]: "500m", [`${prefix}MemoryRequest`]: "1G", [`${prefix}MemoryLimit`]: "1Gi" }));
  }
  assert.doesNotMatch(readFileSync(`${__dirname}/Pulumi.yaml`, "utf8"), /\bdefault:|\bbackend:/);
});
test("validates explicit production configuration with deployment policy", () => {
  const source = readFileSync(`${__dirname}/Pulumi.prod.yaml`, "utf8");
  const stack = require("js-yaml").load(source) as { config: Record<string, unknown> };
  const config = (prefix: string) => ({ get(key: string): string | undefined {
    const value = stack.config[`${prefix}:${key}`];
    if (value === undefined) return undefined;
    assert.equal(typeof value, "string", `${prefix}:${key} must be explicit string config`);
    return value as string;
  }, require(key: string): string {
    const value = stack.config[`${prefix}:${key}`];
    assert.equal(typeof value, "string", `${prefix}:${key} must be explicit string config`);
    return value as string;
  } });
  const deployment = readDeploymentConfig(config(name), config("kubernetes"));
  assert.equal(deployment.context, "pantheon");
  assert.equal(deployment.namespace, "whispers");
  assert.equal(deployment.phase, "serve");
  assert.equal(config(name).require("artifactsVerified"), "true");
  assert.equal(deployment.artifactPath, `${name}/${revision}/initial`);
  assert.equal(deployment.storage, "20Gi");
  assert.deepEqual(deployment.serveResources, {
    requests: { cpu: "2", memory: "16Gi" }, limits: { cpu: "8", memory: deployment.diarization ? "64Gi" : "24Gi" },
  });
  assert.deepEqual(deployment.prepareResources, {
    requests: { cpu: "500m", memory: "1Gi" }, limits: { cpu: "2", memory: "4Gi" },
  });
  assert.doesNotMatch(source, /\bbackend:|\borganization:/);
});
test("references the router namespace, retains and explicitly binds static NFS storage", () => {
  assert.equal(resource("pulumi:providers:kubernetes", "-kubernetes").context, "pantheon");
  const ns = records.filter((r) => r.type === "kubernetes:core/v1:Namespace");
  assert.equal(ns.length, 1); assert.equal(ns[0].id, "whispers");
  assert.equal((options.get(`kubernetes:core/v1:Namespace::${name}-namespace`) as pulumi.CustomResourceOptions).import, undefined);
  assert.deepEqual(ns[0].inputs, {});
  for (const [type, suffix] of [["PersistentVolume", "-models-pv"], ["PersistentVolumeClaim", "-models"]]) {
    const storage = resource(`kubernetes:core/v1:${type}`, suffix);
    assert.equal(options.get(`kubernetes:core/v1:${type}::${name}${suffix}`)?.retainOnDelete, true);
    assert.deepEqual(storage.spec.accessModes, ["ReadWriteMany"]);
    assert.equal(storage.spec.volumeMode, "Filesystem"); assert.equal(storage.spec.storageClassName, "");
  }
  const pv = resource("kubernetes:core/v1:PersistentVolume", "-models-pv").spec;
  assert.deepEqual(pv.nfs, { server: "mars.holdenitdown.net", path: "/export/models", readOnly: false });
  assert.deepEqual(pv.claimRef, { name: `${name}-models`, namespace: "whispers" });
  assert.equal(pv.persistentVolumeReclaimPolicy, "Retain"); assert.deepEqual(pv.capacity, { storage: "20Gi" });
  const pvc = resource("kubernetes:core/v1:PersistentVolumeClaim", "-models").spec;
  assert.equal(pvc.volumeName, `${name}-models-pv`); assert.deepEqual(pvc.resources, { requests: { storage: "20Gi" } });
  for (const r of records.filter((r) => r.type.startsWith("kubernetes:"))) assert.ok(options.get(`${r.type}::${r.name}`)?.provider);
});
test("hardens Mars pods and explicitly shares CUDA without GPU resource quantities", () => {
  const spec = pod(); const container = spec.containers[0];
  assert.deepEqual(spec.nodeSelector, { "kubernetes.io/hostname": "mars", "rholden.dev/gpu": "cuda" });
  assert.equal(spec.runtimeClassName, "nvidia");
  assert.deepEqual(spec.tolerations, [{ key: "workload-type", operator: "Equal", value: "gpu-inference", effect: "NoSchedule" }]);
  assert.equal(spec.automountServiceAccountToken, false); assert.equal(spec.terminationGracePeriodSeconds, 30);
  assert.deepEqual(spec.securityContext, { runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, fsGroup: 65532, fsGroupChangePolicy: "OnRootMismatch", seccompProfile: { type: "RuntimeDefault" } });
  assert.deepEqual(container.securityContext, { runAsNonRoot: true, privileged: false, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } });
  const env = Object.fromEntries(container.env.map((e: any) => [e.name, e.value]));
  assert.equal(env.TOKIO_WORKER_THREADS, "2"); assert.equal(env.NVIDIA_VISIBLE_DEVICES, "all"); assert.equal(env.NVIDIA_DRIVER_CAPABILITIES, "compute,utility");
  assert.equal(env.HF_HUB_OFFLINE, phase === "serve" ? "1" : "0"); assert.equal(env.TRANSFORMERS_OFFLINE, env.HF_HUB_OFFLINE);
  assert.equal(container.image, image); assert.equal(spec.containers.length, 1);
  assert.deepEqual(container.resources, phase === "serve" ? { requests: { cpu: "100m", memory: "1Gi" }, limits: { cpu: "1", memory: "2Gi" } } : { requests: { cpu: "50m", memory: "128Mi" }, limits: { cpu: "500m", memory: "1Gi" } });
  assert.doesNotMatch(JSON.stringify(records), /nvidia\.com\/gpu|hostPath|hostNetwork|devicePath/);
  assert.deepEqual(spec.volumes.find((v: any) => v.name === "tmp"), { name: "tmp", emptyDir: { sizeLimit: "256Mi" } });
  const mount = container.volumeMounts.find((v: any) => v.name === "models");
  assert.equal(mount.readOnly, phase === "serve");
  assert.equal(mount.mountPath, phase === "serve" ? "/models" : "/export");
  assert.equal(mount.subPath, phase === "serve" ? `${name}/${revision}/${valid.artifactSet}` : undefined);
  assert.equal(spec.volumes[0].persistentVolumeClaim.readOnly, phase === "serve" ? true : undefined);
});
const appTest = process.env.APP_SOURCE_DIR ? test : test.skip;
appTest("matches the app CUDA configuration", () => {
  const cm = resource("kubernetes:core/v1:ConfigMap", "-config").data;
  assert.equal(cm["config.toml"], readFileSync(`${process.env.APP_SOURCE_DIR}/config/${name}${diarization ? "-diarization" : ""}-cuda.toml`, "utf8"));
});
test("uses the exact config, truthful health CLI, and mutually exclusive explicit preparation", () => {
  const cm = resource("kubernetes:core/v1:ConfigMap", "-config").data;
  assert.equal(cm["config.toml"], diarization ? diarizationConfigToml : configToml); assert.match(configToml, /device = "cuda:0"/);
  const template = phase === "serve" ? resource("kubernetes:apps/v1:Deployment", "").spec.template : resource("kubernetes:batch/v1:Job", `-prepare-${valid.artifactSet}-job`).spec.template;
  assert.equal(template.metadata.annotations["whispers.holdenitdown.net/config-checksum"], createHash("sha256").update(JSON.stringify({ "config.toml": cm["config.toml"], "prepare.sh": cm["prepare.sh"], "verify.sh": cm["verify.sh"], ...extraData })).digest("hex"));
  assert.equal(cm["verify.sh"], verifyScript); assert.equal(cm["prepare.sh"], preparationScript(valid.artifactSet));
  const container = pod().containers[0];
  if (phase === "serve") {
    assert.equal(records.filter((r) => r.type === "kubernetes:batch/v1:Job").length, 0);
    const spec = resource("kubernetes:apps/v1:Deployment", "").spec;
    assert.equal(spec.replicas, 1); assert.deepEqual(spec.strategy, { type: "Recreate" });
    assert.deepEqual(container.command, [`${name}-server`]); assert.deepEqual(container.args, ["--config", configPath]);
    for (const key of ["startupProbe", "readinessProbe", "livenessProbe"]) {
      assert.deepEqual(container[key].exec.command, [`${name}-server`, "health", "--endpoint", "http://127.0.0.1:50051"]);
      assert.equal(container[key].timeoutSeconds, 5);
    }
    assert.ok(container.startupProbe.periodSeconds * container.startupProbe.failureThreshold > startupSeconds);
  } else {
    assert.equal(records.filter((r) => r.type === "kubernetes:apps/v1:Deployment").length, 0);
    const job = resource("kubernetes:batch/v1:Job", `-prepare-${valid.artifactSet}-job`).spec;
    assert.equal(job.backoffLimit, 0); assert.equal(job.activeDeadlineSeconds, 14400); assert.equal(pod().restartPolicy, "Never");
    assert.deepEqual(container.command, ["/bin/sh"]); assert.deepEqual(container.args, ["-eu", "/prep/prepare.sh"]);
    assert.deepEqual(options.get(`kubernetes:batch/v1:Job::${name}-prepare-${valid.artifactSet}-job`)?.customTimeouts, { create: "250m", update: "250m" });
  }
});
test("exports all signals only from serve pods with unique identity and downward API metadata", () => {
  const entries = pod().containers[0].env;
  const telemetry = entries.filter((e: any) => /^(OTEL_|WHISPERS_DEPLOYMENT_ENVIRONMENT|K8S_NAMESPACE|K8S_POD_NAME|K8S_POD_UID)/.test(e.name));
  assert.deepEqual(telemetry, phase === "prepare" ? [] : [
    { name: "OTEL_SERVICE_NAME", value: name },
    { name: "WHISPERS_DEPLOYMENT_ENVIRONMENT", value: "prod" },
    { name: "OTEL_EXPORTER_OTLP_ENDPOINT", value: "https://telemetry.holdenitdown.net:4318" },
    { name: "OTEL_EXPORTER_OTLP_PROTOCOL", value: "http/protobuf" },
    ...Object.entries({ K8S_NAMESPACE: "metadata.namespace", K8S_POD_NAME: "metadata.name", K8S_POD_UID: "metadata.uid" })
      .map(([name, fieldPath]) => ({ name, valueFrom: { fieldRef: { fieldPath } } })),
  ]);
});
appTest("pins preparation verification to the repository STT artifact manifest", () => {
  const manifest = JSON.parse(readFileSync(`${process.env.APP_SOURCE_DIR}/services/kyutai-stt/model/manifest.json`, "utf8"));
  assert.equal(revision, manifest.revision);
  assert.equal(extraData["checksums.sha256"], manifest.files.map((file: any) => `${file.sha256}  ${file.name}\n`).join(""));
  for (const file of manifest.files) {
    assert.ok(verifyScript.includes(`stat -c %s "$1/${file.name}"`));
    assert.ok(verifyScript.includes(`= ${file.bytes}`));
  }
  assert.equal(prepareCommand, 'kyutai-stt-server prepare-model --model-dir "$stage/models"');
});
test("has only a private Service, router-only ingress, offline serving, and separate preparation HTTPS", () => {
  const selector = { "app.kubernetes.io/name": name, "app.kubernetes.io/part-of": "whispers" };
  assert.deepEqual(resource("kubernetes:core/v1:Service", "").spec, { type: "ClusterIP", selector, ports: [{ name: "grpc", port: 50051, targetPort: "grpc", protocol: "TCP", appProtocol: "kubernetes.io/h2c" }] });
  assert.deepEqual(resource("kubernetes:networking.k8s.io/v1:NetworkPolicy", "-network").spec, {
    podSelector: { matchLabels: selector }, policyTypes: ["Ingress", "Egress"],
    ingress: [{ from: [{ podSelector: { matchLabels: { "app.kubernetes.io/name": "whispers", "app.kubernetes.io/part-of": "whispers" } } }], ports: [{ port: 50051, protocol: "TCP" }] }], egress: [
      { to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } } }], ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }] },
      { ports: [{ port: 4318, protocol: "TCP" }] },
    ],
  });
  const prep = resource("kubernetes:networking.k8s.io/v1:NetworkPolicy", "-prepare-network").spec;
  assert.deepEqual(prep.podSelector, { matchLabels: { ...selector, "app.kubernetes.io/name": `${name}-prepare` } });
  assert.deepEqual(prep.policyTypes, ["Ingress", "Egress"]); assert.deepEqual(prep.ingress, []);
  assert.deepEqual(prep.egress[0], { to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } } }], ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }] });
  assert.deepEqual(prep.egress[1].ports, [{ port: 443, protocol: "TCP" }]);
  assert.equal(prep.egress[1].to[0].ipBlock.cidr, "0.0.0.0/0"); assert.ok(prep.egress[1].to[0].ipBlock.except.includes("10.0.0.0/8"));
  assert.deepEqual(records.map((r) => r.type).sort(), ["pulumi:pulumi:Stack", "pulumi:providers:kubernetes", "kubernetes:core/v1:Namespace", "kubernetes:core/v1:PersistentVolume", "kubernetes:core/v1:PersistentVolumeClaim", ...(diarization ? ["kubernetes:core/v1:PersistentVolumeClaim"] : []), "kubernetes:core/v1:ConfigMap", "kubernetes:core/v1:Service", "kubernetes:networking.k8s.io/v1:NetworkPolicy", "kubernetes:networking.k8s.io/v1:NetworkPolicy", phase === "serve" ? "kubernetes:apps/v1:Deployment" : "kubernetes:batch/v1:Job"].sort());
  const workload = options.get(phase === "serve" ? `kubernetes:apps/v1:Deployment::${name}` : `kubernetes:batch/v1:Job::${name}-prepare-${valid.artifactSet}-job`);
  assert.equal((workload?.dependsOn as pulumi.Resource[]).length, 2);
});
test("preparation script skips verified final artifacts, locks concurrent retries, and preserves failed stages", () => {
  const root = mkdtempSync(`${__dirname}/.whispers-pulumi-models-`);
  after(() => rmSync(root, { recursive: true, force: true }));
  const script = preparationScript("test-set");
  assert.match(script, /mv -T -n/); assert.doesNotMatch(script, /\brm\b|trap /);
  assert.ok(script.indexOf('verify "$stage/models"') < script.indexOf('mv -T -n'));
  assert.match(script, /mkdir "\$lock"/); assert.match(script, /mkdir "\$stage"/);
  function fixture(label: string, fail = false) {
    const dir = `${root}/${label}`; mkdirSync(dir);
    const verify = `${dir}/verify.sh`; writeFileSync(verify, 'test "$(cat "$1/artifact")" = pinned\n');
    // BSD mv lacks -T; this fixture has only directory targets and tests the state machine, not GNU mv.
    const local = script.split("/export").join(`${dir}/export`).replace("/prep/verify.sh", verify).replace(prepareCommand, fail ? 'printf dirty > "$stage/models/artifact"; exit 2' : 'printf pinned > "$stage/models/artifact"').replace("mv -T -n", "mv -n");
    const path = `${dir}/prepare.sh`; writeFileSync(path, local);
    return { path, run: () => spawnSync("/bin/sh", ["-eu", path], { encoding: "utf8" }), base: `${dir}/export/${name}/${revision}` };
  }
  const good = fixture("good"); assert.equal(good.run().status, 0); assert.equal(good.run().status, 0);
  assert.equal(readFileSync(`${good.base}/test-set/artifact`, "utf8"), "pinned");
  assert.equal(readFileSync(`${good.base}/test-set/.complete`, "utf8").trim(), `${name}/${revision}/test-set`);
  const dirty = fixture("dirty"); mkdirSync(`${dirty.base}/test-set`, { recursive: true });
  assert.notEqual(dirty.run().status, 0); assert.equal(existsSync(`${dirty.base}/test-set.lock`), true);
  const locked = fixture("locked"); mkdirSync(`${locked.base}/test-set.lock`, { recursive: true });
  assert.notEqual(locked.run().status, 0); assert.equal(existsSync(`${locked.base}/test-set.stage`), false);
  const failed = fixture("failed", true); assert.notEqual(failed.run().status, 0);
  assert.equal(existsSync(`${failed.base}/test-set`), false); assert.equal(existsSync(`${failed.base}/test-set.stage/models/artifact`), true);
  assert.notEqual(failed.run().status, 0);
  const wrongHash = fixture("wrong-hash"); writeFileSync(wrongHash.path, readFileSync(wrongHash.path, "utf8").replace("printf pinned", "printf incorrect"));
  assert.notEqual(wrongHash.run().status, 0); assert.equal(existsSync(`${wrongHash.base}/test-set`), false);
  assert.equal(existsSync(`${wrongHash.base}/test-set.stage/models/artifact`), true);
  const corrupt = fixture("corrupt"); assert.equal(corrupt.run().status, 0); writeFileSync(`${corrupt.base}/test-set/artifact`, "corrupt");
  assert.notEqual(corrupt.run().status, 0); assert.equal(readFileSync(`${corrupt.base}/test-set/artifact`, "utf8"), "corrupt");
});
test("preserves artifact grammar and paths with DNS-safe bounded preparation Job identities", () => {
  for (const artifactSet of ["a", "set-", "a".repeat(39) + "-"]) {
    for (const selectedPhase of ["prepare", "serve"]) {
      assert.equal(validate({ ...valid, phase: selectedPhase, artifactSet }).artifactPath, `${name}/${revision}/${artifactSet}`);
      assert.throws(() => validate({ ...valid, phase: selectedPhase, artifactSet: artifactSet.padEnd(41, "a") }), /artifactSet/);
    }
  }
  if (phase === "prepare") {
    const jobs = records.filter((r) => r.type === "kubernetes:batch/v1:Job");
    assert.equal(jobs.length, 1);
    const expected = `${name}-prepare-${valid.artifactSet}-job`;
    assert.equal(jobs[0].name, expected); assert.equal(jobs[0].inputs.metadata.name, expected);
    assert.match(expected, /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
    assert.ok(expected.length <= 63);
    if (valid.artifactSet.length === 40) assert.equal(expected.length, 63);
  }
});
test("diarization is opt-in with strict independent gates and pinned safe model paths", () => {
  assert.equal(validate().diarization, undefined);
  assert.equal(validate({ ...valid, diarizationEnabled: "false" }).diarization, undefined);
  for (const bad of ["", "True", "1", "true\n", " false"]) assert.throws(() => validate({ ...valid, diarizationEnabled: bad }), /diarizationEnabled/);
  const enabled = { ...valid, phase: "serve", ...diarizationValues };
  assert.equal(validate(enabled).diarization?.modelPath, diarizationValues.diarizationModelPath);
  for (const key of ["diarizationModelPath", "diarizationArtifactsVerified"]) {
    const missing: Record<string, string> = { ...enabled }; delete missing[key];
    assert.throws(() => validate(missing), new RegExp(key));
  }
  for (const bad of ["false", "True", "true\n"]) assert.throws(() => validate({ ...enabled, diarizationArtifactsVerified: bad }), /diarizationArtifactsVerified/);
  for (const bad of ["../models", "/export/models/x", `pyannote-diarization/${diarizationRevision}/../x`, `pyannote-diarization/${diarizationRevision}/x/y`, diarizationValues.diarizationModelPath.replace(diarizationRevision, "a".repeat(40)), `${diarizationValues.diarizationModelPath}\n`, `pyannote-diarization/${diarizationRevision}/${"a".repeat(41)}`]) {
    assert.throws(() => validate({ ...enabled, diarizationModelPath: bad }), /diarizationModelPath/);
  }
  assert.throws(() => validate({ ...enabled, artifactsVerified: "false" }), /artifactsVerified/);
  assert.throws(() => validate({ ...enabled, phase: "prepare" }), /serve phase/);
});
test("isolates retained disk-backed scratch and mounts verified Community-1 read-only", () => {
  const spec = pod(); const mounts = spec.containers[0].volumeMounts;
  const claims = records.filter((r) => r.type === "kubernetes:core/v1:PersistentVolumeClaim");
  assert.equal(claims.length, diarization ? 2 : 1);
  if (!diarization) {
    assert.equal(mounts.some((m: any) => ["/recordings", "/diarization-models"].includes(m.mountPath)), false);
    return;
  }
  const scratch = resource("kubernetes:core/v1:PersistentVolumeClaim", "-recordings");
  assert.deepEqual(scratch.spec, { accessModes: ["ReadWriteMany"], volumeMode: "Filesystem", storageClassName: "shared-fs", resources: { requests: { storage: "4Gi" } } });
  assert.equal(options.get(`kubernetes:core/v1:PersistentVolumeClaim::${name}-recordings`)?.retainOnDelete, true);
  assert.equal(spec.securityContext.fsGroup, 65532);
  assert.deepEqual(mounts.find((m: any) => m.mountPath === "/diarization-models"), { name: "models", mountPath: "/diarization-models", subPath: diarizationValues.diarizationModelPath, readOnly: true });
  assert.deepEqual(mounts.find((m: any) => m.mountPath === "/recordings"), { name: "recordings", mountPath: "/recordings" });
  assert.deepEqual(spec.volumes.find((v: any) => v.name === "recordings"), { name: "recordings", persistentVolumeClaim: { claimName: `${name}-recordings` } });
  assert.notEqual(createHash("sha256").update(configToml).digest("hex"), createHash("sha256").update(diarizationConfigToml).digest("hex"));
});
test("also checks enabled diarization in an isolated mock process", () => {
  if (process.env.TEST_PHASE || diarization) return;
  const result = spawnSync(process.execPath, ["test", "index.test.ts"], { cwd: __dirname, env: { ...process.env, TEST_DIARIZATION: "true" }, encoding: "utf8", timeout: 120000 });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});
test("also checks preparation edge cases in isolated mock processes", () => {
  if (process.env.TEST_PHASE || diarization) return;
  for (const artifactSet of ["a", "set-", "a".repeat(39) + "-"]) {
    const result = spawnSync(process.execPath, ["test", "index.test.ts"], { cwd: __dirname, env: { ...process.env, TEST_PHASE: "prepare", TEST_ARTIFACT_SET: artifactSet }, encoding: "utf8", timeout: 120000 });
    assert.equal(result.status, 0, `${artifactSet}: ${result.stdout}\n${result.stderr}`);
  }
});
