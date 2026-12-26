import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";
import { HELM_CHARTS } from "../helm-charts";

export interface RookCephArgs {
  version?: pulumi.Input<string>;
  csiDriversVersion?: string;
  csiPluginTag?: string;
  clusterName?: pulumi.Input<string>;
  namespace: pulumi.Input<string>;
  enableCsiDriver?: pulumi.Input<boolean>;
  enableMonitoring?: pulumi.Input<boolean>;
  logLevel?: pulumi.Input<string>;
  obcAllowedAdditionalConfigFields?: pulumi.Input<string>;
  csiPluginTolerations?: pulumi.Input<any[]>;
  csiProvisionerTolerations?: pulumi.Input<any[]>;
}

export class RookCeph extends pulumi.ComponentResource {
  public readonly chart: k8s.helm.v4.Chart;
  public readonly drivers?: k8s.helm.v4.Chart;

  constructor(name: string, args: RookCephArgs, opts?: pulumi.ComponentResourceOptions) {
    super("homelab:components:RookCeph", name, args, opts);

    const chartConfig = HELM_CHARTS.ROOK_CEPH;

    this.chart = new k8s.helm.v4.Chart(
      `${name}-chart`,
      {
        chart: chartConfig.chart,
        version: args.version ?? chartConfig.version,
        namespace: args.namespace,
        repositoryOpts: {
          repo: chartConfig.repository,
        },
        values: {
          csi: args.csiDriversVersion ? {
            installCsiOperator: true,
            cephcsi: args.csiPluginTag
              ? { repository: "quay.io/cephcsi/cephcsi", tag: args.csiPluginTag }
              : undefined,
          } : {
            disableCsiDriver: pulumi.output(args.enableCsiDriver ?? true).apply(enabled => !enabled),
            pluginTolerations: args.csiPluginTolerations,
            provisionerTolerations: args.csiProvisionerTolerations,
          },
          monitoring: {
            enabled: true,
          },
          logLevel: args.logLevel ?? "INFO",
          obcAllowAdditionalConfigFields: args.obcAllowedAdditionalConfigFields,
        },
      },
      { parent: this }
    );

    if (args.csiDriversVersion) {
      const drivers = HELM_CHARTS.CEPH_CSI_DRIVERS;
      const pluginSettings = {
        clusterName: args.clusterName,
        imageSet: { name: "rook-csi-operator-image-set-configmap" },
        nodePlugin: {
          priorityClassName: "system-node-critical",
          tolerations: args.csiPluginTolerations,
        },
        controllerPlugin: {
          priorityClassName: "system-cluster-critical",
          replicas: 2,
          hostNetwork: false,
          deploymentStrategy: { type: "Recreate" },
          tolerations: args.csiProvisionerTolerations,
        },
      };
      this.drivers = new k8s.helm.v4.Chart(`${name}-drivers`, {
        chart: drivers.chart,
        repositoryOpts: { repo: drivers.repository },
        version: args.csiDriversVersion,
        namespace: args.namespace,
        values: {
          operatorConfig: {
            namespace: args.namespace,
            driverSpecDefaults: pluginSettings,
          },
          drivers: {
            rbd: {
              ...pluginSettings,
              name: pulumi.interpolate`${args.namespace}.rbd.csi.ceph.com`,
              enabled: args.enableCsiDriver ?? true,
              snapshotPolicy: "volumeSnapshot",
            },
            cephfs: {
              ...pluginSettings,
              name: pulumi.interpolate`${args.namespace}.cephfs.csi.ceph.com`,
              enabled: args.enableCsiDriver ?? true,
              snapshotPolicy: "volumeGroupSnapshot",
            },
            nfs: { enabled: false },
            nvmeof: { enabled: false },
          },
        },
      }, { parent: this, dependsOn: [this.chart] });
    }

    this.registerOutputs({
      chart: this.chart,
      drivers: this.drivers,
    });
  }
}
