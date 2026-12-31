import { expect, test } from "bun:test";
import { peerPolicies, peerSettings, type PeerSettings } from "./peer";

for (const site of ["pantheon", "romulus"]) {
  const primary = site === "pantheon";
  const remote = primary ? "romulus" : "pantheon";
  const settings: PeerSettings = {
    site, context: site, phase: "bootstrap", raft: true, route: true,
    hostname: primary ? "openbao.holdenitdown.net" : "openbao-romulus.holdenitdown.net",
    pulumiTransit: primary, platformApi: primary,
  };
  test(`${site} starts independent and escrows the other site's key before auto-unseal`, () => {
    expect(peerSettings(settings)).toBeUndefined();
    expect(peerSettings({ ...settings, phase: "escrow" })).toEqual({ key: `unseal-${remote}` });
    expect(peerSettings({ ...settings, phase: "auto" })).toEqual({
      key: `unseal-${remote}`,
      transitSeal: {
        address: primary ? "https://openbao-romulus.holdenitdown.net" : "https://openbao.holdenitdown.net",
        keyName: `unseal-${site}`,
      },
    });
  });
  test(`${site} rejects incompatible target and API settings`, () => {
    for (const patch of [{ phase: "typo" }, { site: "other" }, { context: remote }, { hostname: "other" },
      { raft: false }, { route: false }, { pulumiTransit: !primary }]) {
      expect(() => peerSettings({ ...settings, phase: "auto", ...patch })).toThrow();
    }
  });
  test(`${site} separates unseal, snapshot and escrow access`, () => {
    const key = `unseal-${remote}`;
    const policies = peerPolicies(key);
    expect(policies[key]).toContain(`transit/decrypt/${key}`);
    expect(policies[key]).toContain(`transit/encrypt/${key}`);
    expect(policies[key]).toContain("auth/token/renew-self");
    expect(policies[key]).not.toMatch(/pulumi|backup|export|raft|keys|\*/);
    expect(policies[`${key}-escrow`]).toBe(`path "transit/backup/${key}" { capabilities = ["read"] }`);
    expect(policies["openbao-raft-snapshot"].split("\n")).toEqual([
      'path "sys/storage/raft/snapshot" { capabilities = ["read"] }',
      'path "auth/token/renew-self" { capabilities = ["update"] }',
    ]);
    expect(() => peerPolicies("pulumi")).toThrow();
  });
}
