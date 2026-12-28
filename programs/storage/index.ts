import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";
import { BlockStorageClassConfig, StorageModule, StorageImplementation, StorageClassConfig, IngressConfig } from "../../src/modules/storage";
import { StorageConfig } from "../../src/components/rook-ceph-cluster";

// Get configuration
const config = new pulumi.Config();

interface CephClusterConfig {
  clusterName: string;
  cephImage?: string;
  rookMgrEnabled?: boolean;
  cephxKeyGeneration?: number;
  mutedHealthWarnings?: string[];
  monitorCount: number;
  mgrCount?: number;
  allowMultipleMonPerNode?: boolean;
  monFailureDomainLabel?: string;
  monNodeAffinity?: k8s.types.input.core.v1.NodeAffinity;
  allowMultipleMgrPerNode?: boolean;
  obcAllowedAdditionalConfigFields?: string;
  storage: StorageConfig;
  resources?: Record<string, k8s.types.input.core.v1.ResourceRequirements>;
  cephConfig?: Record<string, Record<string, string>>;
  prometheusEndpoint?: string;
  osdTolerations?: k8s.types.input.core.v1.Toleration[];
}

interface ToolboxConfig {
  enabled: boolean;
}

// Parse cluster-specific configuration from stack config
// This configuration is environment-specific and defined in Pulumi.<stack>.yaml files
const cephClusterConfig = config.requireObject<CephClusterConfig>("ceph-cluster");
const storageClassConfigs = config.requireObject<StorageClassConfig[]>("storage-classes");
const blockStorageClassConfigs = config.getObject<BlockStorageClassConfig[]>("block-storage-classes") ?? [];
const ingressConfig = config.requireObject<IngressConfig>("ingress");
const toolboxConfig = config.requireObject<ToolboxConfig>("toolbox");
const csiPluginTolerations = config.getObject<any[]>("csi-plugin-tolerations");
const csiProvisionerTolerations = config.getObject<any[]>("csi-provisioner-tolerations");
const workloadLabels = config.getObject<Record<string, Record<string, string>>>("workloadLabels") ?? {};

const namespace = new k8s.core.v1.Namespace("storage", {
  metadata: {
    name: "storage",
  },
});

// Create the storage module
const storage = new StorageModule("storage", {
  namespace: namespace.metadata.name,
  workloadLabels: workloadLabels["storage"],
  storageImplementation: StorageImplementation.ROOK_CEPH,
  rookVersion: config.get("rook-version"),
  csiDriversVersion: config.get("csi-drivers-version"),

  // Ceph cluster configuration from stack config
  cephCluster: {
    clusterName: cephClusterConfig.clusterName,
    cephImage: cephClusterConfig.cephImage,
    rookMgrEnabled: cephClusterConfig.rookMgrEnabled,
    cephxKeyGeneration: cephClusterConfig.cephxKeyGeneration,
    mutedHealthWarnings: cephClusterConfig.mutedHealthWarnings,
    storage: cephClusterConfig.storage,
    resources: cephClusterConfig.resources,
    cephConfig: cephClusterConfig.cephConfig,
    prometheusEndpoint: cephClusterConfig.prometheusEndpoint,
    osdTolerations: cephClusterConfig.osdTolerations,
    monitorCount: cephClusterConfig.monitorCount,
    mgrCount: cephClusterConfig.mgrCount,
    allowMultipleMonPerNode: cephClusterConfig.allowMultipleMonPerNode,
    monFailureDomainLabel: cephClusterConfig.monFailureDomainLabel,
    monNodeAffinity: cephClusterConfig.monNodeAffinity,
    allowMultipleMgrPerNode: cephClusterConfig.allowMultipleMgrPerNode,
    obcAllowedAdditionalConfigFields: cephClusterConfig.obcAllowedAdditionalConfigFields,
  },

  // Storage class configurations from stack config
  storageClasses: storageClassConfigs,
  blockStorageClasses: blockStorageClassConfigs,

  // Ingress configuration from stack config
  ingress: ingressConfig,

  // Toolbox configuration from stack config
  toolbox: { image: cephClusterConfig.cephImage, ...toolboxConfig },

  // CSI plugin tolerations from stack config
  csiPluginTolerations: csiPluginTolerations,

  // CSI provisioner tolerations from stack config
  csiProvisionerTolerations: csiProvisionerTolerations,

}, {
  dependsOn: [namespace],
});

// Export key information
export const storageNamespace = namespace.metadata.name;
export const filesystemNames = storage.getFilesystemNames();
export const blockPoolNames = storage.getBlockPoolNames();
export const storageClassNames = storage.getStorageClassNames();
export const clusterResource = storage.getClusterResource().metadata.name;
export const dashboardUrl = storage.getDashboardUrl(); 
