import { createHash } from "node:crypto";
import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import * as tls from "@pulumi/tls";
import { settings } from "./config";
import { createBackup } from "./backup";

if (pulumi.getStack() !== "pantheon") throw new Error("Expected the private pantheon stack");
const config = settings(new pulumi.Config());
const domain = "beamspeak.holdenitdown.net";
const accountsHost = `id.${domain}`;
const name = "beamspeak-server";
const protect = { protect: true };
const namespace = new k8s.core.v1.Namespace(name, { metadata: { name } }, protect).metadata.name;
const issuer = new tls.PrivateKey("issuer", { algorithm: "ED25519" }, protect);
const rawKey = (pem: string): string => Buffer.from(pem.replace(/-----[^-]+-----/g, ""), "base64").subarray(-32).toString("hex");
const key = (id: string): pulumi.Output<string> => pulumi.secret(new random.RandomBytes(id, { length: 32 }, protect).hex);
const backup = new k8s.core.v1.Secret("backup", {
  metadata: { namespace, name: "backup" }, immutable: true,
  stringData: { "backup.key": key("backup") },
}, protect);

const media = [8080, 8081, 8082].flatMap(port => ["TCP", "UDP"].map(protocol => ({
  name: `${protocol.toLowerCase()}-${port}`, port, protocol,
})));
const securityContext = {
  allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] },
};
const globalOptions = `{
  admin off
  persist_config off
}
`;
const proxy = `:8000 {
  @socket header Upgrade websocket
  @agents path /mcp /.well-known/oauth-protected-resource /.well-known/oauth-protected-resource/mcp
  reverse_proxy @socket 127.0.0.1:8090
  reverse_proxy @agents 127.0.0.1:8090
  header Cache-Control no-cache
  reverse_proxy 127.0.0.1:8091
}`;

for (const role of ["accounts", "server"] as const) {
  const server = role === "server";
  const labels = { "app.kubernetes.io/name": name, "app.kubernetes.io/component": role };
  const metadata = { namespace, name: role, labels };
  const claim = new k8s.core.v1.PersistentVolumeClaim(role, {
    metadata, spec: {
      accessModes: ["ReadWriteOnce"], storageClassName: config.storageClassName,
      resources: { requests: { storage: config.sizes[role] } },
    },
  }, protect);
  const keys = new k8s.core.v1.Secret(role, {
    metadata, immutable: true,
    stringData: {
      "store.key": key(`${role}-store`),
      ...(!server && { "issuer.key": issuer.privateKeyPemPkcs8.apply(rawKey) }),
    },
  }, protect);
  const policy = new k8s.networking.v1.NetworkPolicy(role, {
    metadata, spec: {
      podSelector: { matchLabels: labels }, policyTypes: ["Ingress"],
      ingress: [{
        from: [{
          namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ingress" } },
          podSelector: { matchLabels: config.gatewayLabels },
        }],
        ports: [{ port: 8000, protocol: "TCP" }],
      }, ...(server ? [{
        from: [
          { ipBlock: { cidr: config.ranges[0] } },
          {
            namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "nebula" } },
            podSelector: { matchLabels: { "app.kubernetes.io/name": "nebula-peer" } },
          },
          { podSelector: { matchLabels: labels } },
        ],
        ports: media.map(({ port, protocol }) => ({ port, protocol })),
      }] : [])],
    },
  });
  if (server && !config.owner) continue;
  createBackup({
    namespace, role, image: config.image, storageClassName: config.storageClassName,
    size: config.sizes[role], claimName: claim.metadata.name, storeSecret: keys.metadata.name,
    backupSecret: backup.metadata.name, attachments: config.attachments,
  });
  const owner = server && config.owner ? new k8s.core.v1.Secret("owner", {
    metadata: { namespace }, immutable: true, stringData: { id: config.owner },
  }, { replaceOnChanges: ["stringData"] }) : undefined;
  const caddyfile = globalOptions + (server ? proxy : ":8000 {\n  reverse_proxy 127.0.0.1:8070\n}");
  const caddy = new k8s.core.v1.ConfigMap(role, { metadata, data: { Caddyfile: caddyfile } });
  const args = server ? [
    "127.0.0.1:8090", `--public-url=wss://${domain}`, `--accounts=https://${accountsHost}`,
    pulumi.interpolate`--trust-issuer=${issuer.publicKeyPem.apply(rawKey)}`,
    "--store=/data/store.sqlite", "--members", "--owner=$(OWNER)",
    "--web-dir=/usr/share/beamspeak/web", "--web-addr=127.0.0.1:8091",
    `--voice-address=${config.mediaAddress}`, "--voice-port=8080", "--gateway-port=8081", "--video-port=8082",
    ...(config.attachments === "persistent" ? ["--files-dir=/data/files"] : ["--files=nobody"]),
  ] : [
    "--data=/data", "--store=/data/accounts.sqlite", "--issuer-key=/keys/issuer.key", "serve",
    "127.0.0.1:8070", `--url=https://${accountsHost}`, `--domain=${domain}`, `--server=wss://${domain}`,
  ];
  new k8s.apps.v1.Deployment(role, {
    metadata, spec: {
      replicas: 1, strategy: { type: "Recreate" }, selector: { matchLabels: labels },
      template: {
        metadata: { labels, annotations: { "checksum/proxy": createHash("sha256").update(caddyfile).digest("hex") } },
        spec: {
          automountServiceAccountToken: false,
          securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, seccompProfile: { type: "RuntimeDefault" } },
          containers: [{
            name: role, image: config.image, command: [`/usr/bin/beamspeak-${role}`], args, securityContext,
            env: [
              { name: "BEAMSPEAK_STORE_KEY", value: "/keys/store.key" },
              ...(owner ? [{ name: "OWNER", valueFrom: { secretKeyRef: { name: owner.metadata.name, key: "id" } } }] : []),
            ],
            volumeMounts: [{ name: "data", mountPath: "/data" }, { name: "keys", mountPath: "/keys", readOnly: true }],
            ports: server ? media.map(({ name, port, protocol }) => ({ name, containerPort: port, protocol })) : [],
          }, {
            name: "proxy", image: config.proxyImage, securityContext,
            command: ["caddy", "run", "--config", "/etc/caddy/Caddyfile"],
            ports: [{ name: "http", containerPort: 8000 }],
            readinessProbe: { httpGet: { port: 8000, path: "/" } },
            volumeMounts: [{ name: "proxy", mountPath: "/etc/caddy", readOnly: true }],
          }],
          volumes: [
            { name: "data", persistentVolumeClaim: { claimName: claim.metadata.name } },
            { name: "keys", secret: { secretName: keys.metadata.name, defaultMode: 0o440 } },
            { name: "proxy", configMap: { name: caddy.metadata.name } },
          ],
        },
      },
    },
  }, { dependsOn: [policy] });
  const service = new k8s.core.v1.Service(role, {
    metadata, spec: { selector: labels, ports: [{ name: "http", port: 8000, ...(server && { appProtocol: "kubernetes.io/ws" }) }] },
  });
  new k8s.apiextensions.CustomResource(role, {
    apiVersion: "gateway.networking.k8s.io/v1", kind: "HTTPRoute", metadata,
    spec: {
      parentRefs: [{ namespace: "ingress", name: "default-gateway", sectionName: config.listeners[role], port: 443 }],
      hostnames: [server ? domain : accountsHost],
      rules: [{ backendRefs: [{ name: service.metadata.name, port: 8000 }] }],
    },
  });
  if (server) new k8s.core.v1.Service("media", {
    metadata: { namespace, name: "media", annotations: { "metallb.io/loadBalancerIPs": config.mediaAddress } },
    spec: {
      type: "LoadBalancer", externalTrafficPolicy: "Local", allocateLoadBalancerNodePorts: false,
      loadBalancerSourceRanges: config.ranges, selector: labels, ports: media,
    },
  }, { dependsOn: [policy] });
}
