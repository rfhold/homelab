import * as cloudflare from "@pulumi/cloudflare";
import * as command from "@pulumi/command";
import * as hcloud from "@pulumi/hcloud";
import * as pulumi from "@pulumi/pulumi";
import * as tls from "@pulumi/tls";
import { lstatSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

const config = new pulumi.Config();
const domain = config.require("domain");
const zoneId = config.require("zoneId");
const location = config.require("location");
// Account ids. Without any, each server prints an owner link in its log.
const owners = config.getSecretObject<string[]>("owners") ?? pulumi.output<string[]>([]);
// Spun down, only the address, the keys and the DNS records stay.
const running = config.getBoolean("running") ?? true;
// One with files, or three with NATS, which go on if one dies. The data moves
// from one to the other only by spinning down and up.
const count = config.getNumber("machines") ?? 1;
if (![1, 3].includes(count)) throw new Error("machines must be 1 or 3");
const clustered = count > 1;
if (clustered) throw new Error("Encrypted deployments currently require one machine with SQLite");
const storageKeys = pulumi.all([config.requireSecret("storeKey"), config.requireSecret("backupKey")])
  .apply(([store, backup]) => {
    if (![store, backup].every(it => /^[0-9a-f]{64}$/.test(it)) || store === backup) {
      throw new Error("Use two separate 32-byte secrets, each written as 64 lowercase hex digits");
    }
    return { store, backup };
  });
// Public SSH keys that may fetch backups and nothing else.
const backupKeys = config.getObject<string[]>("backupKeys") ?? [];
// What a new machine begins with: a backup, or "none". See scripts/spin.sh.
const restore = process.env.BEAMSPEAK_RESTORE;
const adminCidrs = config.requireSecretObject<string[]>("adminCidrs");

if (pulumi.getStack() !== "prod" || !running || restore !== undefined) {
  throw new Error("BeamSpeak releases require the running prod stack without restore");
}
const packageFile = process.env.BEAMSPEAK_PACKAGE_FILE;
if (!config.require("serverPackage").trim() || !packageFile || !isAbsolute(packageFile) ||
    !lstatSync(packageFile, { throwIfNoEntry: false })?.isFile()) {
  throw new Error("Expected serverPackage and a verified absolute BEAMSPEAK_PACKAGE_FILE");
}
const serverPackage = new pulumi.asset.FileAsset(packageFile);

interface Site { name: string; url: string; rooms: string[] }

interface Server {
  name: string;
  /** Behind Caddy, and for voice on the public address. The next one is for voice to other servers, and the one after for what people share. */
  port: number;
  /** The tower it starts with. Its owner rearranges it from the 3D client. */
  tower: { left?: Site; right?: Site }[];
  /** Other servers through which people may come. Each of them can act as its users here. */
  gateways: string[];
  flags: string[];
}

const labels = { managed_by: "pulumi", component: "beamspeak" };
const everyone = ["0.0.0.0/0"];
const url = (name: string) => `wss://${name}.${domain}`;
const accountsHost = `id.${domain}`;
const accountsPort = 8070;

const site = (name: string, title: string): Site => ({ name: title, url: url(name), rooms: ["general", "music"] });
const servers: Server[] = [
  {
    name: "private",
    port: 8080,
    // Members reach the others through this one, if invited there too. Never
    // the other way around: the server in between can act as its users.
    tower: [
      { left: site("private", "Private"), right: site("public", "Public") },
      { left: site("thinktank", "Think Tank") },
    ],
    gateways: [],
    flags: [],
  },
  {
    name: "public",
    port: 8090,
    tower: [{ left: site("public", "Public") }],
    gateways: ["private", "bool"],
    // Strangers can come in here, and moderation is by report only.
    flags: ["--max-clients=100", "--files=nobody", "--sharing=nobody"],
  },
  {
    name: "thinktank",
    port: 8100,
    tower: [{ left: site("thinktank", "Think Tank") }],
    gateways: ["private", "bool"],
    flags: [],
  },
  {
    name: "bool",
    port: 8110,
    tower: [
      { left: site("bool", "Bool"), right: site("public", "Public") },
      { left: site("thinktank", "Think Tank") },
    ],
    gateways: [],
    flags: [],
  },
];

// Signs the passes with which users of the account service log in to the
// servers. Whoever has it can be anyone.
const issuer = new tls.PrivateKey("issuer", { algorithm: "ED25519" }, { protect: true });
// The key itself is at the end of both formats.
const rawKey = (pem: string) =>
  Buffer.from(pem.replace(/-----[^-]+-----/g, ""), "base64").subarray(-32).toString("hex");

const adminKey = new tls.PrivateKey("admin", { algorithm: "ED25519" });
const sshKey = new hcloud.SshKey("beamspeak-deploy", { publicKey: adminKey.publicKeyOpenssh, labels });

const inbound = (protocol: string, port: string | undefined, sourceIps: pulumi.Input<string[]>, description: string) =>
  ({ direction: "in", protocol, port, sourceIps, description });
const firewall = new hcloud.Firewall("beamspeak", {
  labels,
  rules: [
    inbound("tcp", "22", adminCidrs, "Administrative SSH"),
    inbound("tcp", "80", everyone, "Certificates and redirects"),
    inbound("tcp", "443", everyone, "Browser client and connections"),
    // Caddy tells browsers to use HTTP/3, and they stall if that is blocked.
    inbound("udp", "443", everyone, "HTTP/3"),
    ...servers.flatMap(it => ["udp", "tcp"].map(protocol =>
      inbound(protocol, `${it.port}-${it.port + 2}`, everyone, `Voice for ${it.name}`))),
    inbound("icmp", undefined, everyone, "ICMP"),
  ],
}, { additionalSecretOutputs: ["rules"] });

interface Machine {
  /** Added to the names of what belongs to it. */
  suffix: string;
  ip: hcloud.PrimaryIp;
  /** Where the others reach it. */
  inner: string;
}

const machines = Array.from({ length: count }, (_, index): Machine => {
  const suffix = index === 0 ? "" : `-${index + 1}`;
  return {
    suffix,
    ip: new hcloud.PrimaryIp(`beamspeak${suffix}`, { type: "ipv4", location, autoDelete: false, labels }),
    inner: `10.77.0.${11 + index}`,
  };
});

// Its traffic is not encrypted, but nobody else is in there.
const between = clustered && running ? (() => {
  const network = new hcloud.Network("beamspeak", { ipRange: "10.77.0.0/16", labels });
  const networkId = network.id.apply(Number);
  const subnet = new hcloud.NetworkSubnet("beamspeak", {
    networkId, type: "cloud", ipRange: "10.77.0.0/24",
    networkZone: hcloud.getLocationOutput({ name: location }).networkZone,
  });
  // On different hosts, so that they do not fail together.
  const group = new hcloud.PlacementGroup("beamspeak", { type: "spread", labels });
  return { networkId, subnet, placementGroupId: group.id.apply(Number) };
})() : undefined;

// Made here, so that the first connection can already be verified.
const hostKey = new tls.PrivateKey("host", { algorithm: "ED25519" });
const makeServer = ({ suffix, ip, inner }: Machine) => new hcloud.Server(`beamspeak${suffix}`, {
  name: `beamspeak${suffix}`,
  location, labels,
  serverType: config.require("serverType"),
  image: "debian-13",
  sshKeys: [sshKey.id, ...(config.getObject<string[]>("sshKeys") ?? [])],
  userData: pulumi.jsonStringify({
    ssh_deletekeys: true,
    ssh_keys: { ed25519_private: hostKey.privateKeyOpenssh, ed25519_public: hostKey.publicKeyOpenssh },
    ssh_pwauth: false,
    package_update: true,
    packages: ["caddy", "unattended-upgrades"],
  }).apply(json => `#cloud-config\n${json}`),
  publicNets: [{ ipv4Enabled: true, ipv4: ip.id.apply(Number), ipv6Enabled: false }],
  firewallIds: [firewall.id.apply(Number)],
  shutdownBeforeDeletion: true,
  ...(between && {
    networks: [{ networkId: between.networkId, ip: inner }],
    placementGroupId: between.placementGroupId,
  }),
}, { additionalSecretOutputs: ["userData"], deleteBeforeReplace: true, ignoreChanges: ["sshKeys"],
  // Replacing it would lose what is stored there.
  protect: true,
  dependsOn: between ? [between.subnet] : [],
});

// Voice goes straight to this address, so Cloudflare must not be in between.
// Clients try every machine.
const records = machines.flatMap(({ suffix, ip }) =>
  [...servers.map(it => it.name), "id"].map(name => new cloudflare.DnsRecord(`${name}${suffix}`, {
    zoneId, name: `${name}.${domain}`, type: "A", content: ip.ipAddress, ttl: 300, proxied: false,
  })));

/** Where a server or the account service keeps everything. */
const place = (name: string, file: string) =>
  clustered ? `nats://${machines.map(it => `${it.inner}:4222`).join(",")}/${name}` : file;
/** Where they listen. Those that stand by do not. */
const listen = (machine: Machine, port: number) => `${clustered ? machine.inner : "127.0.0.1"}:${port}`;

const serverPlace = ({ name }: Server) => place(name, `/var/lib/beamspeak/${name}/store.sqlite`);
const accountsPlace = place("accounts", "/var/lib/beamspeak-accounts/accounts.sqlite");
const serverFlags = (machine: Machine, server: Server) => [
  listen(machine, server.port), `--public-url=${url(server.name)}`,
  `--accounts=https://${accountsHost}`,
  // The 3D client enters every server in the tower through its home, even that one.
  ...[server.name, ...server.gateways].map(it => `--trust-gateway=${url(it)}`),
  `--store=${serverPlace(server)}`,
  // Not in the backups.
  `--files-dir=/var/lib/beamspeak/${server.name}/files`,
  // Only people with an invite may enter. Both files matter only until there is a store.
  `--members=/var/lib/beamspeak/${server.name}/members`,
  `--tower=/var/lib/beamspeak/${server.name}/tower.json`, ...server.flags,
];
const ownerFlags = owners.apply(it => it.map(owner => ` --owner=${owner}`).join(""));
const accountsFlags = (machine: Machine) => [
  listen(machine, accountsPort), `--store=${accountsPlace}`, `--url=https://${accountsHost}`, `--domain=${domain}`,
  ...servers.map(it => `--server=${url(it.name)}`),
];

/** Leads to whichever machine has the active one. */
const upstream = (port: number) => clustered ? `${machines.map(it => listen(it, port)).join(" ")} {
		lb_policy first
		lb_try_duration 8s
		lb_try_interval 100ms
		fail_duration 2s
		transport http {
			dial_timeout 1s
		}
	}` : `127.0.0.1:${port}`;
const hosts = [...servers.map(it => `${it.name}.${domain}`), accountsHost];
/**
 * Whoever checks a name for its certificate asks any of the machines, but only
 * the one that wants the certificate knows the answer. The others ask around.
 */
const askAround = (machine: Machine) => {
  const [first, second] = machines.filter(it => it !== machine);
  const ask = (other: Machine) => `reverse_proxy @asked http://${other.inner}:80 {
			header_up X-Asked-Around yes
			transport http {
				dial_timeout 1s
			}`;
  return `${hosts.map(it => `http://${it}`).join(", ")} {
	@asked {
		path /.well-known/acme-challenge/*
		not header X-Asked-Around *
	}
	@known path /.well-known/acme-challenge/*
	route {
		${ask(first)}
			@unknown status 4xx 5xx
			handle_response @unknown {
				error 502
			}
		}
		respond @known 404
		redir https://{host}{uri} 308
	}
	handle_errors {
		${ask(second)}
		}
	}
}
`;
};
// The other kind of check cannot be passed on.
const issuers = `{
	cert_issuer acme {
		disable_tlsalpn_challenge
	}
	cert_issuer zerossl {
		disable_tlsalpn_challenge
	}
}
`;
const caddyfile = (machine: Machine) => (clustered ? issuers + askAround(machine) : "")
  + servers.map(({ name, port }) => `${name}.${domain} {
	@socket {
		header Connection *Upgrade*
		header Upgrade websocket
	}
	reverse_proxy @socket ${upstream(port)}
	@agents path /mcp /.well-known/oauth-protected-resource /.well-known/oauth-protected-resource/mcp
	reverse_proxy @agents ${upstream(port)}
	root * /usr/share/beamspeak/web
	header Cache-Control no-cache
	file_server {
		precompressed gzip
	}
}
`).join("") + `${accountsHost} {
	reverse_proxy ${upstream(accountsPort)}
}
`;

const file = (path: string, content: pulumi.Input<string>) =>
  pulumi.interpolate`cat >${path} <<'END'\n${content}\nEND\n`;
// Never replace a key in place: a rotation must also copy and verify the data.
const credential = (name: "store" | "backup") => pulumi.interpolate`
key=/etc/beamspeak/${name}.key
if [ -e "$key" ]; then
  cmp -s "$key" - <<'END' || { echo "Refusing to change $key" >&2; exit 1; }
${storageKeys[name]}
END
else
  (umask 077; set -C; cat >"$key" <<'END'
${storageKeys[name]}
END
  )
fi
chmod 600 "$key"
`;
const files = (machine: Machine) => pulumi.all([
  ...servers.flatMap(it => [
    file(`/etc/beamspeak/${it.name}.env`,
      pulumi.interpolate`BEAMSPEAK_ARGS=${serverFlags(machine, it).join(" ")}${ownerFlags} --trust-issuer=${issuer.publicKeyPem.apply(rawKey)}`),
    file(`/etc/beamspeak/${it.name}.tower.json`, JSON.stringify({ floors: it.tower }, null, 2)),
  ]),
  file("/etc/beamspeak/stores", [
    ...servers.map(it => `${it.name} ${serverPlace(it)}`),
    `accounts ${accountsPlace}`,
  ].join("\n")),
  // Beside the file that the machine is made with.
  file("/root/.ssh/authorized_keys2",
    backupKeys.map(key => `restrict,command="beamspeak-backup save" ${key}`).join("\n")),
  file("/etc/beamspeak/accounts.env", `BEAMSPEAK_ACCOUNTS_ARGS=${accountsFlags(machine).join(" ")}`),
  file("/etc/beamspeak/issuer.key", issuer.privateKeyPemPkcs8.apply(rawKey)),
  file("/etc/caddy/Caddyfile", caddyfile(machine)),
]).apply(files => files.join(""));

// Each has an account of its own on NATS, and cannot see the others there.
const tenants = [...servers.map(it => it.name), "accounts"];
const password = (name: string) =>
  new tls.PrivateKey(`nats-${name}`, { algorithm: "ED25519" }).privateKeyPemPkcs8.apply(rawKey);
const passwords = clustered ? pulumi.all(Object.fromEntries(["cluster", ...tenants].map(it => [it, password(it)]))) : undefined;
const nats = { version: "2.15.4", sha256: "aa58709d73d5495d8af047d6fdd2da042efbd3287281701d3184ec486d6cf082" };
const natsUnit = `[Unit]
Description=NATS
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=0

[Service]
ExecStart=/usr/bin/env nats-server -c /etc/nats/nats.conf
Restart=always
RestartSec=2
User=nats
StateDirectory=nats
StateDirectoryMode=0700
MemoryMax=500M
Environment=GOMEMLIMIT=400MiB
LimitNOFILE=65536
IPAddressDeny=169.254.0.0/16
NoNewPrivileges=yes
CapabilityBoundingSet=
PrivateDevices=yes
ProtectSystem=strict
ProtectHome=yes

[Install]
WantedBy=multi-user.target`;
const natsConfig = (machine: Machine, passwords: Record<string, string>) => `server_name: beamspeak${machine.suffix || "-1"}
listen: ${machine.inner}:4222
http: 127.0.0.1:8222
jetstream {
  store_dir: /var/lib/nats
  # Or else a power cut could take what was already confirmed.
  sync_interval: always
  max_memory_store: 64M
  max_file_store: 15G
}
cluster {
  name: beamspeak
  listen: ${machine.inner}:6222
  no_advertise: true
  authorization { user: cluster, password: "${passwords.cluster}" }
  routes: [${machines.map(it => `"nats://cluster:${passwords.cluster}@${it.inner}:6222"`).join(", ")}]
}
accounts {
${tenants.map(it => `  ${it} {
    users: [{ user: ${it}, password: "${passwords[it]}" }]
    # All three copies together.
    jetstream { max_file: 10G }
  }`).join("\n")}
}`;
// One machine at a time, waiting for it unless it is new. A new one may need
// others that are not there yet.
const natsScript = (machine: Machine, passwords: pulumi.Output<Record<string, string>>) => pulumi.interpolate`set -eu
umask 022
cloud-init status --wait >/dev/null || true
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl ca-certificates >/dev/null
curl -fsSL -o /root/nats.deb https://github.com/nats-io/nats-server/releases/download/v${nats.version}/nats-server-v${nats.version}-amd64.deb
echo "${nats.sha256}  /root/nats.deb" | sha256sum --quiet -c
apt-get install -y -qq --allow-downgrades /root/nats.deb >/dev/null
rm /root/nats.deb
getent passwd nats >/dev/null || useradd --system --no-create-home --shell /usr/sbin/nologin nats
install -d /etc/nats /etc/beamspeak
install -m 640 -g nats /dev/null /etc/nats/nats.conf
${file("/etc/nats/nats.conf", passwords.apply(it => natsConfig(machine, it)))}${
  file("/etc/systemd/system/nats-server.service", natsUnit)}${
  passwords.apply(it => tenants.map(name =>
    `install -m 600 /dev/null /etc/beamspeak/${name}.nats
printf 'NATS_USER=%s\\nNATS_PASSWORD=%s\\n' ${name} ${it[name]} >/etc/beamspeak/${name}.nats
`).join(""))}was_there=$(ls -A /var/lib/nats 2>/dev/null || true)
systemctl daemon-reload
systemctl enable -q nats-server
systemctl restart nats-server
[ -n "$was_there" ] || exit 0
${natsReady}`;
const natsReady = `for try in $(seq 120); do
  ! curl -fsS http://127.0.0.1:8222/healthz >/dev/null 2>&1 || break
  [ "$try" != 120 ] || { journalctl --no-pager -n 20 -u nats-server; exit 1; }
  sleep 1
done
`;

const units = ["beamspeak-accounts", ...servers.map(it => `beamspeak-server@${it.name}`)].join(" ");
const refuse = `if [ "${restore === "none" ? "none" : ""}" != none ]; then
    echo "There is no data here. Use scripts/spin.sh up BACKUP, or none to begin anew." >&2
    exit 1
  fi`;
const restoreFiles = `if [ ! -e /var/lib/beamspeak ] && [ ! -e /var/lib/beamspeak-accounts ]; then
  if [ -e /root/restore.tar ]; then
    beamspeak-backup restore </root/restore.tar || { rm -rf /var/lib/beamspeak /var/lib/beamspeak-accounts; exit 1; }
  else ${refuse}
  fi
fi
`;
// Trying again finishes what was interrupted.
const restoreNats = `if [ -e /root/restore.tar ]; then
  beamspeak-backup restore </root/restore.tar
elif ! beamspeak-backup check; then
  ${refuse}
fi
`;
const script = (machine: Machine) => pulumi.interpolate`set -eu
umask 022
cloud-init status --wait >/dev/null || true
command -v caddy >/dev/null
dpkg-deb --fsys-tarfile /root/beamspeak-server.deb | tar -xOf - ./usr/bin/beamspeak-backup | grep -q BEAMSPEAK_BACKUP_KEY ||
  { echo "This package cannot encrypt backups" >&2; exit 1; }
for db in /var/lib/beamspeak/*/store.sqlite /var/lib/beamspeak-accounts/accounts.sqlite; do
  [ -f "$db" ] || continue
  if [ ! -f /etc/beamspeak/store.key ] || [ "$(head -c 16 "$db" | base64)" = U1FMaXRlIGZvcm1hdCAzAA== ]; then
    echo "Stop the services and import the old databases into encrypted copies first" >&2
    exit 1
  fi
done
install -d /etc/beamspeak
${credential("store")}${credential("backup")}
install -m 600 /dev/null /etc/beamspeak/issuer.key
${files(machine)}export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --reinstall --allow-downgrades /root/beamspeak-server.deb >/dev/null
${clustered ? natsReady + (machine === machines[0] ? restoreNats : "") : restoreFiles}rm -f /root/restore.tar
systemctl daemon-reload
systemctl enable -q ${units}
systemctl restart ${units}
# If it dislikes its configuration, this may never return.
timeout 60 systemctl reload-or-restart caddy
sleep 3
# Asked about several, it is content with one.
for unit in ${units} caddy; do
  systemctl is-active -q $unit || { journalctl --no-pager -n 20 -u $unit; exit 1; }
done
`;

const connection = (machine: Machine) => ({
  host: machine.ip.ipAddress, user: "root", privateKey: adminKey.privateKeyOpenssh,
  hostKey: hostKey.publicKeyOpenssh, dialErrorLimit: 60,
});
if (running) {
  const made = machines.map(machine => ({ machine, server: makeServer(machine) }));
  // One after the other, so that at most one is away.
  let previous: pulumi.Resource[] = [];
  if (passwords) {
    for (const { machine, server } of made) {
      const create = natsScript(machine, passwords);
      previous = [new command.remote.Command(`nats${machine.suffix}`, {
        connection: connection(machine), create, update: create, triggers: [server.id], addPreviousOutputInEnv: false,
      }, { dependsOn: [server, ...previous] })];
    }
  }
  for (const { machine, server } of made) {
    const copy = (name: string, source: pulumi.asset.FileAsset, remotePath: string) =>
      new command.remote.CopyToRemote(`${name}${machine.suffix}`, {
        connection: connection(machine), source, remotePath, triggers: [server.id],
      }, { dependsOn: server });
    const copies = [copy("package", serverPackage, "/root/beamspeak-server.deb")];
    if (restore && restore !== "none" && machine === machines[0]) {
      copies.push(copy("restore", new pulumi.asset.FileAsset(resolve(restore)), "/root/restore.tar"));
    }
    const create = script(machine);
    previous = [new command.remote.Command(`install${machine.suffix}`, {
      connection: connection(machine), create, update: create,
      triggers: [server.id, serverPackage], addPreviousOutputInEnv: false,
    }, { dependsOn: [...copies, ...records, ...previous] })];
  }
}

export const ipv4 = machines[0].ip.ipAddress;
export const ipv4s = machines.map(it => it.ip.ipAddress);
export const urls = [...servers.map(it => it.name), "id"].map(name => `https://${name}.${domain}`);
export const deployKey = adminKey.privateKeyOpenssh;
export const hostPublicKey = hostKey.publicKeyOpenssh;
