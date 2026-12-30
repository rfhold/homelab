import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import * as vault from "@pulumi/vault";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { getStackOutput } from "../../src/adapters/stack-reference";
import type { NatsPipelineCredential } from "../../src/nats-accounts";

const config = new pulumi.Config();
const image = config.require("image");
const linux = config.require("linux");
const apple = config.require("apple");
if (pulumi.getStack() !== "pantheon" || ![linux, apple].every(x => /^[0-9a-f]{64}$/.test(x)) ||
    !/^cr\.holdenitdown\.net\/rfhold\/native-ci-relay@sha256:[0-9a-f]{64}$/.test(image)) throw Error("Invalid native worker configuration");
const name = "native-ci";
const ns = new k8s.core.v1.Namespace(name, { metadata: { name } }, { protect: true });
const namespace = ns.metadata.name;
const labels = { app: name };
const workloadLabels = config.getObject<Record<string, Record<string, string>>>("workloadLabels") ?? {};
const relayLabels = { ...workloadLabels.relay, ...labels };
const expireLabels = workloadLabels.expire;
const metadata = { namespace, name, labels };
const token = new random.RandomPassword("dispatch", { length: 64, special: false }, { protect: true });
const credentials = getStackOutput<NatsPipelineCredential[]>({ organization: "organization", project: "nats", stack: "pantheon" }, "natsPipelineCredentials")
  .apply(all => {
    const match = all.filter(c => c.repository === "rfhold/build-worker" && c.environment === "pantheon" && !c.revoked);
    if (match.length !== 1 || !match[0].credentials) throw Error("Missing native NATS account");
    return match[0].credentials;
  });
const broker = new k8s.core.v1.Secret("broker", { metadata: { namespace }, stringData: { credentials } });
const auth = new k8s.core.v1.Secret("dispatch", { metadata: { namespace }, stringData: { linux, apple, tekton: token.result } });
const pvc = new k8s.core.v1.PersistentVolumeClaim("artifacts", {
  metadata: { namespace, name: "artifacts" },
  spec: { storageClassName: "shared-fs", accessModes: ["ReadWriteMany"], resources: { requests: { storage: "20Gi" } } },
}, { protect: true });
const secure = { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } };
const securityContext = { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, seccompProfile: { type: "RuntimeDefault" } };
const artifacts = { name: "artifacts", persistentVolumeClaim: { claimName: pvc.metadata.name } };
const mount = { name: "artifacts", mountPath: "/artifacts" };
new k8s.apps.v1.Deployment(name, {
  metadata: { ...metadata, labels: relayLabels }, spec: { strategy: { type: "Recreate" }, replicas: 1, selector: { matchLabels: labels },
    template: { metadata: { labels: relayLabels }, spec: {
      securityContext, automountServiceAccountToken: false, nodeSelector: { "kubernetes.io/arch": "amd64" },
      containers: [{ name: "relay", image, securityContext: secure, ports: [{ containerPort: 8080 }],
        resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: { memory: "256Mi" } },
        readinessProbe: { httpGet: { path: "/health", port: 8080 } },
        volumeMounts: [mount, ...["broker", "auth"].map(key => ({ name: key, mountPath: `/${key}`, readOnly: true }))] }],
      volumes: [artifacts, ...[broker, auth].map((secret,i) => ({ name: i ? "auth" : "broker", secret: { secretName: secret.metadata.name } }))],
    } },
  },
});
const service = new k8s.core.v1.Service(name, { metadata, spec: { selector: labels, ports: [{ port: 8080 }] } });
new k8s.apiextensions.CustomResource("relay", {
  apiVersion: "gateway.networking.k8s.io/v1", kind: "HTTPRoute", metadata,
  spec: { parentRefs: [{ namespace: "ingress", name: "default-gateway", sectionName: "https-0", port: 443 }],
    hostnames: ["native-ci.holdenitdown.net"], rules: [{
      matches: ["claim", "jobs"].map(key => ({ path: { type: "PathPrefix", value: `/${key}` } })),
      timeouts: { request: "900s" }, backendRefs: [{ name: service.metadata.name, port: 8080 }],
    }] },
});
const ciImage = "cr.holdenitdown.net/rfhold/general-ci@sha256:ab33257d94ddec998ad139ab6b926ee62023d6b3db0a04776018b38390acbc2a";
const dispatchName = "native-tags";
const dispatchMeta = { namespace, name: dispatchName };
const signers = parse(readFileSync(`${__dirname}/../tekton/Pulumi.pantheon.yaml`, "utf8")).config["tekton:release-trusted-signers"];
if (typeof signers !== "string" || !signers.startsWith("-----BEGIN PGP PUBLIC KEY BLOCK-----") || signers.includes("PRIVATE KEY")) throw Error("Expected release public keys");
const scripts = new k8s.core.v1.ConfigMap(dispatchName, {
  metadata: dispatchMeta, data: { "signers.asc": signers, "tags.sh": readFileSync(`${__dirname}/tags.sh`, "utf8"),
    "dispatch.ts": readFileSync(`${__dirname}/dispatch.ts`, "utf8") },
});
const dispatcher = new k8s.core.v1.ServiceAccount(dispatchName, { metadata: dispatchMeta });
const role = new k8s.rbac.v1.Role(dispatchName, { metadata: dispatchMeta,
  rules: [{ apiGroups: ["tekton.dev"], resources: ["pipelineruns"], verbs: ["get", "create"] }] });
const binding = new k8s.rbac.v1.RoleBinding(dispatchName, { metadata: dispatchMeta,
  roleRef: { kind: "Role", apiGroup: "rbac.authorization.k8s.io", name: role.metadata.name },
  subjects: [{ kind: "ServiceAccount", namespace, name: dispatcher.metadata.name }] });
const volumes = [{ name: "config", configMap: { name: scripts.metadata.name } }, { name: "work", emptyDir: {} }, { name: "tmp", emptyDir: {} }];
const volumeMounts = volumes.map(({ name }) => ({ name, mountPath: `/${name}`, readOnly: name === "config" }));
new k8s.batch.v1.CronJob(dispatchName, {
  metadata: dispatchMeta, spec: { schedule: "*/2 * * * *", concurrencyPolicy: "Forbid",
    successfulJobsHistoryLimit: 1, failedJobsHistoryLimit: 3,
    jobTemplate: { spec: { backoffLimit: 0, activeDeadlineSeconds: 300, template: { metadata: { labels: { app: dispatchName } }, spec: {
      restartPolicy: "Never", serviceAccountName: dispatcher.metadata.name, securityContext, volumes,
      initContainers: [{ name: "verify", image: "docker.io/alpine/git:2.49.1@sha256:c0280cf9572316299b08544065d3bf35db65043d5e3963982ec50647d2746e26",
        command: ["sh", "/config/tags.sh"], securityContext: secure, volumeMounts }],
      containers: [{ name: "dispatch", image: ciImage, command: ["bun", "/config/dispatch.ts"], securityContext: secure, volumeMounts }],
    } } } },
  },
}, { dependsOn: [binding] });
new k8s.batch.v1.CronJob("expire", {
  metadata: { name: "expire", namespace, labels: expireLabels },
  spec: { schedule: "23 4 * * *", concurrencyPolicy: "Forbid", jobTemplate: { metadata: { labels: expireLabels }, spec: { template: { metadata: { labels: expireLabels }, spec: {
    automountServiceAccountToken: false, securityContext, restartPolicy: "Never", volumes: [artifacts],
    containers: [{ name: "expire", image: ciImage, volumeMounts: [mount], securityContext: secure,
      command: ["find", "/artifacts", "-mindepth", "1", "-maxdepth", "1", "-type", "d", "-name", "????????????????????????????????", "-mtime", "+3", "-exec", "rm", "-rf", "--", "{}", "+"] }],
  } } } } },
});
new k8s.apiextensions.CustomResource("dispatch", {
  apiVersion: "tekton.dev/v1", kind: "Task", metadata: { name: "native-build", namespace },
  spec: { params: ["revision", "platform", "version", "number"].map(name => ({ name, type: "string" })),
    results: [{ name: "job", type: "string" }],
    volumes: [{ name: "dispatch", secret: { secretName: auth.metadata.name, items: [{ key: "tekton", path: "token" }] } }],
    steps: [{ name: "build", image: ciImage,
      env: ["revision", "platform", "version", "number"].map(name => ({ name: name.toUpperCase(), value: `$(params.${name})` })),
      volumeMounts: [{ name: "dispatch", mountPath: "/auth", readOnly: true }],
      script: `#!/usr/bin/env bash
set -euo pipefail
umask 077
payload=$(jq -cn --arg revision "$REVISION" --arg platform "$PLATFORM" --arg version "$VERSION" --argjson number "$NUMBER" '{application:"beamspeak",$revision,$platform,$version,$number}')
printf 'Authorization: Bearer %s\\n' "$(cat /auth/token)" | curl -fsSN --max-time 10800 -H @- -H 'Content-Type: application/json' --data "$payload" http://native-ci.native-ci.svc:8080/submit | tee /tmp/remote.log
tail -1 /tmp/remote.log | grep -Eq '^result [a-f0-9]{32} ok$'
tail -1 /tmp/remote.log | cut -d' ' -f2 | tr -d '\\n' > "$(results.job.path)"
` }],
  },
});

const bao = { organization: "organization", project: "openbao", stack: "pantheon" };
const address = getStackOutput<string>(bao, "openbaoUrl");
const backend = getStackOutput<string>(bao, "openbaoKubernetesAuthMountPath");
const kv = getStackOutput<string>(bao, "openbaoKvMountPath");
const provider = new vault.Provider("native-signing", { address, skipChildToken: true });
const identity = "beamspeak-android-sign-v1";
const account = new k8s.core.v1.ServiceAccount(identity, {
  metadata: { namespace, name: identity }, automountServiceAccountToken: false,
});
const keyPath = pulumi.interpolate`${kv}/data/ci/beamspeak/android-signing`;
const policy = new vault.Policy(identity, {
  name: identity, allowOverwrite: false, policy: pulumi.interpolate`path "${keyPath}" { capabilities = ["read"] }`,
}, { provider });
new vault.kubernetes.AuthBackendRole(identity, {
  backend, roleName: identity, boundServiceAccountNames: [account.metadata.name],
  boundServiceAccountNamespaces: [namespace], audience: identity, tokenNoDefaultPolicy: true,
  tokenPolicies: [policy.name], tokenTtl: 300, tokenMaxTtl: 300, tokenType: "batch",
}, { provider });
new k8s.apiextensions.CustomResource("android-sign", {
  apiVersion: "tekton.dev/v1", kind: "Task", metadata: { name: identity, namespace },
  spec: {
    params: [{ name: "job", type: "string" }, { name: "revision", type: "string" }],
    volumes: [artifacts, { name: "private", emptyDir: { medium: "Memory", sizeLimit: "2Mi" } },
      { name: "jwt", projected: { sources: [{ serviceAccountToken: { audience: identity, path: "token", expirationSeconds: 600 } }] } }],
    steps: [{ name: "sign", image: "cr.holdenitdown.net/rfhold/tauri-release-ci@sha256:b988abbdda88ad04016e2e6f3ce673589c7e5f2cb51217c64516070cd4f7e2c1",
      env: Object.entries({ JOB: "$(params.job)", REVISION: "$(params.revision)", ROLE: identity, KEY_PATH: keyPath,
        BAO: address, AUTH: backend }).map(([name, value]) => ({ name, value })),
      securityContext: { runAsUser: 10001, runAsGroup: 1002, runAsNonRoot: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
      volumeMounts: [mount, { name: "private", mountPath: "/private" }, { name: "jwt", mountPath: "/jwt", readOnly: true }],
      script: readFileSync(`${__dirname}/android-sign.sh`, "utf8"),
    }],
  },
});
