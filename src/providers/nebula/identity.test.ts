import assert = require("node:assert/strict");
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import { lighthouseConfig, peerConfig } from "../../components/nebula-config";
import { NebulaIdentityProvider, type CaInputs, type LeafInputs } from "./identity";

const binary = process.env.NEBULA_CERT_TEST_BINARY ?? "";
const runtime = process.env.NEBULA_TEST_BINARY ?? "";
const inputs: CaInputs = { binary, certName: "test-ca", network: "192.0.2.0/24", duration: "24h" };
const provider = new NebulaIdentityProvider<CaInputs>();
const leafProvider = new NebulaIdentityProvider<LeafInputs>();

test("paths update without rotation and trust inputs require replacement", async () => {
  assert.deepEqual(await provider.diff("fixture", inputs, inputs), { changes: false, replaces: [] });
  assert.deepEqual(await provider.diff("fixture", inputs, { ...inputs, binary: "/path/to/nebula-cert" }), {
    changes: true, replaces: [],
  });
  assert.deepEqual(await provider.diff("fixture", inputs, { ...inputs, network: "198.51.100.0/24" }), {
    changes: true, replaces: ["network"],
  });
  const state = { ...inputs, certificate: "fixture", privateKey: "fixture", fingerprint: "fixture" };
  assert.deepEqual(await provider.read("fixture", state), { id: "fixture", props: state });
  assert.deepEqual(await provider.update("fixture", state, { ...inputs, binary: "/new/path" }), {
    outs: { ...state, binary: "/new/path" },
  });
});

test("rejects an unpinned binary without executing it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nebula-invalid-"));
  try {
    const untrusted = join(dir, "untrusted");
    writeFileSync(untrusted, "not a binary");
    await assert.rejects(provider.create({ ...inputs, binary: untrusted }), /checksum-verified/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("issues distinct identities, renews a leaf, and validates lighthouse and peer configs", { skip: !binary || !runtime }, async () => {
  const ca = await provider.create(inputs);
  assert.ok(ca.outs);
  const leaf: LeafInputs = {
    ...inputs, certName: "pantheon", network: "192.0.2.2/24", duration: "2h", group: "cluster-peer", renewal: 0,
    caCertificate: ca.outs.certificate, caPrivateKey: ca.outs.privateKey,
  };
  const lh = await leafProvider.create({ ...leaf, certName: "lighthouse", network: "192.0.2.1/24", group: "lighthouse" });
  const peer = await leafProvider.create(leaf);
  const rotated = await leafProvider.create({ ...leaf, renewal: 1 });
  assert.ok(lh.outs && peer.outs && rotated.outs);
  assert.equal(new Set([ca.id, lh.id, peer.id, rotated.id]).size, 4);
  assert.notEqual(peer.outs.privateKey, rotated.outs.privateKey);
  assert.deepEqual(await leafProvider.diff(peer.id, peer.outs, { ...leaf, renewal: 1 }), {
    changes: true, replaces: ["renewal"],
  });
  assert.deepEqual(await leafProvider.diff(peer.id, peer.outs, leaf), { changes: false, replaces: [] });
  await assert.rejects(leafProvider.create({ ...leaf, network: "198.51.100.2/24" }), /sign failed/);

  assert.deepEqual(await leafProvider.diff(peer.id, peer.outs, { ...leaf, unsafeNetworks: "198.51.100.0/24" }), {
    changes: true, replaces: ["unsafeNetworks"],
  });

  const dir = mkdtempSync(join(tmpdir(), "nebula-config-test-"));
  try {
    execFileSync(binary, ["keygen", "-out-key", join(dir, "device.key"), "-out-pub", join(dir, "device.pub")]);
    const device = await leafProvider.create({
      ...leaf, certName: "laptop", network: "192.0.2.10/24", group: "admin",
      publicKey: readFileSync(join(dir, "device.pub"), "utf8"),
    });
    const gateway = await leafProvider.create({ ...leaf, unsafeNetworks: "198.51.100.0/24,203.0.113.5/32" });
    assert.ok(device.outs && gateway.outs);
    assert.equal(device.outs.privateKey, "");
    writeFileSync(join(dir, "gateway.crt"), gateway.outs.certificate);
    const [{ details }] = JSON.parse(execFileSync(binary, ["print", "-json", "-path", join(dir, "gateway.crt")], { encoding: "utf8" }));
    assert.deepEqual(details.unsafeNetworks, ["198.51.100.0/24", "203.0.113.5/32"]);
    for (const [config, identity] of [
      [lighthouseConfig(), lh.outs],
      [peerConfig("pantheon", "192.0.2.1", "localhost", 4242), peer.outs],
    ] as const) {
      const pki = { ca: join(dir, "ca.crt"), cert: join(dir, "host.crt"), key: join(dir, "host.key") };
      writeFileSync(pki.ca, ca.outs.certificate, { mode: 0o600 });
      writeFileSync(pki.cert, identity.certificate, { mode: 0o600 });
      writeFileSync(pki.key, identity.privateKey, { mode: 0o600 });
      const path = join(dir, "config.yml");
      writeFileSync(path, stringify({ ...config, pki }), { mode: 0o600 });
      execFileSync(runtime, ["-test", "-config", path], { stdio: "pipe", timeout: 10_000 });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
