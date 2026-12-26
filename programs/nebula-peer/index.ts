import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { createHash } from "node:crypto";
import { stringify } from "yaml";
import {
  deviceSitePort, deviceSiteRules, nebulaPort, peerConfig, peerConfigDir, peerIdentityDir, type NebulaDeviceSite,
} from "../../src/components/nebula-config";
import { DOCKER_IMAGES } from "../../src/docker-images";
import { withWorkloadLabels } from "../../src/types";

const config = new pulumi.Config();
const peer = pulumi.getStack();
if (peer !== "pantheon" && peer !== "romulus") throw new Error("Unsupported Nebula peer stack");
const kubernetes = new pulumi.Config("kubernetes");
if (kubernetes.require("context") !== peer || kubernetes.require("clusterIdentifier") !== peer) {
  throw new Error("Nebula peer stack must match its Kubernetes context and cluster identifier");
}
const publishPrivateDns = config.requireBoolean("publishPrivateDns");
if (publishPrivateDns !== (peer === "pantheon")) throw new Error("Only Pantheon owns the private lighthouse record source");
const lighthouse = new pulumi.StackReference(config.require("lighthouseStack"));
const endpointHost = lighthouse.requireOutput("endpointHost") as pulumi.Output<string>;
const endpointPort = lighthouse.requireOutput("endpointPort") as pulumi.Output<number>;
const lighthouseIp = lighthouse.requireOutput("lighthouseOverlayIp") as pulumi.Output<string>;
const ca = lighthouse.requireOutput("caCertificate") as pulumi.Output<string>;
const publicIpv4 = lighthouse.requireOutput("publicIpv4") as pulumi.Output<string>;
const fingerprint = lighthouse.requireOutput(`${peer}Fingerprint`) as pulumi.Output<string>;
const identity = pulumi.secret(lighthouse.requireOutput(`${peer}Identity`) as pulumi.Output<{
  certificate: string; privateKey: string;
}>);
const bootstrap = lighthouse.requireOutput("bootstrapConfigured").apply(value => {
  if (value !== true) throw new Error("The lighthouse identity and public DNS must be configured before peer rollout");
  return value;
});

const deviceSites = config.getObject<NebulaDeviceSite[]>("deviceSites") ?? [];
const homeAddress = config.get("homeAddress");
const siteRules: Record<string, string> = deviceSites.length > 0 ? { "device-sites.rules": deviceSiteRules(deviceSites) } : {};
const selectorLabels = { "app.kubernetes.io/name": "nebula-peer" };
const workloadLabels = config.getObject<Record<string, Record<string, string>>>("workloadLabels") ?? {};
const namespace = new k8s.core.v1.Namespace("nebula", {
  metadata: { name: bootstrap.apply(() => "nebula") },
});
const configMap = new k8s.core.v1.ConfigMap("peer-config", {
  metadata: { name: "nebula-config", namespace: namespace.metadata.name },
  data: {
    "config.yml": pulumi.all([lighthouseIp, endpointHost, endpointPort, bootstrap]).apply(([ip, host, port]) =>
      stringify(peerConfig(peer, ip, host, port, deviceSites, homeAddress))),
    ...siteRules,
  },
});
const secret = new k8s.core.v1.Secret("peer-identity", {
  metadata: { name: "nebula-identity", namespace: namespace.metadata.name },
  type: "Opaque",
  data: pulumi.secret(pulumi.all([ca, identity]).apply(([caCert, leaf]) => ({
    "ca.crt": Buffer.from(caCert).toString("base64"),
    "host.crt": Buffer.from(leaf.certificate).toString("base64"),
    "host.key": Buffer.from(leaf.privateKey).toString("base64"),
  }))),
}, { additionalSecretOutputs: ["data"] });

const securityContext = {
  runAsUser: 0, runAsGroup: 0, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true,
  capabilities: { drop: ["ALL"], add: ["NET_ADMIN"] },
};
const deployment = new k8s.apps.v1.Deployment("nebula-peer", {
  metadata: { name: "nebula-peer", namespace: namespace.metadata.name, labels: selectorLabels },
  spec: {
    replicas: 1,
    strategy: { type: "Recreate" },
    selector: { matchLabels: selectorLabels },
    template: {
      metadata: {
        labels: selectorLabels,
        annotations: {
          "rholden.dev/nebula-identity": fingerprint,
          "rholden.dev/nebula-config": configMap.data.apply(data =>
            createHash("sha256").update(data["config.yml"] + (data["device-sites.rules"] ?? "")).digest("hex")),
        },
      },
      spec: {
        automountServiceAccountToken: false,
        securityContext: { seccompProfile: { type: "RuntimeDefault" } },
        nodeSelector: { "kubernetes.io/os": "linux" },
        initContainers: [{
          name: "gateway-nat", image: DOCKER_IMAGES.DISTROLESS_IPTABLES.image,
          command: ["/usr/sbin/iptables-nft"],
          args: ["-t", "nat", "-A", "POSTROUTING", "-o", "eth0", "-j", "MASQUERADE"],
          securityContext,
          resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { memory: "64Mi" } },
        }, ...(deviceSites.length > 0 ? [{
          name: "device-sites-nat", image: DOCKER_IMAGES.DISTROLESS_IPTABLES.image,
          command: ["/usr/sbin/iptables-nft-restore"],
          args: ["--noflush", `${peerConfigDir}/device-sites.rules`],
          securityContext,
          resources: { requests: { cpu: "10m", memory: "16Mi" }, limits: { memory: "64Mi" } },
          volumeMounts: [{ name: "config", mountPath: peerConfigDir, readOnly: true }],
        }] : [])],
        containers: [{
          name: "nebula", image: DOCKER_IMAGES.NEBULA.image,
          args: ["-config", `${peerConfigDir}/config.yml`],
          securityContext,
          resources: { requests: { cpu: "25m", memory: "32Mi" }, limits: { memory: "128Mi" } },
          volumeMounts: [
            { name: "config", mountPath: peerConfigDir, readOnly: true },
            { name: "identity", mountPath: peerIdentityDir, readOnly: true },
            { name: "tun", mountPath: "/dev/net/tun" },
          ],
        }],
        volumes: [
          { name: "config", configMap: { name: configMap.metadata.name } },
          { name: "identity", secret: { secretName: secret.metadata.name, defaultMode: 0o400 } },
          { name: "tun", hostPath: { path: "/dev/net/tun", type: "CharDevice" } },
        ],
      },
    },
  },
}, withWorkloadLabels({}, workloadLabels["nebula-peer"]));

if (homeAddress) {
  new k8s.core.v1.Service("home-endpoint", {
    metadata: {
      name: "nebula-home", namespace: namespace.metadata.name,
      annotations: { "metallb.io/loadBalancerIPs": homeAddress },
    },
    spec: {
      type: "LoadBalancer",
      allocateLoadBalancerNodePorts: false,
      selector: selectorLabels,
      ports: [{ name: "nebula", port: nebulaPort, targetPort: nebulaPort, protocol: "UDP" }],
    },
  });
}

for (const site of deviceSites) {
  const name = `${site.device}-site`;
  const service = new k8s.core.v1.Service(name, {
    metadata: { name, namespace: namespace.metadata.name },
    spec: { selector: selectorLabels, ports: [{ name: "http", port: 80, targetPort: deviceSitePort(site) }] },
  });
  new k8s.apiextensions.CustomResource(`${name}-route`, {
    apiVersion: "gateway.networking.k8s.io/v1",
    kind: "HTTPRoute",
    metadata: { name, namespace: namespace.metadata.name },
    spec: {
      parentRefs: [{ name: "default-gateway", namespace: "ingress", sectionName: "https-0" }],
      hostnames: [site.hostname],
      rules: [{ backendRefs: [{ name: service.metadata.name, port: 80 }] }],
    },
  });
}

if (publishPrivateDns) {
  new k8s.core.v1.Service("lighthouse-dns-source", {
    metadata: {
      name: "nebula-lighthouse", namespace: namespace.metadata.name,
      annotations: {
        "external-dns.alpha.kubernetes.io/hostname": endpointHost,
        "external-dns.alpha.kubernetes.io/target": publicIpv4,
      },
    },
    spec: { type: "ExternalName", externalName: endpointHost },
  });
}

export const deploymentName = deployment.metadata.name;
