import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";
import { HELM_CHARTS, createHelmChartArgs } from "../helm-charts";
import {
  AgentGatewayConfigResourceInput,
  AgentGatewayConfigResourceSet,
  JsonValue,
} from "../providers/agent-gateway";
import { WorkloadLabelArgs, WorkloadLabels, withWorkloadLabels } from "../types";

export interface AgentGatewayProviderConfig {
  name: string;
  upstreamFormats?: AgentGatewayUpstreamFormat[];
  providerOverride?: string;
  credentialEnvVar?: string;
  provider: Record<string, unknown>;
  policies?: Record<string, unknown>;
  modelSettings?: Record<string, AgentGatewayModelSettings>;
  requestHeaders?: Record<string, string>;
  /** Exposes the upstream's own model list at `GET /<name>/v1/models` with the gateway-held credential. */
  exposeModels?: boolean;
  secret?: {
    value: pulumi.Input<string>;
  };
}

export type AgentGatewayUpstreamFormat = "completions" | "responses" | "embeddings";

export interface AgentGatewayModelSettings {
  visibility?: "public" | "internal";
  health?: { eviction: { consecutiveFailures: number; duration: string } };
}

export interface AgentGatewayVirtualModelConfig {
  name: string;
  targets: Array<{ model: string; priority: number }>;
  retainConcreteAlias?: boolean;
}

export interface AgentGatewayRequestRetry {
  attempts: number;
  codes: number[];
  backoff: string;
  precondition: string;
}

export const EXTERNAL_DNS_HOSTNAME_ANNOTATION = "external-dns.alpha.kubernetes.io/hostname";
export const AGENT_GATEWAY_NAME = "default-gateway";
export const AGENT_GATEWAY_NAMESPACE = "ingress";
export const AGENT_GATEWAY_PORT = 4000;
export const AGENT_GATEWAY_MAX_BUFFER_SIZE = 64 * 1024 * 1024;
export const AGENT_GATEWAY_METRICS_PORT = 15020;
export const AGENT_GATEWAY_HEALTH_PORT = 15021;
export const AGENT_GATEWAY_REPLICAS = 2;
export const AGENT_GATEWAY_TERMINATION_GRACE_PERIOD_SECONDS = 660;
export const AGENT_GATEWAY_CONNECTION_TERMINATION_DEADLINE = "600s";
export const AGENT_GATEWAY_TRACE_HOST = "telemetry.holdenitdown.net:4317";
// Database-stored routes do not expand $ENV references, so model-list routes read credentials from mounted files.
export const AGENT_GATEWAY_CREDENTIAL_DIR = "/var/run/agent-gateway/credentials";
const AGENT_GATEWAY_CREDENTIAL_VOLUME = "model-route-credentials";
export const AGENT_GATEWAY_MIGRATION_ROUTE_PREFIX = "pulumi-migration-";
export const CLOUD_NATIVE_PG_CLUSTER_RESOURCE_TOKEN = "kubernetes:postgresql.cnpg.io/v1:Cluster";

export type AgentGatewayRouteStorageMode = "file" | "prepare-database" | "database";
export type AgentGatewayRoutingRepresentationMode = "routes" | "prepare-first-class" | "first-class";

const AGENT_GATEWAY_SELECTOR_LABELS = {
  "app.kubernetes.io/name": "agent-gateway",
  "app.kubernetes.io/instance": "agent-gateway",
  "app.kubernetes.io/component": "llm-gateway",
};

const KUBERNETES_REFERENCE_VALUE_KEYS = new Set([
  "claimName",
  "configMapName",
  "secretName",
  "serviceAccountName",
  "serviceName",
]);

const KUBERNETES_REFERENCE_NAME_CONTEXTS = new Set([
  "backendRef",
  "backendRefs",
  "certificateRef",
  "certificateRefs",
  "configMap",
  "configMapKeyRef",
  "configMapRef",
  "containers",
  "ephemeralContainers",
  "imagePullSecrets",
  "initContainers",
  "localObjectReference",
  "objectRef",
  "ownerReferences",
  "parentRef",
  "parentRefs",
  "persistentVolumeClaim",
  "scaleTargetRef",
  "secret",
  "secretKeyRef",
  "secretRef",
  "targetRef",
  "targetRefs",
  "volumeMounts",
  "volumes",
]);

type RouteType = "completions" | "messages" | "models" | "passthrough" | "responses" | "embeddings";

interface AgentGatewayProvider {
  name: string;
  host?: string;
  port?: number;
  provider: "openAI" | "anthropic";
  upstreamFormats?: AgentGatewayUpstreamFormat[];
  providerOverride?: string;
  credentialEnvVar?: string;
  routes: Record<string, RouteType>;
  modelAliases?: Record<string, string>;
  modelPrefix?: string;
  tlsHostname?: string;
  basePath?: string;
  requestHeaders?: Record<string, string>;
  exposeModels?: boolean;
}

export interface AgentGatewayModelListRoute {
  name: string;
  gateways: string[];
  matches: Array<{ path: { exact: string }; method: "GET" }>;
  policies: {
    timeout: { requestTimeout: string };
    urlRewrite: { path: { full: string } };
    backendAuth?: { key: { value: { file: string } } };
    backendTLS?: { hostname: string };
  };
  backends: Array<{ host: string }>;
}

export interface AgentGatewayRoute {
  name: string;
  gateways: string[];
  matches: Array<{
    path: { pathPrefix: string };
    headers: Array<{ name: string; value: { regex: string } }>;
  }>;
  policies: {
    timeout: { requestTimeout: string };
  };
  backends: Array<{
    ai: {
      name: string;
      provider: Record<string, unknown>;
      hostOverride?: string;
    };
    policies: {
      ai: {
        routes: Record<string, RouteType>;
        modelAliases?: Record<string, string>;
        transformations?: { model: string };
      };
      backendAuth?: { key: { value: string } };
      backendTLS?: { hostname: string };
    };
  }>;
}

export interface AgentGatewayBootstrapPolicies {
  responseIdleTimeout?: string;
  accessLogDatabaseLlm?: "metadata" | "full";
  modelDiscovery?: "disabled" | "catalog";
}

export interface AgentGatewayBootstrapConfig {
  frontendPolicies: {
    http: { maxBufferSize: number };
    accessLog?: { database: { llm: NonNullable<AgentGatewayBootstrapPolicies["accessLogDatabaseLlm"]> } };
    tracing: {
      host: string;
      policies: { backendTLS: Record<string, never> };
      protocol: "grpc";
      path: string;
      clientSampling: "true";
      randomSampling: "true";
    };
  };
  config: {
    adminAddr: string;
    statsAddr: string;
    readinessAddr: string;
    connectionTerminationDeadline: string;
  };
  gateways: {
    default: {
      port: number;
      transformations: {
        conditional: Array<{
          condition: string;
          request: { set: { "x-model": string } };
        }>;
      };
    };
  };
  routes?: AgentGatewayRoute[];
  llm?: {
    gateways: string[];
    discovery: NonNullable<AgentGatewayBootstrapPolicies["modelDiscovery"]>;
    models: [];
    policies: { apiKey: { mode: "permissive"; keys: [] } };
  };
  policies?: Array<{
    name: { namespace: string; name: string };
    target: { route: { namespace: string; name: string } };
    policy: { timeout: { requestTimeout: string; responseIdleTimeout?: string }; retry?: never } | { retry: AgentGatewayRequestRetry; timeout?: never };
  }>;
  ui: { gateways: string[] };
}

export interface AgentGatewayArgs extends WorkloadLabelArgs, AgentGatewayBootstrapPolicies {
  namespace: pulumi.Input<string>;
  hostname: pulumi.Input<string>;
  providers: AgentGatewayProviderConfig[];
  virtualModels?: AgentGatewayVirtualModelConfig[];
  requestRetry?: AgentGatewayRequestRetry;
  databaseUrl: pulumi.Input<string>;
  routeStorageMode: AgentGatewayRouteStorageMode;
  routingRepresentationMode: AgentGatewayRoutingRepresentationMode;
  requestTimeout?: string;
  modelExtractionExclusionPaths?: string[];
}

export function parseAgentGatewayRouteStorageMode(value: string): AgentGatewayRouteStorageMode {
  if (value === "file" || value === "prepare-database" || value === "database") {
    return value;
  }
  throw new Error(`Invalid Agent Gateway route storage mode: ${value}`);
}

export function validateResolvedProviderCredential(value: string, environmentVariable: string): string {
  if (!value.trim()) {
    throw new Error(`Resolved provider credential Stash output is empty for ${environmentVariable}`);
  }
  return value;
}

export function parseAgentGatewayRoutingRepresentationMode(value: string): AgentGatewayRoutingRepresentationMode {
  if (value === "routes" || value === "prepare-first-class" || value === "first-class") {
    return value;
  }
  throw new Error(`Invalid Agent Gateway routing representation mode: ${value}`);
}

export function validateAgentGatewayRoutingModes(
  routeStorageMode: AgentGatewayRouteStorageMode,
  routingRepresentationMode: AgentGatewayRoutingRepresentationMode
): void {
  if (routingRepresentationMode !== "routes" && routeStorageMode !== "database") {
    throw new Error(`${routingRepresentationMode} requires Agent Gateway route storage mode database`);
  }
}

export function validateAgentGatewayModels(
  providers: AgentGatewayProviderConfig[],
  virtualModels: AgentGatewayVirtualModelConfig[] = [],
  routingRepresentationMode: AgentGatewayRoutingRepresentationMode = "first-class"
): void {
  if (routingRepresentationMode !== "first-class" &&
      (virtualModels.length > 0 || providers.some((provider) => provider.modelSettings))) {
    throw new Error("Agent Gateway virtual models and model settings require first-class representation");
  }
  if (routingRepresentationMode !== "first-class" &&
      providers.some((provider) => provider.requestHeaders || provider.exposeModels !== undefined ||
        provider.provider.basePath !== undefined)) {
    throw new Error("Agent Gateway provider base paths, request headers, and model routes require first-class representation");
  }
  const models = generateAgentGatewayModelResources(providers);
  const names = new Set(models.map(({ id }) => id));
  const virtualNames = new Set<string>();
  for (const virtual of virtualModels) {
    const matchesWildcard = [...names].some((name) => name.endsWith("*") && virtual.name.startsWith(name.slice(0, -1)));
    const retainedConcrete = virtual.retainConcreteAlias === true;
    if (retainedConcrete && !models.some(({ id }) => id === virtual.name && !id.includes("*"))) {
      throw new Error(`Missing retained concrete model alias: ${virtual.name}`);
    }
    if (!virtual.name.trim() || virtualNames.has(virtual.name) ||
        (names.has(virtual.name) && !retainedConcrete) || matchesWildcard) {
      throw new Error(`Agent Gateway model alias collision: ${virtual.name}`);
    }
    virtualNames.add(virtual.name);
    if (virtual.targets.length === 0) throw new Error(`Virtual model ${virtual.name} requires targets`);
    const targets = new Set<string>();
    for (const target of virtual.targets) {
      if (!models.some(({ id }) => id === target.model && !id.includes("*"))) {
        throw new Error(`Invalid virtual model target: ${target.model}`);
      }
      if (targets.has(target.model)) throw new Error(`Duplicate virtual model target: ${target.model}`);
      if (!Number.isInteger(target.priority) || target.priority < 0) throw new Error(`Invalid virtual model priority: ${target.model}`);
      targets.add(target.model);
    }
  }
}

export function generateAgentGatewayBootstrapConfig(
  providers: AgentGatewayProviderConfig[],
  routeStorageMode: AgentGatewayRouteStorageMode,
  routingRepresentationMode: AgentGatewayRoutingRepresentationMode,
  modelExtractionExclusionPaths: string[] = [],
  requestTimeout: string = AGENT_GATEWAY_CONNECTION_TERMINATION_DEADLINE,
  requestRetry?: AgentGatewayRequestRetry,
  { responseIdleTimeout, accessLogDatabaseLlm, modelDiscovery = "disabled" }: AgentGatewayBootstrapPolicies = {}
): AgentGatewayBootstrapConfig {
  const modelExtractionCondition = [
    'request.path != "/"',
    'request.path != "/config_dump"',
    'request.path != "/ui"',
    '!request.path.startsWith("/ui/")',
    'request.path != "/api"',
    '!request.path.startsWith("/api/")',
    ...modelExtractionExclusionPaths.map((path) => `request.path != "${escapeCelString(path)}"`),
  ].join(" && ");

  return {
    frontendPolicies: {
      http: { maxBufferSize: AGENT_GATEWAY_MAX_BUFFER_SIZE },
      ...(accessLogDatabaseLlm !== undefined ? { accessLog: { database: { llm: accessLogDatabaseLlm } } } : {}),
      tracing: {
        host: AGENT_GATEWAY_TRACE_HOST,
        policies: { backendTLS: {} },
        protocol: "grpc",
        path: "/v1/traces",
        clientSampling: "true",
        randomSampling: "true",
      },
    },
    config: {
      adminAddr: "127.0.0.1:15000",
      statsAddr: `0.0.0.0:${AGENT_GATEWAY_METRICS_PORT}`,
      readinessAddr: `0.0.0.0:${AGENT_GATEWAY_HEALTH_PORT}`,
      connectionTerminationDeadline: AGENT_GATEWAY_CONNECTION_TERMINATION_DEADLINE,
    },
    gateways: {
      default: {
        port: AGENT_GATEWAY_PORT,
        transformations: {
          conditional: [{
            condition: modelExtractionCondition,
            request: { set: { "x-model": "json(request.body).model" } },
          }],
        },
      },
    },
    ...(routeStorageMode === "file" || routeStorageMode === "prepare-database"
      ? { routes: generateAgentGatewayRoutes(providers, requestTimeout) }
      : {}),
    ...(routingRepresentationMode === "routes" ? {} : {
      llm: {
        gateways: ["default"],
        discovery: modelDiscovery,
        models: [] as [],
        policies: { apiKey: { mode: "permissive" as const, keys: [] as [] } },
      },
      policies: [{
        name: { namespace: "internal", name: "llm-request-timeout" },
        target: { route: { namespace: "internal", name: "llm:request" } },
        policy: { timeout: { requestTimeout, ...(responseIdleTimeout !== undefined ? { responseIdleTimeout } : {}) } },
      }, ...(requestRetry ? [{
        name: { namespace: "internal", name: "llm-request-retry" },
        target: { route: { namespace: "internal", name: "llm:request" } },
        policy: { retry: requestRetry },
      }] : [])],
    }),
    ui: { gateways: ["default"] },
  };
}

export function generateAgentGatewayRouteResources(
  providers: AgentGatewayProviderConfig[],
  routeStorageMode: AgentGatewayRouteStorageMode,
  routingRepresentationMode: AgentGatewayRoutingRepresentationMode,
  requestTimeout: string = AGENT_GATEWAY_CONNECTION_TERMINATION_DEADLINE
): AgentGatewayConfigResourceInput[] {
  if (routeStorageMode === "file") return [];
  if (routingRepresentationMode === "first-class") {
    return generateAgentGatewayModelListRoutes(providers, requestTimeout)
      .map((route) => ({ id: route.name, value: route as unknown as JsonValue }));
  }
  return generateAgentGatewayRoutes(providers, requestTimeout)
    .map((route) => {
    const name = routeStorageMode === "prepare-database"
      ? `${AGENT_GATEWAY_MIGRATION_ROUTE_PREFIX}${route.name}`
      : route.name;
    return { id: name, value: { ...route, name } as unknown as JsonValue };
    });
}

export function generateAgentGatewayProviderResources(
  providers: AgentGatewayProviderConfig[]
): AgentGatewayConfigResourceInput[] {
  return providers.map(convertProvider).map((provider) => {
    const params = {
      ...(provider.credentialEnvVar ? { apiKey: `$${provider.credentialEnvVar}` } : {}),
      ...(provider.host ? {
        baseUrl: `${provider.tlsHostname ? "https" : "http"}://${provider.host}:${provider.port}${provider.basePath ?? "/v1"}`,
      } : {}),
    };
    const defaults = {
      ...(provider.modelPrefix ? {
        transformation: {
          model: `llmRequest.model.stripPrefix("${escapeCelString(provider.modelPrefix)}")`,
        },
      } : {}),
      ...(provider.tlsHostname ? { tls: { hostname: provider.tlsHostname } } : {}),
      ...(provider.requestHeaders ? { requestHeaders: { set: provider.requestHeaders } } : {}),
    };
    const value = {
      name: provider.name,
      provider: customProviderConfig(provider) ?? provider.provider,
      ...(Object.keys(params).length > 0 ? { params } : {}),
      ...(Object.keys(defaults).length > 0 ? { defaults } : {}),
    };
    return { id: provider.name, value: value as unknown as JsonValue };
  });
}

export function generateAgentGatewayModelResources(
  providers: AgentGatewayProviderConfig[]
): Array<AgentGatewayConfigResourceInput & { id: string }> {
  const names = new Set<string>();
  return providers.flatMap((config) => {
    const provider = convertProvider(config);
    const models = [
      ...(provider.modelPrefix ? [{ name: `${provider.modelPrefix}*`, model: undefined }] : []),
      ...Object.entries(provider.modelAliases ?? {}).map(([name, model]) => ({ name, model })),
    ];
    for (const name of Object.keys(config.modelSettings ?? {})) {
      if (!models.some((model) => model.name === name)) throw new Error(`Unknown model settings alias: ${name}`);
    }
    return models.map(({ name, model }) => {
      if (names.has(name)) throw new Error(`Agent Gateway model alias collision: ${name}`);
      names.add(name);
      return {
        id: name,
        value: {
          id: name,
          name,
          provider: { reference: provider.name },
          ...(model ? { params: { model } } : {}),
          ...config.modelSettings?.[name],
        },
      };
    });
  });
}

export function generateAgentGatewayVirtualModelResources(
  providers: AgentGatewayProviderConfig[],
  virtualModels: AgentGatewayVirtualModelConfig[] = []
): AgentGatewayConfigResourceInput[] {
  validateAgentGatewayModels(providers, virtualModels);
  return virtualModels.map(({ name, targets }) => ({
    id: name,
    value: { name, routing: { failover: { targets } } },
  }));
}

export function getDatabaseUrlRemainder(databaseUrl: pulumi.Input<string>): pulumi.Output<string> {
  return pulumi.secret(pulumi.output(databaseUrl).apply((url) => {
    const match = url.match(/^postgres(?:ql)?:\/\/(.+)$/);
    if (!match) throw new Error("Agent Gateway database URL must use postgres:// or postgresql://");
    return match[1];
  }));
}

export function applyAgentGatewayChartResource(
  type: string,
  props: Record<string, any>,
  workloadLabels?: WorkloadLabels
): Record<string, any> {
  const metadata = normalizeKubernetesMetadata(props.metadata, workloadLabels, true);
  if (type === "kubernetes:core/v1:ConfigMap") {
    metadata.annotations = {
      ...metadata.annotations,
      "pulumi.com/patchForce": "true",
    };
  }
  const normalized = {
    ...props,
    metadata,
    ...(props.spec ? { spec: normalizeKubernetesReferences(props.spec) } : {}),
  };

  if (type === "kubernetes:apps/v1:Deployment") {
    const spec = normalized.spec;
    const template = spec.template;
    return {
      ...normalized,
      spec: {
        ...spec,
        selector: {
          ...spec.selector,
          matchLabels: AGENT_GATEWAY_SELECTOR_LABELS,
        },
        template: {
          ...template,
          metadata: normalizeKubernetesMetadata(template.metadata, workloadLabels),
          spec: {
            ...template.spec,
            terminationGracePeriodSeconds: AGENT_GATEWAY_TERMINATION_GRACE_PERIOD_SECONDS,
          },
        },
      },
    };
  }

  if (type === "kubernetes:core/v1:Service") {
    return {
      ...normalized,
      spec: {
        ...normalized.spec,
        selector: AGENT_GATEWAY_SELECTOR_LABELS,
      },
    };
  }

  return normalized;
}

export function applyAgentGatewayDatabaseBootstrap(
  type: string,
  props: Record<string, any>,
  inheritedLabels: Record<string, string> = {}
): Record<string, any> {
  if (type !== CLOUD_NATIVE_PG_CLUSTER_RESOURCE_TOKEN) {
    return props;
  }
  return {
    ...props,
    spec: {
      ...props.spec,
      inheritedMetadata: {
        ...props.spec?.inheritedMetadata,
        labels: {
          ...inheritedLabels,
          ...props.spec?.inheritedMetadata?.labels,
        },
      },
      bootstrap: {
        initdb: {
          database: "agentgateway",
          owner: "agentgateway",
        },
      },
    },
  };
}

export class AgentGateway extends pulumi.ComponentResource {
  public readonly secret: k8s.core.v1.Secret;
  public readonly chart: k8s.helm.v4.Chart;
  public readonly pdb: k8s.policy.v1.PodDisruptionBudget;
  public readonly httpRoute: k8s.apiextensions.CustomResource;
  public readonly routeResources?: AgentGatewayConfigResourceSet;
  public readonly providerResources?: AgentGatewayConfigResourceSet;
  public readonly modelResources?: AgentGatewayConfigResourceSet;
  public readonly virtualModelResources?: AgentGatewayConfigResourceSet;
  public readonly hostname: pulumi.Output<string>;
  public readonly gatewayName: pulumi.Output<string>;
  public readonly gatewayNamespace: pulumi.Output<string>;
  public readonly backendNames: string[];

  constructor(name: string, args: AgentGatewayArgs, opts?: pulumi.ComponentResourceOptions) {
    super("homelab:components:AgentGateway", name, {}, withWorkloadLabels(opts, args.workloadLabels));

    validateAgentGatewayRoutingModes(args.routeStorageMode, args.routingRepresentationMode);
    validateAgentGatewayModels(args.providers, args.virtualModels, args.routingRepresentationMode);
    if (args.requestRetry && args.routingRepresentationMode !== "first-class") {
      throw new Error("Agent Gateway request retry requires first-class representation");
    }
    const config = generateAgentGatewayBootstrapConfig(
      args.providers,
      args.routeStorageMode,
      args.routingRepresentationMode,
      args.modelExtractionExclusionPaths,
      args.requestTimeout,
      args.requestRetry,
      {
        responseIdleTimeout: args.responseIdleTimeout,
        accessLogDatabaseLlm: args.accessLogDatabaseLlm,
        modelDiscovery: args.modelDiscovery,
      }
    );
    const routeResources = generateAgentGatewayRouteResources(
      args.providers,
      args.routeStorageMode,
      args.routingRepresentationMode,
      args.requestTimeout
    );
    const credentialData = Object.fromEntries(args.providers.flatMap((provider) => {
      if (!provider.secret) return [];
      if (!provider.credentialEnvVar) {
        throw new Error(`Provider ${provider.name} requires credentialEnvVar`);
      }
      return [[provider.credentialEnvVar, provider.secret.value]];
    }));

    this.secret = new k8s.core.v1.Secret(`${name}-env`, {
      metadata: {
        name: `${name}-env`,
        namespace: args.namespace,
      },
      type: "Opaque",
      stringData: {
        DATABASE_URL_REMAINDER: getDatabaseUrlRemainder(args.databaseUrl),
        ...credentialData,
      },
    }, { parent: this });

    const envNames = ["DATABASE_URL_REMAINDER", ...Object.keys(credentialData)];
    const modelRouteCredentials = [...new Set(args.providers
      .filter((provider) => provider.exposeModels && provider.credentialEnvVar)
      .map((provider) => provider.credentialEnvVar!))];
    this.chart = new k8s.helm.v4.Chart(`${name}-chart`, {
      ...createHelmChartArgs(HELM_CHARTS.AGENTGATEWAY_STANDALONE, args.namespace),
      name,
      values: {
        fullnameOverride: name,
        mode: args.routeStorageMode === "file" ? "readonly" : "database",
        replicaCount: AGENT_GATEWAY_REPLICAS,
        config,
        ...(args.routeStorageMode === "file" ? {} : { database: {
          postgres: {
            url: "postgresql://$DATABASE_URL_REMAINDER",
          },
        } }),
        gateway: {
          service: {
            enabled: true,
            type: "ClusterIP",
            ports: [{
              name: "http",
              port: AGENT_GATEWAY_PORT,
              targetPort: AGENT_GATEWAY_PORT,
              protocol: "TCP",
            }],
          },
        },
        podAnnotations: {
          "k8s.grafana.com/scrape": "true",
          "k8s.grafana.com/job": "agent-gateway",
          "k8s.grafana.com/instance": "agent-gateway",
          "k8s.grafana.com/metrics.path": "/metrics",
          "k8s.grafana.com/metrics.portNumber": AGENT_GATEWAY_METRICS_PORT.toString(),
          "k8s.grafana.com/metrics.scheme": "http",
          "k8s.grafana.com/metrics.scrapeInterval": "30s",
        },
        extraEnv: envNames.map((envName) => ({
          name: envName,
          valueFrom: {
            secretKeyRef: {
              name: this.secret.metadata.name,
              key: envName,
            },
          },
        })),
        ...(modelRouteCredentials.length > 0 ? {
          extraVolumes: [{
            name: AGENT_GATEWAY_CREDENTIAL_VOLUME,
            secret: {
              secretName: this.secret.metadata.name,
              items: modelRouteCredentials.map((key) => ({ key, path: key })),
            },
          }],
          extraVolumeMounts: [{ name: AGENT_GATEWAY_CREDENTIAL_VOLUME, mountPath: AGENT_GATEWAY_CREDENTIAL_DIR, readOnly: true }],
        } : {}),
      },
    }, {
      parent: this,
      dependsOn: [this.secret],
      transforms: [(resourceArgs) => ({
        props: applyAgentGatewayChartResource(resourceArgs.type, resourceArgs.props, args.workloadLabels),
        opts: resourceArgs.opts,
      })],
    });

    this.pdb = new k8s.policy.v1.PodDisruptionBudget(`${name}-pdb`, {
      metadata: {
        name,
        namespace: args.namespace,
      },
      spec: {
        maxUnavailable: 1,
        selector: {
          matchLabels: AGENT_GATEWAY_SELECTOR_LABELS,
        },
      },
    }, { parent: this, dependsOn: [this.chart] });

    this.httpRoute = new k8s.apiextensions.CustomResource(`${name}-httproute`, {
      apiVersion: "gateway.networking.k8s.io/v1",
      kind: "HTTPRoute",
      metadata: {
        name,
        namespace: args.namespace,
        annotations: {
          [EXTERNAL_DNS_HOSTNAME_ANNOTATION]: args.hostname,
        },
      },
      spec: {
        parentRefs: [{
          group: "gateway.networking.k8s.io",
          kind: "Gateway",
          name: AGENT_GATEWAY_NAME,
          namespace: AGENT_GATEWAY_NAMESPACE,
        }],
        hostnames: [args.hostname],
        rules: [{
          timeouts: {
            request: args.requestTimeout ?? AGENT_GATEWAY_CONNECTION_TERMINATION_DEADLINE,
          },
          backendRefs: [{
            name,
            port: AGENT_GATEWAY_PORT,
          }],
        }],
      },
    }, { parent: this, dependsOn: [this.chart] });

    if (args.routingRepresentationMode !== "routes") {
      this.providerResources = new AgentGatewayConfigResourceSet(`${name}-providers`, {
        endpoint: pulumi.interpolate`https://${args.hostname}`,
        kind: "llm.provider",
        resources: generateAgentGatewayProviderResources(args.providers),
      }, { parent: this, dependsOn: [this.chart, this.httpRoute] });

      this.modelResources = new AgentGatewayConfigResourceSet(`${name}-models`, {
        endpoint: pulumi.interpolate`https://${args.hostname}`,
        kind: "llm.model",
        resources: generateAgentGatewayModelResources(args.providers),
      }, { parent: this, dependsOn: [this.providerResources] });

      if (args.virtualModels?.length) {
        this.virtualModelResources = new AgentGatewayConfigResourceSet(`${name}-virtual-models`, {
          endpoint: pulumi.interpolate`https://${args.hostname}`,
          kind: "llm.virtualModel",
          resources: generateAgentGatewayVirtualModelResources(args.providers, args.virtualModels),
        }, { parent: this, dependsOn: [this.modelResources] });
      }
    }

    if (args.routeStorageMode !== "file") {
      this.routeResources = new AgentGatewayConfigResourceSet(`${name}-routes`, {
        endpoint: pulumi.interpolate`https://${args.hostname}`,
        kind: "traffic.route",
        resources: routeResources,
      }, {
        parent: this,
        dependsOn: [this.chart, this.httpRoute, ...(this.modelResources ? [this.modelResources] : []),
          ...(this.virtualModelResources ? [this.virtualModelResources] : [])],
      });
    }

    this.hostname = pulumi.output(args.hostname);
    this.gatewayName = pulumi.output(AGENT_GATEWAY_NAME);
    this.gatewayNamespace = pulumi.output(AGENT_GATEWAY_NAMESPACE);
    this.backendNames = args.providers.map((provider) => provider.name);

    this.registerOutputs({
      secret: this.secret,
      chart: this.chart,
      pdb: this.pdb,
      httpRoute: this.httpRoute,
      routeResources: this.routeResources,
      providerResources: this.providerResources,
      modelResources: this.modelResources,
      virtualModelResources: this.virtualModelResources,
      hostname: this.hostname,
      gatewayName: this.gatewayName,
      gatewayNamespace: this.gatewayNamespace,
      backendNames: this.backendNames,
    });
  }

  public getHttpRouteUrl(): pulumi.Output<string> {
    return this.hostname.apply((hostname) => `https://${hostname}`);
  }

  public getAdminUiUrl(): pulumi.Output<string> {
    return this.hostname.apply((hostname) => `https://${hostname}/ui/`);
  }
}

function convertProvider(provider: AgentGatewayProviderConfig): AgentGatewayProvider {
  const aiPolicies = asRecord(provider.policies?.ai);
  const providerConfig = provider.provider;
  const providerType = asRecord(providerConfig.anthropic) ? "anthropic" : "openAI";
  if (!asRecord(providerConfig.anthropic) && !asRecord(providerConfig.openai)) {
    throw new Error(`Unsupported provider type for ${provider.name}`);
  }
  const routes = asRecord(aiPolicies?.routes);
  if (!routes) {
    throw new Error(`Provider ${provider.name} requires AI routes`);
  }
  const modelAliases = asRecord(aiPolicies?.modelAliases);
  if (provider.upstreamFormats && (providerType !== "openAI" || !providerConfig.host ||
      provider.upstreamFormats.length === 0 || new Set(provider.upstreamFormats).size !== provider.upstreamFormats.length ||
      provider.upstreamFormats.some((format) => !["completions", "responses", "embeddings"].includes(format)))) {
    throw new Error(`Invalid upstream formats for ${provider.name}`);
  }
  if (provider.providerOverride !== undefined && (!provider.upstreamFormats || !provider.providerOverride.trim())) {
    throw new Error(`Invalid custom provider override for ${provider.name}`);
  }
  const basePath = providerConfig.basePath;
  if (basePath !== undefined && (typeof basePath !== "string" || !providerConfig.host ||
      !/^(\/[A-Za-z0-9._~-]+)+$/.test(basePath))) {
    throw new Error(`Invalid base path for ${provider.name}`);
  }
  if (provider.requestHeaders && Object.entries(provider.requestHeaders).some(([header, value]) =>
      !/^[A-Za-z0-9-]+$/.test(header) || typeof value !== "string")) {
    throw new Error(`Invalid request headers for ${provider.name}`);
  }
  if (provider.exposeModels !== undefined && (provider.exposeModels !== true || !providerConfig.host)) {
    throw new Error(`Invalid model route for ${provider.name}`);
  }

  return {
    name: provider.name,
    provider: providerType,
    upstreamFormats: provider.upstreamFormats,
    providerOverride: provider.providerOverride,
    credentialEnvVar: provider.credentialEnvVar,
    ...(typeof providerConfig.host === "string" ? { host: providerConfig.host } : {}),
    ...(typeof providerConfig.port === "number" ? { port: providerConfig.port } : {}),
    routes: Object.fromEntries(Object.entries(routes).map(([path, route]) => [path, normalizeRouteType(route, provider.name)])),
    ...(modelAliases ? {
      modelAliases: Object.fromEntries(Object.entries(modelAliases).map(([alias, model]) => {
        if (typeof model !== "string") throw new Error(`Invalid model alias for ${provider.name}`);
        return [alias, model];
      })),
    } : {}),
    ...(typeof aiPolicies?.modelPrefix === "string" ? { modelPrefix: aiPolicies.modelPrefix } : {}),
    ...(typeof asRecord(provider.policies?.tls)?.sni === "string" ? {
      tlsHostname: asRecord(provider.policies?.tls)?.sni as string,
    } : {}),
    ...(typeof basePath === "string" ? { basePath } : {}),
    ...(provider.requestHeaders ? { requestHeaders: provider.requestHeaders } : {}),
    ...(provider.exposeModels ? { exposeModels: true } : {}),
  };
}

function customProviderConfig(provider: AgentGatewayProvider): Record<string, unknown> | undefined {
  if (!provider.upstreamFormats) return undefined;
  return {
    custom: {
      formats: provider.upstreamFormats.map((type) => ({ type })),
      ...(provider.providerOverride ? { providerOverride: provider.providerOverride } : {}),
    },
  };
}

function generateAgentGatewayModelListRoutes(
  providers: AgentGatewayProviderConfig[],
  requestTimeout: string
): AgentGatewayModelListRoute[] {
  return providers.map(convertProvider).filter((provider) => provider.exposeModels).map((provider) => ({
    name: `${provider.name}-models`,
    gateways: ["default"],
    matches: [{ path: { exact: `/${provider.name}/v1/models` }, method: "GET" }],
    policies: {
      timeout: { requestTimeout },
      urlRewrite: { path: { full: `${provider.basePath ?? "/v1"}/models` } },
      ...(provider.credentialEnvVar
        ? { backendAuth: { key: { value: { file: `${AGENT_GATEWAY_CREDENTIAL_DIR}/${provider.credentialEnvVar}` } } } }
        : {}),
      ...(provider.tlsHostname ? { backendTLS: { hostname: provider.tlsHostname } } : {}),
    },
    backends: [{ host: `${provider.host}:${provider.port}` }],
  }));
}

function generateAgentGatewayRoutes(
  providers: AgentGatewayProviderConfig[],
  requestTimeout: string
): AgentGatewayRoute[] {
  return providers.map(convertProvider).map((provider) => ({
    name: provider.name,
    gateways: ["default"],
    matches: [{
      path: { pathPrefix: "/" },
      headers: [{
        name: "x-model",
        value: { regex: `^(${getProviderRoutePatterns(provider).join("|")})$` },
      }],
    }],
    policies: { timeout: { requestTimeout } },
    backends: [{
      ai: {
        name: provider.name,
        provider: customProviderConfig(provider) ?? { [provider.provider]: {} },
        ...(provider.host ? { hostOverride: `${provider.host}:${provider.port}` } : {}),
      },
      policies: {
        ai: {
          routes: provider.routes,
          ...(provider.modelAliases ? { modelAliases: provider.modelAliases } : {}),
          ...(provider.modelPrefix ? {
            transformations: {
              model: `llmRequest.model.stripPrefix("${escapeCelString(provider.modelPrefix)}")`,
            },
          } : {}),
        },
        ...(provider.credentialEnvVar ? {
          backendAuth: { key: { value: `$${provider.credentialEnvVar}` } },
        } : {}),
        ...(provider.tlsHostname ? { backendTLS: { hostname: provider.tlsHostname } } : {}),
      },
    }],
  }));
}

function normalizeRouteType(value: unknown, providerName: string): RouteType {
  const normalized = typeof value === "string" ? value.charAt(0).toLowerCase() + value.slice(1) : "";
  if (normalized === "completions" || normalized === "messages" || normalized === "models" ||
      normalized === "passthrough" || normalized === "responses" || normalized === "embeddings") {
    return normalized;
  }
  throw new Error(`Unsupported AI route type for ${providerName}: ${String(value)}`);
}

function getProviderRoutePatterns(provider: AgentGatewayProvider): string[] {
  return [
    ...Object.keys(provider.modelAliases ?? {}).map(escapeRegex),
    ...(provider.modelPrefix ? [`${escapeRegex(provider.modelPrefix)}.+`] : []),
  ];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function normalizeChartLabels(
  labels: Record<string, pulumi.Input<string>> | undefined,
  workloadLabels: WorkloadLabels | undefined,
  includeChartLabel: boolean = false
): WorkloadLabels {
  const normalize = (configured: Record<string, pulumi.Input<string>>) => ({
    ...normalizeMetadataValues(labels),
    ...normalizeMetadataValues(configured),
    ...AGENT_GATEWAY_SELECTOR_LABELS,
    ...(includeChartLabel ? { "helm.sh/chart": `agent-gateway-${HELM_CHARTS.AGENTGATEWAY_STANDALONE.version}` } : {}),
  });

  if (!pulumi.Output.isInstance(workloadLabels) && !(workloadLabels instanceof Promise)) {
    return normalize(workloadLabels ?? {});
  }

  return pulumi.output(workloadLabels).apply((configured) => normalize(configured));
}

function normalizeKubernetesMetadata(
  metadata: Record<string, any> | undefined,
  workloadLabels: WorkloadLabels | undefined,
  includeChartLabel: boolean = false
): Record<string, any> {
  return {
    ...metadata,
    ...(metadata?.name ? { name: normalizeKubernetesNameInput(metadata.name) } : {}),
    ...(metadata?.generateName ? { generateName: normalizeKubernetesNameInput(metadata.generateName) } : {}),
    labels: normalizeChartLabels(metadata?.labels, workloadLabels, includeChartLabel),
    ...(metadata?.annotations ? { annotations: normalizeMetadataValues(metadata.annotations) } : {}),
    ...(metadata?.ownerReferences ? {
      ownerReferences: normalizeKubernetesReferences(metadata.ownerReferences, "ownerReferences"),
    } : {}),
  };
}

function normalizeMetadataValues(
  values: Record<string, pulumi.Input<string>> | undefined
): Record<string, pulumi.Input<string>> {
  return Object.fromEntries(Object.entries(values ?? {}).map(([key, value]) => [
    key,
    normalizeIdentityValueInput(value),
  ]));
}

function normalizeKubernetesReferences(value: any, context?: string): any {
  if (pulumi.Output.isInstance(value) || value instanceof Promise) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeKubernetesReferences(item, context));
  }
  if (!value || typeof value !== "object") {
    return value;
  }

  return Object.fromEntries(Object.entries(value).map(([key, child]) => {
    if (
      KUBERNETES_REFERENCE_VALUE_KEYS.has(key)
      || (key === "name" && context && KUBERNETES_REFERENCE_NAME_CONTEXTS.has(context))
    ) {
      return [key, normalizeKubernetesNameInput(child)];
    }
    return [key, normalizeKubernetesReferences(child, key)];
  }));
}

function normalizeKubernetesName(value: string): string {
  const normalized = value
    .replace(/agentgateway-standalone/g, "agent-gateway")
    .replace(/agent-gateway-standalone/g, "agent-gateway");
  return normalized === "standalone" ? "agent-gateway" : normalized;
}

function normalizeKubernetesNameInput(value: any): any {
  if (pulumi.Output.isInstance(value)) {
    return value.apply((resolved) => typeof resolved === "string" ? normalizeKubernetesName(resolved) : resolved);
  }
  if (value instanceof Promise) {
    return value.then((resolved) => typeof resolved === "string" ? normalizeKubernetesName(resolved) : resolved);
  }
  return typeof value === "string" ? normalizeKubernetesName(value) : value;
}

function normalizeIdentityValue(value: string): string {
  const normalized = normalizeKubernetesName(value);
  return value === "standalone" ? "llm-gateway" : normalized;
}

function normalizeIdentityValueInput(value: any): any {
  if (pulumi.Output.isInstance(value)) {
    return value.apply((resolved) => typeof resolved === "string" ? normalizeIdentityValue(resolved) : resolved);
  }
  if (value instanceof Promise) {
    return value.then((resolved) => typeof resolved === "string" ? normalizeIdentityValue(resolved) : resolved);
  }
  return typeof value === "string" ? normalizeIdentityValue(value) : value;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeCelString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
}
