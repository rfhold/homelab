import { name, revision, diarizationRevision } from "./model";

export interface ConfigReader { require(key: string): string; get(key: string): string | undefined }

export function requireImmutableImage(image: string): string {
  const expected = `cr.holdenitdown.net/rfhold/${name}@sha256:`;
  if (!image.startsWith(expected) || !/^[a-f0-9]{64}$/.test(image.slice(expected.length)) || /\s/.test(image)) {
    throw new Error(`image must be ${expected}<64 lowercase hex digits>`);
  }
  return image;
}

function cpu(value: string, key: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,3})|(m))?$/.exec(value);
  if (!match || match[0] !== value) throw new Error(`${key} must use positive cores or integer millicores`);
  const amount = match[3] ? BigInt(match[1]) : BigInt(match[1]) * 1000n + BigInt((match[2] ?? "").padEnd(3, "0"));
  if (amount <= 0n) throw new Error(`${key} must be positive`);
  return amount;
}

export function bytes(value: string, key: string): bigint {
  const match = /^(\d+)([kMGTPE]|[KMGTPE]i)?$/.exec(value);
  if (!match || match[0] !== value) throw new Error(`${key} must use positive integer bytes or integer SI/binary units`);
  const suffix = match[2] ?? "";
  const exponent = suffix ? "KMGTPE".indexOf(suffix[0].toUpperCase()) + 1 : 0;
  const amount = BigInt(match[1]) * (suffix.endsWith("i") ? 1024n : 1000n) ** BigInt(exponent);
  if (amount <= 0n) throw new Error(`${key} must be positive`);
  return amount;
}

function budget(config: ConfigReader, prefix: string) {
  const cpuRequest = config.require(`${prefix}CpuRequest`);
  const cpuLimit = config.require(`${prefix}CpuLimit`);
  const memoryRequest = config.require(`${prefix}MemoryRequest`);
  const memoryLimit = config.require(`${prefix}MemoryLimit`);
  if (cpu(cpuRequest, `${prefix}CpuRequest`) > cpu(cpuLimit, `${prefix}CpuLimit`)) throw new Error(`${prefix}CpuRequest must not exceed limit`);
  if (bytes(memoryRequest, `${prefix}MemoryRequest`) > bytes(memoryLimit, `${prefix}MemoryLimit`)) throw new Error(`${prefix}MemoryRequest must not exceed limit`);
  return { requests: { cpu: cpuRequest, memory: memoryRequest }, limits: { cpu: cpuLimit, memory: memoryLimit } };
}

export function readDeploymentConfig(config: ConfigReader, kubernetes: ConfigReader) {
  const context = kubernetes.require("context");
  if (context !== "pantheon") throw new Error("kubernetes:context must be pantheon");
  const namespace = config.require("namespace");
  if (namespace !== "whispers") throw new Error("namespace must be whispers");
  const image = requireImmutableImage(config.require("image"));
  const phase = config.require("phase");
  if (phase !== "prepare" && phase !== "serve") throw new Error("phase must be prepare or serve");
  if (phase === "serve" && config.require("artifactsVerified") !== "true") throw new Error("artifactsVerified must be true after operator verification");
  const artifactSet = config.require("artifactSet");
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(artifactSet) || /\s/.test(artifactSet)) throw new Error("artifactSet must be a safe lowercase component of at most 40 characters");
  const storage = config.require("storage");
  bytes(storage, "storage");
  const enabled = config.get("diarizationEnabled") ?? "false";
  if (enabled !== "true" && enabled !== "false") throw new Error("diarizationEnabled must be literal true or false");
  let diarization: { modelPath: string } | undefined;
  if (enabled === "true") {
    if (phase !== "serve") throw new Error("diarizationEnabled requires serve phase; prepare Community-1 outside Pulumi");
    const modelPath = config.require("diarizationModelPath");
    const prefix = `pyannote-diarization/${diarizationRevision}/`;
    const set = modelPath.slice(prefix.length);
    if (!modelPath.startsWith(prefix) || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(set) || /\s/.test(modelPath)) {
      throw new Error(`diarizationModelPath must be ${prefix}<safe lowercase immutable set of at most 40 characters>`);
    }
    if (config.require("diarizationArtifactsVerified") !== "true") throw new Error("diarizationArtifactsVerified must be true after separate Community-1 operator verification");
    diarization = { modelPath };
  }
  return {
    context, namespace, image, phase, artifactSet, storage, diarization,
    artifactPath: `${name}/${revision}/${artifactSet}`,
    serveResources: budget(config, "serve"), prepareResources: budget(config, "prepare"),
  };
}
