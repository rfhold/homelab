import * as cloudflare from "@pulumi/cloudflare";
import * as command from "@pulumi/command";
import * as hcloud from "@pulumi/hcloud";
import * as pulumi from "@pulumi/pulumi";
import * as tls from "@pulumi/tls";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const config = new pulumi.Config();
const domain = config.require("domain");
const zoneId = config.require("zoneId");
const location = config.require("location");
const image = config.require("image");
if (pulumi.getStack() !== "prod" || domain !== "beamspeak.io" || config.getBoolean("running") === false ||
    (config.getNumber("machines") ?? 1) !== 1 || process.env.BEAMSPEAK_RESTORE !== undefined ||
    !/^ghcr\.io\/rfhold\/beamspeak-server@sha256:[a-f0-9]{64}$/.test(image)) {
  throw new Error("Expected the existing single production host and a pinned BeamSpeak image");
}

const adminCidrs = config.requireSecretObject<string[]>("adminCidrs");
const backupKeys = config.requireObject<string[]>("backupKeys");
if (!backupKeys.length || backupKeys.some(key => !/^ssh-ed25519 [A-Za-z0-9+/=]+( [^\r\n]+)?$/.test(key))) {
  throw new Error("Expected restricted backup public keys");
}
const authorized = backupKeys.map(key => `restrict,command="beamspeak-backup save" ${key}`).join("\n");
const labels = { managed_by: "pulumi", component: "beamspeak" };
const everyone = ["0.0.0.0/0"];
const servers = [
  { name: "private", port: 8080 },
  { name: "public", port: 8090 },
  { name: "thinktank", port: 8100 },
  { name: "bool", port: 8110 },
];

new tls.PrivateKey("issuer", { algorithm: "ED25519" }, { protect: true });
const adminKey = new tls.PrivateKey("admin", { algorithm: "ED25519" });
const sshKey = new hcloud.SshKey("beamspeak-deploy", { publicKey: adminKey.publicKeyOpenssh, labels });
const inbound = (protocol: string, port: string | undefined, sourceIps: pulumi.Input<string[]>, description: string) =>
  ({ direction: "in", protocol, port, sourceIps, description });
const firewall = new hcloud.Firewall("beamspeak", {
  labels,
  rules: [
    inbound("tcp", "22", adminCidrs, "Administrative SSH"),
    inbound("tcp", "80", everyone, "Certificates and redirects"),
    inbound("tcp", "443", everyone, "Browser client and connections"),
    inbound("udp", "443", everyone, "HTTP/3"),
    ...servers.flatMap(it => ["udp", "tcp"].map(protocol =>
      inbound(protocol, `${it.port}-${it.port + 2}`, everyone, `Voice for ${it.name}`))),
    inbound("icmp", undefined, everyone, "ICMP"),
  ],
}, { additionalSecretOutputs: ["rules"] });

const ip = new hcloud.PrimaryIp("beamspeak", { type: "ipv4", location, autoDelete: false, labels });
const hostKey = new tls.PrivateKey("host", { algorithm: "ED25519" });
const server = new hcloud.Server("beamspeak", {
  name: "beamspeak",
  location, labels,
  serverType: config.require("serverType"),
  image: "debian-13",
  sshKeys: [sshKey.id, ...(config.getObject<string[]>("sshKeys") ?? [])],
  userData: pulumi.jsonStringify({
    ssh_deletekeys: true,
    ssh_keys: { ed25519_private: hostKey.privateKeyOpenssh, ed25519_public: hostKey.publicKeyOpenssh },
    ssh_pwauth: false,
    package_update: true,
    packages: ["caddy", "unattended-upgrades"],
  }).apply(json => `#cloud-config\n${json}`),
  publicNets: [{ ipv4Enabled: true, ipv4: ip.id.apply(Number), ipv6Enabled: false }],
  firewallIds: [firewall.id.apply(Number)],
  shutdownBeforeDeletion: true,
}, { additionalSecretOutputs: ["userData"], deleteBeforeReplace: true, ignoreChanges: ["sshKeys"], protect: true });

const names = [...servers.map(it => it.name), "id"];
const records = names.map(name => new cloudflare.DnsRecord(name, {
  zoneId, name: `${name}.${domain}`, type: "A", content: ip.ipAddress, ttl: 300, proxied: false,
}));
const connection = {
  host: ip.ipAddress, user: "root", privateKey: adminKey.privateKeyOpenssh,
  hostKey: hostKey.publicKeyOpenssh, dialErrorLimit: 60,
};
const script = (file: string): string =>
  `bash -s -- '${image}' <<'BEAMSPEAK_SCRIPT'\n${readFileSync(join(__dirname, file), "utf8")}\nBEAMSPEAK_SCRIPT`;
const prepare = new command.remote.Command("container-preflight", {
  connection, create: `set -e\ncmp -s /root/.ssh/authorized_keys2 - <<'KEYS'\n${authorized}\nKEYS\n${script("prepare.sh")}`, addPreviousOutputInEnv: false,
}, { dependsOn: server });
const install = script("install.sh");
new command.remote.Command("install", {
  connection, create: install, update: install, triggers: [server.id, image], addPreviousOutputInEnv: false,
}, { dependsOn: [prepare, ...records] });

export const ipv4 = ip.ipAddress;
export const ipv4s = [ip.ipAddress];
export const urls = names.map(name => `https://${name}.${domain}`);
export const deployKey = adminKey.privateKeyOpenssh;
export const hostPublicKey = hostKey.publicKeyOpenssh;
