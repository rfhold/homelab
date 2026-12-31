import assert = require("node:assert/strict");
import { describe, it } from "node:test";
import * as pulumi from "@pulumi/pulumi";
import { OpenBaoModule } from "../modules/openbao";
import { OpenBao } from "./openbao";

const transitSeal = {
  address: "https://peer.example.org:8200",
  keyName: "unseal-local",
};

describe("OpenBao peer Transit seal", () => {
  it("rejects invalid or credential-bearing configuration before resource registration", () => {
    for (const address of [
      "http://peer.example.org", "https://user@peer.example.org", "https://peer.example.org/path",
      "https://peer.example.org?credential", "https://peer.example.org#fragment", "https://peer.example.org:65536",
      "https://peer..example.org", "https://{{ .Release.Name }}", 'https://peer.example.org"\n}',
    ]) {
      assert.throws(() => new OpenBaoModule("bad", {
        namespace: "bao", server: { mode: "raft", transitSeal: { ...transitSeal, address } },
      }), /Transit seal/);
    }
    for (const keyName of ["", "pulumi", "unseal-../other", "unseal-{{ .Release.Name }}", 'unseal-x"\n}']) {
      assert.throws(() => new OpenBao("bad", {
        namespace: "bao", server: { mode: "raft", transitSeal: { ...transitSeal, keyName } },
      }), /dedicated/);
    }
    const unexpected = { ...transitSeal, token: "forbidden" };
    assert.throws(() => new OpenBaoModule("bad", {
      namespace: "bao", server: { mode: "raft", transitSeal: unexpected },
    }), /only address and keyName/);
    assert.throws(() => new OpenBaoModule("bad", {
      namespace: "bao", server: { transitSeal },
    }), /Raft mode/);
  });

  it("preserves Shamir defaults and adds only peer seal settings to the Raft chart", async () => {
    const resources: pulumi.runtime.MockResourceArgs[] = [];
    pulumi.runtime.setMocks({
      newResource: args => {
        resources.push(args);
        return { id: args.name, state: args.inputs };
      },
      call: args => args.inputs,
    }, "openbao-test", "test", false);

    await pulumi.runtime.runInPulumiStack(async () => {
      for (const name of ["standalone", "shamir", "peer"]) {
        const module = new OpenBaoModule(name, {
          namespace: "bao",
          server: name === "standalone" ? undefined : {
            mode: "raft", transitSeal: name === "peer" ? transitSeal : undefined,
          },
        });
        await (module.instance.chart.urn as unknown as { promise(): Promise<string> }).promise();
      }
    });

    const chart = (name: string) => {
      const resource = resources.find(resource => resource.name === `${name}-chart`);
      assert.ok(resource);
      assert.equal(resource.inputs.version, "0.27.2");
      assert.equal(resource.inputs.values.fullnameOverride, `${name}-chart`);
      return resource.inputs.values.server;
    };
    const standalone = chart("standalone");
    const shamir = chart("shamir");
    const peer = chart("peer");
    for (const server of [standalone, shamir]) {
      assert.equal(server.extraSecretEnvironmentVars, undefined);
      assert.equal(server.ha.raft.config, undefined);
      assert.doesNotMatch(server.standalone.config, /seal "transit"/);
    }
    assert.match(standalone.standalone.config, /storage "file"/);
    assert.deepEqual(shamir.ha, { enabled: true, replicas: 3, raft: { enabled: true, setNodeId: true } });
    assert.deepEqual(peer.ha, { ...shamir.ha, raft: { ...shamir.ha.raft, config: peer.ha.raft.config } });
    assert.deepEqual(peer.dataStorage, shamir.dataStorage);
    assert.deepEqual(peer.service, shamir.service);
    assert.equal(peer.updateStrategyType, "OnDelete");
    assert.deepEqual(peer.extraSecretEnvironmentVars, [{
      envName: "VAULT_TRANSIT_SEAL_TOKEN", secretName: "openbao-transit-seal", secretKey: "token",
    }]);
    assert.equal(resources.some(resource => resource.type === "kubernetes:core/v1:Secret"), false);
    const config = peer.ha.raft.config;
    assert.doesNotMatch(config, /token/i);
    assert.match(config, /ui = true/);
    assert.match(config, /listener "tcp" \{\s+tls_disable = 1\s+address = "\[::\]:8200"\s+cluster_address = "\[::\]:8201"/);
    assert.match(config, /storage "raft" \{\s+path = "\/openbao\/data"/);
    assert.match(config, /service_registration "kubernetes" \{\}/);
    assert.match(config, /seal "transit" \{\s+address = "https:\/\/peer\.example\.org:8200"/);
    assert.match(config, /mount_path = "transit\/"/);
    assert.match(config, /key_name = "unseal-local"/);
    assert.match(config, /disable_renewal = "false"/);
    assert.match(config, /tls_skip_verify = "false"/);
  });
});
