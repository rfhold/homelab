import assert = require("node:assert/strict");
import { test } from "node:test";
import { parse } from "yaml";
import { renderCloudInit } from "../../programs/nebula-lighthouse/cloud-init";
import { deviceSitePort, deviceSiteRules, lighthouseConfig, nebulaGateways, peerConfig, validateNebulaAddresses, type NebulaDevice } from "./nebula-config";

test("requires canonical overlay ranges and distinct usable addresses", () => {
  const plan = { cidr: "192.0.2.0/24", lighthouse: "192.0.2.1", pantheon: "192.0.2.2", romulus: "192.0.2.3" };
  assert.equal(validateNebulaAddresses(plan), 24);
  assert.throws(() => validateNebulaAddresses({ ...plan, cidr: "192.0.2.1/24" }));
  assert.throws(() => validateNebulaAddresses({ ...plan, romulus: plan.pantheon }));
  assert.throws(() => validateNebulaAddresses({ ...plan, romulus: "192.0.2.255" }));
  const device: NebulaDevice = {
    name: "laptop", address: "192.0.2.10", access: "admin",
    publicKey: "-----BEGIN NEBULA X25519 PUBLIC KEY-----\nfixture\n-----END NEBULA X25519 PUBLIC KEY-----\n",
  };
  assert.equal(validateNebulaAddresses(plan, [device]), 24);
  for (const invalid of [
    { address: plan.pantheon }, { address: "192.0.3.10" }, { name: "pantheon" }, { access: "cluster-peer" },
    { publicKey: "-----BEGIN NEBULA X25519 PRIVATE KEY-----\n" },
  ]) assert.throws(() => validateNebulaAddresses(plan, [{ ...device, ...invalid } as NebulaDevice]));
  assert.throws(() => validateNebulaAddresses(plan, [device, { ...device, address: "192.0.2.11" }]));
});

test("peer config uses DNS bootstrap and relay and scopes device access", () => {
  const config = peerConfig("pantheon", "192.0.2.1", "nebula.example.net", 4242) as Record<string, unknown>;
  assert.deepEqual(config.static_host_map, { "192.0.2.1": ["nebula.example.net:4242"] });
  assert.deepEqual(config.relay, { relays: ["192.0.2.1"], use_relays: true });
  assert.deepEqual(config.tun, { dev: "nebula0" });
  assert.deepEqual((lighthouseConfig() as Record<string, unknown>).relay, { am_relay: true });
  for (const peer of ["pantheon", "romulus"] as const) {
    const { firewall } = peerConfig(peer, "192.0.2.1", "nebula.example.net", 4242) as {
      firewall: { inbound: { port: unknown; proto: string; group: string; local_cidr?: string }[] };
    };
    const { inbound } = firewall;
    assert.deepEqual(inbound.filter(rule => rule.group === "cluster-peer"), [{ port: "any", proto: "icmp", group: "cluster-peer" }]);
    assert.ok(inbound.filter(rule => rule.group === "services" && rule.proto !== "icmp")
      .every(rule => typeof rule.port === "number" && rule.local_cidr?.endsWith("/32")));
    assert.deepEqual(inbound.filter(rule => rule.group === "admin" && rule.local_cidr).map(rule => rule.local_cidr),
      nebulaGateways[peer].routes);
  }
});

test("device sites forward one port to one named device", () => {
  const site = { hostname: "laptop.example.net", device: "laptop", address: "192.0.2.10", port: 8080 };
  assert.equal(deviceSitePort(site), 20010);
  assert.match(deviceSiteRules([site]), /--dport 20010 -j DNAT --to-destination 192\.0\.2\.10:8080\n/);
  assert.throws(() => deviceSiteRules([site, { ...site, hostname: "other.example.net" }]));
  const outbound = (sites?: typeof site[]): unknown => (peerConfig("pantheon", "192.0.2.1", "nebula.example.net", 4242, sites) as {
    firewall: { outbound: unknown };
  }).firewall.outbound;
  const ping = { port: "any", proto: "icmp", group: "cluster-peer" };
  assert.deepEqual(outbound(), [ping]);
  assert.deepEqual(outbound([site]), [ping, { port: 8080, proto: "tcp", host: "laptop" }]);
});

test("a home address gives the peer one fixed, advertised port", () => {
  const network = (homeAddress?: string): unknown => {
    const { listen, lighthouse } = peerConfig("romulus", "192.0.2.1", "nebula.example.net", 4242, [], homeAddress) as Record<string, unknown>;
    return { listen, lighthouse };
  };
  assert.deepEqual(network(), { listen: { host: "0.0.0.0", port: 0 }, lighthouse: { hosts: ["192.0.2.1"] } });
  assert.deepEqual(network("198.51.100.5"), {
    listen: { host: "0.0.0.0", port: 4242 },
    lighthouse: { hosts: ["192.0.2.1"], advertise_addrs: ["198.51.100.5:4242"] },
  });
  assert.throws(() => network("gateway.example.net"));
});

test("machine init pins its binary and restricts SSH without private material", () => {
  const key = "ssh-ed25519 AAAATEST fixture";
  const init = renderCloudInit(["192.0.2.4/32"], key);
  assert.match(init, /^#cloud-config/);
  assert.doesNotMatch(init, /wireguard|wstunnel|PRIVATE KEY|dport 443/);
  const parsed = parse(init);
  assert.deepEqual(parsed.vendor_data, { enabled: false });
  assert.equal(parsed.disable_root, true);
  assert.equal(parsed.ssh_pwauth, false);
  assert.deepEqual(parsed.users[0].ssh_authorized_keys, [key]);
  assert.match(parsed.write_files.find((file: { path: string }) => file.path === "/etc/nftables.conf").content,
    /ip saddr \{ 192\.0\.2\.4\/32 \} tcp dport 22 accept/);
  assert.match(init, /sha256sum --check --status/);
  assert.match(init, /LoadCredential=host.key:/);
  assert.deepEqual(parsed.runcmd, [["sh", "-ec", "/usr/sbin/sshd -t && systemctl reload ssh && /usr/local/sbin/install-nebula"]]);
  assert.throws(() => renderCloudInit(["0.0.0.0/0"], key));
});
