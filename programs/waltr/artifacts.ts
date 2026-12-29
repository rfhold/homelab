import * as k8s from "@pulumi/kubernetes";
import * as pulumi from "@pulumi/pulumi";

const hostName = "waltr-artifact-host";
const builderName = "waltr-artifact-builder";
export const artifactPort = 14335;
const socketMount = { name: "artifact-builder-socket", mountPath: "/run/waltr-artifact-builder" };
const builderSocket = `${socketMount.mountPath}/builder.sock`;
const signingPath = "/var/run/secrets/waltr/artifact-signing";
const verifyPath = "/var/run/secrets/waltr/artifact-verification";
const dnsLabel = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;

function label(value: string, key: string): string {
  if (!dnsLabel.test(value)) throw new Error(`${key} must be a DNS label`);
  return value;
}

export function artifactConfig(config: pulumi.Config, hostname: string, appsHostname: string) {
  const artifactsHostname = config.require("artifactsHostname");
  if (artifactsHostname.length > 253 || !artifactsHostname.includes(".") ||
      !artifactsHostname.split(".").every((part) => dnsLabel.test(part)) ||
      artifactsHostname === hostname || artifactsHostname === appsHostname) {
    throw new Error("artifactsHostname must be an exact DNS hostname separate from the API and MCP Apps");
  }
  const repository = config.require("artifactBuilderAllowedRepository");
  const url = new URL(repository);
  if (url.protocol !== "https:" || url.href !== repository || url.username ||
      url.password || url.port || url.search || url.hash || repository.length > 512 ||
      url.pathname.length > 241 || !url.pathname.slice(1).split("/").every((part) =>
        /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))) {
    throw new Error("artifactBuilderAllowedRepository must be a canonical HTTPS clone URL");
  }
  const registry = config.require("artifactBuilderNpmRegistry");
  const registryUrl = new URL(registry);
  if (registryUrl.protocol !== "https:" || registryUrl.href !== registry || registryUrl.port ||
      registryUrl.username || registryUrl.password || registryUrl.search || registryUrl.hash ||
      !registry.endsWith("/") || registryUrl.pathname.includes("%")) {
    throw new Error("artifactBuilderNpmRegistry must be a canonical HTTPS registry prefix ending in /");
  }
  const adminActors = config.getObject<string[]>("artifactAdminActors") ?? [];
  if (!Array.isArray(adminActors) || adminActors.some((actor) =>
    typeof actor !== "string" || !/^user-v1-[0-9a-f]{64}$/.test(actor),
  )) {
    throw new Error("artifactAdminActors must be a list of exact Waltr user actor IDs");
  }
  const builderImage = config.require("artifactBuilderImage");
  if (!/^[a-z0-9][a-z0-9./:_-]*@sha256:[0-9a-f]{64}$/.test(builderImage)) {
    throw new Error("artifactBuilderImage must be an immutable image digest reference");
  }
  const gitSecret = config.get("artifactBuilderGitSecretName");
  return {
    artifactsHostname,
    repository,
    registry,
    adminActors,
    builderImage,
    gitSecret: gitSecret === undefined ? undefined : label(gitSecret, "artifactBuilderGitSecretName"),
    gatewaySection: label(config.require("artifactsGatewaySection"), "artifactsGatewaySection"),
  };
}

const fileProjection = (name: string, secretName: string, mountPath: string, files: string[]) => ({
  volume: {
    name,
    secret: {
      secretName,
      defaultMode: 0o440,
      items: files.map((file) => ({ key: file, path: file })),
    },
  },
  mount: { name, mountPath, readOnly: true },
});

const secretEnv = (name: string, secret: string, key: string) => ({
  name,
  valueFrom: { secretKeyRef: { name: secret, key } },
});
const env = (vars: Record<string, string>) =>
  Object.entries(vars).map(([name, value]) => ({ name, value }));

interface ArtifactsArgs {
  config: ReturnType<typeof artifactConfig>;
  namespace: k8s.core.v1.Namespace;
  slug: string;
  labels: Record<string, string>;
  apiPodLabels: Record<string, string>;
  publicUrl: string;
  s3Endpoint: string;
  bucketStorageClass: string;
  protectData: boolean;
}

export function hostedArtifacts(args: ArtifactsArgs) {
  const cfg = args.config;
  const bucketClaimName = "waltr-artifacts-output";
  const signingSecret = "waltr-artifact-grant-signing";
  const verifySecret = "waltr-artifact-grant-verification";
  const reserved = [bucketClaimName, "waltr-sessions", "waltr-data-stores", "waltr-app",
    "waltr-postgres-ca", "waltr-mcp-oauth-wrapping-keys", signingSecret, verifySecret];
  if (cfg.gitSecret !== undefined && reserved.includes(cfg.gitSecret)) {
    throw new Error("artifact builder must use a separate repository-scoped Git Secret");
  }
  const namespace = args.namespace.metadata.name;
  const hostLabels = { ...args.labels, "app.kubernetes.io/component": "artifact-host" };
  // The generated bucket owner is shared by publication and asset delivery.
  const bucket = new k8s.apiextensions.CustomResource("waltr-artifacts-bucket", {
    apiVersion: "objectbucket.io/v1alpha1",
    kind: "ObjectBucketClaim",
    metadata: {
      name: bucketClaimName,
      namespace,
      labels: args.labels,
      annotations: { "pulumi.com/waitFor": "jsonpath={.status.phase}=Bound" },
    },
    spec: {
      storageClassName: args.bucketStorageClass,
      generateBucketName: `${args.slug}-artifacts`,
    },
  }, { dependsOn: [args.namespace], protect: args.protectData });

  const bucketConfig = pulumi.all([namespace, bucket.id]).apply(([resolvedNamespace]) =>
    k8s.core.v1.ConfigMap.get("waltr-artifacts-generated-config", `${resolvedNamespace}/${bucketClaimName}`),
  );
  const host = new k8s.core.v1.Service(hostName, {
    metadata: { name: hostName, namespace, labels: hostLabels },
    spec: {
      type: "ClusterIP",
      selector: args.apiPodLabels,
      ports: [{ name: "artifacts-http", port: artifactPort, targetPort: "artifacts-http", appProtocol: "http" }],
    },
  });
  const route = new k8s.apiextensions.CustomResource("waltr-artifact-host-route", {
    apiVersion: "gateway.networking.k8s.io/v1",
    kind: "HTTPRoute",
    metadata: { name: hostName, namespace, labels: hostLabels },
    spec: {
      parentRefs: [{
        group: "gateway.networking.k8s.io",
        kind: "Gateway",
        name: "default-gateway",
        namespace: "ingress",
        sectionName: cfg.gatewaySection,
        port: 443,
      }],
      hostnames: [cfg.artifactsHostname],
      rules: [{
        matches: [{ path: { type: "PathPrefix", value: "/v1/shells" } }],
        backendRefs: [{ name: host.metadata.name, port: artifactPort }],
      }],
    },
  });

  const signing = fileProjection("artifact-grant-signing", signingSecret, signingPath, ["signing-key"]);
  const verify = fileProjection("artifact-grant-verification", verifySecret, verifyPath, ["verify-key"]);
  const gitPath = "/var/run/secrets/waltr/artifact-git";
  const git = cfg.gitSecret === undefined ? undefined :
    fileProjection("artifact-builder-git", cfg.gitSecret, gitPath, ["auth.json"]);
  const profileRevision = cfg.builderImage.split("@")[1];
  const builder: k8s.types.input.core.v1.Container = {
    name: builderName,
    image: cfg.builderImage,
    imagePullPolicy: "IfNotPresent",
    env: env({
      TMPDIR: "/tmp",
      WALTR_ARTIFACT_BUILDER_SOCKET: builderSocket,
      WALTR_ARTIFACT_BUILDER_ALLOWED_REPOSITORY: cfg.repository,
      WALTR_ARTIFACT_BUILDER_NPM_REGISTRY: cfg.registry,
      WALTR_ARTIFACT_BUILDER_PROFILE_REVISION: profileRevision,
      ...(git === undefined ? {} : {
        WALTR_ARTIFACT_BUILDER_GIT_AUTH_FILE: `${gitPath}/auth.json`,
      }),
    }),
    securityContext: {
      runAsNonRoot: true,
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    },
    resources: {
      requests: { cpu: "250m", memory: "256Mi", "ephemeral-storage": "128Mi" },
      limits: { cpu: "2", memory: "2Gi", "ephemeral-storage": "4Gi" },
    },
    volumeMounts: [socketMount, ...(git ? [git.mount] : []), { name: "artifact-builder-tmp", mountPath: "/tmp" }],
  };
  return {
    controllerEnvs: [
      secretEnv("WALTR_ARTIFACTS_S3_ACCESS_KEY_ID", bucketClaimName, "AWS_ACCESS_KEY_ID"),
      secretEnv("WALTR_ARTIFACTS_S3_SECRET_ACCESS_KEY", bucketClaimName, "AWS_SECRET_ACCESS_KEY"),
    ],
    controllerConfig: {
      WALTR_ARTIFACTS_LISTEN: `0.0.0.0:${artifactPort}`,
      WALTR_ARTIFACTS_PUBLIC_URL: `https://${cfg.artifactsHostname}`,
      WALTR_ARTIFACTS_PARENT_ORIGIN: args.publicUrl,
      WALTR_ARTIFACTS_OBJECT_STORE: "s3",
      WALTR_ARTIFACTS_S3_ENDPOINT: args.s3Endpoint,
      WALTR_ARTIFACTS_S3_REGION: "us-east-1",
      WALTR_ARTIFACTS_S3_BUCKET: bucketConfig.data.apply((values) => values.BUCKET_NAME),
      WALTR_ARTIFACTS_S3_FORCE_PATH_STYLE: "true",
      WALTR_ARTIFACTS_GRANT_SIGNING_KEY_FILE: `${signingPath}/signing-key`,
      WALTR_ARTIFACTS_GRANT_VERIFY_KEY_FILE: `${verifyPath}/verify-key`,
      WALTR_ARTIFACTS_ADMIN_ACTORS: cfg.adminActors.join(","),
      WALTR_ARTIFACT_BUILDER_SOCKET: builderSocket,
      WALTR_ARTIFACT_BUILDER_PROFILE_REVISION: profileRevision,
    },
    controllerMounts: [{ ...socketMount, readOnly: true }, signing.mount, verify.mount],
    volumes: [signing.volume, verify.volume, ...(git ? [git.volume] : []),
      { name: socketMount.name, emptyDir: {} }, { name: "artifact-builder-tmp", emptyDir: { sizeLimit: "4Gi" } }],
    controllerReload: [bucketClaimName, signingSecret, verifySecret, ...(cfg.gitSecret === undefined ? [] : [cfg.gitSecret])],
    builder,
    dependencies: [bucket, route],
  };
}
