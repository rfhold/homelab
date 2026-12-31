import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";
import * as vault from "@pulumi/vault";
import * as grafana from "@pulumiverse/grafana";
import * as fs from "fs";
import * as path from "path";
import * as yaml from "yaml";
import { Tekton, ClusterProviderConfig } from "../../src/components/tekton";
import { KvmDevicePlugin } from "../../src/components/kvm-device-plugin";
import { getStackOutput } from "../../src/adapters/stack-reference";
import { TektonNatsCredentials } from "../../src/components/tekton-nats-credentials";
import { installDelivery, requireIsolation, transitRole, type Profile } from './delivery';
import { natsAccountId } from '../../src/nats-accounts';
import type { NatsPipelineBinding, NatsPipelineCredential } from "../../src/nats-accounts";

const config = new pulumi.Config("tekton");
const profiles = config.getObject<Profile[]>('deliveryProfiles') ?? [];
const disableLegacyDeployer = config.getBoolean('disableLegacyDeployer') ?? false;
requireIsolation(profiles, disableLegacyDeployer);
if (config.getBoolean('manageDotScheduler')) {
  new k8s.yaml.ConfigFile('dot-plugin-scheduler', {
    file: path.join(__dirname, 'dot-plugin-scheduler.yaml'),
  });
}

interface IngressConfig {
  enabled: boolean;
  className: string;
  host: string;
  annotations?: { [key: string]: string };
  tls?: {
    enabled: boolean;
    secretName: string;
  };
}

interface GitConfig {
  host: string;
  repositories?: string[];
  retiredRepositories?: string[];
}

interface GlobalParamsConfig {
  buildkitAmd64Addr: string;
  buildkitArm64Addr: string;
  containerRegistry: string;
  gitUrl: string;
}

interface AndroidKeystoreConfig {
  jks: string;
  password: string;
  alias: string;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const dashboardIngress = config.requireObject<IngressConfig>("dashboardIngress");
const pacIngress = config.requireObject<IngressConfig>("pacIngress");
const gitConfig = config.requireObject<GitConfig>("git");
const gitToken = config.requireSecret("gitToken");
const globalParams = config.getObject<GlobalParamsConfig>("globalParams");
const natsAccountsEnabled = config.getBoolean("nats-credentials-enabled") ?? false;
const natsRepositories = natsAccountsEnabled ? config.requireObject<NatsPipelineBinding[]>("natsRepositories") : [];
for (const repository of natsRepositories) {
  if (!gitConfig.repositories?.includes(repository.repository)) throw new Error("NATS accounts require an enrolled Tekton repository");
}
const kuriAndroidSigningCertSha256 = config.get("kuri-android-signing-cert-sha256");
const androidSigningCertSha256ByRepository = config.getObject<Record<string, string>>("android-signing-cert-sha256-by-repository");
const releaseTrustedSigners = config.get("release-trusted-signers");
const androidKeystoreJks = config.getSecret("androidKeystore.jks");
const androidKeystorePassword = config.getSecret("androidKeystore.password");
const androidKeystoreAlias = config.get("androidKeystore.alias");
const openbaoAdministrationAttachmentEnabled = config.getBoolean("openbao-administration-attachment-enabled") ?? false;
if (openbaoAdministrationAttachmentEnabled && !process.env.VAULT_TOKEN?.trim()) {
  throw new Error("Tekton OpenBao administration attachment requires a non-empty VAULT_TOKEN environment variable");
}
if (natsAccountsEnabled && !openbaoAdministrationAttachmentEnabled) {
  throw new Error("NATS credential exposure requires the Tekton OpenBao administration attachment");
}

const clusterNames = config.getObject<string[]>("clusters") ?? [];
const workloadLabels = config.getObject<Record<string, Record<string, string>>>("workloadLabels") ?? {};

const organization = pulumi.getOrganization();
const grafanaStack = {
  organization,
  project: "grafana",
  stack: config.require("grafanaStack"),
};
const openbaoStack = openbaoAdministrationAttachmentEnabled ? {
  organization,
  project: "openbao",
  stack: config.require("openbaoStack"),
} : undefined;
const openbaoAdministration = openbaoStack ? pulumi.all([
  getStackOutput<string>(openbaoStack, "openbaoUrl"),
  getStackOutput<boolean>(openbaoStack, "openbaoKubernetesApiManagementEnabled"),
  getStackOutput<string>(openbaoStack, "openbaoKubernetesAuthMountPath"),
  getStackOutput<string>(openbaoStack, "openbaoKubernetesAdminPolicyName"),
  getStackOutput<boolean>(openbaoStack, "openbaoKvApiManagementEnabled"),
  getStackOutput<string>(openbaoStack, "openbaoKvMountPath"),
]).apply(([address, authEnabled, authMountPath, policyName, kvEnabled, kvMountPath]) => {
  if (authEnabled !== true) {
    throw new Error("The referenced OpenBao stack must enable Kubernetes API management");
  }
  if (kvEnabled !== true) {
    throw new Error("The referenced OpenBao stack must enable KV API management");
  }
  if ([address, authMountPath, policyName, kvMountPath].some((value) => typeof value !== "string" || !value.trim())) {
    throw new Error("The referenced OpenBao stack returned an incomplete administration contract");
  }
  return {
    address: address as string,
    authMountPath: authMountPath as string,
    policyName: policyName as string,
    kvMountPath: kvMountPath as string,
  };
}) : undefined;
const openbaoProvider = openbaoAdministration ? new vault.Provider("tekton-openbao", {
  address: openbaoAdministration.address,
  skipChildToken: true,
}) : undefined;
const grafanaApiUrl = getStackOutput<string>(grafanaStack, "grafanaApiUrl");
const grafanaProvider = new grafana.Provider("tekton-grafana", {
  url: grafanaApiUrl,
  auth: pulumi.interpolate`${getStackOutput<string>(grafanaStack, "grafanaAdminUser")}:${getStackOutput<string>(grafanaStack, "grafanaAdminPassword")}`,
});
const grafanaServiceAccount = new grafana.oss.ServiceAccount("tekton-pipelines-service-account", {
  name: "tekton-pipelines",
  role: "Admin",
}, { provider: grafanaProvider });
const grafanaServiceAccountToken = new grafana.oss.ServiceAccountToken("tekton-pipelines-token", {
  name: "tekton-pipelines",
  serviceAccountId: grafanaServiceAccount.id,
}, { provider: grafanaProvider });
const objectStores = getStackOutput(
  { organization, project: "object-storage", stack: "romulus" },
  "objectStores"
);
const pulumiS3Creds = objectStores.apply((stores: any) => ({
  accessKeyId: stores["default"].users["tekton-ci"].accessKey as string,
  secretAccessKey: stores["default"].users["tekton-ci"].secretKey as string,
}));

interface KubeconfigCluster {
  name: string;
  cluster: { server: string; "certificate-authority-data"?: string };
}

interface KubeconfigContext {
  name: string;
  context: { cluster: string; user: string };
}

interface KubeconfigFile {
  clusters: KubeconfigCluster[];
  contexts: KubeconfigContext[];
}

function loadClusterMetadata(contextName: string): { server: string; caData: string } {
  const kubeconfigPath = process.env.KUBECONFIG || path.join(process.env.HOME!, ".kube", "config");
  const kubeconfigContent = fs.readFileSync(kubeconfigPath, "utf-8");
  const kubeconfig: KubeconfigFile = yaml.parse(kubeconfigContent);

  const ctx = kubeconfig.contexts.find(c => c.name === contextName);
  if (!ctx) throw new Error(`Context '${contextName}' not found in kubeconfig`);

  const cluster = kubeconfig.clusters.find(c => c.name === ctx.context.cluster);
  if (!cluster) throw new Error(`Cluster '${ctx.context.cluster}' not found in kubeconfig`);

  return {
    server: cluster.cluster.server,
    caData: cluster.cluster["certificate-authority-data"] ?? "",
  };
}

const clusterProviders: ClusterProviderConfig[] = clusterNames.map(name => {
  const metadata = loadClusterMetadata(name);
  return {
    name,
    disableLegacyDeployer,
    provider: new k8s.Provider(`tekton-cluster-${name}`, {
      context: name,
    }),
    server: metadata.server,
    caData: metadata.caData,
  };
});

const tekton = new Tekton("tekton", {
  workloadLabels: workloadLabels["tekton"],
  dashboard: {
    ingress: dashboardIngress,
  },
  pac: {
    ingress: pacIngress,
    git: {
      host: gitConfig.host,
      token: gitToken,
      repositories: gitConfig.repositories,
      retiredRepositories: gitConfig.retiredRepositories,
    },
    globalParams: globalParams,
    kuriAndroidSigningCertSha256,
    androidSigningCertSha256ByRepository,
    androidKeystore: androidKeystoreJks && androidKeystorePassword && androidKeystoreAlias ? {
      jks: androidKeystoreJks,
      password: androidKeystorePassword,
      alias: androidKeystoreAlias,
    } : undefined,
    pulumiCredentials: {
      passphrase: pulumi.secret(requireEnv("PULUMI_CONFIG_PASSPHRASE")),
      backendUrl: requireEnv("PULUMI_BACKEND_URL"),
      accessKeyId: pulumiS3Creds.accessKeyId,
      secretAccessKey: pulumiS3Creds.secretAccessKey,
    },
    authentikCredentials: {
      url: requireEnv("AUTHENTIK_URL"),
      token: pulumi.secret(requireEnv("AUTHENTIK_TOKEN")),
    },
    grafanaCredentials: {
      url: grafanaApiUrl,
      token: pulumi.secret(grafanaServiceAccountToken.key),
    },
  },
  clusters: clusterProviders,
});

for (const profile of profiles) {
  if (profile.secretsProvider && profile.target === 'homelab-mcp/preview' && !openbaoAdministrationAttachmentEnabled) {
    throw Error('Missing Homelab MCP preview administrator attachment');
  }
  const group = installDelivery(profile);
  const transit = transitRole(profile);
  if (transit) {
    if (!openbaoAdministration || !openbaoProvider) throw Error('Missing delivery OpenBao attachment');
    new vault.kubernetes.AuthBackendRole(transit.roleName, {
      backend: openbaoAdministration.authMountPath, roleName: transit.roleName,
      audience: transit.roleName, boundServiceAccountNames: [transit.runner],
      boundServiceAccountNamespaces: ['pipelines-as-code'],
      tokenPolicies: ['pulumi-transit'], tokenNoDefaultPolicy: true,
      tokenTtl: 2700, tokenMaxTtl: 2700, tokenType: 'batch',
    }, { provider: openbaoProvider, dependsOn: [group] });
  }
  if (profile.shared) continue;
  const { target } = profile;
  const [project, stack] = target.split('/');
  const admin = target === 'homelab-mcp/preview';
  if (!admin && !['artifacts', 're-search'].includes(project)) continue;
  if (!openbaoAdministration || !openbaoProvider) throw Error('Missing delivery OpenBao attachment');
  const repository = `rfhold/${project}`;
  const namespace = `delivery-${project}-${stack}`;
  const policy = `nats-${natsAccountId(repository, stack).slice(0, 40)}`;
  if (!admin) {
    if (!natsRepositories.some(r => r.repository === repository && r.environments.includes(stack))) throw Error('Missing NATS exposure');
    new k8s.core.v1.ConfigMap(`${namespace}-nats`, {
      metadata: { namespace, name: 'nats-pipeline' },
      data: { 'nats.json': openbaoAdministration.apply(bao => JSON.stringify({
        address: bao.address, authMount: bao.authMountPath, mount: bao.kvMountPath,
        role: namespace, policy, path: `ci/nats/${repository}/${stack}`,
      })) },
    }, { dependsOn: [group] });
  }
  const ttl = admin ? 1800 : 600;
  new vault.kubernetes.AuthBackendRole(`${namespace}-login`, {
    backend: openbaoAdministration.authMountPath, roleName: namespace,
    boundServiceAccountNames: [admin ? 'openbao-pulumi-admin-v1' : 'runner'],
    boundServiceAccountNamespaces: [namespace], audience: namespace,
    tokenPolicies: [admin ? openbaoAdministration.policyName : policy],
    tokenNoDefaultPolicy: true, tokenTtl: ttl, tokenMaxTtl: ttl, tokenType: 'batch',
  }, { provider: openbaoProvider, dependsOn: [group] });
}

if (natsAccountsEnabled && openbaoAdministration && openbaoProvider) {
  new TektonNatsCredentials("tekton-nats", {
    namespace: tekton.pacNamespace,
    serviceAccount: "default",
    repositories: natsRepositories,
    credentials: getStackOutput<NatsPipelineCredential[]>({
      organization, project: "nats", stack: config.require("natsStack"),
    }, "natsPipelineCredentials"),
    openbao: {
      address: openbaoAdministration.address, mount: openbaoAdministration.kvMountPath,
      authMount: openbaoAdministration.authMountPath, provider: openbaoProvider,
    },
  });
}

const openbaoAdministrationServiceAccountName = "openbao-pulumi-admin-v1";
const openbaoAdministrationTokenAudience = "openbao-pulumi-admin-v1";
const openbaoAdministrationRoleName = "openbao-pulumi-admin-v1";
const kuriTauriBuildServiceAccountName = "kuri-tauri-build-v1";
const kuriTauriBuildRoleName = "kuri-tauri-build-v1";
const kuriTauriBuildTokenAudience = kuriTauriBuildRoleName;
const kuriTauriBuildPolicyName = "kuri-tauri-build-v1";
const kuriAndroidSigningSecretPath = "ci/kuri/android-signing";
const kuriForgejoReleaseServiceAccountName = "kuri-forgejo-release-v1";
const kuriForgejoReleaseRoleName = "kuri-forgejo-release-v1";
const kuriForgejoReleaseTokenAudience = kuriForgejoReleaseRoleName;
const kuriForgejoReleasePolicyName = "kuri-forgejo-release-v1";
const kuriForgejoReleaseSecretPath = "ci/kuri/forgejo-release";
const espWifiCamFirmwareSigningSecretPath = "ci/esp-wifi-cam/firmware-signing";
const kuriOpenBaoTokenTtlSeconds = 900;
const kuriAndroidSigningSecretApiPath = openbaoAdministration
  ? pulumi.interpolate`${openbaoAdministration.kvMountPath}/data/${kuriAndroidSigningSecretPath}`
  : pulumi.output("");
const kuriForgejoReleaseSecretApiPath = openbaoAdministration
  ? pulumi.interpolate`${openbaoAdministration.kvMountPath}/data/${kuriForgejoReleaseSecretPath}`
  : pulumi.output("");
const espWifiCamFirmwareSigningSecretApiPath = openbaoAdministration
  ? pulumi.interpolate`${openbaoAdministration.kvMountPath}/data/${espWifiCamFirmwareSigningSecretPath}`
  : pulumi.output("");
const openbaoAdministrationServiceAccountResource = openbaoAdministration ? new k8s.core.v1.ServiceAccount(
  "openbao-pulumi-admin",
  {
    metadata: {
      name: openbaoAdministrationServiceAccountName,
      namespace: tekton.pacNamespace,
    },
    automountServiceAccountToken: false,
  },
  {
    parent: tekton,
  }
) : undefined;
const kuriTauriBuildServiceAccountResource = openbaoAdministration ? new k8s.core.v1.ServiceAccount(
  "kuri-tauri-build",
  {
    metadata: {
      name: kuriTauriBuildServiceAccountName,
      namespace: tekton.pacNamespace,
    },
    automountServiceAccountToken: false,
  },
  {
    parent: tekton,
  }
) : undefined;
const kuriForgejoReleaseServiceAccountResource = openbaoAdministration ? new k8s.core.v1.ServiceAccount(
  "kuri-forgejo-release",
  {
    metadata: {
      name: kuriForgejoReleaseServiceAccountName,
      namespace: tekton.pacNamespace,
    },
    automountServiceAccountToken: false,
  },
  {
    parent: tekton,
  }
) : undefined;

if (openbaoAdministration && openbaoProvider && openbaoAdministrationServiceAccountResource) {
  new vault.kubernetes.AuthBackendRole("openbao-pulumi-admin", {
    backend: openbaoAdministration.authMountPath,
    roleName: openbaoAdministrationRoleName,
    boundServiceAccountNames: [openbaoAdministrationServiceAccountResource.metadata.name],
    boundServiceAccountNamespaces: [tekton.pacNamespace],
    audience: openbaoAdministrationTokenAudience,
    tokenNoDefaultPolicy: true,
    tokenPolicies: [openbaoAdministration.policyName],
    tokenTtl: 1800,
    tokenMaxTtl: 1800,
    tokenType: "batch",
  }, {
    provider: openbaoProvider,
    dependsOn: [openbaoAdministrationServiceAccountResource],
  });
}

if (openbaoAdministration && openbaoProvider
  && kuriTauriBuildServiceAccountResource && kuriForgejoReleaseServiceAccountResource) {
  const kuriTauriBuildPolicy = new vault.Policy("kuri-tauri-build", {
    name: kuriTauriBuildPolicyName,
    allowOverwrite: false,
    policy: pulumi.interpolate`path "${kuriAndroidSigningSecretApiPath}" {
  capabilities = ["read"]
}

path "auth/token/lookup-self" {
  capabilities = ["read"]
}
`,
  }, {
    provider: openbaoProvider,
  });

  const kuriForgejoReleasePolicy = new vault.Policy("kuri-forgejo-release", {
    name: kuriForgejoReleasePolicyName,
    allowOverwrite: false,
    policy: pulumi.interpolate`path "${kuriForgejoReleaseSecretApiPath}" {
  capabilities = ["read"]
}

path "${espWifiCamFirmwareSigningSecretApiPath}" {
  capabilities = ["read"]
}

path "auth/token/lookup-self" {
  capabilities = ["read"]
}
`,
  }, {
    provider: openbaoProvider,
  });

  new vault.kubernetes.AuthBackendRole("kuri-tauri-build", {
    backend: openbaoAdministration.authMountPath,
    roleName: kuriTauriBuildRoleName,
    boundServiceAccountNames: [kuriTauriBuildServiceAccountResource.metadata.name],
    boundServiceAccountNamespaces: [tekton.pacNamespace],
    audience: kuriTauriBuildTokenAudience,
    tokenNoDefaultPolicy: true,
    tokenPolicies: [kuriTauriBuildPolicy.name],
    tokenTtl: kuriOpenBaoTokenTtlSeconds,
    tokenMaxTtl: kuriOpenBaoTokenTtlSeconds,
    tokenType: "batch",
  }, {
    provider: openbaoProvider,
    dependsOn: [kuriTauriBuildServiceAccountResource, kuriTauriBuildPolicy],
  });

  new vault.kubernetes.AuthBackendRole("kuri-forgejo-release", {
    backend: openbaoAdministration.authMountPath,
    roleName: kuriForgejoReleaseRoleName,
    boundServiceAccountNames: [kuriForgejoReleaseServiceAccountResource.metadata.name],
    boundServiceAccountNamespaces: [tekton.pacNamespace],
    audience: kuriForgejoReleaseTokenAudience,
    tokenNoDefaultPolicy: true,
    tokenPolicies: [kuriForgejoReleasePolicy.name],
    tokenTtl: kuriOpenBaoTokenTtlSeconds,
    tokenMaxTtl: kuriOpenBaoTokenTtlSeconds,
    tokenType: "batch",
  }, {
    provider: openbaoProvider,
    dependsOn: [kuriForgejoReleaseServiceAccountResource, kuriForgejoReleasePolicy],
  });
}

const tauriReleaseBuildIdentity = "tauri-release-build-v1";
const forgejoReleaseIdentity = "forgejo-release-v1";
const firefoxReleaseSignIdentity = "firefox-release-sign-v1";
const androidReleaseSigningSecretPath = "ci/signing/android/release";
const forgejoReleaseSecretPath = "ci/forgejo/release";
const firefoxReleaseSigningSecretPath = "ci/signing/firefox/release";
const releaseOpenBaoTokenTtlSeconds = 900;
const androidReleaseSigningSecretApiPath = openbaoAdministration
  ? pulumi.interpolate`${openbaoAdministration.kvMountPath}/data/${androidReleaseSigningSecretPath}`
  : pulumi.output("");
const forgejoReleaseSecretApiPath = openbaoAdministration
  ? pulumi.interpolate`${openbaoAdministration.kvMountPath}/data/${forgejoReleaseSecretPath}`
  : pulumi.output("");
const firefoxReleaseSigningSecretApiPath = openbaoAdministration
  ? pulumi.interpolate`${openbaoAdministration.kvMountPath}/data/${firefoxReleaseSigningSecretPath}`
  : pulumi.output("");

if (openbaoAdministration && openbaoProvider) {
  for (const { identity, secretApiPath } of [
    { identity: tauriReleaseBuildIdentity, secretApiPath: androidReleaseSigningSecretApiPath },
    { identity: forgejoReleaseIdentity, secretApiPath: forgejoReleaseSecretApiPath },
    { identity: firefoxReleaseSignIdentity, secretApiPath: firefoxReleaseSigningSecretApiPath },
  ]) {
    const serviceAccount = new k8s.core.v1.ServiceAccount(identity, {
      metadata: {
        name: identity,
        namespace: tekton.pacNamespace,
      },
      automountServiceAccountToken: false,
    }, { parent: tekton });
    const policy = new vault.Policy(identity, {
      name: identity,
      allowOverwrite: false,
      policy: pulumi.interpolate`path "${secretApiPath}" {
  capabilities = ["read"]
}

path "auth/token/lookup-self" {
  capabilities = ["read"]
}
`,
    }, { provider: openbaoProvider });
    new vault.kubernetes.AuthBackendRole(identity, {
      backend: openbaoAdministration.authMountPath,
      roleName: identity,
      boundServiceAccountNames: [serviceAccount.metadata.name],
      boundServiceAccountNamespaces: [tekton.pacNamespace],
      audience: identity,
      tokenNoDefaultPolicy: true,
      tokenPolicies: [policy.name],
      tokenTtl: releaseOpenBaoTokenTtlSeconds,
      tokenMaxTtl: releaseOpenBaoTokenTtlSeconds,
      tokenType: "batch",
    }, {
      provider: openbaoProvider,
      dependsOn: [serviceAccount, policy],
    });
  }
}

if (releaseTrustedSigners) {
  new k8s.core.v1.Secret("release-trusted-signers", {
    metadata: {
      name: "release-trusted-signers",
      namespace: tekton.pacNamespace,
    },
    stringData: {
      "signing-key.asc": releaseTrustedSigners,
    },
  }, { parent: tekton });
}

new KvmDevicePlugin("kvm-device-plugin", {
  namespace: "kube-system",
  workloadLabels: workloadLabels["kvm-device-plugin"],
  nodeSelector: { "kvm.node.kubernetes.io/enabled": "true" },
  tolerations: [
    {
      key: "workload-type",
      operator: "Equal",
      value: "gpu-inference",
      effect: "NoSchedule",
    },
  ],
});

export const dashboardUrl = tekton.dashboardUrl;
export const pacWebhookUrl = tekton.pacWebhookUrl;
export const pacWebhookSecret = tekton.pacWebhookSecret;
export const pacIncomingSecret = tekton.pacIncomingSecret;
export const clusterKubeconfig = tekton.kubeconfigSecret;
export const openbaoAdministrationEnabled = pulumi.output(openbaoAdministrationAttachmentEnabled);
export const openbaoAdministrationAuthRoleName = pulumi.output(openbaoAdministrationRoleName);
export const openbaoAdministrationAudience = pulumi.output(openbaoAdministrationTokenAudience);
export const openbaoAdministrationServiceAccount = pulumi.output({
  name: openbaoAdministrationServiceAccountName,
  namespace: tekton.pacNamespace,
  automountServiceAccountToken: false,
});
export const tauriReleaseBuildOpenBaoContract = pulumi.output({
  serviceAccount: {
    name: tauriReleaseBuildIdentity,
    namespace: tekton.pacNamespace,
    automountServiceAccountToken: false,
  },
  roleName: tauriReleaseBuildIdentity,
  audience: tauriReleaseBuildIdentity,
  policyName: tauriReleaseBuildIdentity,
  tokenTtlSeconds: releaseOpenBaoTokenTtlSeconds,
  tokenType: "batch",
  secretPath: androidReleaseSigningSecretApiPath,
  logicalSecretPath: androidReleaseSigningSecretPath,
  secretFields: ["keystore-base64", "store-password", "key-alias", "key-password"],
});
export const forgejoReleaseOpenBaoContract = pulumi.output({
  serviceAccount: {
    name: forgejoReleaseIdentity,
    namespace: tekton.pacNamespace,
    automountServiceAccountToken: false,
  },
  roleName: forgejoReleaseIdentity,
  audience: forgejoReleaseIdentity,
  policyName: forgejoReleaseIdentity,
  tokenTtlSeconds: releaseOpenBaoTokenTtlSeconds,
  tokenType: "batch",
  secretPath: forgejoReleaseSecretApiPath,
  logicalSecretPath: forgejoReleaseSecretPath,
  secretFields: ["token"],
});
export const firefoxReleaseSignOpenBaoContract = pulumi.output({
  serviceAccount: {
    name: firefoxReleaseSignIdentity,
    namespace: tekton.pacNamespace,
    automountServiceAccountToken: false,
  },
  roleName: firefoxReleaseSignIdentity,
  audience: firefoxReleaseSignIdentity,
  policyName: firefoxReleaseSignIdentity,
  tokenTtlSeconds: releaseOpenBaoTokenTtlSeconds,
  tokenType: "batch",
  secretPath: firefoxReleaseSigningSecretApiPath,
  logicalSecretPath: firefoxReleaseSigningSecretPath,
  secretFields: ["jwt-issuer", "jwt-secret"],
});
export const releaseTrustedSignersContract = pulumi.output({
  name: "release-trusted-signers",
  namespace: tekton.pacNamespace,
  key: "signing-key.asc",
  configured: !!releaseTrustedSigners,
});
export const kuriTauriBuildOpenBaoContract = pulumi.output({
  serviceAccount: {
    name: kuriTauriBuildServiceAccountName,
    namespace: tekton.pacNamespace,
    automountServiceAccountToken: false,
  },
  roleName: kuriTauriBuildRoleName,
  audience: kuriTauriBuildTokenAudience,
  policyName: kuriTauriBuildPolicyName,
  tokenTtlSeconds: kuriOpenBaoTokenTtlSeconds,
  tokenType: "batch",
  secretPath: kuriAndroidSigningSecretApiPath,
  logicalSecretPath: kuriAndroidSigningSecretPath,
  secretFields: ["keystore-base64", "store-password", "key-alias", "key-password"],
});
export const kuriForgejoReleaseOpenBaoContract = pulumi.output({
  serviceAccount: {
    name: kuriForgejoReleaseServiceAccountName,
    namespace: tekton.pacNamespace,
    automountServiceAccountToken: false,
  },
  roleName: kuriForgejoReleaseRoleName,
  audience: kuriForgejoReleaseTokenAudience,
  policyName: kuriForgejoReleasePolicyName,
  tokenTtlSeconds: kuriOpenBaoTokenTtlSeconds,
  tokenType: "batch",
  secretPath: kuriForgejoReleaseSecretApiPath,
  logicalSecretPath: kuriForgejoReleaseSecretPath,
  secretFields: ["token"],
});
export const espWifiCamFirmwareSigningOpenBaoContract = pulumi.output({
  serviceAccount: {
    name: kuriForgejoReleaseServiceAccountName,
    namespace: tekton.pacNamespace,
    automountServiceAccountToken: false,
  },
  roleName: kuriForgejoReleaseRoleName,
  audience: kuriForgejoReleaseTokenAudience,
  policyName: kuriForgejoReleasePolicyName,
  tokenTtlSeconds: kuriOpenBaoTokenTtlSeconds,
  tokenType: "batch",
  secretPath: espWifiCamFirmwareSigningSecretApiPath,
  logicalSecretPath: espWifiCamFirmwareSigningSecretPath,
  secretFields: ["private-key-base64"],
});
