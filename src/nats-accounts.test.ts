import assert = require("node:assert/strict");
import { test } from "node:test";
import { decode, parseCreds } from "@nats-io/jwt";
import { claimIdentity, natsAccount, natsBootstrap, reuseClaim } from "./nats-accounts";

const bytes = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const policy = {
  repository: "example/app", environments: { prod: { credentialGeneration: 1 } },
  maxDisk: 4096, maxMemory: 1024, maxStreams: 1, maxConsumers: 8, maxConnections: 4,
};

test("unchanged signed claims retain the original JWT across issue times", async () => {
  const now = Date.now;
  const create = async () => {
    const b = await natsBootstrap(new Uint8Array(96).fill(1));
    const a = await natsAccount(b.operatorSeed, policy, "prod", bytes(2), [bytes(3)]);
    const user = (credentials: string) => parseCreds(new TextEncoder().encode(credentials));
    return [b.operatorJwt, b.systemJwt, (await user(b.adminCredentials)).jwt, a.accountJwt, (await user(a.credentials)).jwt];
  };
  const first = await create();
  try {
    Date.now = () => now() + 90000;
    const second = await create();
    second.forEach((jwt, index) => {
      assert(jwt !== first[index]);
      assert(reuseClaim(jwt, first[index]) === first[index]);
    });
  } finally { Date.now = now; }
});

test("quota, generation, revocation and signer changes require distinct valid claims", async () => {
  const b = await natsBootstrap(new Uint8Array(96).fill(1));
  const other = await natsBootstrap(new Uint8Array(96).fill(7));
  const original = await natsAccount(b.operatorSeed, policy, "prod", bytes(2), [bytes(3)]);
  const quota = await natsAccount(b.operatorSeed, { ...policy, maxConsumers: 9 }, "prod", bytes(2), [bytes(3)]);
  const rotate = await natsAccount(b.operatorSeed, { ...policy, environments: { prod: { credentialGeneration: 2 } } }, "prod", bytes(2), [bytes(3), bytes(4)]);
  const revoked = await natsAccount(b.operatorSeed, { ...policy, environments: { prod: { credentialGeneration: 1, revoked: true } } }, "prod", bytes(2), [bytes(3)]);
  const changed = await natsAccount(other.operatorSeed, policy, "prod", bytes(2), [bytes(3)]);
  for (const candidate of [quota, rotate, revoked, changed]) {
    assert(candidate.account === original.account);
    assert.throws(() => reuseClaim(candidate.accountJwt, original.accountJwt), /identity mismatch/);
  }
  const user = await parseCreds(new TextEncoder().encode(original.credentials));
  assert.equal(claimIdentity((await parseCreds(new TextEncoder().encode(quota.credentials))).jwt), claimIdentity(user.jwt));
  assert(revoked.credentials === "");
  for (const c of [revoked, rotate]) {
    assert.equal(decode<{ revocations: Record<string, number> }>(c.accountJwt).nats?.revocations?.[user.uc.sub], 253402300799);
  }
  assert.throws(() => reuseClaim(original.accountJwt, "invalid"), /Invalid signed NATS claim/);
});
