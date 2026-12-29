export interface ConfigReader {
  require(key: string): string;
}

export function requireImmutableImage(image: string): string {
  if (!/^cr\.holdenitdown\.net\/rfhold\/whispers@sha256:[a-f0-9]{64}$/.test(image) || /\s/.test(image)) {
    throw new Error("image must be cr.holdenitdown.net/rfhold/whispers@sha256:<64 lowercase hex digits>");
  }
  return image;
}

export function requireFixedValue(value: string, expected: string, key: string): string {
  if (value !== expected) throw new Error(`${key} must be ${expected}`);
  return value;
}

function cpuMillicores(value: string, key: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,3})|(m))?$/.exec(value);
  if (!match || match[0] !== value) throw new Error(`${key} must use positive cores (up to three decimals) or integer millicores`);
  const amount = match[3] ? BigInt(match[1]) : BigInt(match[1]) * 1000n + BigInt((match[2] ?? "").padEnd(3, "0"));
  if (amount <= 0n) throw new Error(`${key} must be positive`);
  return amount;
}

function memoryBytes(value: string, key: string): bigint {
  const match = /^(\d+)([kMGTPE]|[KMGTPE]i)?$/.exec(value);
  if (!match || match[0] !== value) throw new Error(`${key} must use positive integer bytes or integer k/M/G/T/P/E/Ki/Mi/Gi/Ti/Pi/Ei units`);
  const suffix = match[2] ?? "";
  const exponent = suffix ? "KMGTPE".indexOf(suffix[0].toUpperCase()) + 1 : 0;
  const amount = BigInt(match[1]) * (suffix.endsWith("i") ? 1024n : 1000n) ** BigInt(exponent);
  if (amount <= 0n) throw new Error(`${key} must be positive`);
  return amount;
}

export function readDeploymentConfig(config: ConfigReader, kubernetes: ConfigReader) {
  const context = requireFixedValue(kubernetes.require("context"), "pantheon", "kubernetes:context");
  const namespace = requireFixedValue(config.require("namespace"), "whispers", "namespace");
  const image = requireImmutableImage(config.require("image"));
  const cpuRequest = config.require("cpuRequest");
  const cpuLimit = config.require("cpuLimit");
  const memoryRequest = config.require("memoryRequest");
  const memoryLimit = config.require("memoryLimit");
  if (cpuMillicores(cpuRequest, "cpuRequest") > cpuMillicores(cpuLimit, "cpuLimit")) {
    throw new Error("cpuRequest must not exceed cpuLimit");
  }
  if (memoryBytes(memoryRequest, "memoryRequest") > memoryBytes(memoryLimit, "memoryLimit")) {
    throw new Error("memoryRequest must not exceed memoryLimit");
  }
  return {
    context, namespace, image,
    resources: {
      requests: { cpu: cpuRequest, memory: memoryRequest },
      limits: { cpu: cpuLimit, memory: memoryLimit },
    },
  };
}
