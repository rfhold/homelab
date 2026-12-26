import { isIPv4 } from "node:net";

export const nebulaPort = 4242;
export const peerConfigDir = "/etc/nebula/config";
export const peerIdentityDir = "/etc/nebula/identity";
export const lighthouseConfigDir = "/etc/nebula/current";
export const lighthouseCredential = "/run/credentials/nebula.service/host.key";

export interface NebulaAddressPlan {
  cidr: string;
  lighthouse: string;
  pantheon: string;
  romulus: string;
}

export type NebulaPeer = "pantheon" | "romulus";

export interface NebulaDevice {
  name: string;
  address: string;
  access: "services" | "admin";
  publicKey: string;
  renewal?: number;
}

export interface NebulaDeviceSite {
  hostname: string;
  device: string;
  address: string;
  port: number;
}

interface GatewayService {
  cidr: string;
  proto: "tcp" | "udp";
  port: number;
}

export interface NebulaGateway {
  routes: string[];
  services: GatewayService[];
}

const web = (cidr: string): GatewayService[] => [80, 443].map(port => ({ cidr, proto: "tcp", port }));
const dns = (cidr: string): GatewayService[] => (["tcp", "udp"] as const).map(proto => ({ cidr, proto, port: 53 }));

export const nebulaGateways: Record<NebulaPeer, NebulaGateway> = {
  pantheon: {
    routes: ["172.16.3.0/24"],
    services: [
      ...dns("172.16.3.8/32"), ...web("172.16.3.53/32"), ...web("172.16.3.60/32"),
      { cidr: "172.16.3.62/32", proto: "tcp", port: 32400 },
    ],
  },
  romulus: {
    routes: ["172.16.4.0/24", "172.16.5.50/32", "192.168.100.50/32", "192.168.100.51/32"],
    services: [
      ...dns("172.16.4.8/32"), ...web("172.16.4.60/32"),
      { cidr: "172.16.4.60/32", proto: "tcp", port: 22 },
      { cidr: "192.168.100.51/32", proto: "tcp", port: 443 },
    ],
  },
};

function ipv4Number(address: string): number {
  if (!isIPv4(address)) throw new Error("Expected an IPv4 address");
  return address.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
}

export function validateNebulaAddresses(plan: NebulaAddressPlan, devices: readonly NebulaDevice[] = []): number {
  const [base, bits, extra] = plan.cidr.split("/");
  const prefix = Number(bits);
  if (extra !== undefined || !/^\d+$/.test(bits ?? "") || prefix < 8 || prefix > 29) {
    throw new Error("Expected a canonical IPv4 overlay prefix from /8 to /29");
  }
  const start = ipv4Number(base);
  const size = 2 ** (32 - prefix);
  const hosts = [plan.lighthouse, plan.pantheon, plan.romulus, ...devices.map(device => device.address)].map(ipv4Number);
  if (start % size !== 0 || new Set(hosts).size !== hosts.length || hosts.some(ip => ip <= start || ip >= start + size - 1)) {
    throw new Error("Expected distinct usable addresses in the overlay CIDR");
  }
  if (new Set(devices.map(device => device.name)).size !== devices.length) throw new Error("Expected distinct device names");
  for (const { name, access, publicKey } of devices) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name in nebulaGateways || name === "lighthouse") {
      throw new Error("Expected an unreserved lowercase device name");
    }
    if (access !== "services" && access !== "admin") throw new Error(`Expected services or admin access for ${name}`);
    if (!/^-----BEGIN NEBULA X25519 PUBLIC KEY-----\n/.test(publicKey)) throw new Error(`Expected a Nebula public key for ${name}`);
  }
  return prefix;
}

export function validateSshCidrs(cidrs: readonly string[]): void {
  if (!Array.isArray(cidrs) || cidrs.length === 0) throw new Error("Specify at least one admin IPv4 CIDR");
  for (const cidr of cidrs) {
    const [address, bits, extra] = cidr.split("/");
    const prefix = Number(bits);
    if (extra !== undefined || !/^\d+$/.test(bits ?? "") || prefix < 1 || prefix > 32 ||
        ipv4Number(address) % (2 ** (32 - prefix)) !== 0) {
      throw new Error("Admin SSH requires canonical, non-default IPv4 CIDRs");
    }
  }
}

export function lighthouseConfig(): object {
  return {
    pki: {
      ca: `${lighthouseConfigDir}/ca.crt`, cert: `${lighthouseConfigDir}/host.crt`, key: lighthouseCredential,
    },
    listen: { host: "0.0.0.0", port: nebulaPort },
    lighthouse: { am_lighthouse: true },
    relay: { am_relay: true },
    tun: { disabled: true },
    firewall: { inbound: [], outbound: [] },
  };
}

export function deviceSitePort(site: NebulaDeviceSite): number {
  return 20000 + (ipv4Number(site.address) % 256);
}

export function deviceSiteRules(sites: readonly NebulaDeviceSite[]): string {
  const ports = sites.map(deviceSitePort);
  if (new Set(ports).size !== ports.length) throw new Error("Expected one site per device address");
  return [
    "*nat",
    ...sites.map((site, index) =>
      `-A PREROUTING -i eth0 -p tcp --dport ${ports[index]} -j DNAT --to-destination ${site.address}:${site.port}`),
    "-A POSTROUTING -o nebula0 -j MASQUERADE",
    "COMMIT",
    "",
  ].join("\n");
}

export function peerConfig(
  peer: NebulaPeer, lighthouseIp: string, endpointHost: string, port: number, sites: readonly NebulaDeviceSite[] = [],
  homeAddress?: string,
): object {
  const { routes, services } = nebulaGateways[peer];
  if (homeAddress !== undefined && !isIPv4(homeAddress)) throw new Error("Expected an IPv4 home address");
  return {
    pki: {
      ca: `${peerIdentityDir}/ca.crt`, cert: `${peerIdentityDir}/host.crt`, key: `${peerIdentityDir}/host.key`,
    },
    static_host_map: { [lighthouseIp]: [`${endpointHost}:${port}`] },
    lighthouse: {
      hosts: [lighthouseIp],
      ...(homeAddress ? { advertise_addrs: [`${homeAddress}:${nebulaPort}`] } : {}),
    },
    listen: { host: "0.0.0.0", port: homeAddress ? nebulaPort : 0 },
    punchy: { punch: true },
    relay: { relays: [lighthouseIp], use_relays: true },
    tun: { dev: "nebula0" },
    firewall: {
      inbound: [
        { port: "any", proto: "icmp", group: "cluster-peer" },
        { port: "any", proto: "icmp", group: "services" },
        { port: "any", proto: "icmp", group: "admin" },
        ...services.map(({ cidr, proto, port }) => ({ port, proto, group: "services", local_cidr: cidr })),
        ...routes.map(route => ({ port: "any", proto: "any", group: "admin", local_cidr: route })),
      ],
      outbound: [
        { port: "any", proto: "icmp", group: "cluster-peer" },
        ...sites.map(site => ({ port: site.port, proto: "tcp", host: site.device })),
      ],
    },
  };
}
