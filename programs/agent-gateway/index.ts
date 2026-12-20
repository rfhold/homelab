import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";
import {
  applyAgentGatewayDatabaseBootstrap,
  AgentGatewayProviderConfig,
  AgentGatewayVirtualModelConfig,
  AgentGatewayRequestRetry,
  AgentGateway,
  parseAgentGatewayRouteStorageMode,
  parseAgentGatewayRoutingRepresentationMode,
  validateAgentGatewayRoutingModes,
  validateAgentGatewayModels,
  validateResolvedProviderCredential,
} from "../../src/components/agent-gateway";
import { createConnectionString } from "../../src/adapters/postgres";
import { PostgreSQLImplementation, PostgreSQLModule } from "../../src/modules/postgres";

const config = new pulumi.Config("agent-gateway");

const namespaceName = config.require("namespace");
const hostname = config.require("hostname");
const routeStorageMode = parseAgentGatewayRouteStorageMode(config.require("routeStorageMode"));
const routingRepresentationMode = parseAgentGatewayRoutingRepresentationMode(
  config.require("routingRepresentationMode")
);
validateAgentGatewayRoutingModes(routeStorageMode, routingRepresentationMode);
const workloadLabels = config.getObject<Record<string, Record<string, string>>>("workloadLabels") ?? {};
const modelExtractionExclusionPaths = config.getObject<string[]>("modelExtractionExclusionPaths");
const virtualModels = config.getObject<AgentGatewayVirtualModelConfig[]>("virtualModels") ?? [];
const requestRetry = config.getObject<AgentGatewayRequestRetry>("requestRetry");
const responseIdleTimeout = config.get("responseIdleTimeout");
const modelDiscovery = config.get("modelDiscovery");
if (modelDiscovery !== undefined && modelDiscovery !== "disabled" && modelDiscovery !== "catalog") {
  throw new Error("Agent Gateway model discovery must be disabled or catalog");
}
const accessLogDatabaseLlm = config.get("accessLogDatabaseLlm");
if (accessLogDatabaseLlm !== undefined && accessLogDatabaseLlm !== "metadata" && accessLogDatabaseLlm !== "full") {
  throw new Error("Agent Gateway database LLM log detail must be metadata or full");
}

const providersConfig = config.getObject<Array<
  Omit<AgentGatewayProviderConfig, "credentialEnvVar" | "secret"> & { envVar?: string }
>>("providers") ?? [];
validateAgentGatewayModels(providersConfig, virtualModels, routingRepresentationMode);
if (requestRetry && routingRepresentationMode !== "first-class") {
  throw new Error("Agent Gateway request retry requires first-class representation");
}

const providerStashes = new Map<string, pulumi.Stash>();

for (const provider of providersConfig) {
  if (provider.envVar) {
    providerStashes.set(provider.name, new pulumi.Stash(`${provider.name}-api-key`, {
      input: pulumi.secret(process.env[provider.envVar] ?? ""),
    }));
  }
}

const namespace = new k8s.core.v1.Namespace("agent-gateway-namespace", {
  metadata: { name: namespaceName },
});

const providers: AgentGatewayProviderConfig[] = providersConfig.map((provider) => {
  const stash = providerStashes.get(provider.name);

  return {
    name: provider.name,
    upstreamFormats: provider.upstreamFormats,
    providerOverride: provider.providerOverride,
    credentialEnvVar: provider.envVar,
    provider: provider.provider,
    policies: provider.policies,
    modelSettings: provider.modelSettings,
    requestHeaders: provider.requestHeaders,
    exposeModels: provider.exposeModels,
    secret: stash && provider.envVar
      ? {
        value: stash.output.apply((value) => validateResolvedProviderCredential(value, provider.envVar!)),
      }
      : undefined,
  };
});

const database = new PostgreSQLModule("agent-gateway-postgres", {
  namespace: namespace.metadata.name,
  workloadLabels: workloadLabels["agent-gateway-postgres"],
  implementation: PostgreSQLImplementation.CLOUDNATIVE_PG,
  auth: {
    database: "agentgateway",
    username: "agentgateway",
  },
  instances: 1,
  storage: {
    size: "10Gi",
  },
}, {
  dependsOn: [namespace],
  protect: true,
  transformations: [(resourceArgs) => {
    const props = applyAgentGatewayDatabaseBootstrap(
      resourceArgs.type,
      resourceArgs.props,
      workloadLabels["agent-gateway-postgres"]
    );
    if (props === resourceArgs.props) {
      return undefined;
    }
    return {
      props,
      opts: resourceArgs.opts,
    };
  }],
});

const agentGateway = new AgentGateway("agent-gateway", {
  namespace: namespace.metadata.name,
  workloadLabels: workloadLabels["agent-gateway"],
  hostname,
  providers,
  virtualModels,
  requestRetry,
  responseIdleTimeout,
  modelDiscovery,
  accessLogDatabaseLlm,
  databaseUrl: createConnectionString(database.getConnectionConfig()),
  routeStorageMode,
  routingRepresentationMode,
  modelExtractionExclusionPaths,
}, { dependsOn: [namespace, database] });

export const routeUrl = agentGateway.getHttpRouteUrl();
export const uiRouteUrl = agentGateway.getAdminUiUrl();
export const gateway = agentGateway.gatewayName;
export const gatewayNamespace = agentGateway.gatewayNamespace;
export const backendNames = agentGateway.backendNames;
