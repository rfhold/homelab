import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { requireImmutableImage, validateHttpsBase } from "./policy";

const config = new pulumi.Config();
const namespaceName = config.require("namespace");
const hostname = config.require("hostname");
const immichUrl = validateHttpsBase(config.require("immichUrl"), "immichUrl");
const album = config.require("album");
const deviceId = config.require("deviceId");
const sourceRange = config.require("sourceRange");
const maxUploadBytes = config.require("maxUploadBytes");
const immichRequestTimeout = config.require("immichRequestTimeout");
const image = requireImmutableImage(config.require("image"));

const immichApiKeyStash = new pulumi.Stash("ftp-to-immich-immich-api-key", {
  input: pulumi.secret(process.env.IMMICH_API_KEY),
});
const ftpUsernameStash = new pulumi.Stash("ftp-to-immich-ftp-username", {
  input: pulumi.secret(process.env.FTP_USERNAME),
});
const ftpPasswordStash = new pulumi.Stash("ftp-to-immich-ftp-password", {
  input: pulumi.secret(process.env.FTP_PASSWORD),
});

function requireStash(stash: pulumi.Stash, name: string): pulumi.Output<string> {
  return stash.output.apply((value) => {
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`${name} stash must be seeded before deployment`);
    }
    return value;
  });
}

const immichApiKey = requireStash(immichApiKeyStash, "IMMICH_API_KEY");
const ftpUsername = requireStash(ftpUsernameStash, "FTP_USERNAME");
const ftpPassword = requireStash(ftpPasswordStash, "FTP_PASSWORD");
const labels = {
  "app.kubernetes.io/name": "ftp-to-immich",
  "app.kubernetes.io/instance": "ftp-to-immich",
  "app.kubernetes.io/part-of": "ftp-to-immich",
  "app.kubernetes.io/managed-by": "pulumi",
};
const workloadLabels = { ...labels, "app.kubernetes.io/component": "server" };
const controlPort = 2121;
const passivePorts = Array.from({ length: 10 }, (_, index) => 30000 + index);

const namespace = new k8s.core.v1.Namespace("ftp-to-immich-namespace", {
  metadata: { name: namespaceName, labels },
});

const certificate = new k8s.apiextensions.CustomResource("ftp-to-immich-certificate", {
  apiVersion: "cert-manager.io/v1",
  kind: "Certificate",
  metadata: { name: "ftp-to-immich", namespace: namespace.metadata.name, labels },
  spec: {
    secretName: "ftp-to-immich-tls",
    dnsNames: [hostname],
    issuerRef: { name: "letsencrypt-prod", kind: "ClusterIssuer" },
  },
});

const appSecret = new k8s.core.v1.Secret("ftp-to-immich", {
  metadata: { name: "ftp-to-immich", namespace: namespace.metadata.name, labels },
  type: "Opaque",
  stringData: {
    FTP_USERNAME: ftpUsername,
    FTP_PASSWORD: ftpPassword,
    IMMICH_API_KEY: immichApiKey,
    IMMICH_URL: immichUrl,
    IMMICH_ALBUM: album,
    IMMICH_DEVICE_ID: deviceId,
    FTP_LISTEN_ADDR: `:${controlPort}`,
    FTP_PUBLIC_HOST: hostname,
    FTP_PASSIVE_PORT_START: String(passivePorts[0]),
    FTP_PASSIVE_PORT_END: String(passivePorts.at(-1)),
    MAX_UPLOAD_BYTES: maxUploadBytes,
    IMMICH_REQUEST_TIMEOUT: immichRequestTimeout,
  },
});

new k8s.apps.v1.Deployment("ftp-to-immich", {
  metadata: {
    name: "ftp-to-immich",
    namespace: namespace.metadata.name,
    labels: workloadLabels,
    annotations: { "secret.reloader.stakater.com/reload": "ftp-to-immich,ftp-to-immich-tls" },
  },
  spec: {
    replicas: 1,
    strategy: { type: "Recreate" },
    selector: { matchLabels: workloadLabels },
    template: {
      metadata: { labels: workloadLabels },
      spec: {
        automountServiceAccountToken: false,
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 65532,
          runAsGroup: 65532,
          fsGroup: 65532,
          fsGroupChangePolicy: "OnRootMismatch",
          seccompProfile: { type: "RuntimeDefault" },
        },
        terminationGracePeriodSeconds: 30,
        containers: [{
          name: "ftp-to-immich",
          image,
          imagePullPolicy: "IfNotPresent",
          ports: [
            { name: "ftps", containerPort: controlPort, protocol: "TCP" },
            ...passivePorts.map((port) => ({ name: `pasv-${port}`, containerPort: port, protocol: "TCP" })),
          ],
          envFrom: [{ secretRef: { name: appSecret.metadata.name } }],
          env: [
            { name: "OTEL_SERVICE_NAME", value: "ftp-to-immich" },
            { name: "OTEL_RESOURCE_ATTRIBUTES", value: "service.namespace=ftp-to-immich,deployment.environment.name=prod" },
            { name: "OTEL_EXPORTER_OTLP_ENDPOINT", value: "https://telemetry.holdenitdown.net:4318" },
            { name: "OTEL_EXPORTER_OTLP_PROTOCOL", value: "http/protobuf" },
            { name: "OTEL_TRACES_SAMPLER", value: "parentbased_always_on" },
            { name: "K8S_NAMESPACE_NAME", valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } } },
            { name: "K8S_POD_NAME", valueFrom: { fieldRef: { fieldPath: "metadata.name" } } },
            { name: "K8S_POD_UID", valueFrom: { fieldRef: { fieldPath: "metadata.uid" } } },
          ],
          securityContext: {
            runAsNonRoot: true,
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ["ALL"] },
          },
          resources: {
            requests: { cpu: "25m", memory: "32Mi", "ephemeral-storage": "128Mi" },
            limits: { cpu: "500m", memory: "256Mi", "ephemeral-storage": "2Gi" },
          },
          startupProbe: { tcpSocket: { port: "ftps" }, periodSeconds: 2, failureThreshold: 60 },
          readinessProbe: { tcpSocket: { port: "ftps" }, periodSeconds: 5, failureThreshold: 3 },
          livenessProbe: { tcpSocket: { port: "ftps" }, periodSeconds: 10, failureThreshold: 3 },
          volumeMounts: [
            { name: "tmp", mountPath: "/tmp" },
            { name: "tls", mountPath: "/tls", readOnly: true },
          ],
        }],
        volumes: [
          { name: "tmp", emptyDir: { sizeLimit: "2Gi" } },
          { name: "tls", secret: { secretName: "ftp-to-immich-tls", defaultMode: 0o440 } },
        ],
      },
    },
  },
}, { dependsOn: [appSecret, certificate] });

new k8s.networking.v1.NetworkPolicy("ftp-to-immich-ingress", {
  metadata: { name: "ftp-to-immich-ingress", namespace: namespace.metadata.name, labels },
  spec: {
    podSelector: { matchLabels: workloadLabels },
    policyTypes: ["Ingress"],
    ingress: [{
      from: [{ ipBlock: { cidr: sourceRange } }],
      ports: [controlPort, ...passivePorts].map((port) => ({ port, protocol: "TCP" })),
    }],
  },
});

new k8s.networking.v1.NetworkPolicy("ftp-to-immich-egress", {
  metadata: { name: "ftp-to-immich-egress", namespace: namespace.metadata.name, labels },
  spec: {
    podSelector: { matchLabels: workloadLabels },
    policyTypes: ["Egress"],
    egress: [
      {
        to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } } }],
        ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }],
      },
      {
        to: [{
          namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ingress" } },
          podSelector: { matchLabels: {
            "app.kubernetes.io/name": "traefik",
            "app.kubernetes.io/instance": "cluster-ingress-ingress-chart-ingress",
          } },
        }],
        ports: [{ port: 8443, protocol: "TCP" }],
      },
      { ports: [{ port: 4318, protocol: "TCP" }] },
    ],
  },
});

new k8s.core.v1.Service("ftp-to-immich", {
  metadata: {
    name: "ftp-to-immich",
    namespace: namespace.metadata.name,
    labels,
    annotations: {
      "external-dns.alpha.kubernetes.io/hostname": hostname,
      "metallb.universe.tf/address-pool": "default-pool",
    },
  },
  spec: {
    type: "LoadBalancer",
    externalTrafficPolicy: "Local",
    loadBalancerSourceRanges: [sourceRange],
    selector: workloadLabels,
    ports: [
      { name: "ftps", port: 21, targetPort: "ftps", protocol: "TCP" },
      ...passivePorts.map((port) => ({ name: `pasv-${port}`, port, targetPort: `pasv-${port}`, protocol: "TCP" })),
    ],
  },
});

export const namespaceNameOutput = namespace.metadata.name;
export const hostnameOutput = hostname;
