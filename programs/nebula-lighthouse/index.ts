import * as cloudflare from "@pulumi/cloudflare";
import * as command from "@pulumi/command";
import * as hcloud from "@pulumi/hcloud";
import * as pulumi from "@pulumi/pulumi";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { CloudflareApiToken, CloudflareTokenUsage } from "../../src/components/cloudflare-account-token";
import { lighthouseConfig, nebulaPort, validateNebulaAddresses, validateSshCidrs, nebulaGateways, type NebulaAddressPlan, type NebulaDevice } from "../../src/components/nebula-config";
import { NebulaCa, NebulaLeaf } from "../../src/providers/nebula/identity";
import { renderCloudInit } from "./cloud-init";

const config = new pulumi.Config();
const addresses = config.requireObject<NebulaAddressPlan>("addresses");
const devices = config.getObject<NebulaDevice[]>("devices") ?? [];
const prefix = validateNebulaAddresses(addresses, devices);
const location = config.require("location");
const adminCidrs = config.requireSecretObject<string[]>("adminCidrs").apply(cidrs => {
  validateSshCidrs(cidrs);
  return cidrs;
});
const binary = config.require("nebulaCertPath");
const hostKey = config.get("sshHostKey");
const zoneId = config.get("publicZoneId");
if (zoneId && !hostKey) throw new Error("Verify the SSH host key before enabling public DNS");
const sshPrivateKey = hostKey ? config.getSecret("adminSshPrivateKey") : undefined;
const agentSocketPath = hostKey && !sshPrivateKey ? process.env.SSH_AUTH_SOCK : undefined;
if (hostKey && !sshPrivateKey && !agentSocketPath) {
  throw new Error("Set SSH_AUTH_SOCK for the admin SSH key or supply the adminSshPrivateKey secret");
}

const labels = { managed_by: "pulumi", component: "nebula-lighthouse" };
const ip = new hcloud.PrimaryIp("lighthouse-ipv4", {
  type: "ipv4", location, assigneeType: "server", autoDelete: false, labels,
}, { protect: true });
const firewall = new hcloud.Firewall("lighthouse-firewall", {
  labels,
  rules: [
    { direction: "in", protocol: "tcp", port: "22", sourceIps: adminCidrs, description: "Restricted administrative SSH" },
    { direction: "in", protocol: "udp", port: String(nebulaPort), sourceIps: ["0.0.0.0/0"], description: "Nebula transport" },
    { direction: "in", protocol: "icmp", sourceIps: ["0.0.0.0/0"], description: "ICMP and path MTU discovery" },
  ],
}, { additionalSecretOutputs: ["rules"] });
const server = new hcloud.Server("nebula-lighthouse", {
  location, labels,
  serverType: config.require("serverType"),
  image: config.require("image"),
  userData: pulumi.all([adminCidrs, config.requireSecret("adminSshPublicKey")])
    .apply(([cidrs, key]) => renderCloudInit(cidrs, key)),
  publicNets: [{ ipv4Enabled: true, ipv4: ip.id.apply(Number), ipv6Enabled: false }],
  firewallIds: [firewall.id.apply(Number)],
  shutdownBeforeDeletion: true,
}, { deleteBeforeReplace: true, additionalSecretOutputs: ["userData"] });

const ca = new NebulaCa("nebula-ca", {
  binary, certName: "homelab-nebula", network: addresses.cidr, duration: "43800h",
});

function leaf(name: "pantheon" | "romulus" | "lighthouse"): NebulaLeaf {
  const renewal = config.getNumber(`${name}Renewal`) ?? 0;
  if (!Number.isSafeInteger(renewal) || renewal < 0) throw new Error(`Expected a non-negative ${name}Renewal`);
  return new NebulaLeaf(`${name}-identity`, {
    binary,
    certName: name,
    network: `${addresses[name]}/${prefix}`,
    group: name === "lighthouse" ? "lighthouse" : "cluster-peer",
    duration: "8760h",
    renewal,
    ...(name === "lighthouse" ? {} : { unsafeNetworks: nebulaGateways[name].routes.join(",") }),
    caCertificate: ca.certificate,
    caPrivateKey: ca.privateKey,
  });
}

const vmIdentity = leaf("lighthouse");
const pantheon = leaf("pantheon");
const romulus = leaf("romulus");
const deviceIdentities = devices.map(device => [device.name, new NebulaLeaf(`${device.name}-device`, {
  binary, certName: device.name, network: `${device.address}/${prefix}`,
  group: device.access, duration: "8760h", renewal: device.renewal ?? 0, publicKey: device.publicKey,
  caCertificate: ca.certificate, caPrivateKey: ca.privateKey,
})] as const);
export const endpointHost = config.require("endpointHost");
export const endpointPort = nebulaPort;
export const lighthouseOverlayIp = addresses.lighthouse;
export const publicIpv4 = ip.ipAddress;
export const caCertificate = ca.certificate;
export const serverId = server.id;

function peerIdentity(identity: NebulaLeaf): pulumi.Output<{ certificate: string; privateKey: string }> {
  return pulumi.secret(pulumi.all([identity.certificate, identity.privateKey]).apply(([certificate, privateKey]) => ({
    certificate, privateKey,
  })));
}

export const pantheonIdentity = peerIdentity(pantheon);
export const romulusIdentity = peerIdentity(romulus);
export const pantheonFingerprint = pantheon.fingerprint;
export const romulusFingerprint = romulus.fingerprint;
export const deviceCertificates = Object.fromEntries(deviceIdentities.map(([name, identity]) =>
  [name, { certificate: identity.certificate, fingerprint: identity.fingerprint }]));

let record: cloudflare.DnsRecord | undefined;
if (hostKey) {
  const script = readFileSync(join(__dirname, "install-identity.py"), "utf8");
  const install = `sudo -n /usr/bin/python3 -c '${script.replace(/'/g, "'\\''")}' ${nebulaPort}`;
  const provision = new command.remote.Command("lighthouse-install", {
    connection: {
      host: server.ipv4Address, hostKey, user: "nebula-admin", dialErrorLimit: 30,
      ...(sshPrivateKey ? { privateKey: sshPrivateKey } : { agentSocketPath }),
    },
    create: install,
    update: install,
    stdin: pulumi.secret(pulumi.jsonStringify({
      "ca.crt": ca.certificate,
      "host.crt": vmIdentity.certificate,
      "host.key": vmIdentity.privateKey,
      "config.yml": stringify(lighthouseConfig()),
    })),
    triggers: [server.id, vmIdentity.fingerprint],
    logging: "none",
    addPreviousOutputInEnv: false,
  }, { additionalSecretOutputs: ["stdin", "stdout", "stderr"] });
  if (zoneId) {
    const token = new CloudflareApiToken("lighthouse-zone", {
      usage: CloudflareTokenUsage.DNS, zoneIds: [zoneId], name: "Nebula lighthouse DNS",
    }, { dependsOn: provision });
    const dnsProvider = new cloudflare.Provider("lighthouse-zone-dns", { apiToken: token.value });
    record = new cloudflare.DnsRecord("lighthouse-dns", {
      zoneId, name: endpointHost, type: "A", content: publicIpv4, ttl: 300, proxied: false,
    }, { provider: dnsProvider, dependsOn: provision });
  }
}
export const bootstrapConfigured = record ? record.id.apply(() => true) : pulumi.output(false);
