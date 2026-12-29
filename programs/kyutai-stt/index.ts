import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import { createHash } from "node:crypto";
import { readDeploymentConfig } from "./policy";
import { name, configPath, configToml, diarizationConfigToml, startupSeconds, verifyScript, extraData } from "./model";
import { preparationScript } from "./preparation";
import { telemetryEnvironment, telemetryEgress, dnsEgress } from "./telemetry";

export function deploy(config = new pulumi.Config(), kubernetes = new pulumi.Config("kubernetes")) {
  const settings = readDeploymentConfig(config, kubernetes);
  const provider = new k8s.Provider(`${name}-kubernetes`, { context: settings.context });
  const options = { provider };
  const namespace = k8s.core.v1.Namespace.get(`${name}-namespace`, settings.namespace, options);
  const selector = { "app.kubernetes.io/name": name, "app.kubernetes.io/part-of": "whispers" };
  const labels = { ...selector, "app.kubernetes.io/managed-by": "pulumi" };
  const prepSelector = { "app.kubernetes.io/name": `${name}-prepare`, "app.kubernetes.io/part-of": "whispers" };
  const metadata = { namespace: namespace.metadata.name, labels };
  const volumeName = `${name}-models`;
  const pv = new k8s.core.v1.PersistentVolume(`${volumeName}-pv`, {
    metadata: { name: `${volumeName}-pv`, labels },
    spec: {
      capacity: { storage: settings.storage }, accessModes: ["ReadWriteMany"], volumeMode: "Filesystem",
      storageClassName: "", persistentVolumeReclaimPolicy: "Retain",
      nfs: { server: "mars.holdenitdown.net", path: "/export/models", readOnly: false },
      claimRef: { name: volumeName, namespace: namespace.metadata.name },
    },
  }, { ...options, retainOnDelete: true });
  const pvc = new k8s.core.v1.PersistentVolumeClaim(volumeName, {
    metadata: { ...metadata, name: volumeName },
    spec: { accessModes: ["ReadWriteMany"], volumeMode: "Filesystem", storageClassName: "",
      volumeName: pv.metadata.name, resources: { requests: { storage: settings.storage } } },
  }, { ...options, retainOnDelete: true });
  const scratch = settings.diarization ? new k8s.core.v1.PersistentVolumeClaim(`${name}-recordings`, {
    metadata: { ...metadata, name: `${name}-recordings` },
    spec: { accessModes: ["ReadWriteMany"], volumeMode: "Filesystem", storageClassName: "shared-fs",
      resources: { requests: { storage: "4Gi" } } },
  }, { ...options, retainOnDelete: true }) : undefined;
  const data = { "config.toml": settings.diarization ? diarizationConfigToml : configToml, "prepare.sh": preparationScript(settings.artifactSet), "verify.sh": verifyScript, ...extraData };
  const cm = new k8s.core.v1.ConfigMap(`${name}-config`, { metadata: { ...metadata, name: `${name}-config` }, data }, options);
  const securityContext = {
    runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, fsGroup: 65532,
    fsGroupChangePolicy: "OnRootMismatch", seccompProfile: { type: "RuntimeDefault" },
  };
  const containerSecurity = { runAsNonRoot: true, privileged: false, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } };
  const env = [
    { name: "TOKIO_WORKER_THREADS", value: "2" },
    { name: "NVIDIA_VISIBLE_DEVICES", value: "all" },
    { name: "NVIDIA_DRIVER_CAPABILITIES", value: "compute,utility" },
    { name: "HOME", value: "/tmp" }, { name: "CUDA_CACHE_PATH", value: "/tmp/cuda-cache" },
    { name: "PYTHONDONTWRITEBYTECODE", value: "1" },
  ];
  const podSpec = {
    nodeSelector: { "kubernetes.io/hostname": "mars", "rholden.dev/gpu": "cuda" }, runtimeClassName: "nvidia",
    tolerations: [{ key: "workload-type", operator: "Equal", value: "gpu-inference", effect: "NoSchedule" }],
    automountServiceAccountToken: false, terminationGracePeriodSeconds: 30, securityContext,
  };
  const annotations = { "whispers.holdenitdown.net/config-checksum": createHash("sha256").update(JSON.stringify(data)).digest("hex") };
  const servingNetwork = new k8s.networking.v1.NetworkPolicy(`${name}-network`, {
    metadata: { ...metadata, name: `${name}-network` }, spec: {
      podSelector: { matchLabels: selector }, policyTypes: ["Ingress", "Egress"],
      ingress: [{ from: [{ podSelector: { matchLabels: { "app.kubernetes.io/name": "whispers", "app.kubernetes.io/part-of": "whispers" } } }], ports: [{ port: 50051, protocol: "TCP" }] }],
      egress: [dnsEgress, telemetryEgress],
    },
  }, options);
  const preparationNetwork = new k8s.networking.v1.NetworkPolicy(`${name}-prepare-network`, {
    metadata: { ...metadata, name: `${name}-prepare-network` }, spec: {
      podSelector: { matchLabels: prepSelector }, policyTypes: ["Ingress", "Egress"], ingress: [],
      egress: [
        { to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } } }], ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }] },
        { to: [{ ipBlock: { cidr: "0.0.0.0/0", except: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "169.254.0.0/16"] } }], ports: [{ port: 443, protocol: "TCP" }] },
      ],
    },
  }, options);
  const workloadOptions = { ...options, dependsOn: [servingNetwork, preparationNetwork] };
  if (settings.phase === "prepare") {
    const jobName = `${name}-prepare-${settings.artifactSet}-job`;
    new k8s.batch.v1.Job(jobName, {
      metadata: { namespace: namespace.metadata.name, name: jobName, labels: prepSelector },
      spec: { backoffLimit: 0, activeDeadlineSeconds: 14400,
        template: { metadata: { labels: prepSelector, annotations }, spec: {
          ...podSpec, restartPolicy: "Never", containers: [{
            name: "prepare", image: settings.image, imagePullPolicy: "IfNotPresent",
            command: ["/bin/sh"], args: ["-eu", "/prep/prepare.sh"], securityContext: containerSecurity,
            env: [...env, { name: "HF_HUB_OFFLINE", value: "0" }, { name: "TRANSFORMERS_OFFLINE", value: "0" }],
            resources: settings.prepareResources,
            volumeMounts: [{ name: "models", mountPath: "/export", readOnly: false }, { name: "config", mountPath: "/prep", readOnly: true }, { name: "tmp", mountPath: "/tmp" }],
          }], volumes: [
            { name: "models", persistentVolumeClaim: { claimName: pvc.metadata.name } },
            { name: "config", configMap: { name: cm.metadata.name, defaultMode: 0o444 } },
            { name: "tmp", emptyDir: { sizeLimit: "256Mi" } },
          ],
        } },
      },
    }, { ...workloadOptions, customTimeouts: { create: "250m", update: "250m" }, deleteBeforeReplace: true });
  } else {
    const health = { exec: { command: [`${name}-server`, "health", "--endpoint", "http://127.0.0.1:50051"] }, timeoutSeconds: 5 };
    new k8s.apps.v1.Deployment(name, {
      metadata: { ...metadata, name }, spec: { replicas: 1, strategy: { type: "Recreate" }, selector: { matchLabels: selector },
        template: { metadata: { labels, annotations }, spec: {
          ...podSpec, containers: [{ name, image: settings.image, imagePullPolicy: "IfNotPresent",
            command: [`${name}-server`], args: ["--config", configPath], securityContext: containerSecurity,
            env: [...env, ...telemetryEnvironment(name, pulumi.getStack()), { name: "HF_HUB_OFFLINE", value: "1" }, { name: "TRANSFORMERS_OFFLINE", value: "1" }],
            ports: [{ name: "grpc", containerPort: 50051, protocol: "TCP" }], resources: settings.serveResources,
            startupProbe: { ...health, periodSeconds: 10, failureThreshold: startupSeconds / 10 + 6 },
            readinessProbe: { ...health, periodSeconds: 5, failureThreshold: 3 },
            livenessProbe: { ...health, periodSeconds: 10, failureThreshold: 3 },
            volumeMounts: [{ name: "models", mountPath: "/models", subPath: settings.artifactPath, readOnly: true },
              { name: "config", mountPath: configPath, subPath: "config.toml", readOnly: true }, { name: "tmp", mountPath: "/tmp" },
              ...(settings.diarization ? [
                { name: "models", mountPath: "/diarization-models", subPath: settings.diarization.modelPath, readOnly: true },
                { name: "recordings", mountPath: "/recordings" },
              ] : [])],
          }], volumes: [
            { name: "models", persistentVolumeClaim: { claimName: pvc.metadata.name, readOnly: true } },
            ...(scratch ? [{ name: "recordings", persistentVolumeClaim: { claimName: scratch.metadata.name } }] : []),
            { name: "config", configMap: { name: cm.metadata.name, defaultMode: 0o444 } },
            { name: "tmp", emptyDir: { sizeLimit: "256Mi" } },
          ],
        } },
      },
    }, workloadOptions);
  }
  const service = new k8s.core.v1.Service(name, {
    metadata: { ...metadata, name }, spec: { type: "ClusterIP", selector,
      ports: [{ name: "grpc", port: 50051, targetPort: "grpc", protocol: "TCP", appProtocol: "kubernetes.io/h2c" }] },
  }, options);
  return { namespaceName: namespace.metadata.name, serviceName: service.metadata.name, artifactPath: settings.artifactPath, phase: settings.phase };
}

export const deployment = deploy();
