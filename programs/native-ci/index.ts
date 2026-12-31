import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import * as vault from "@pulumi/vault";
import { readFileSync } from "node:fs";
import { applications, applePaths, tagTargets } from "./registry";
import { createHash } from "node:crypto";
import { icon, registry } from "./catalog/store";
import { parse } from "yaml";
import { getStackOutput } from "../../src/adapters/stack-reference";
import type { NatsPipelineCredential } from "../../src/nats-accounts";

const config = new pulumi.Config();
const entries = Object.entries(applications);
const registrations = JSON.stringify(applications);
const registrationFiles = {
  "registry.ts": readFileSync(`${__dirname}/registry.ts`, "utf8"),
  "applications.json": registrations,
};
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
        env: [{ name: "NATIVE_CI_APPS", value: registrations }],
        resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: { memory: "256Mi" } },
        readinessProbe: { httpGet: { path: "/health", port: 8080 } },
        volumeMounts: [mount, ...["broker", "auth"].map(key => ({ name: key, mountPath: `/${key}`, readOnly: true }))] }],
      volumes: [artifacts, ...[broker, auth].map((secret,i) => ({ name: i ? "auth" : "broker", secret: { secretName: secret.metadata.name } }))],
    } },
  },
});
const service = new k8s.core.v1.Service(name, { metadata, spec: { selector: labels, ports: [{ port: 8080 }] } });
const appleName = "beamspeak-apple-sign-v1";
const appleLabels = { app: appleName };
const appleMeta = { name: appleName, namespace, labels: appleLabels };
const appleService = new k8s.core.v1.Service(appleName, {
  metadata: appleMeta, spec: { selector: appleLabels, ports: [{ port: 8080 }] },
});
new k8s.apiextensions.CustomResource("relay", {
  apiVersion: "gateway.networking.k8s.io/v1", kind: "HTTPRoute", metadata,
  spec: { parentRefs: [{ namespace: "ingress", name: "default-gateway", sectionName: "https-0", port: 443 }],
    hostnames: ["native-ci.holdenitdown.net"], rules: [{
      matches: ["claim", "jobs"].map(key => ({ path: { type: "PathPrefix", value: `/${key}` } })),
      timeouts: { request: "900s" }, backendRefs: [{ name: service.metadata.name, port: 8080 }],
    }, {
      matches: [{ path: { type: "PathPrefix", value: "/apple/v1" } }],
      timeouts: { request: "900s" }, backendRefs: [{ name: appleService.metadata.name, port: 8080 }],
    }] },
});
const ciImage = "cr.holdenitdown.net/rfhold/general-ci@sha256:ab33257d94ddec998ad139ab6b926ee62023d6b3db0a04776018b38390acbc2a";
const dispatchName = "native-tags";
const dispatchMeta = { namespace, name: dispatchName };
const signers = parse(readFileSync(`${__dirname}/../tekton/Pulumi.pantheon.yaml`, "utf8")).config["tekton:release-trusted-signers"];
if (typeof signers !== "string" || !signers.startsWith("-----BEGIN PGP PUBLIC KEY BLOCK-----") || signers.includes("PRIVATE KEY")) throw Error("Expected release public keys");
const scripts = new k8s.core.v1.ConfigMap(dispatchName, {
  metadata: dispatchMeta, data: { ...registrationFiles,
    targets: tagTargets(),
    "signers.asc": signers, "tags.sh": readFileSync(`${__dirname}/tags.sh`, "utf8"),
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
  spec: { params: ["revision", "platform", "version", "number", "application"].map(name => ({ name, type: "string" })),
    results: [{ name: "job", type: "string" }],
    volumes: [{ name: "dispatch", secret: { secretName: auth.metadata.name, items: [{ key: "tekton", path: "token" }] } }],
    steps: [{ name: "build", image: ciImage,
      env: ["revision", "platform", "version", "number", "application"].map(name => ({ name: name.toUpperCase(), value: `$(params.${name})` })),
      volumeMounts: [{ name: "dispatch", mountPath: "/auth", readOnly: true }],
      script: `#!/usr/bin/env bash
set -euo pipefail
umask 077
payload=$(jq -cn --arg application "$APPLICATION" --arg revision "$REVISION" --arg platform "$PLATFORM" --arg version "$VERSION" --argjson number "$NUMBER" '{$application,$revision,$platform,$version,$number}')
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
for (const [application, app] of entries) {
if (!app.androidCertificate) continue;
const identity = `${application}-android-sign-v1`;
const account = new k8s.core.v1.ServiceAccount(identity, {
  metadata: { namespace, name: identity }, automountServiceAccountToken: false,
});
const keyPath = pulumi.interpolate`${kv}/data/ci/${application}/android-signing`;
const policy = new vault.Policy(identity, {
  name: identity, allowOverwrite: false, policy: pulumi.interpolate`path "${keyPath}" { capabilities = ["read"] }`,
}, { provider });
new vault.kubernetes.AuthBackendRole(identity, {
  backend, roleName: identity, boundServiceAccountNames: [account.metadata.name],
  boundServiceAccountNamespaces: [namespace], audience: identity, tokenNoDefaultPolicy: true,
  tokenPolicies: [policy.name], tokenTtl: 300, tokenMaxTtl: 300, tokenType: "batch",
}, { provider });
new k8s.apiextensions.CustomResource(application === "beamspeak" ? "android-sign" : `${application}-android-sign`, {
  apiVersion: "tekton.dev/v1", kind: "Task", metadata: { name: identity, namespace },
  spec: {
    params: [{ name: "job", type: "string" }, { name: "revision", type: "string" }, { name: "platform", type: "string", default: "android" }],
    results: [{ name: "sha256", type: "string" }],
    volumes: [artifacts, { name: "private", emptyDir: { medium: "Memory", sizeLimit: "2Mi" } },
      { name: "jwt", projected: { sources: [{ serviceAccountToken: { audience: identity, path: "token", expirationSeconds: 600 } }] } }],
    steps: [{ name: "sign", image: "cr.holdenitdown.net/rfhold/tauri-release-ci@sha256:b988abbdda88ad04016e2e6f3ce673589c7e5f2cb51217c64516070cd4f7e2c1",
      env: Object.entries({ JOB: "$(params.job)", REVISION: "$(params.revision)", ROLE: identity, KEY_PATH: keyPath,
        CERTIFICATE: app.androidCertificate, VERSION_CODE: app.androidVersionCode ?? "number",
        ...(app.platforms.android && { PHONE_PACKAGE: app.platforms.android.package }),
        ...(app.platforms["android-tv"] && { TV_PACKAGE: app.platforms["android-tv"].package }),
        APPLICATION: application, PLATFORM: "$(params.platform)", BAO: address, AUTH: backend }).map(([name, value]) => ({ name, value })),
      securityContext: { runAsUser: 10001, runAsGroup: 1002, runAsNonRoot: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
      volumeMounts: [mount, { name: "private", mountPath: "/private" }, { name: "jwt", mountPath: "/jwt", readOnly: true }],
      script: readFileSync(`${__dirname}/android-sign.sh`, "utf8"),
    }],
  },
});

}

const jwtVolume = (audience: string) => ({ name: "jwt", projected: { sources: [
  { serviceAccountToken: { audience, path: "token", expirationSeconds: 600 } },
] } });
function access(name: string, sa: pulumi.Input<string>, audience: string, paths: string[]): vault.kubernetes.AuthBackendRole {
  const policy = new vault.Policy(name, {
    name, allowOverwrite: false, policy: kv.apply(mount => paths.map(path =>
      `path "${mount}/data/ci/${path}" { capabilities = ["read"] }`).join("\n")),
  }, { provider });
  return new vault.kubernetes.AuthBackendRole(name, {
    backend, roleName: name, boundServiceAccountNames: [sa], boundServiceAccountNamespaces: [namespace],
    audience, tokenNoDefaultPolicy: true, tokenPolicies: [policy.name], tokenTtl: 300, tokenMaxTtl: 300, tokenType: "batch",
  }, { provider });
}
const fingerprint = config.require("signerFingerprint");
if (!/^[a-f0-9]{64}$/.test(fingerprint) || [apple, linux].includes(fingerprint)) throw Error("Invalid signer fingerprint");
const appleAccount = new k8s.core.v1.ServiceAccount(appleName, { metadata: appleMeta, automountServiceAccountToken: false });
const appleRoles = entries.flatMap(([id, app]) => Object.keys(app.platforms)
  .filter(platform => ["ios", "tvos", "macos"].includes(platform))
  .map(platform => access(`${id}-apple-sign-v1-${platform}`, appleAccount.metadata.name,
    appleName, applePaths(id, platform))));
const appleCode = { ...registrationFiles, "apple.ts": readFileSync(`${__dirname}/apple.ts`, "utf8") };
const appleScript = new k8s.core.v1.ConfigMap(appleName, { metadata: { namespace }, data: appleCode });
const code = { name: "code", configMap: { name: appleScript.metadata.name } };
const codeMount = { name: "code", mountPath: "/code", readOnly: true };
const jwtMount = { name: "jwt", mountPath: "/jwt", readOnly: true };
new k8s.apps.v1.Deployment(appleName, {
  metadata: appleMeta, spec: { replicas: 1, strategy: { type: "Recreate" }, selector: { matchLabels: appleLabels },
    template: { metadata: { labels: appleLabels, annotations: { "native-ci/code": createHash("sha256").update(JSON.stringify(appleCode)).digest("hex") } }, spec: {
      serviceAccountName: appleAccount.metadata.name, automountServiceAccountToken: false, securityContext,
      volumes: [code, artifacts, jwtVolume(appleName)],
      containers: [{ name: "signing", image: ciImage, securityContext: secure, command: ["bun", "/code/apple.ts"],
        ports: [{ containerPort: 8080 }], volumeMounts: [mount, jwtMount, codeMount],
        resources: { requests: { cpu: "25m", memory: "64Mi" }, limits: { memory: "768Mi" } },
        readinessProbe: { httpGet: { path: "/health", port: 8080 } },
        env: Object.entries({ ROLE: appleName, AUTH: backend, BAO: address, FINGERPRINT: fingerprint })
          .map(([name, value]) => ({ name, value })),
      }],
    } },
  },
}, { dependsOn: appleRoles });
const signingParams = ["job", "revision", "platform", "version", "application"].map(name => ({ name, type: "string" }));
const signingEnv = signingParams.map(({ name }) => ({ name: name.toUpperCase(), value: `$(params.${name})` }));
new k8s.apiextensions.CustomResource("apple-sign", {
  apiVersion: "tekton.dev/v1", kind: "Task", metadata: { name: appleName, namespace },
  spec: {
    params: signingParams, results: [{ name: "sha256", type: "string" }], volumes: [artifacts, code],
    steps: [{ name: "sign", image: ciImage, command: ["bun", "/code/apple.ts", "enqueue"],
      env: [...signingEnv, { name: "RESULT", value: "$(results.sha256.path)" }],
      securityContext: { ...secure, runAsUser: 10001, runAsGroup: 10001, runAsNonRoot: true },
      volumeMounts: [mount, codeMount],
    }],
  },
});

const publisher = "beamspeak-publish-v1";
const publisherMeta = { namespace, name: publisher };
const publisherAccount = new k8s.core.v1.ServiceAccount(publisher, {
  metadata: publisherMeta, automountServiceAccountToken: false,
});
const publishRole = access(publisher, publisherAccount.metadata.name, publisher, ["forgejo/release"]);
const publisherImage = config.require("publisherImage");
if (!/^cr\.holdenitdown\.net\/rfhold\/native-ci-publisher@sha256:[0-9a-f]{64}$/.test(publisherImage)) {
  throw Error("Expected a pinned RC publisher");
}
new k8s.apiextensions.CustomResource("native-publish", {
  apiVersion: "tekton.dev/v1", kind: "Task", metadata: publisherMeta,
  spec: {
    params: [...signingParams, { name: "signed", type: "string" }, { name: "mode", type: "string", default: "dry-run" }],
    results: [{ name: "digests", type: "string" }],
    volumes: [artifacts, jwtVolume(publisher), { name: "private", emptyDir: { medium: "Memory", sizeLimit: "1Mi" } }],
    steps: [{ name: "publish", image: publisherImage,
      env: [...signingEnv, ...Object.entries({
        NATIVE_CI_APPS: registrations, SIGNED: "$(params.signed)", MODE: "$(params.mode)", ROLE: publisher, BAO: address, AUTH: backend,
        KEY_PATH: pulumi.interpolate`${kv}/data/ci/forgejo/release`,
      }).map(([name, value]) => ({ name, value }))],
      securityContext: { runAsUser: 10001, runAsGroup: 10001, runAsNonRoot: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
      volumeMounts: [{ ...mount, readOnly: true }, jwtMount, { name: "private", mountPath: "/private" }],
      script: readFileSync(`${__dirname}/publish.sh`, "utf8"),
    }],
  },
}, { dependsOn: publishRole });

const github = "beamspeak-github-v1";
const githubMeta = { namespace, name: github };
const githubAccount = new k8s.core.v1.ServiceAccount(github, {
  metadata: githubMeta, automountServiceAccountToken: false,
});
const githubPath = "beamspeak/github-release";
const githubRole = access(github, githubAccount.metadata.name, github, [githubPath]);
const githubCode = new k8s.core.v1.ConfigMap(github, {
  metadata: { namespace }, data: { "mirror.ts": readFileSync(`${__dirname}/mirror.ts`, "utf8") },
});
const githubParams = ["revision", "tag", "object", "sums"];
new k8s.apiextensions.CustomResource(github, {
  apiVersion: "tekton.dev/v1", kind: "Task", metadata: githubMeta,
  spec: {
    params: githubParams.map(name => ({ name, type: "string" })),
    volumes: [jwtVolume(github), { name: "code", configMap: { name: githubCode.metadata.name } }],
    steps: [{ name: "mirror", image: ciImage, command: ["bun", "/code/mirror.ts"],
      env: [...githubParams.map(name => ({ name: name.toUpperCase(), value: `$(params.${name})` })),
        ...Object.entries({ ROLE: github, BAO: address, AUTH: backend, KEY_PATH: pulumi.interpolate`${kv}/data/ci/${githubPath}` })
          .map(([name, value]) => ({ name, value }))],
      securityContext: { ...secure, runAsUser: 10001, runAsGroup: 10001, runAsNonRoot: true },
      volumeMounts: [jwtMount, codeMount],
    }],
  },
}, { dependsOn: githubRole });

const catalog = "app-catalog";
const catalogMeta = { name: catalog, namespace };
const catalogLabels = { app: catalog };
const catalogFiles = ["ingest.ts", "store.ts", "types.ts", "serve.ts", "obtainium.ts", "page.ts"];
const catalogCode = new k8s.core.v1.ConfigMap(catalog, {
  metadata: { namespace },
  data: { ...registrationFiles, ...Object.fromEntries(catalogFiles.map(file => [file, readFileSync(`${__dirname}/catalog/${file}`, "utf8")])) },
  binaryData: Object.fromEntries(registry.map(({ id }) => [`${id}.png`, icon(id).toString("base64")])),
});
const catalogClaim = new k8s.core.v1.PersistentVolumeClaim(catalog, {
  metadata: catalogMeta, spec: {
    storageClassName: "shared-fs", accessModes: ["ReadWriteMany"], resources: { requests: { storage: "10Gi" } },
  },
}, { protect: true });
const catalogVolumes = [
  { name: "catalog", persistentVolumeClaim: { claimName: catalogClaim.metadata.name } },
  { name: "code", configMap: { name: catalogCode.metadata.name, items: [
    ...Object.keys(registrationFiles).map(key => ({ key, path: key })),
    ...catalogFiles.map(key => ({ key, path: `catalog/${key}` })),
    ...registry.map(({ id }) => ({ key: `${id}.png`, path: `catalog/${id}.png` })),
  ] } },
];
const catalogMount = { name: "catalog", mountPath: "/catalog" };
new k8s.apps.v1.Deployment(catalog, {
  metadata: { ...catalogMeta, labels: catalogLabels }, spec: { replicas: 1, selector: { matchLabels: catalogLabels },
    template: { metadata: { labels: catalogLabels, annotations: {
      "native-ci/code": pulumi.all([catalogCode.data, catalogCode.binaryData]).apply(files => createHash("sha256").update(JSON.stringify(files)).digest("hex")),
    } }, spec: {
      automountServiceAccountToken: false, securityContext, volumes: catalogVolumes,
      containers: [{ name: "web", image: ciImage, command: ["bun", "/code/catalog/serve.ts"], securityContext: secure,
        volumeMounts: [codeMount, { ...catalogMount, readOnly: true }], ports: [{ containerPort: 8080 }],
        readinessProbe: { httpGet: { path: "/health", port: 8080 } },
        resources: { requests: { cpu: "10m", memory: "32Mi" }, limits: { memory: "192Mi" } },
      }],
    } },
  },
});
const catalogService = new k8s.core.v1.Service(catalog, {
  metadata: catalogMeta, spec: { selector: catalogLabels, ports: [{ port: 8080 }] },
});
new k8s.apiextensions.CustomResource(catalog, {
  apiVersion: "gateway.networking.k8s.io/v1", kind: "HTTPRoute", metadata: catalogMeta,
  spec: { parentRefs: [{ namespace: "ingress", name: "default-gateway", sectionName: "https-0", port: 443 }],
    hostnames: ["install.holdenitdown.net"], rules: [{
      matches: [{ path: { type: "PathPrefix", value: "/" } }], timeouts: { request: "900s" },
      backendRefs: [{ name: catalogService.metadata.name, port: 8080 }],
    }] },
});
new k8s.apiextensions.CustomResource("catalog-ingest", {
  apiVersion: "tekton.dev/v1", kind: "Task", metadata: { namespace, name: "catalog-ingest" },
  spec: {
    params: [...signingParams, { name: "signed", type: "string" }], volumes: [...catalogVolumes, artifacts],
    steps: [{ name: "ingest", image: ciImage, command: ["bun", "/code/catalog/ingest.ts"],
      env: [...signingEnv, { name: "SIGNED", value: "$(params.signed)" }],
      securityContext: { ...secure, runAsUser: 10001, runAsGroup: 10001, runAsNonRoot: true },
      volumeMounts: [codeMount, catalogMount, { ...mount, readOnly: true }],
    }],
  },
});
