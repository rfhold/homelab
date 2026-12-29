import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { createHash } from "node:crypto";
import { readDeploymentConfig } from "./policy";
import { telemetryEnvironment, telemetryEgress } from "./telemetry";

const settings = readDeploymentConfig(new pulumi.Config(), new pulumi.Config("kubernetes"));
const provider = new k8s.Provider("whispers-kubernetes", { context: settings.context });
const options = { provider };
const labels = {
  "app.kubernetes.io/name": "whispers",
  "app.kubernetes.io/part-of": "whispers",
  "app.kubernetes.io/managed-by": "pulumi",
};
const selector = {
  "app.kubernetes.io/name": "whispers",
  "app.kubernetes.io/part-of": "whispers",
};
const namespace = new k8s.core.v1.Namespace("whispers-namespace", {
  metadata: { name: settings.namespace, labels },
}, { ...options, retainOnDelete: true });
const metadata = { namespace: namespace.metadata.name, labels };
const configYaml = `bind: 0.0.0.0:50051
routes:
  stt:
    kyutai-stt-2.6b-en: http://kyutai-stt:50051
  tts:
    kyutai-tts-1.6b-en-fr: http://kyutai-tts:50051
limits:
  max_message_bytes: 4194304
  max_concurrent_calls: 64
  stream_buffer_capacity: 8
  connect_timeout_ms: 3000
  default_timeout_ms: 300000
  shutdown_timeout_ms: 10000
`;
const configMap = new k8s.core.v1.ConfigMap("whispers-config", {
  metadata: { ...metadata, name: "whispers-config" },
  data: { "config.yaml": configYaml },
}, options);
const healthCommand = ["whispers-server", "health", "--endpoint", "http://127.0.0.1:50051"];
new k8s.apps.v1.Deployment("whispers", {
  metadata: { ...metadata, name: "whispers" },
  spec: {
    replicas: 1,
    strategy: { type: "Recreate" },
    selector: { matchLabels: selector },
    template: {
      metadata: {
        labels,
        annotations: { "whispers.holdenitdown.net/config-checksum": createHash("sha256").update(configYaml).digest("hex") },
      },
      spec: {
        nodeSelector: { "kubernetes.io/hostname": "mars" },
        tolerations: [{ key: "workload-type", operator: "Equal", value: "gpu-inference", effect: "NoSchedule" }],
        automountServiceAccountToken: false,
        terminationGracePeriodSeconds: 30,
        securityContext: {
          runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, fsGroup: 65532,
          fsGroupChangePolicy: "OnRootMismatch", seccompProfile: { type: "RuntimeDefault" },
        },
        containers: [{
          name: "whispers", image: settings.image, imagePullPolicy: "IfNotPresent",
          command: ["whispers-server"], args: ["--config", "/etc/whispers/config.yaml"],
          ports: [{ name: "grpc", containerPort: 50051, protocol: "TCP" }],
          env: [{ name: "TOKIO_WORKER_THREADS", value: "2" }, ...telemetryEnvironment("whispers", pulumi.getStack())],
          securityContext: {
            runAsNonRoot: true, privileged: false, allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] },
          },
          resources: settings.resources,
          startupProbe: { exec: { command: healthCommand }, timeoutSeconds: 5, periodSeconds: 2, failureThreshold: 60 },
          readinessProbe: { exec: { command: healthCommand }, timeoutSeconds: 5, periodSeconds: 5, failureThreshold: 3 },
          livenessProbe: { exec: { command: healthCommand }, timeoutSeconds: 5, periodSeconds: 10, failureThreshold: 3 },
          volumeMounts: [
            { name: "config", mountPath: "/etc/whispers", readOnly: true },
            { name: "tmp", mountPath: "/tmp" },
          ],
        }],
        volumes: [
          { name: "config", configMap: { name: configMap.metadata.name, defaultMode: 0o444 } },
          { name: "tmp", emptyDir: { sizeLimit: "64Mi" } },
        ],
      },
    },
  },
}, options);
const service = new k8s.core.v1.Service("whispers", {
  metadata: { ...metadata, name: "whispers" },
  spec: {
    type: "ClusterIP", selector,
    ports: [{ name: "grpc", port: 50051, targetPort: "grpc", protocol: "TCP", appProtocol: "kubernetes.io/h2c" }],
  },
}, options);
new k8s.apiextensions.CustomResource("whispers-route", {
  apiVersion: "gateway.networking.k8s.io/v1", kind: "HTTPRoute",
  metadata: { ...metadata, name: "whispers" },
  spec: {
    parentRefs: [{ group: "gateway.networking.k8s.io", kind: "Gateway", name: "default-gateway", namespace: "ingress" }],
    hostnames: ["whispers.holdenitdown.net"],
    rules: [{
      matches: [{ path: { type: "PathPrefix", value: "/" } }],
      backendRefs: [{ name: service.metadata.name, port: 50051 }],
      timeouts: { request: "0s" },
    }],
  },
}, options);
new k8s.networking.v1.NetworkPolicy("whispers-network", {
  metadata: { ...metadata, name: "whispers-network" },
  spec: {
    podSelector: { matchLabels: selector }, policyTypes: ["Ingress", "Egress"],
    ingress: [{
      from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ingress" } } }],
      ports: [{ port: 50051, protocol: "TCP" }],
    }],
    egress: [
      {
        to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } } }],
        ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }],
      },
      {
        to: ["kyutai-stt", "kyutai-tts"].map((name) => ({ podSelector: { matchLabels: {
          "app.kubernetes.io/name": name, "app.kubernetes.io/part-of": "whispers",
        } } })),
        ports: [{ port: 50051, protocol: "TCP" }],
      },
      telemetryEgress,
    ],
  },
}, options);

export const namespaceName = namespace.metadata.name;
export const serviceName = service.metadata.name;
export const publicUrl = "https://whispers.holdenitdown.net";
