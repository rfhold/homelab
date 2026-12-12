import assert = require("node:assert/strict");
import * as pulumi from "@pulumi/pulumi";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { DOCKER_IMAGES } from "../../src/docker-images";

const mode = process.argv[2];
assert.ok(mode === "vm" || mode === "bootstrap" || mode === "public-dns" || mode === "pantheon" || mode === "romulus");
const isPeer = mode === "pantheon" || mode === "romulus";
const project = isPeer ? "nebula-peer" : "nebula-lighthouse";
const stack = isPeer ? mode : "hetzner";
const peerPrivate = `${stack}-mock-private-key`;
const endpoint = "nebula.example.net";
const ipv4 = "192.0.2.10";
const zoneId = "0123456789abcdef0123456789abcdef";
const recording = new Map<string, pulumi.runtime.MockResourceArgs>();
const rpcSecret = (value: unknown): object => ({ [pulumi.runtime.specialSigKey]: pulumi.runtime.specialSecretSig, value });
const stackConfig = parse(readFileSync(join(__dirname, "..", project, `Pulumi.${stack}.yaml`), "utf8")).config;
const config = isPeer ? {
  lighthouseStack: "test/nebula-lighthouse/hetzner",
} : {
  addresses: JSON.stringify({ cidr: "198.51.100.0/24", lighthouse: "198.51.100.1", pantheon: "198.51.100.2", romulus: "198.51.100.3" }),
  adminCidrs: '["192.0.2.4/32"]', adminSshPublicKey: "ssh-ed25519 AAAATEST",
  nebulaCertPath: "/not-needed-in-preview",
  endpointHost: endpoint,
  ...(mode !== "vm" ? { sshHostKey: "ssh-ed25519 AAAAHOST" } : {}),
  ...(mode === "public-dns" ? { publicZoneId: zoneId, adminSshPrivateKey: "mock-ssh-private-key" } : {}),
};
if (mode === "bootstrap") process.env.SSH_AUTH_SOCK = "/mock/gpg-agent.ssh";
pulumi.runtime.setAllConfig(
  {
    ...Object.fromEntries(Object.entries(stackConfig)
      .filter(([key]) => !["sshHostKey", "publicZoneId", "adminSshPrivateKey"].some(name => key === `nebula-lighthouse:${name}`))
      .map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)])),
    ...Object.fromEntries(Object.entries(config).map(([key, value]) => [`${project}:${key}`, value])),
  },
  [`${project}:adminCidrs`, `${project}:adminSshPublicKey`, `${project}:adminSshPrivateKey`],
);
pulumi.runtime.setMocks({
  call: args => args.inputs,
  newResource: args => {
    recording.set(args.name, args);
    let state = args.inputs;
    if (args.type.includes("dynamic/nebula:")) {
      state = { ...state, certificate: `${args.name}-mock-cert`, fingerprint: args.name,
        privateKey: rpcSecret(`${args.name}-mock-key`) };
    } else if (args.type === "pulumi:pulumi:StackReference") {
      state = { ...state, outputs: {
        endpointHost: endpoint, endpointPort: 4242, lighthouseOverlayIp: "198.51.100.1", publicIpv4: ipv4,
        caCertificate: "mock-ca", [`${stack}Fingerprint`]: "mock-peer-fingerprint", bootstrapConfigured: true,
        [`${stack}Identity`]: rpcSecret({ certificate: "mock-peer-cert", privateKey: peerPrivate }),
      }, secretOutputNames: [`${stack}Identity`] };
    } else if (args.type === "hcloud:index/primaryIp:PrimaryIp") {
      state = { ...state, ipAddress: ipv4 };
    } else if (args.type === "hcloud:index/server:Server") {
      state = { ...state, ipv4Address: ipv4 };
    } else if (args.type === "cloudflare:index/apiToken:ApiToken") {
      state = { ...state, value: "mock-scoped-dns-token" };
    }
    return { id: "1", state };
  },
}, project, stack, true);

function resource(name: string): pulumi.runtime.MockResourceArgs {
  const result = recording.get(name);
  assert.ok(result, `Missing ${name}`);
  return result;
}

async function main(): Promise<void> {
  if (!isPeer) {
    await pulumi.runtime.runInPulumiStack(() => require("./index"));
    const outputs = require("./index") as typeof import("./index");
    assert.equal(await pulumi.isSecret(outputs.pantheonIdentity), true);
    assert.equal(await pulumi.isSecret(outputs.romulusIdentity), true);
    assert.equal(await pulumi.isSecret(outputs.caCertificate), false);
    assert.ok(!("caPrivateKey" in outputs) && !("lighthouseIdentity" in outputs));
    const server = resource("nebula-lighthouse").inputs;
    assert.equal(server.image, stackConfig["nebula-lighthouse:image"]);
    assert.deepEqual(server.publicNets, [{ ipv4: 1, ipv4Enabled: true, ipv6Enabled: false }]);
    assert.equal(server.networks, undefined);
    const firewallRules = resource("lighthouse-firewall").inputs.rules;
    const sshRule = pulumi.runtime.unwrapRpcSecret(firewallRules).find((entry: { port?: string }) => entry.port === "22");
    assert.ok(pulumi.runtime.isRpcSecret(firewallRules) || pulumi.runtime.isRpcSecret(sshRule.sourceIps));
    assert.deepEqual(pulumi.runtime.unwrapRpcSecret(sshRule.sourceIps), ["192.0.2.4/32"]);
    assert.ok(pulumi.runtime.isRpcSecret(server.userData));
    assert.doesNotMatch(pulumi.runtime.unwrapRpcSecret(server.userData), /mock-key|mock-ssh-private-key/);
    assert.equal(resource("lighthouse-ipv4").inputs.autoDelete, false);
    assert.equal(recording.has("lighthouse-install"), mode !== "vm");
    assert.equal(recording.has("lighthouse-zone-token"), mode === "public-dns");
    assert.equal(recording.has("lighthouse-zone-dns"), mode === "public-dns");
    assert.equal(recording.has("lighthouse-dns"), mode === "public-dns");
    if (mode !== "vm") {
      const args = resource("lighthouse-install").inputs;
      assert.ok(pulumi.runtime.isRpcSecret(args.connection));
      const connection = pulumi.runtime.unwrapRpcSecret(args.connection);
      assert.equal(connection.hostKey, "ssh-ed25519 AAAAHOST");
      if (mode === "bootstrap") {
        assert.equal(connection.agentSocketPath, "/mock/gpg-agent.ssh");
        assert.equal(connection.privateKey, undefined);
      } else {
        assert.equal(connection.privateKey, "mock-ssh-private-key");
      }
      assert.equal(args.logging, "none");
      assert.ok(pulumi.runtime.isRpcSecret(args.stdin));
    }
    if (mode === "public-dns") {
      const token = resource("lighthouse-zone-token");
      assert.equal(token.provider ?? "", "");
      const [policy] = token.inputs.policies;
      assert.equal(token.inputs.policies.length, 1);
      assert.equal(policy.effect, "allow");
      assert.deepEqual(JSON.parse(policy.resources), { [`com.cloudflare.api.account.zone.${zoneId}`]: "*" });
      assert.deepEqual(policy.permissionGroups.map(({ id }: { id: string }) => id), [
        "c8fed203ed3043cba015a93ad1616f1f", "82e64a83756745bbbb1c9c2701bf816b", "4755a26eedb94da69e1066d98aa820be",
      ]);
      const provider = resource("lighthouse-zone-dns");
      assert.ok(pulumi.runtime.isRpcSecret(provider.inputs.apiToken));
      assert.equal(pulumi.runtime.unwrapRpcSecret(provider.inputs.apiToken), "mock-scoped-dns-token");
      const record = resource("lighthouse-dns");
      assert.match(record.provider ?? "", /::lighthouse-zone-dns::/);
      const args = record.inputs;
      assert.equal(args.zoneId, zoneId);
      assert.equal(args.proxied, false);
      assert.equal(args.type, "A");
      assert.equal(args.content, ipv4);
    }
    return;
  }

  await pulumi.runtime.runInPulumiStack(() => require("../nebula-peer/index"));
  const secret = resource("peer-identity").inputs;
  const data = pulumi.runtime.unwrapRpcSecret(secret.data);
  assert.ok(pulumi.runtime.isRpcSecret(secret.data));
  assert.equal(Buffer.from(data["host.key"], "base64").toString(), peerPrivate);
  const config = resource("peer-config").inputs.data["config.yml"];
  assert.deepEqual(parse(config).static_host_map, { "198.51.100.1": [`${endpoint}:4242`] });
  assert.doesNotMatch(config, /mock-private-key/);
  const deploymentResource = resource("nebula-peer").inputs;
  const deployment = deploymentResource.spec;
  assert.equal(deployment.replicas, 1);
  assert.equal(deployment.strategy.type, "Recreate");
  assert.deepEqual(deployment.selector.matchLabels, { "app.kubernetes.io/name": "nebula-peer" });
  assert.equal(deploymentResource.metadata.labels["rholden.dev/workload-layer"], "platform");
  assert.deepEqual(deploymentResource.metadata.labels, stackConfig["nebula-peer:workloadLabels"]["nebula-peer"]);
  assert.deepEqual(deployment.template.metadata.labels, deploymentResource.metadata.labels);
  assert.equal(deployment.template.metadata.annotations["rholden.dev/nebula-identity"], "mock-peer-fingerprint");
  const pod = deployment.template.spec;
  assert.equal(pod.containers[0].image, DOCKER_IMAGES.NEBULA.image);
  assert.notEqual(pod.hostNetwork, true);
  assert.deepEqual(pod.containers[0].securityContext.capabilities, { add: ["NET_ADMIN"], drop: ["ALL"] });
  assert.notEqual(pod.containers[0].securityContext.privileged, true);
  assert.equal(pod.containers[0].volumeMounts.find((mount: { name: string }) => mount.name === "identity").readOnly, true);
  assert.deepEqual(pod.volumes.find((volume: { name: string }) => volume.name === "tun").hostPath, {
    path: "/dev/net/tun", type: "CharDevice",
  });
  assert.equal(recording.has("lighthouse-dns-source"), mode === "pantheon");
  if (mode === "pantheon") {
    const args = resource("lighthouse-dns-source").inputs;
    assert.deepEqual(args.spec, { type: "ExternalName", externalName: endpoint });
    assert.equal(args.metadata.annotations["external-dns.alpha.kubernetes.io/target"], ipv4);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
