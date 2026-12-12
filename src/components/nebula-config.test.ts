import assert = require("node:assert/strict");
import { test } from "node:test";
import { parse } from "yaml";
import { renderCloudInit } from "../../programs/nebula-lighthouse/cloud-init";
import { lighthouseConfig, peerConfig, validateNebulaAddresses } from "./nebula-config";

test("requires canonical overlay ranges and distinct usable addresses", () => {
  const plan = { cidr: "192.0.2.0/24", lighthouse: "192.0.2.1", pantheon: "192.0.2.2", romulus: "192.0.2.3" };
  assert.equal(validateNebulaAddresses(plan), 24);
  assert.throws(() => validateNebulaAddresses({ ...plan, cidr: "192.0.2.1/24" }));
  assert.throws(() => validateNebulaAddresses({ ...plan, romulus: plan.pantheon }));
  assert.throws(() => validateNebulaAddresses({ ...plan, romulus: "192.0.2.255" }));
});

test("peer config uses DNS bootstrap and relay without routes", () => {
  const config = peerConfig("192.0.2.1", "nebula.example.net", 4242) as Record<string, unknown>;
  assert.deepEqual(config.static_host_map, { "192.0.2.1": ["nebula.example.net:4242"] });
  assert.deepEqual(config.relay, { relays: ["192.0.2.1"], use_relays: true });
  assert.deepEqual(config.tun, { dev: "nebula0" });
  assert.deepEqual((lighthouseConfig() as Record<string, unknown>).relay, { am_relay: true });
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
