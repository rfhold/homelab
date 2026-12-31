const hosts = {
  pantheon: "openbao.holdenitdown.net",
  romulus: "openbao-romulus.holdenitdown.net",
};

export interface PeerSettings {
  site: string;
  context?: string;
  hostname: string;
  phase: string;
  raft: boolean;
  route: boolean;
  platformApi: boolean;
  pulumiTransit: boolean;
}

export interface Peer {
  key: string;
  transitSeal?: { address: string; keyName: string };
}

export function peerSettings(settings: PeerSettings): Peer | undefined {
  const { site, context, hostname, phase, raft, route, platformApi, pulumiTransit } = settings;
  if (site === "romulus" && (platformApi || pulumiTransit)) {
    throw new Error("Romulus is a seal peer only");
  }
  if (phase === "bootstrap" && site !== "romulus") return undefined;
  if ((site !== "pantheon" && site !== "romulus") || context !== site ||
      hostname !== hosts[site] || !raft || !route) {
    throw new Error("Expected the registered OpenBao Raft site, context and private route");
  }
  if (phase === "bootstrap") return undefined;
  if (phase !== "escrow" && phase !== "auto") throw new Error("Unknown peer seal phase");
  if (site === "pantheon" && !pulumiTransit) throw new Error("Pantheon requires its existing Transit mount");
  const remote = site === "pantheon" ? "romulus" : "pantheon";
  return {
    key: `unseal-${remote}`,
    ...(phase === "auto" && {
      transitSeal: { address: `https://${hosts[remote]}`, keyName: `unseal-${site}` },
    }),
  };
}

export function peerPolicies(key: string): Record<string, string> {
  if (!/^unseal-(pantheon|romulus)$/.test(key)) throw new Error("Invalid peer key");
  return {
    [key]: `path "transit/encrypt/${key}" { capabilities = ["update"] }
path "transit/decrypt/${key}" { capabilities = ["update"] }
path "auth/token/lookup-self" { capabilities = ["read"] }
path "auth/token/renew-self" { capabilities = ["update"] }`,
    [`${key}-escrow`]: `path "transit/backup/${key}" { capabilities = ["read"] }`,
    "openbao-raft-snapshot": `path "sys/storage/raft/snapshot" { capabilities = ["read"] }
path "auth/token/renew-self" { capabilities = ["update"] }`,
  };
}
