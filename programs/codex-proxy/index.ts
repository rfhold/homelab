import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";

const config = new pulumi.Config("codex-proxy");
const namespaceName = config.require("namespace");
const hostname = config.require("hostname");
const image = config.require("image");
const storageClass = config.require("storageClass");
const dataStorageSize = config.require("dataStorageSize");
const protectData = config.requireBoolean("protectData");

const labels = {
  "app.kubernetes.io/name": "codex-proxy",
  "app.kubernetes.io/instance": "codex-proxy",
  "app.kubernetes.io/part-of": "codex-proxy",
  "app.kubernetes.io/managed-by": "pulumi",
};
const workloadLabels = {
  ...labels,
  "app.kubernetes.io/component": "proxy",
};

const namespace = new k8s.core.v1.Namespace("codex-proxy-namespace", {
  metadata: { name: namespaceName, labels },
});

const data = new k8s.core.v1.PersistentVolumeClaim(
  "codex-proxy-data",
  {
    metadata: {
      name: "codex-proxy-data",
      namespace: namespace.metadata.name,
      labels,
    },
    spec: {
      accessModes: ["ReadWriteMany"],
      storageClassName: storageClass,
      resources: { requests: { storage: dataStorageSize } },
    },
  },
  { dependsOn: [namespace], protect: protectData },
);

new k8s.apps.v1.Deployment(
  "codex-proxy",
  {
    metadata: {
      name: "codex-proxy",
      namespace: namespace.metadata.name,
      labels: workloadLabels,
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
          containers: [
            {
              name: "codex-proxy",
              image,
              imagePullPolicy: "IfNotPresent",
              ports: [{ name: "http", containerPort: 8080, protocol: "TCP" }],
              env: [
                { name: "CODEX_PROXY_ADDR", value: "0.0.0.0:8080" },
                {
                  name: "CODEX_PROXY_DATA_DIR",
                  value: "/app/data/credentials",
                },
                { name: "CODEX_PROXY_OTEL_EXPORT", value: "true" },
                {
                  name: "OTEL_EXPORTER_OTLP_ENDPOINT",
                  value: "https://telemetry.holdenitdown.net:4318",
                },
                { name: "OTEL_EXPORTER_OTLP_PROTOCOL", value: "http/protobuf" },
                {
                  name: "OTEL_RESOURCE_ATTRIBUTES",
                  value: "deployment.environment.name=pantheon",
                },
                {
                  name: "CODEX_PROXY_PYROSCOPE_URL",
                  value: "https://telemetry.holdenitdown.net:4040",
                },
              ],
              securityContext: {
                runAsNonRoot: true,
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ["ALL"] },
              },
              resources: {
                requests: { cpu: "50m", memory: "128Mi" },
                limits: { cpu: "500m", memory: "512Mi" },
              },
              startupProbe: {
                httpGet: { path: "/health", port: "http" },
                periodSeconds: 2,
                failureThreshold: 60,
              },
              readinessProbe: {
                httpGet: { path: "/ready", port: "http" },
                periodSeconds: 5,
                failureThreshold: 3,
              },
              livenessProbe: {
                httpGet: { path: "/health", port: "http" },
                periodSeconds: 10,
                failureThreshold: 3,
              },
              volumeMounts: [
                { name: "data", mountPath: "/app/data" },
                { name: "tmp", mountPath: "/tmp" },
              ],
            },
          ],
          volumes: [
            {
              name: "data",
              persistentVolumeClaim: { claimName: data.metadata.name },
            },
            { name: "tmp", emptyDir: { sizeLimit: "256Mi" } },
          ],
        },
      },
    },
  },
  { dependsOn: [data] },
);

new k8s.networking.v1.NetworkPolicy("codex-proxy-egress", {
  metadata: {
    name: "codex-proxy-egress",
    namespace: namespace.metadata.name,
    labels,
  },
  spec: {
    podSelector: { matchLabels: workloadLabels },
    policyTypes: ["Egress"],
    egress: [
      {
        to: [
          {
            namespaceSelector: {
              matchLabels: { "kubernetes.io/metadata.name": "kube-system" },
            },
          },
        ],
        ports: [
          { port: 53, protocol: "UDP" },
          { port: 53, protocol: "TCP" },
        ],
      },
      {
        ports: [
          { port: 443, protocol: "TCP" },
          { port: 4040, protocol: "TCP" },
          { port: 4318, protocol: "TCP" },
        ],
      },
    ],
  },
});

new k8s.networking.v1.NetworkPolicy("codex-proxy-ingress", {
  metadata: {
    name: "codex-proxy-ingress",
    namespace: namespace.metadata.name,
    labels,
  },
  spec: {
    podSelector: { matchLabels: workloadLabels },
    policyTypes: ["Ingress"],
    ingress: [
      {
        from: [
          {
            namespaceSelector: {
              matchLabels: {
                "kubernetes.io/metadata.name": "agentgateway-system",
              },
            },
          },
          {
            namespaceSelector: {
              matchLabels: { "kubernetes.io/metadata.name": "ingress" },
            },
          },
        ],
        ports: [{ port: 8080, protocol: "TCP" }],
      },
    ],
  },
});

const service = new k8s.core.v1.Service("codex-proxy", {
  metadata: {
    name: "codex-proxy",
    namespace: namespace.metadata.name,
    labels,
  },
  spec: {
    selector: workloadLabels,
    ports: [
      {
        name: "http",
        port: 8080,
        targetPort: "http",
      },
    ],
  },
});

new k8s.apiextensions.CustomResource("codex-proxy-route", {
  apiVersion: "gateway.networking.k8s.io/v1",
  kind: "HTTPRoute",
  metadata: {
    name: "codex-proxy",
    namespace: namespace.metadata.name,
    labels,
  },
  spec: {
    parentRefs: [
      {
        group: "gateway.networking.k8s.io",
        kind: "Gateway",
        name: "default-gateway",
        namespace: "ingress",
      },
    ],
    hostnames: [hostname],
    rules: [
      {
        matches: [{ path: { type: "PathPrefix", value: "/" } }],
        backendRefs: [{ name: service.metadata.name, port: 8080 }],
        timeouts: { request: "0s" },
      },
    ],
  },
});
