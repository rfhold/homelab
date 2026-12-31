import { expect, test } from "bun:test";
import * as pulumi from "@pulumi/pulumi";

test("Romulus auto phase hosts only the Pantheon seal key and consumes Romulus unseal", async () => {
  const resources: pulumi.runtime.MockResourceArgs[] = [];
  await pulumi.runtime.setMocks({
    newResource(args) {
      resources.push(args);
      return { id: args.name, state: args.inputs };
    },
    call: args => args.inputs,
  }, "openbao", "romulus", false);
  const config = Bun.YAML.parse(await Bun.file(`${import.meta.dir}/Pulumi.romulus.yaml`).text()).config;
  expect(config["openbao:peer-seal-phase"]).toBe("auto");
  pulumi.runtime.setAllConfig(Object.fromEntries(Object.entries(config).map(([key, value]) =>
    [key, typeof value === "string" ? value : JSON.stringify(value)])));
  const original = process.env.VAULT_TOKEN;
  process.env.VAULT_TOKEN = "synthetic-mock-token";
  try {
    await import("./index");
    await pulumi.runtime.disconnect();
  } finally {
    if (original === undefined) delete process.env.VAULT_TOKEN;
    else process.env.VAULT_TOKEN = original;
  }
  expect(resources.filter(r => r.type.endsWith(":SecretBackendKey")).map(r => r.inputs.name)).toEqual(["unseal-pantheon"]);
  expect(resources.filter(r => r.type.endsWith(":Policy")).map(r => r.name).sort()).toEqual([
    "openbao-raft-snapshot", "unseal-pantheon", "unseal-pantheon-escrow",
  ]);
  expect(resources.find(r => r.name === "openbao-chart")?.inputs.values.server.ha.raft.config).toContain('key_name = "unseal-romulus"');
  expect(resources.some(r => r.type.includes("authentik") || r.type.endsWith(":Secret"))).toBe(false);
  expect(JSON.stringify(resources.map(r => r.inputs))).not.toContain("synthetic-mock-token");
});
