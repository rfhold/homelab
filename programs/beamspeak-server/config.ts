import { isIPv4 } from "node:net";
import type { Config, Output } from "@pulumi/pulumi";

interface Settings {
  image: string;
  proxyImage: string;
  mediaAddress: string;
  ranges: string[];
  listeners: Record<"server" | "accounts", string>;
  gatewayLabels: Record<string, string>;
  attachments: "disabled" | "persistent";
  storageClassName: string;
  sizes: Record<"server" | "accounts", string>;
  owner?: Output<string>;
}

function privateRange(cidr: string): boolean {
  const [ip, bits, ...rest] = cidr.split("/");
  if (rest.length || !isIPv4(ip) || !/^(?:[89]|[12]\d|3[0-2])$/.test(bits)) return false;
  const [first, second] = ip.split(".").map(Number);
  const prefix = Number(bits);
  const address = ip.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
  return address % 2 ** (32 - prefix) === 0 && (first === 10 ||
    (first === 172 && second >= 16 && second <= 31 && prefix >= 12) ||
    (first === 192 && second === 168 && prefix >= 16));
}

export function settings(config: Config): Settings {
  const image = config.require("image");
  const proxyImage = config.require("caddyImage");
  if (!/^cr\.holdenitdown\.net\/rfhold\/beamspeak-server@sha256:[a-f0-9]{64}$/.test(image) ||
      !/^(?:docker\.io\/library\/)?caddy@sha256:[a-f0-9]{64}$/.test(proxyImage)) {
    throw new Error("Expected pinned BeamSpeak and Caddy OCI digests");
  }
  const mediaAddress = config.require("mediaAddress");
  if (!isIPv4(mediaAddress) || !mediaAddress.startsWith("172.16.3.") || /\.(0|255)$/.test(mediaAddress)) {
    throw new Error("Reserve a Pantheon media address on the Nebula-routed LAN");
  }
  const ranges = [config.require("lanCidr"), config.require("nebulaSourceCidr")];
  if (!ranges.every(privateRange)) throw new Error("Expected canonical private LAN and Nebula source CIDRs");
  const listeners = { server: config.require("serverListener"), accounts: config.require("accountsListener") };
  if (!Object.values(listeners).every(name => /^https-[a-z0-9-]+$/.test(name))) {
    throw new Error("Specify the private Gateway HTTPS listeners");
  }
  const gatewayLabels = config.requireObject<Record<string, string>>("gatewayLabels");
  if (!gatewayLabels || !Object.keys(gatewayLabels).length ||
      !Object.values(gatewayLabels).every(value => typeof value === "string" && value.length)) {
    throw new Error("Select the private Gateway pods");
  }
  const attachments = config.require("attachments");
  if (attachments !== "disabled" && attachments !== "persistent") throw new Error("Choose disabled or persistent attachments");
  if (config.require("membership") !== "invite-only") throw new Error("Only invite-only membership is supported");
  const storageClassName = config.require("storageClass");
  if (!storageClassName.trim()) throw new Error("Select a persistent storage class");
  const sizes = { server: config.require("serverStorage"), accounts: config.require("accountsStorage") };
  const enrollmentOnly = config.requireBoolean("enrollmentOnly");
  const owner = enrollmentOnly ? undefined : config.requireSecret("owner").apply(id => {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Provide a private owner account ID");
    return id;
  });
  return { image, proxyImage, mediaAddress, ranges, listeners, gatewayLabels, attachments, storageClassName, sizes, owner };
}
