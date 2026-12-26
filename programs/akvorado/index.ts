import { createHash } from "node:crypto";
import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";
import * as random from "@pulumi/random";
import { stringify } from "yaml";
import { StrimziKafkaCluster } from "../../src/components/strimzi-kafka-cluster";
import { createHelmChartArgs, HELM_CHARTS } from "../../src/helm-charts";

const config = new pulumi.Config();
const hostname = config.require("hostname");
const node = config.require("node");
const storageClass = config.require("storageClass");
const flowPorts = config.requireObject<number[]>("flowPorts");
const image = config.require("image");
const snmpEnabled = config.getBoolean("snmpEnabled") ?? false;
const snmpExporters = config.getObject<number[]>("snmpExporters") ?? [1, 3, 5, 7];
const snmpAuthPassword = config.requireSecret("snmpAuthPassword");
const snmpPrivacyPassword = config.requireSecret("snmpPrivacyPassword");
const ipinfoToken = config.requireSecret("ipinfoToken");
const maxmindAccountId = config.requireSecret("maxmindAccountId");
const maxmindLicenseKey = config.requireSecret("maxmindLicenseKey");
const namespace = new k8s.core.v1.Namespace("akvorado", {
  metadata: { name: "akvorado" },
});
const ns = namespace.metadata.name;
const nodeSelector = { "kubernetes.io/hostname": node };
const tolerations = [{ key: "workload-type", operator: "Equal", value: "gpu-inference", effect: "NoSchedule" }];
const placement = { nodeSelector, tolerations };

const clickhousePassword = new random.RandomPassword("clickhouse-password", {
  length: 32,
  special: false,
});
const operatorPassword = new random.RandomPassword("clickhouse-operator-password", {
  length: 32,
  special: false,
});
const grafanaPassword = new random.RandomPassword("clickhouse-grafana-password", {
  length: 32,
  special: false,
});
const databaseSecret = new k8s.core.v1.Secret("clickhouse-credentials", {
  metadata: { name: "akvorado-clickhouse", namespace: ns },
  stringData: { password: clickhousePassword.result },
}, { dependsOn: [namespace] });
const operatorSecret = new k8s.core.v1.Secret("clickhouse-operator-credentials", {
  metadata: { name: "akvorado-clickhouse-operator", namespace: ns },
  stringData: {
    username: "clickhouse_operator",
    password: operatorPassword.result,
  },
}, { dependsOn: [namespace] });

const clickhouseOperator = new k8s.helm.v4.Chart("clickhouse-operator", {
  ...createHelmChartArgs(HELM_CHARTS.ALTINITY_CLICKHOUSE_OPERATOR, "akvorado"),
  values: {
    fullnameOverride: "akvorado-clickhouse-operator",
    nodeSelector,
    tolerations,
    crdHook: { nodeSelector, tolerations },
    watchNamespaces: ["akvorado"],
    secret: { create: false },
  },
}, { dependsOn: [namespace, operatorSecret] });

const clickhouse = new k8s.apiextensions.CustomResource("clickhouse", {
  apiVersion: "clickhouse.altinity.com/v1",
  kind: "ClickHouseInstallation",
  metadata: { name: "akvorado", namespace: ns },
  spec: {
    configuration: {
      users: {
        "akvorado/password_sha256_hex": clickhousePassword.result.apply(value => createHash("sha256").update(value).digest("hex")),
        "akvorado/networks/ip": ["0.0.0.0/0", "::/0"],
        "grafana/password_sha256_hex": grafanaPassword.result.apply(value => createHash("sha256").update(value).digest("hex")),
        "grafana/profile": "readonly",
        "grafana/networks/ip": ["10.42.0.0/16"],
      },
      profiles: { readonly: { readonly: 1 } },
      clusters: [{
        name: "flows",
        layout: { shardsCount: 1, replicasCount: 1 },
        templates: { podTemplate: "clickhouse", volumeClaimTemplate: "data" },
      }],
    },
    templates: {
      podTemplates: [{
        name: "clickhouse",
        spec: {
          ...placement,
          containers: [{
            name: "clickhouse",
            image: config.require("clickhouseImage"),
            resources: {
              requests: { cpu: "1", memory: "4Gi" },
              limits: { cpu: "4", memory: "16Gi" },
            },
            volumeMounts: [{ name: "data", mountPath: "/var/lib/clickhouse" }],
          }],
        },
      }],
      volumeClaimTemplates: [{
        name: "data",
        reclaimPolicy: "Retain",
        spec: {
          storageClassName: storageClass,
          accessModes: ["ReadWriteOnce"],
          resources: { requests: { storage: config.require("clickhouseStorage") } },
        },
      }],
    },
  },
}, { dependsOn: [clickhouseOperator, databaseSecret] });

const kafka = new StrimziKafkaCluster("akvorado", {
  namespace: ns,
  clusterName: "akvorado",
  replicas: 1,
  storage: { class: storageClass, size: config.require("kafkaStorage") },
  resources: {
    requests: { cpu: "500m", memory: "2Gi" },
    limits: { cpu: "2", memory: "4Gi" },
  },
  jvmOptions: { xms: "1g", xmx: "1g" },
  nodeSelector,
  tolerations,
  topics: {},
}, { dependsOn: [namespace] });

const geoipStorage = new k8s.core.v1.PersistentVolumeClaim("geoip-storage", {
  metadata: { name: "akvorado-geoip", namespace: ns },
  spec: {
    accessModes: ["ReadWriteOnce"],
    storageClassName: storageClass,
    resources: { requests: { storage: "1Gi" } },
  },
}, { dependsOn: [namespace] });
const geoipToken = new k8s.core.v1.Secret("ipinfo-token", {
  metadata: { name: "akvorado-ipinfo", namespace: ns },
  stringData: { token: ipinfoToken },
}, { dependsOn: [namespace] });
const maxmindCredentials = new k8s.core.v1.Secret("maxmind-credentials", {
  metadata: { name: "akvorado-maxmind", namespace: ns },
  stringData: { accountId: maxmindAccountId, licenseKey: maxmindLicenseKey },
}, { dependsOn: [namespace] });
const geoipUpdatePod: k8s.types.input.core.v1.PodSpec = {
  ...placement,
  restartPolicy: "Never",
  securityContext: { runAsUser: 0 },
  containers: [{
    name: "download",
    image: "docker.io/curlimages/curl:8.17.0",
    command: ["/bin/sh", "-ec"],
    args: [[
      'if [ -z "$IPINFO_TOKEN" ]; then echo "token missing"; exit 1; fi',
      'if [ -z "$MAXMIND_ACCOUNT_ID" ] || [ -z "$MAXMIND_LICENSE_KEY" ]; then echo "MaxMind credentials missing"; exit 1; fi',
      'tmp=$(mktemp /geoip/.ipinfo.XXXXXX)',
      'dir=$(mktemp -d /geoip/.maxmind.XXXXXX)',
      'trap \'rm -f "$tmp"; rm -rf "$dir"\' EXIT',
      'if ! printf \'url = "https://ipinfo.io/data/ipinfo_lite.mmdb?token=%s"\\n\' "$IPINFO_TOKEN" | curl --fail --silent --location --max-time 120 --retry 2 --config - --output "$tmp"; then echo "download failed"; exit 1; fi',
      'if [ "$(wc -c < "$tmp")" -le 1000000 ]; then echo "download too small"; exit 1; fi',
      'chmod 644 "$tmp"',
      'mv -f "$tmp" /geoip/ipinfo_lite.mmdb',
      'if ! printf \'url = "https://download.maxmind.com/geoip/databases/GeoLite2-Country/download?suffix=tar.gz"\\nuser = "%s:%s"\\n\' "$MAXMIND_ACCOUNT_ID" "$MAXMIND_LICENSE_KEY" | curl --fail --silent --location --max-time 120 --retry 2 --config - --output "$dir/country.tar.gz"; then echo "MaxMind download failed"; exit 1; fi',
      'tar -xzf "$dir/country.tar.gz" -C "$dir"',
      'country=$(find "$dir" -type f -name GeoLite2-Country.mmdb -print -quit)',
      'if [ -z "$country" ] || [ "$(wc -c < "$country")" -le 1000000 ]; then echo "country database invalid"; exit 1; fi',
      'chmod 644 "$country"',
      'mv -f "$country" /geoip/GeoLite2-Country.mmdb',
      'echo "GeoIP databases installed"',
    ].join("\n")],
    env: [
      { name: "IPINFO_TOKEN", valueFrom: { secretKeyRef: { name: geoipToken.metadata.name, key: "token" } } },
      { name: "MAXMIND_ACCOUNT_ID", valueFrom: { secretKeyRef: { name: maxmindCredentials.metadata.name, key: "accountId" } } },
      { name: "MAXMIND_LICENSE_KEY", valueFrom: { secretKeyRef: { name: maxmindCredentials.metadata.name, key: "licenseKey" } } },
    ],
    volumeMounts: [{ name: "geoip", mountPath: "/geoip" }],
    resources: { requests: { cpu: "100m", memory: "128Mi" }, limits: { cpu: "500m", memory: "256Mi" } },
  }],
  volumes: [{ name: "geoip", persistentVolumeClaim: { claimName: geoipStorage.metadata.name } }],
};
new k8s.batch.v1.Job("geoip-bootstrap", {
  metadata: { name: "akvorado-geoip-bootstrap", namespace: ns },
  spec: { backoffLimit: 0, template: { spec: geoipUpdatePod } },
}, { dependsOn: [geoipStorage, geoipToken, maxmindCredentials] });
new k8s.batch.v1.CronJob("geoip-update", {
  metadata: { name: "akvorado-geoip-update", namespace: ns },
  spec: {
    schedule: "17 4 * * *",
    concurrencyPolicy: "Forbid",
    successfulJobsHistoryLimit: 1,
    failedJobsHistoryLimit: 2,
    jobTemplate: { spec: { backoffLimit: 1, template: { spec: geoipUpdatePod } } },
  },
}, { dependsOn: [geoipStorage, geoipToken, maxmindCredentials] });


const akvoradoConfig = new k8s.core.v1.Secret("akvorado-config", {
  metadata: { name: "akvorado-config", namespace: ns },
  stringData: {
    "akvorado.yaml": pulumi.all([snmpAuthPassword, snmpPrivacyPassword]).apply(([auth, privacy]) => stringify({
      kafka: {
        topic: "flows",
        brokers: ["akvorado-kafka-bootstrap.akvorado:9092"],
        "topic-configuration": {
          "num-partitions": 8,
          "replication-factor": 1,
          "config-entries": {
            "retention.ms": config.require("kafkaRetentionMs"),
            "cleanup.policy": "delete",
          },
        },
      },
      clickhousedb: {
        servers: ["clickhouse-akvorado.akvorado:9000"],
        username: "akvorado",
      },
      clickhouse: {
        resolutions: [
          { interval: 0, ttl: "168h" },
          { interval: "1m", ttl: "168h" },
          { interval: "5m", ttl: "720h" },
          { interval: "1h", ttl: "2160h" },
        ],
      },
      inlet: {
        flow: {
          inputs: flowPorts.map(port => ({
            type: "udp",
            decoder: port === 6343 ? "sflow" : "netflow",
            listen: `:${port}`,
            "use-src-addr-for-exporter-addr": true,
          })),
        },
      },
      outlet: {
        geoip: {
          optional: false,
          "asn-database": ["/usr/share/GeoIP/ipinfo_lite.mmdb"],
          "geo-database": ["/usr/share/GeoIP/GeoLite2-Country.mmdb"],
        },
        networks: {
          networks: {
            "192.168.88.0/24": { name: "bridge1", role: "internal" },
            "192.168.98.0/24": { name: "mgmt-vpn", role: "management" },
            "192.168.99.0/24": { name: "MGMT", role: "management" },
            "192.168.100.0/24": { name: "AP", role: "internal" },
            "172.16.1.0/24": { name: "USER", role: "internal" },
            "172.16.2.0/24": { name: "vpn", role: "internal" },
            "172.16.3.0/24": { name: "LAB", role: "internal" },
            "172.16.4.0/24": { name: "PRIVATE", role: "internal" },
            "172.16.5.0/24": { name: "NVR", role: "internal" },
            "172.16.19.0/24": { name: "GUEST", role: "internal" },
            "172.16.3.10/32": { name: "mars", role: "host" },
            "172.16.3.53/32": { name: "private-gateway", role: "service" },
            "172.16.3.54/32": { name: "akvorado-flow", role: "service" },
            "172.16.3.8/32": { name: "dns-secondary", role: "service" },
            "172.16.4.8/32": { name: "dns-primary", role: "service" },
            "192.168.99.1/32": { name: "CCR2004", role: "network-device" },
            "192.168.99.2/32": { name: "CRS320", role: "network-device" },
            "192.168.99.3/32": { name: "CRS310", role: "network-device" },
            "192.168.99.5/32": { name: "CRS312", role: "network-device" },
            "192.168.99.7/32": { name: "CRS309", role: "network-device" },
          },
        },
        metadata: {
          providers: snmpEnabled ? [{
            type: "static",
            exporters: Object.fromEntries([
              ["192.168.99.1/32", "CCR2004"],
              ["192.168.99.2/32", "CRS320"],
              ["192.168.99.3/32", "CRS310"],
              ["192.168.99.5/32", "CRS312"],
              ["192.168.99.7/32", "CRS309"],
            ].map(([address, name]) => [address, {
              name,
              "skip-missing-interfaces": address !== "192.168.99.2/32",
              ...(address === "192.168.99.2/32" ? {
                default: { name: "unclassified", description: "SNMP interface metadata unavailable" },
              } : {}),
            }])),
          }, {
            type: "snmp",
            credentials: Object.fromEntries(
              snmpExporters.map(last => [`192.168.99.${last}/32`, {
                "user-name": "akvorado",
                "authentication-protocol": "SHA256",
                "authentication-passphrase": auth,
                "privacy-protocol": "AES",
                "privacy-passphrase": privacy,
              }]),
            ),
          }, {
            type: "static",
            exporters: Object.fromEntries(
              [1, 2, 3, 5, 7].map(last => [`192.168.99.${last}/32`, {
                default: { name: "unclassified", description: "SNMP interface metadata unavailable" },
              }]),
            ),
          }] : [{
            type: "static",
            exporters: Object.fromEntries([
              ["192.168.99.1/32", "CCR2004"],
              ["192.168.99.2/32", "CRS320"],
              ["192.168.99.3/32", "CRS310"],
              ["192.168.99.5/32", "CRS312"],
              ["192.168.99.7/32", "CRS309"],
            ].map(([address, name]) => [address, {
              name,
              default: { name: "unclassified", description: "SNMP interface metadata unavailable" },
            }])),
          }],
        },
        core: {
          "interface-classifiers": [
            'Exporter.IP == "192.168.99.1" && Interface.Name == "sfp-sfpplus1" && ClassifyExternal()',
            "ClassifyInternal()",
          ],
          "default-sampling-rate": {
            "192.168.99.1/32": 1,
            "192.168.99.2/32": 1,
            "192.168.99.3/32": 1,
            "192.168.99.5/32": 1,
            "192.168.99.7/32": 1,
          },
        },
      },
      console: {
        "homepage-top-widgets-filter": "",
        "homepage-graph-filter": "",
        auth: { "default-user": { login: "homelab", name: "Homelab" } },
      },
    })),
  },
}, { dependsOn: [namespace] });
const configDigest = akvoradoConfig.stringData.apply(data => createHash("sha256").update(data["akvorado.yaml"]).digest("hex"));

const consoleStorage = new k8s.core.v1.PersistentVolumeClaim("console-storage", {
  metadata: { name: "akvorado-console", namespace: ns },
  spec: {
    accessModes: ["ReadWriteOnce"],
    storageClassName: storageClass,
    resources: { requests: { storage: config.require("consoleStorage") } },
  },
}, { dependsOn: [namespace] });

const services: Record<string, k8s.core.v1.Service> = {};
for (const role of ["orchestrator", "inlet", "outlet", "console"] as const) {
  const labels = { "app.kubernetes.io/name": "akvorado", "app.kubernetes.io/component": role };
  const env = role === "orchestrator" ? [{
    name: "AKVORADO_CFG_ORCHESTRATOR_CLICKHOUSEDB_PASSWORD",
    valueFrom: { secretKeyRef: { name: databaseSecret.metadata.name, key: "password" } },
  }] : role === "console" ? [{
    name: "AKVORADO_CFG_CONSOLE_DATABASE_DSN", value: "/run/akvorado/console.sqlite",
  }] : [];
  const volumes: k8s.types.input.core.v1.Volume[] = role === "orchestrator" ? [{
    name: "config", secret: { secretName: akvoradoConfig.metadata.name },
  }] : role === "outlet" ? [{
    name: "geoip", persistentVolumeClaim: { claimName: geoipStorage.metadata.name, readOnly: true },
  }] : role === "console" ? [{
    name: "console", persistentVolumeClaim: { claimName: consoleStorage.metadata.name },
  }] : [];
  const deployment = new k8s.apps.v1.Deployment(`akvorado-${role}`, {
    metadata: { name: `akvorado-${role}`, namespace: ns, labels },
    spec: {
      replicas: 1,
      strategy: { type: role === "console" ? "Recreate" : "RollingUpdate" },
      selector: { matchLabels: labels },
      template: {
        metadata: {
          labels,
          annotations: {
            "checksum/akvorado-config": configDigest,
            "k8s.grafana.com/scrape": "true",
            "k8s.grafana.com/job": `akvorado-${role}`,
            "k8s.grafana.com/metrics.path": `/api/v0/${role}/metrics`,
            "k8s.grafana.com/metrics.portNumber": "8080",
          },
        },
        spec: {
          ...placement,
          containers: [{
            name: role,
            image,
            args: role === "orchestrator"
              ? [role, "/etc/akvorado/akvorado.yaml"]
              : [role, "http://akvorado-orchestrator:8080"],
            env,
            ports: [
              { name: "http", containerPort: 8080 },
              ...(role === "inlet" ? flowPorts.map(port => ({ containerPort: port, protocol: "UDP" })) : []),
            ],
            resources: {
              requests: { cpu: "250m", memory: "512Mi" },
              limits: { cpu: "2", memory: "2Gi" },
            },
            volumeMounts: role === "orchestrator" ? [{
              name: "config", mountPath: "/etc/akvorado", readOnly: true,
            }] : role === "outlet" ? [{
              name: "geoip", mountPath: "/usr/share/GeoIP", readOnly: true,
            }] : role === "console" ? [{
              name: "console", mountPath: "/run/akvorado",
            }] : [],
          }],
          volumes,
        },
      },
    },
  }, { dependsOn: [akvoradoConfig, kafka.cluster, clickhouse, geoipStorage] });
  services[role] = new k8s.core.v1.Service(`akvorado-${role}-service`, {
    metadata: { name: `akvorado-${role}`, namespace: ns },
    spec: {
      selector: labels,
      ports: [{ name: "http", port: 8080, targetPort: "http" }],
    },
  }, { dependsOn: [deployment] });
}

const inletService = new k8s.core.v1.Service("flow-ingest", {
  metadata: {
    name: "akvorado-flow",
    namespace: ns,
    annotations: { "metallb.io/address-pool": "default-pool" },
  },
  spec: {
    type: "LoadBalancer",
    externalTrafficPolicy: "Local",
    selector: { "app.kubernetes.io/name": "akvorado", "app.kubernetes.io/component": "inlet" },
    ports: flowPorts.map(port => ({ name: `udp-${port}`, port, targetPort: port, protocol: "UDP" })),
  },
}, { dependsOn: [services.inlet] });

new k8s.apiextensions.CustomResource("akvorado-route", {
  apiVersion: "gateway.networking.k8s.io/v1",
  kind: "HTTPRoute",
  metadata: { name: "akvorado", namespace: ns },
  spec: {
    parentRefs: [{ name: "default-gateway", namespace: "ingress", sectionName: "https-0" }],
    hostnames: [hostname],
    rules: [{ backendRefs: [{ name: services.console.metadata.name, port: 8080 }] }],
  },
}, { dependsOn: [services.console] });

export const consoleUrl = `https://${hostname}`;
export const flowServiceAddress = inletService.status.apply(status => status?.loadBalancer?.ingress?.[0]?.ip);
export const grafanaClickhousePassword = pulumi.secret(grafanaPassword.result);
