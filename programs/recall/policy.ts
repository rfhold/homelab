import { isIPv4 } from "node:net";

export function validateTarget(stack: string, context: string, namespace: string, hostname: string): void {
  if (stack !== "prod" || context !== "pantheon" || namespace !== "recall" || hostname !== "recall.holdenitdown.net") {
    throw new Error("Recall requires recall/prod on Pantheon with the production namespace and hostname");
  }
}

export function validateClients(ids: string[]): void {
  if (ids.length !== 3 || new Set(ids).size !== 3 || ids.some(id => !/^[a-z0-9-]+$/.test(id))) {
    throw new Error("Recall requires three distinct client IDs");
  }
}

export function httpsOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value) throw new Error("Expected a bare HTTPS origin");
  return value;
}

export function callback(value: string): string {
  const url = new URL(value);
  const loopback = url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port;
  if ((!loopback && url.protocol !== "https:") || url.username || url.password || url.href !== value ||
      url.search || url.hash || url.pathname === "/" || value.includes("*")) {
    throw new Error("Expected an exact HTTPS or loopback MCP callback");
  }
  return value;
}

export function ingressCidr(value: string): string {
  if (!value.endsWith("/32") || !isIPv4(value.slice(0, -3))) throw new Error("Expected a single ingress IPv4 address");
  return value;
}

export function recallImage(value: string): string {
  if (!/^cr\.holdenitdown\.net\/rfhold\/recall@sha256:[a-f0-9]{64}$/.test(value)) {
    throw new Error("Expected a digest-pinned Recall image");
  }
  return value;
}
