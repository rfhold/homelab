import assert from "node:assert/strict";
import { test } from "node:test";
import * as pulumi from "@pulumi/pulumi";
import { settings } from "./config";

const project = "beamspeak-server";
const config = {
  image: `cr.holdenitdown.net/rfhold/beamspeak-server@sha256:${"a".repeat(64)}`,
  caddyImage: `caddy@sha256:${"b".repeat(64)}`,
  mediaAddress: "172.16.3.244", lanCidr: "172.16.3.0/24", nebulaSourceCidr: "10.2.3.4/32",
  serverListener: "https-0", accountsListener: "https-accounts", gatewayLabels: '{"gateway":"default"}',
  attachments: "disabled", membership: "invite-only", storageClass: "test", serverStorage: "5Gi",
  accountsStorage: "1Gi", enrollmentOnly: "false", owner: "f".repeat(64),
};

function configure(values: Record<string, string>): void {
  pulumi.runtime.setAllConfig(Object.fromEntries(Object.entries(values).map(([k, v]) => [`${project}:${k}`, v])));
}

test("private BeamSpeak requires explicit access and isolated stores", async () => {
  const resources: pulumi.runtime.MockResourceArgs[] = [];
  await pulumi.runtime.setMocks({
    call: args => args.inputs,
    newResource: args => {
      resources.push(args);
      const state = { ...args.inputs };
      if (args.name === "owner") state.metadata = { name: "owner-generated" };
      if (args.name === "issuer") {
        state.publicKeyPem = Buffer.alloc(32, 1).toString("base64");
        state.privateKeyPemPkcs8 = Buffer.alloc(32, 2).toString("base64");
      }
      if (args.type.startsWith("random:")) state.hex = Buffer.alloc(32, resources.length).toString("hex");
      return { id: args.name, state };
    },
  }, project, "pantheon", false);
  for (const invalid of [
    { image: "beamspeak:latest" }, { lanCidr: "0.0.0.0/0" }, { mediaAddress: "203.0.113.1" },
    { nebulaSourceCidr: "172.16.0.0/8" }, { gatewayLabels: "{}" }, { accountsListener: "http" },
    { membership: "open" }, { attachments: "unspecified" },
  ]) {
    configure({ ...config, ...invalid });
    assert.throws(() => settings(new pulumi.Config()));
  }
  const { owner, ...rest } = config;
  configure(rest);
  assert.throws(() => settings(new pulumi.Config()), /owner/);
  configure({ ...rest, enrollmentOnly: "true" });
  assert.equal(settings(new pulumi.Config()).owner, undefined);
  configure(config);
  await pulumi.runtime.runInPulumiStack(async () => { await import("./index"); });
  await pulumi.runtime.disconnect();
  const get = (kind: string, name: string): pulumi.Inputs => {
    const resource = resources.find(r => r.type.endsWith(`:${kind}`) && r.name === name);
    assert.ok(resource, `${kind}/${name}`);
    return resource.inputs;
  };
  for (const role of ["accounts", "server"]) {
    const spec = get("Deployment", role).spec;
    assert.equal(spec.replicas, 1);
    assert.equal(spec.strategy.type, "Recreate");
    const pod = spec.template.spec;
    assert.equal(pod.volumes[0].persistentVolumeClaim.claimName, role);
    assert.equal(pod.volumes[1].secret.secretName, role);
    assert.equal(pod.containers[0].image, config.image);
    assert.equal(pod.containers[0].env[0].name, "BEAMSPEAK_STORE_KEY");
    assert.equal(pod.containers[1].volumeMounts.length, 1);
    assert.equal(get("Secret", role).immutable, true);
    assert.deepEqual(get("HTTPRoute", role).spec.parentRefs, [{
      namespace: "ingress", name: "default-gateway", port: 443,
      sectionName: role === "accounts" ? config.accountsListener : config.serverListener,
    }]);
    assert.equal(get("NetworkPolicy", role).spec.ingress[0].ports[0].port, 8000);
  }
  assert.equal(get("Service", "server").spec.ports[0].appProtocol, "kubernetes.io/ws");
  assert.equal(get("Service", "accounts").spec.ports[0].appProtocol, undefined);
  const media = get("Service", "media").spec;
  assert.equal(media.allocateLoadBalancerNodePorts, false);
  assert.deepEqual(media.loadBalancerSourceRanges, [config.lanCidr, config.nebulaSourceCidr]);
  assert.deepEqual(media.ports.map((p: { name: string }) => p.name), ["tcp-8080", "udp-8080", "tcp-8081", "udp-8081", "tcp-8082", "udp-8082"]);
  const server = get("Deployment", "server").spec.template.spec.containers[0];
  assert.ok(server.args.includes("127.0.0.1:8090") && server.args.includes("--members"));
  assert.ok(server.args.includes(`--voice-address=${config.mediaAddress}`));
  assert.ok(server.args.includes("--files=nobody"));
  assert.ok(server.args.includes("--gateway-port=8081") && server.args.includes("--web-addr=127.0.0.1:8091"));
  const accounts = get("Deployment", "accounts").spec.template.spec.containers[0];
  assert.ok(accounts.args.includes("serve") && accounts.args.includes("127.0.0.1:8070"));
});
