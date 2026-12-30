import assert from "node:assert/strict";
import { test } from "node:test";
import * as pulumi from "@pulumi/pulumi";

test("enrollment exposes only accounts and backs up only its store", async () => {
  const resources: pulumi.runtime.MockResourceArgs[] = [];
  const project = "beamspeak-server";
  await pulumi.runtime.setMocks({
    call: args => args.inputs,
    newResource: args => {
      resources.push(args);
      const state = { ...args.inputs };
      if (args.name === "issuer") state.privateKeyPemPkcs8 = Buffer.alloc(32, 2).toString("base64");
      if (args.type.startsWith("random:")) state.hex = "a".repeat(64);
      return { id: args.name, state };
    },
  }, project, "pantheon", false);
  const values = {
    image: `cr.holdenitdown.net/rfhold/beamspeak-server@sha256:${"a".repeat(64)}`,
    caddyImage: `caddy@sha256:${"b".repeat(64)}`,
    mediaAddress: "172.16.3.66", lanCidr: "172.16.0.0/16", nebulaSourceCidr: "10.42.0.0/16",
    serverListener: "https-0", accountsListener: "https-4", gatewayLabels: '{"gateway":"default"}',
    attachments: "persistent", membership: "invite-only", storageClass: "database",
    serverStorage: "20Gi", accountsStorage: "2Gi", enrollmentOnly: "true",
  };
  pulumi.runtime.setAllConfig(Object.fromEntries(Object.entries(values).map(([key, value]) => [`${project}:${key}`, value])));
  await pulumi.runtime.runInPulumiStack(async () => { await import("./index.ts" + "?enrollment"); });
  await pulumi.runtime.disconnect();
  const names = (kind: string): string[] => resources.filter(r => r.type.endsWith(`:${kind}`)).map(r => r.name).sort();
  for (const kind of ["Deployment", "HTTPRoute", "Service"]) assert.deepEqual(names(kind), ["accounts"]);
  assert.deepEqual(names("CronJob"), ["backup-accounts"]);
  assert.deepEqual(names("PersistentVolumeClaim"), ["accounts", "server"]);
  assert.ok(!names("Secret").includes("owner"));
});
