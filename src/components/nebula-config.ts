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

function ipv4Number(address: string): number {
  if (!isIPv4(address)) throw new Error("Expected an IPv4 address");
  return address.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
}

export function validateNebulaAddresses(plan: NebulaAddressPlan): number {
  const [base, bits, extra] = plan.cidr.split("/");
  const prefix = Number(bits);
  if (extra !== undefined || !/^\d+$/.test(bits ?? "") || prefix < 8 || prefix > 29) {
    throw new Error("Expected a canonical IPv4 overlay prefix from /8 to /29");
  }
  const start = ipv4Number(base);
  const size = 2 ** (32 - prefix);
  const hosts = [plan.lighthouse, plan.pantheon, plan.romulus].map(ipv4Number);
  if (start % size !== 0 || new Set(hosts).size !== hosts.length || hosts.some(ip => ip <= start || ip >= start + size - 1)) {
    throw new Error("Expected three distinct usable addresses in the overlay CIDR");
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

export function peerConfig(lighthouseIp: string, endpointHost: string, port: number): object {
  return {
    pki: {
      ca: `${peerIdentityDir}/ca.crt`, cert: `${peerIdentityDir}/host.crt`, key: `${peerIdentityDir}/host.key`,
    },
    static_host_map: { [lighthouseIp]: [`${endpointHost}:${port}`] },
    lighthouse: { hosts: [lighthouseIp] },
    listen: { host: "0.0.0.0", port: 0 },
    punchy: { punch: true },
    relay: { relays: [lighthouseIp], use_relays: true },
    tun: { dev: "nebula0" },
    firewall: {
      inbound: [{ port: "any", proto: "icmp", group: "cluster-peer" }],
      outbound: [{ port: "any", proto: "icmp", group: "cluster-peer" }],
    },
  };
}
