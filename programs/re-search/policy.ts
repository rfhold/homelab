export function requireImmutableImage(image: string): string {
  if (!/^[^\s@]+@sha256:[a-f0-9]{64}$/.test(image)) {
    throw new Error("image must be an immutable sha256 digest reference");
  }
  return image;
}

export function validateWrappingKeyVersions(versions: string[], activeVersion: string): void {
  if (
    versions.length === 0 ||
    new Set(versions).size !== versions.length ||
    !versions.includes(activeVersion) ||
    versions.some((version) => !/^[a-z0-9][a-z0-9-]{0,62}$/.test(version))
  ) {
    throw new Error("mcpOAuthWrappingKeyVersions must be unique DNS labels and contain mcpOAuthActiveWrappingKeyVersion");
  }
}

export function validateHttpsOrigin(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an HTTPS origin without credentials, path, query, or fragment`);
  }
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username !== "" ||
    url.password !== "" ||
    (url.pathname !== "/" || /\/[^/]/.test(value.slice("https://".length))) ||
    value.includes("\\") || value.includes("@") || value.includes("?") || value.includes("#") ||
    url.search !== "" || url.hash !== ""
  ) {
    throw new Error(`${name} must be an HTTPS origin without credentials, path, query, or fragment`);
  }
  return url.origin;
}

export function requireSingleHostCidr(value: string, name = "httpsIngressEgressCidr"): string {
  if (!/^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\/32$/.test(value)) {
    throw new Error(`${name} must pin one IPv4 host as /32`);
  }
  return value;
}

export function telemetrySettings(): {
  env: Record<string, string>;
  egress: { ports: { port: number; protocol: "TCP" }[] }[];
} {
  return {
    env: {
      RE_SEARCH_PYROSCOPE_URL: "https://telemetry.holdenitdown.net:4040",
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://telemetry.holdenitdown.net:4318",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
    },
    egress: [{
      ports: [{ port: 4040, protocol: "TCP" }, { port: 4318, protocol: "TCP" }],
    }],
  };
}
export function validateNatsCredentials(value: unknown): string {
  if (typeof value !== "string" || Buffer.byteLength(value) > 16_384 || value.includes("\0") ||
      !/-----BEGIN NATS USER JWT-----\s+[A-Za-z0-9_.-]+\s+------END NATS USER JWT------/.test(value) ||
      !/-----BEGIN USER NKEY SEED-----\s+SU[A-Z2-7]+\s+------END USER NKEY SEED------/.test(value)) {
    throw new Error("Missing or invalid NATS credentials");
  }
  return value;
}
