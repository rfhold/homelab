import assert = require("node:assert/strict");
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import * as pulumi from "@pulumi/pulumi";
import { parse } from "yaml";
import {
  AgentGatewayProviderConfig,
  AgentGatewayVirtualModelConfig,
  AgentGatewayRequestRetry,
  applyAgentGatewayDatabaseBootstrap,
  applyAgentGatewayChartResource,
  AGENT_GATEWAY_MIGRATION_ROUTE_PREFIX,
  CLOUD_NATIVE_PG_CLUSTER_RESOURCE_TOKEN,
  EXTERNAL_DNS_HOSTNAME_ANNOTATION,
  generateAgentGatewayBootstrapConfig,
  generateAgentGatewayModelResources,
  generateAgentGatewayProviderResources,
  generateAgentGatewayVirtualModelResources,
  generateAgentGatewayRouteResources,
  getDatabaseUrlRemainder,
  parseAgentGatewayRouteStorageMode,
  parseAgentGatewayRoutingRepresentationMode,
  validateAgentGatewayRoutingModes,
  validateAgentGatewayModels,
  validateResolvedProviderCredential,
  AgentGateway,
  AGENT_GATEWAY_CONNECTION_TERMINATION_DEADLINE,
  AGENT_GATEWAY_NAME,
  AGENT_GATEWAY_NAMESPACE,
  AGENT_GATEWAY_PORT,
  AGENT_GATEWAY_HEALTH_PORT,
  AGENT_GATEWAY_METRICS_PORT,
  AGENT_GATEWAY_REPLICAS,
  AGENT_GATEWAY_TERMINATION_GRACE_PERIOD_SECONDS,
} from "./agent-gateway";
import { HELM_CHARTS } from "../helm-charts";
import { PostgreSQLImplementation, PostgreSQLModule } from "../modules/postgres";

const { mock } = require("bun:test");
const resourceSetOptions = new Map<string, pulumi.CustomResourceOptions | undefined>();

mock.module("../providers/agent-gateway", () => ({
  AgentGatewayConfigResourceSet: class extends pulumi.CustomResource {
    constructor(name: string, args: pulumi.Inputs, opts?: pulumi.CustomResourceOptions) {
      resourceSetOptions.set(name, opts);
      super("pulumi-nodejs:dynamic/agent-gateway:ConfigResourceSet", name, args, opts);
    }
  },
}));

const defaultRoutes = {
  "/v1/responses": "Responses",
  "/v1/chat/completions": "Completions",
  "/v1/models": "Models",
  "*": "Passthrough",
};
const messagesRoutes = {
  "/v1/messages": "Messages",
  "/v1/models": "Models",
  "*": "Passthrough",
};
const embeddingRoutes = {
  "/v1/embeddings": "Embeddings",
  "/v1/models": "Models",
  "*": "Passthrough",
};
const chutesAliases = {
  "chutes/moonshotai/Kimi-K2-Instruct-0905": "moonshotai/Kimi-K2-Instruct-0905",
  "chutes/moonshotai/Kimi-K2-Thinking-TEE": "moonshotai/Kimi-K2-Thinking-TEE",
  "chutes/moonshotai/Kimi-K2.5-TEE": "moonshotai/Kimi-K2.5-TEE",
  "chutes/Qwen/Qwen3-235B-A22B-Instruct-2507-TEE": "Qwen/Qwen3-235B-A22B-Instruct-2507-TEE",
  "chutes/Qwen/Qwen3-Coder-Next-TEE": "Qwen/Qwen3-Coder-Next-TEE",
  "chutes/zai-org/GLM-5-TEE": "zai-org/GLM-5-TEE",
  "chutes/Qwen/Qwen3.5-397B-A17B-TEE": "Qwen/Qwen3.5-397B-A17B-TEE",
};
const cerebrasAliases = { "cerebras/zai-org/zai-glm-4.7": "zai-glm-4.7" };
const embeddingAliases = { "local-embedding": "Qwen/Qwen3-Embedding-0.6B" };
const smallAliases = { "local-small": "qwen3.8-27b" };
const mediumAliases = { "local-medium": "qwen4-35b-a3b" };

const providers: AgentGatewayProviderConfig[] = ([
  provider("openai", { openai: {} }, prefix("openai/"), "OPENAI_API_KEY"),
  provider("anthropic", { anthropic: {} }, prefix("anthropic/", messagesRoutes), "ANTHROPIC_API_KEY"),
  provider("claude", { host: "claude-proxy.claude-proxy.svc.cluster.local", port: 8080, anthropic: {} }, prefix("claude/", messagesRoutes)),
  provider("chutes", { host: "llm.chutes.ai", port: 443, openai: {} }, aliases(chutesAliases, "llm.chutes.ai"), "CHUTES_API_KEY"),
  provider("codex", { host: "codex-proxy.codex-proxy.svc.cluster.local", port: 8080, openai: {} }, prefix("codex/")),
  provider("cerebras", { host: "api.cerebras.ai", port: 443, openai: {} }, aliases(cerebrasAliases, "api.cerebras.ai"), "CEREBRAS_API_KEY"),
  provider("bifrost", { host: "gateway.skysquid.net", port: 443, openai: {} }, prefix("bifrost/", {
    "/openai/v1/chat/completions": "Completions",
    "*": "Passthrough",
  }, "gateway.skysquid.net")),
  provider("vllm-local-embedding", { host: "qwen3-embedding.vllm.svc.cluster.local", port: 8000, openai: {} }, aliases(embeddingAliases, undefined, embeddingRoutes)),
  provider("llama-cpp-local-small", { host: "qwen3-8-27b-llama-cpp.llama-cpp.svc.cluster.local", port: 8000, openai: {} }, aliases(smallAliases)),
  provider("llama-cpp-vulkan", { host: "vulkan-lan.holdenitdown.net", port: 8000, openai: {} }, aliases(mediumAliases)),
] as AgentGatewayProviderConfig[]).map((config) => ({
  ...config,
  ...(["chutes", "cerebras", "llama-cpp-local-small", "llama-cpp-vulkan"].includes(config.name)
    ? { upstreamFormats: ["completions" as const] }
    : config.name === "codex" ? { upstreamFormats: ["responses" as const, "completions" as const], providerOverride: "openai" }
    : config.name === "vllm-local-embedding" ? { upstreamFormats: ["embeddings" as const] } : {}),
}));

describe("Agent Gateway config", () => {
  it("sets the frontend body buffer to exactly 64 MiB in every routing mode", () => {
    for (const mode of ["routes", "prepare-first-class", "first-class"] as const) {
      const config = generateAgentGatewayBootstrapConfig([], "database", mode);
      assert.deepEqual(config.frontendPolicies.http, { maxBufferSize: 67_108_864 });
      assert.deepEqual(config.frontendPolicies.tracing, {
        host: "telemetry.holdenitdown.net:4317",
        policies: { backendTLS: {} },
        protocol: "grpc",
        path: "/v1/traces",
        clientSampling: "true",
        randomSampling: "true",
      });
      assert.ok(!("tracing" in config.config));
    }
  });
  it("separates bootstrap config from database-owned route records", () => {
    const config = generateAgentGatewayBootstrapConfig(
      providers,
      "database",
      "routes",
      ["/v1/audio/transcriptions", "/v1/audio/speech"],
      "600s"
    );
    const resources = generateAgentGatewayRouteResources(providers, "database", "routes", "600s");
    const routes = Object.fromEntries(resources.map((resource) => [resource.id, resource.value])) as Record<string, any>;

    assert.deepEqual(resources.map(({ id }) => id), providers.map((providerConfig) => providerConfig.name));
    assert.equal(resources.length, 10);
    assert.ok(!("routes" in config));
    assert.ok(!("database" in config.config));
    assert.equal(config.gateways.default.port, AGENT_GATEWAY_PORT);
    assert.equal(config.config.statsAddr, `0.0.0.0:${AGENT_GATEWAY_METRICS_PORT}`);
    assert.equal(config.config.readinessAddr, `0.0.0.0:${AGENT_GATEWAY_HEALTH_PORT}`);
    assert.equal(config.config.adminAddr, "127.0.0.1:15000");
    assert.equal(config.config.connectionTerminationDeadline, AGENT_GATEWAY_CONNECTION_TERMINATION_DEADLINE);
    assert.deepEqual(config.ui.gateways, ["default"]);
    assert.ok(config.gateways.default.transformations.conditional[0].condition.includes('/v1/audio/transcriptions'));
    assert.ok(config.gateways.default.transformations.conditional[0].condition.includes('/v1/audio/speech'));
    assert.ok(Object.values(routes).every((route) => route.policies.timeout.requestTimeout === "600s"));

    assertPrefix(routes.openai, "openai/");
    assertPrefix(routes.anthropic, "anthropic/");
    assertPrefix(routes.claude, "claude/");
    assertPrefix(routes.codex, "codex/");
    assertPrefix(routes.bifrost, "bifrost/");
    assertAliases(routes.chutes, chutesAliases);
    assertAliases(routes.cerebras, cerebrasAliases);
    assertAliases(routes["vllm-local-embedding"], embeddingAliases);
    assertAliases(routes["llama-cpp-local-small"], smallAliases);
    assertAliases(routes["llama-cpp-vulkan"], mediumAliases);
    assert.equal(routes.bifrost.backends[0].policies.ai.routes["/openai/v1/chat/completions"], "completions");
    assert.deepEqual(routes.openai.backends[0].policies.ai.routes, normalizeRoutes(defaultRoutes));
    assert.deepEqual(routes.anthropic.backends[0].policies.ai.routes, normalizeRoutes(messagesRoutes));
    assert.deepEqual(routes.claude.backends[0].policies.ai.routes, normalizeRoutes(messagesRoutes));
    assert.deepEqual(routes.codex.backends[0].policies.ai.routes, normalizeRoutes(defaultRoutes));
    assert.deepEqual(routes["vllm-local-embedding"].backends[0].policies.ai.routes, normalizeRoutes(embeddingRoutes));
    assert.equal(routes.chutes.backends[0].policies.backendTLS?.hostname, "llm.chutes.ai");
    assert.equal(routes.claude.backends[0].ai.hostOverride, "claude-proxy.claude-proxy.svc.cluster.local:8080");
    assert.equal(routes.codex.backends[0].ai.hostOverride, "codex-proxy.codex-proxy.svc.cluster.local:8080");
    assert.equal(routes.chutes.backends[0].ai.hostOverride, "llm.chutes.ai:443");
    assert.equal(routes.cerebras.backends[0].ai.hostOverride, "api.cerebras.ai:443");
    assert.equal(routes.bifrost.backends[0].ai.hostOverride, "gateway.skysquid.net:443");
    assert.equal(routes["vllm-local-embedding"].backends[0].ai.hostOverride, "qwen3-embedding.vllm.svc.cluster.local:8000");
    assert.equal(routes["llama-cpp-local-small"].backends[0].ai.hostOverride, "qwen3-8-27b-llama-cpp.llama-cpp.svc.cluster.local:8000");
    assert.equal(routes["llama-cpp-vulkan"].backends[0].ai.hostOverride, "vulkan-lan.holdenitdown.net:8000");
    assert.equal(routes.cerebras.backends[0].policies.backendTLS?.hostname, "api.cerebras.ai");
    assert.equal(routes.bifrost.backends[0].policies.backendTLS?.hostname, "gateway.skysquid.net");
    assert.deepEqual(
      Object.values(routes).filter((route) => route.backends[0].policies.backendAuth).map((route) => route.name),
      ["openai", "anthropic", "chutes", "cerebras"]
    );
    assert.ok(!JSON.stringify(resources).includes("synthetic-secret-value"));
    assert.ok(JSON.stringify(resources).includes("$OPENAI_API_KEY"));
  });

  it("generates forward route-storage ownership states and rejects the removed reverse mode", () => {
    assert.equal(parseAgentGatewayRouteStorageMode("file"), "file");
    assert.equal(parseAgentGatewayRouteStorageMode("prepare-database"), "prepare-database");
    assert.equal(parseAgentGatewayRouteStorageMode("database"), "database");
    assert.throws(
      () => parseAgentGatewayRouteStorageMode("prepare-file"),
      /Invalid Agent Gateway route storage mode: prepare-file/
    );
    assert.throws(
      () => parseAgentGatewayRouteStorageMode("invalid"),
      /Invalid Agent Gateway route storage mode: invalid/
    );

    const fileConfig = generateAgentGatewayBootstrapConfig(providers, "file", "routes");
    const prepareDatabaseConfig = generateAgentGatewayBootstrapConfig(providers, "prepare-database", "routes");
    const databaseConfig = generateAgentGatewayBootstrapConfig(providers, "database", "routes");
    const fileResources = generateAgentGatewayRouteResources(providers, "file", "routes");
    const prepareDatabaseResources = generateAgentGatewayRouteResources(providers, "prepare-database", "routes");
    const databaseResources = generateAgentGatewayRouteResources(providers, "database", "routes");

    assert.deepEqual(fileConfig.routes?.map(({ name }) => name), providers.map(({ name }) => name));
    assert.deepEqual(prepareDatabaseConfig.routes, fileConfig.routes);
    assert.ok(!("routes" in databaseConfig));
    assert.deepEqual(fileResources, []);
    assert.deepEqual(
      prepareDatabaseResources.map(({ id }) => id),
      providers.map(({ name }) => `${AGENT_GATEWAY_MIGRATION_ROUTE_PREFIX}${name}`)
    );
    assert.deepEqual(databaseResources.map(({ id }) => id), providers.map(({ name }) => name));
    for (let index = 0; index < databaseResources.length; index += 1) {
      const temporary = prepareDatabaseResources[index] as { id: string; value: Record<string, unknown> };
      const final = databaseResources[index] as { id: string; value: Record<string, unknown> };
      assert.equal((temporary.value as { name: string }).name, temporary.id);
      assert.deepEqual({ ...temporary.value, name: final.id }, final.value);
    }
  });

  it("accepts retained credentials and rejects newly empty Stash outputs", () => {
    assert.equal(
      validateResolvedProviderCredential("retained-provider-credential", "OPENAI_API_KEY"),
      "retained-provider-credential"
    );
    assert.throws(
      () => validateResolvedProviderCredential("", "OPENAI_API_KEY"),
      /Resolved provider credential Stash output is empty for OPENAI_API_KEY/
    );
    assert.throws(
      () => validateResolvedProviderCredential(" \t\n", "ANTHROPIC_API_KEY"),
      /Resolved provider credential Stash output is empty for ANTHROPIC_API_KEY/
    );
  });

  it("generates first-class provider and model migration states", () => {
    for (const mode of ["routes", "prepare-first-class", "first-class"] as const) {
      assert.equal(parseAgentGatewayRoutingRepresentationMode(mode), mode);
    }
    assert.throws(
      () => parseAgentGatewayRoutingRepresentationMode("invalid"),
      /Invalid Agent Gateway routing representation mode: invalid/
    );
    assert.throws(
      () => parseAgentGatewayRoutingRepresentationMode("prepare-routes"),
      /Invalid Agent Gateway routing representation mode: prepare-routes/
    );
    assert.doesNotThrow(() => validateAgentGatewayRoutingModes("database", "prepare-first-class"));
    assert.throws(
      () => validateAgentGatewayRoutingModes("prepare-database", "prepare-first-class"),
      /prepare-first-class requires Agent Gateway route storage mode database/
    );

    const providerResources = generateAgentGatewayProviderResources(providers);
    const modelResources = generateAgentGatewayModelResources(providers);
    const expectedProviderIds = [
      "openai", "anthropic", "claude", "chutes", "codex", "cerebras", "bifrost",
      "vllm-local-embedding", "llama-cpp-local-small", "llama-cpp-vulkan",
    ];
    const expectedModelIds = [
      "openai/*", "anthropic/*", "claude/*",
      ...Object.keys(chutesAliases),
      "codex/*", ...Object.keys(cerebrasAliases), "bifrost/*",
      "local-embedding", "local-small", "local-medium",
    ];
    assert.deepEqual(providerResources.map(({ id }) => id), expectedProviderIds);
    assert.deepEqual(modelResources.map(({ id }) => id), expectedModelIds);
    assert.equal(providerResources.length, 10);
    assert.equal(modelResources.length, 16);

    const providerValues = Object.fromEntries(
      providerResources.map(({ id, value }) => [id, value])
    ) as Record<string, any>;
    assert.equal(providerValues.openai.provider, "openAI");
    assert.equal(providerValues.openai.params.apiKey, "$OPENAI_API_KEY");
    assert.equal(providerValues.anthropic.provider, "anthropic");
    assert.equal(providerValues.anthropic.params.apiKey, "$ANTHROPIC_API_KEY");
    assert.equal(providerValues.claude.params.baseUrl, "http://claude-proxy.claude-proxy.svc.cluster.local:8080/v1");
    assert.equal(providerValues.chutes.params.baseUrl, "https://llm.chutes.ai:443/v1");
    assert.equal(providerValues.chutes.defaults.tls.hostname, "llm.chutes.ai");
    assert.equal(providerValues.codex.params.baseUrl, "http://codex-proxy.codex-proxy.svc.cluster.local:8080/v1");
    assert.equal(providerValues.cerebras.params.apiKey, "$CEREBRAS_API_KEY");
    assert.equal(providerValues.cerebras.params.baseUrl, "https://api.cerebras.ai:443/v1");
    assert.equal(providerValues.cerebras.defaults.tls.hostname, "api.cerebras.ai");
    assert.equal(providerValues["vllm-local-embedding"].params.baseUrl, "http://qwen3-embedding.vllm.svc.cluster.local:8000/v1");
    assert.equal(providerValues["llama-cpp-local-small"].params.baseUrl, "http://qwen3-8-27b-llama-cpp.llama-cpp.svc.cluster.local:8000/v1");
    assert.equal(providerValues["llama-cpp-vulkan"].params.baseUrl, "http://vulkan-lan.holdenitdown.net:8000/v1");
    assert.equal(
      providerValues.codex.defaults.transformation.model,
      'llmRequest.model.stripPrefix("codex/")'
    );
    assert.equal(providerValues.bifrost.params.baseUrl, "https://gateway.skysquid.net:443/v1");
    assert.deepEqual(
      Object.fromEntries(expectedProviderIds.flatMap((id) =>
        providerValues[id].params?.apiKey ? [[id, providerValues[id].params.apiKey]] : []
      )),
      {
        openai: "$OPENAI_API_KEY",
        anthropic: "$ANTHROPIC_API_KEY",
        chutes: "$CHUTES_API_KEY",
        cerebras: "$CEREBRAS_API_KEY",
      }
    );

    const modelValues = Object.fromEntries(
      modelResources.map(({ id, value }) => [id, value])
    ) as Record<string, any>;
    assert.deepEqual(modelValues["openai/*"].provider, { reference: "openai" });
    assert.deepEqual(
      Object.fromEntries(Object.keys(chutesAliases).map((id) => [id, modelValues[id].params.model])),
      chutesAliases
    );
    assert.equal(modelValues["cerebras/zai-org/zai-glm-4.7"].params.model, "zai-glm-4.7");
    assert.equal(modelValues["local-embedding"].params.model, "Qwen/Qwen3-Embedding-0.6B");
    assert.ok(modelResources.every(({ id, value }: any) => value.id === id && value.name === id));
    assert.ok(!JSON.stringify([providerResources, modelResources]).includes("synthetic-secret-value"));

    const routes = generateAgentGatewayRouteResources(providers, "database", "routes");
    const preparing = generateAgentGatewayRouteResources(providers, "database", "prepare-first-class");
    const active = generateAgentGatewayRouteResources(providers, "database", "first-class");
    assert.deepEqual(preparing, routes);
    assert.deepEqual(active, []);

    const bootstrap = generateAgentGatewayBootstrapConfig(providers, "database", "first-class", [], "615s");
    assert.deepEqual(bootstrap.llm, {
      gateways: ["default"],
      discovery: "disabled",
      models: [],
      policies: { apiKey: { mode: "permissive", keys: [] } },
    });
    assert.deepEqual(bootstrap.policies, [{
      name: { namespace: "internal", name: "llm-request-timeout" },
      target: { route: { namespace: "internal", name: "llm:request" } },
      policy: { timeout: { requestTimeout: "615s" } },
    }]);
    assert.ok(!("llm" in generateAgentGatewayBootstrapConfig(providers, "database", "routes")));
  });

  it("attaches permissive attribution without Pulumi-owned keys in every first-class mode", () => {
    const stack = parse(readFileSync("programs/agent-gateway/Pulumi.pantheon.yaml", "utf8"));
    const configuredProviders: AgentGatewayProviderConfig[] = stack.config["agent-gateway:providers"];
    const expectedProviders = generateAgentGatewayProviderResources(configuredProviders);
    const expectedModels = generateAgentGatewayModelResources(configuredProviders);
    assert.equal(expectedProviders.length, 12);
    assert.equal(expectedModels.length, 22);

    for (const mode of ["prepare-first-class", "first-class"] as const) {
      const config = generateAgentGatewayBootstrapConfig(configuredProviders, "database", mode);
      assert.deepEqual(config.llm, {
        gateways: ["default"],
        discovery: "disabled",
        models: [],
        policies: { apiKey: { mode: "permissive", keys: [] } },
      });
      assert.deepEqual(config.policies?.[0].target, {
        route: { namespace: "internal", name: "llm:request" },
      });
      assert.deepEqual(generateAgentGatewayProviderResources(configuredProviders), expectedProviders);
      assert.deepEqual(generateAgentGatewayModelResources(configuredProviders), expectedModels);
      assert.ok(!JSON.stringify(config).includes('"allowedModels"'));
      assert.ok(!JSON.stringify(config).includes('"budgets"'));
    }

    for (const storage of ["file", "prepare-database", "database"] as const) {
      const config = generateAgentGatewayBootstrapConfig(configuredProviders, storage, "routes");
      assert.ok(!("llm" in config));
      assert.ok(!JSON.stringify(config).includes('"apiKey"'));
    }
  });

  it("maps only local-medium to Qwen4 through the unchanged Vulkan provider", () => {
    const stack = parse(readFileSync("programs/agent-gateway/Pulumi.pantheon.yaml", "utf8"));
    const configuredProviders: AgentGatewayProviderConfig[] = stack.config["agent-gateway:providers"];
    const vulkan = configuredProviders.find(({ name }) => name === "llama-cpp-vulkan");
    assert.ok(vulkan);
    assert.deepEqual(vulkan.provider, { host: "vulkan-lan.holdenitdown.net", port: 8000, openai: {} });
    assert.deepEqual(vulkan.policies, aliases(mediumAliases));
    assert.deepEqual(generateAgentGatewayModelResources([vulkan]), [{
      id: "local-medium",
      value: {
        id: "local-medium",
        name: "local-medium",
        provider: { reference: "llama-cpp-vulkan" },
        params: { model: "qwen4-35b-a3b" },
      },
    }]);
    assert.ok(!generateAgentGatewayModelResources(configuredProviders).some(({ id }) => id === "local-fast"));
  });

  it("preserves Codex wildcard routing and exact aliases while opting Pantheon into the built-in catalog", () => {
    const stack = parse(readFileSync("programs/agent-gateway/Pulumi.pantheon.yaml", "utf8"));
    const configuredProviders: AgentGatewayProviderConfig[] = stack.config["agent-gateway:providers"];
    const codex = configuredProviders.find(({ name }) => name === "codex");
    const originalCodex = providers.find(({ name }) => name === "codex");
    assert.ok(codex);
    assert.ok(originalCodex);
    const codexAliases = {
      dreamer: "gpt-6.2-astra",
      workhorse: "gpt-6.2-sol",
      turbo: "gpt-6-luna",
    };
    assert.deepEqual(codex.provider, originalCodex.provider);
    assert.deepEqual(codex.policies, {
      ai: { routes: defaultRoutes, modelPrefix: "codex/", modelAliases: codexAliases },
    });
    assert.deepEqual(
      generateAgentGatewayProviderResources([codex]),
      generateAgentGatewayProviderResources([originalCodex])
    );
    assert.deepEqual(generateAgentGatewayModelResources([codex]), [
      ...generateAgentGatewayModelResources([originalCodex]),
      ...Object.entries(codexAliases).map(([id, model]) => ({
        id,
        value: { id, name: id, provider: { reference: "codex" }, params: { model } },
      })),
    ]);
    assert.equal(generateAgentGatewayProviderResources(configuredProviders).length, 12);
    assert.equal(generateAgentGatewayModelResources(configuredProviders).length, 22);
    const bootstrap = generateAgentGatewayBootstrapConfig(configuredProviders, "database", "first-class",
      [], undefined, undefined, { modelDiscovery: stack.config["agent-gateway:modelDiscovery"] });
    assert.deepEqual(bootstrap.llm, {
      gateways: ["default"], discovery: "catalog", models: [], policies: { apiKey: { mode: "permissive", keys: [] } },
    });
    assert.ok(!("modelCatalog" in bootstrap.config));
    assert.ok(!JSON.stringify(bootstrap).includes('"budgets"'));
    assert.ok(configuredProviders.every((provider) => !("modelPricing" in provider)));
    assert.throws(() => generateAgentGatewayProviderResources([{ ...codex, upstreamFormats: undefined }]),
      /Invalid custom provider override/);
    const routes = generateAgentGatewayRouteResources([codex], "database", "routes");
    assertPrefix(routes[0].value, "codex/");
    assertAliases(routes[0].value, codexAliases);
  });

  it("renders native Bifrost providers with gateway-held credentials and MCP injection disabled", () => {
    const stack = parse(readFileSync("programs/agent-gateway/Pulumi.pantheon.yaml", "utf8"));
    const configuredProviders: AgentGatewayProviderConfig[] = stack.config["agent-gateway:providers"].map(
      (provider: AgentGatewayProviderConfig & { envVar?: string }) => ({ ...provider, credentialEnvVar: provider.envVar })
    );
    const bifrost = configuredProviders.filter(({ name }) => name.startsWith("bifrost"));
    const providerValues = Object.fromEntries(
      generateAgentGatewayProviderResources(bifrost).map(({ id, value }) => [id, value])
    );
    const shared = {
      apiKey: "$BIFROST_API_KEY",
      defaults: { tls: { hostname: "gateway.skysquid.net" }, requestHeaders: { set: { "x-bf-mcp-include-clients": "none" } } },
    };
    assert.deepEqual(providerValues, {
      "bifrost-anthropic": {
        name: "bifrost-anthropic",
        provider: "anthropic",
        params: { apiKey: shared.apiKey, baseUrl: "https://gateway.skysquid.net:443/anthropic/v1" },
        defaults: { transformation: { model: 'llmRequest.model.stripPrefix("bifrost-anthropic/")' }, ...shared.defaults },
      },
      bifrost: {
        name: "bifrost",
        provider: { custom: { formats: [{ type: "responses" }, { type: "completions" }], providerOverride: "openai" } },
        params: { apiKey: shared.apiKey, baseUrl: "https://gateway.skysquid.net:443/openai/v1" },
        defaults: { transformation: { model: 'llmRequest.model.stripPrefix("bifrost/")' }, ...shared.defaults },
      },
    });
    assert.deepEqual(generateAgentGatewayModelResources(bifrost).map(({ id }) => id), ["bifrost-anthropic/*", "bifrost/*"]);
    assert.deepEqual(generateAgentGatewayRouteResources(configuredProviders, "database", "first-class"), [{
      id: "bifrost-models",
      value: {
        name: "bifrost-models",
        gateways: ["default"],
        matches: [{ path: { exact: "/bifrost/v1/models" }, method: "GET" }],
        policies: {
          timeout: { requestTimeout: "600s" },
          urlRewrite: { path: { full: "/openai/v1/models" } },
          backendAuth: { key: { value: { file: "/var/run/agent-gateway/credentials/BIFROST_API_KEY" } } },
          backendTLS: { hostname: "gateway.skysquid.net" },
        },
        backends: [{ host: "gateway.skysquid.net:443" }],
      },
    }]);

    for (const mode of ["routes", "prepare-first-class"] as const) {
      assert.throws(() => validateAgentGatewayModels(bifrost, [], mode), /request headers, and model routes require first-class/);
    }
    const [anthropicBifrost] = bifrost;
    assert.throws(() => generateAgentGatewayProviderResources([{
      ...anthropicBifrost, exposeModels: false,
    }]), /Invalid model route/);
    for (const basePath of ["anthropic/v1", "/anthropic/v1/", "/a b", 1]) {
      assert.throws(() => generateAgentGatewayProviderResources([{
        ...anthropicBifrost, provider: { ...anthropicBifrost.provider, basePath },
      }]), /Invalid base path/);
    }
    assert.throws(() => generateAgentGatewayProviderResources([{
      ...anthropicBifrost, provider: { anthropic: {}, basePath: "/anthropic/v1" },
    }]), /Invalid base path/);
    assert.throws(() => generateAgentGatewayProviderResources([{
      ...anthropicBifrost, requestHeaders: { "bad header": "none" },
    }]), /Invalid request headers/);
  });

  it("pins the standalone chart and production Gateway parent", () => {
    assert.deepEqual(HELM_CHARTS.AGENTGATEWAY_STANDALONE, {
      chart: "oci://cr.agentgateway.dev/charts/agentgateway-standalone",
      version: "v1.7.0",
    });
    assert.equal(AGENT_GATEWAY_NAME, "default-gateway");
    assert.equal(AGENT_GATEWAY_NAMESPACE, "ingress");
  });

  it("renders internal embedding targets, equal-priority virtual selection, and narrowly scoped retry", () => {
    const config = parse(readFileSync("programs/agent-gateway/Pulumi.pantheon.yaml", "utf8")).config;
    const configuredProviders: AgentGatewayProviderConfig[] = config["agent-gateway:providers"].map(
      (provider: AgentGatewayProviderConfig & { envVar?: string }) => ({ ...provider, credentialEnvVar: provider.envVar })
    );
    const virtualModels: AgentGatewayVirtualModelConfig[] = config["agent-gateway:virtualModels"];
    const retry: AgentGatewayRequestRetry = config["agent-gateway:requestRetry"];
    validateAgentGatewayModels(configuredProviders, virtualModels, "first-class");
    const concrete = generateAgentGatewayModelResources(configuredProviders);
    for (const [name, reference] of [["local-embedding-athena", "vllm-local-embedding"], ["local-embedding-vulkan", "vllm-vulkan-embedding"]]) {
      assert.deepEqual(concrete.find(({ id }) => id === name), {
        id: name,
        value: {
          id: name, name, provider: { reference }, params: { model: "Qwen/Qwen3-Embedding-0.6B" },
          visibility: "internal", health: { eviction: { consecutiveFailures: 1, duration: "30s" } },
        },
      });
    }
    const previousAlias = generateAgentGatewayModelResources(providers).find(({ id }) => id === "local-embedding");
    assert.ok(!concrete.some(({ id }) => id === "local-embedding"));
    assert.equal(virtualModels.find(({ name }) => name === "local-embedding")?.retainConcreteAlias, undefined);
    assert.deepEqual(generateAgentGatewayVirtualModelResources(configuredProviders, virtualModels).filter(({ id }) => id === "local-embedding"), [{
      id: "local-embedding",
      value: { name: "local-embedding", routing: { failover: { targets: [
        { model: "local-embedding-athena", priority: 0 }, { model: "local-embedding-vulkan", priority: 0 },
      ] } } },
    }]);
    const stagedProviders = configuredProviders.map((provider) => {
      if (provider.name !== "vllm-local-embedding") return provider;
      const ai = provider.policies!.ai as Record<string, unknown>;
      const modelAliases = {
        "local-embedding": "Qwen/Qwen3-Embedding-0.6B",
        ...ai.modelAliases as Record<string, string>,
      };
      return { ...provider, policies: { ...provider.policies, ai: { ...ai, modelAliases } } };
    });
    const stagedVirtualModels = virtualModels.map((virtual) => virtual.name === "local-embedding"
      ? { ...virtual, retainConcreteAlias: true } : virtual);
    const stagedConcrete = generateAgentGatewayModelResources(stagedProviders);
    assert.equal(JSON.stringify(stagedConcrete.find(({ id }) => id === "local-embedding")), JSON.stringify(previousAlias));
    assert.equal(stagedConcrete.length, 23);
    assert.equal(concrete.length, 22);
    assert.deepEqual(concrete, stagedConcrete.filter(({ id }) => id !== "local-embedding"));
    assert.deepEqual(
      generateAgentGatewayVirtualModelResources(stagedProviders, stagedVirtualModels),
      generateAgentGatewayVirtualModelResources(configuredProviders, virtualModels)
    );
    const vulkan = generateAgentGatewayProviderResources(configuredProviders).find(({ id }) => id === "vllm-vulkan-embedding");
    assert.deepEqual(vulkan?.value, {
      name: "vllm-vulkan-embedding", provider: { custom: { formats: [{ type: "embeddings" }] } }, params: { baseUrl: "http://vulkan-lan.holdenitdown.net:8001/v1" },
    });
    assert.deepEqual(
      generateAgentGatewayProviderResources(configuredProviders.filter(({ name }) =>
        !["vllm-vulkan-embedding", "llama-cpp-vulkan-small", "bifrost", "bifrost-anthropic"].includes(name))),
      generateAgentGatewayProviderResources(providers.filter(({ name }) => name !== "bifrost"))
    );
    const bootstrap = generateAgentGatewayBootstrapConfig(configuredProviders, "database", "first-class", [], undefined, retry, {
      responseIdleTimeout: config["agent-gateway:responseIdleTimeout"],
      accessLogDatabaseLlm: config["agent-gateway:accessLogDatabaseLlm"],
    });
    assert.deepEqual(bootstrap.frontendPolicies.accessLog, { database: { llm: "metadata" } });
    assert.equal(bootstrap.config.connectionTerminationDeadline, "600s");
    assert.deepEqual(bootstrap.policies, [{
      name: { namespace: "internal", name: "llm-request-timeout" },
      target: { route: { namespace: "internal", name: "llm:request" } },
      policy: { timeout: { requestTimeout: "600s", responseIdleTimeout: "120s" } },
    }, {
      name: { namespace: "internal", name: "llm-request-retry" },
      target: { route: { namespace: "internal", name: "llm:request" } },
      policy: { retry: {
          attempts: 1, codes: [500, 502, 503, 504], backoff: "100ms",
          precondition: 'request.method == "POST" && request.path == "/v1/embeddings" && has(llm.requestModel) && llm.requestModel == "local-embedding"',
        },
      },
    }]);
    assert.ok(bootstrap.policies?.every(({ policy }) => Object.keys(policy).length === 1));
    assert.equal(new Set(bootstrap.policies?.map(({ name }) => `${name.namespace}/${name.name}`)).size, 2);
    const legacy = generateAgentGatewayBootstrapConfig(configuredProviders, "file", "routes", [], undefined, undefined, {
      responseIdleTimeout: "120s",
    });
    assert.ok(!("accessLog" in legacy.frontendPolicies));
    assert.ok(!("policies" in legacy));
    assert.ok(legacy.routes?.length);
    assert.ok(legacy.routes.every(({ policies }) =>
      policies.timeout.requestTimeout === "600s" && !("responseIdleTimeout" in policies.timeout)));
    assert.deepEqual(generateAgentGatewayRouteResources(configuredProviders, "database", "first-class").map(({ id }) => id),
      ["bifrost-models"]);
    assert.deepEqual(generateAgentGatewayRouteResources(providers, "database", "first-class"), []);
    assert.ok(concrete.filter(({ id }) => !id.startsWith("local-embedding-") && !id.startsWith("local-small-")).every(({ value }: any) => !value.health && !value.visibility));
    for (const mode of ["routes", "prepare-first-class"] as const) {
      assert.throws(() => validateAgentGatewayModels(configuredProviders, virtualModels, mode), /require first-class/);
    }
  });

  it("renders local-small on Mars only", () => {
    const config = parse(readFileSync("programs/agent-gateway/Pulumi.pantheon.yaml", "utf8")).config;
    const configuredProviders: AgentGatewayProviderConfig[] = config["agent-gateway:providers"];
    const virtualModels: AgentGatewayVirtualModelConfig[] = config["agent-gateway:virtualModels"];
    validateAgentGatewayModels(configuredProviders, virtualModels, "first-class");
    const concrete = generateAgentGatewayModelResources(configuredProviders);
    const providerResources = generateAgentGatewayProviderResources(configuredProviders);
    assert.equal(configuredProviders.length, 12);
    assert.equal(new Set(configuredProviders.map(({ name }) => name)).size, 12);
    assert.equal(providerResources.length, 12);
    assert.equal(concrete.length, 22);
    assert.equal(new Set(concrete.map(({ id }) => id)).size, concrete.length);
    const retainedSmall = concrete.find(({ id }) => id === "local-small");
    assert.deepEqual(retainedSmall, {
      id: "local-small",
      value: {
        id: "local-small", name: "local-small", provider: { reference: "llama-cpp-local-small" },
        params: { model: "ternary-bonsai-2.5-27b-heretic" },
      },
    });
    assert.equal(virtualModels.find(({ name }) => name === "local-small")?.retainConcreteAlias, true);
    const finalProviders = configuredProviders.map((provider) => {
      if (provider.name !== "llama-cpp-local-small") return provider;
      const ai = provider.policies!.ai as Record<string, unknown>;
      const { "local-small": retained, ...modelAliases } = ai.modelAliases as Record<string, string>;
      assert.equal(retained, "ternary-bonsai-2.5-27b-heretic");
      return { ...provider, policies: { ...provider.policies, ai: { ...ai, modelAliases } } };
    });
    const finalVirtualModels = virtualModels.map(({ retainConcreteAlias, ...virtual }) => virtual);
    validateAgentGatewayModels(finalProviders, finalVirtualModels, "first-class");
    const finalConcrete = generateAgentGatewayModelResources(finalProviders);
    assert.equal(finalConcrete.length, 21);
    assert.deepEqual(finalConcrete, concrete.filter(({ id }) => id !== "local-small"));
    assert.deepEqual(generateAgentGatewayVirtualModelResources(finalProviders, finalVirtualModels),
      generateAgentGatewayVirtualModelResources(configuredProviders, virtualModels));
    assert.deepEqual(generateAgentGatewayVirtualModelResources(configuredProviders, virtualModels).find(({ id }) => id === "local-small"), {
      id: "local-small",
      value: { name: "local-small", routing: { failover: { targets: [
        { model: "local-small-mars", priority: 0 },
      ] } } },
    });
    assert.deepEqual(concrete.find(({ id }) => id === "local-small-mars"), {
      id: "local-small-mars",
      value: {
        id: "local-small-mars", name: "local-small-mars", provider: { reference: "llama-cpp-local-small" },
        params: { model: "ternary-bonsai-2.5-27b-heretic" },
        visibility: "internal", health: { eviction: { consecutiveFailures: 1, duration: "30s" } },
      },
    });
    assert.deepEqual(providerResources.find(({ id }) => id === "llama-cpp-local-small")?.value, {
      name: "llama-cpp-local-small",
      provider: { custom: { formats: [{ type: "completions" }] } },
      params: { baseUrl: "http://qwen3-8-27b-llama-cpp.llama-cpp.svc.cluster.local:8000/v1" },
    });
    assert.ok(!concrete.some(({ id }) => id === "local-small-vulkan"));
    assert.ok(!providerResources.some(({ id }) => id === "llama-cpp-vulkan-small"));
    const publicLocalIds = [
      ...finalConcrete.filter(({ id, value }: any) => id.startsWith("local-") && value.visibility !== "internal").map(({ id }) => id),
      ...generateAgentGatewayVirtualModelResources(configuredProviders, virtualModels).map(({ id }) => id),
    ];
    assert.deepEqual(publicLocalIds.sort(), ["local-embedding", "local-medium", "local-small"]);
  });

  it("rejects invalid virtual targets, duplicate targets, aliases, and unknown model settings", () => {
    assert.throws(() => validateAgentGatewayModels(providers, [{ name: "balanced", targets: [] }]), /requires targets/);
    assert.throws(() => validateAgentGatewayModels(providers, [{ name: "balanced", targets: [{ model: "missing", priority: 0 }] }]), /Invalid virtual model target/);
    const target = { model: "local-embedding", priority: 0 };
    assert.throws(() => validateAgentGatewayModels(providers, [{ name: "balanced", targets: [target, target] }]), /Duplicate virtual model target/);
    assert.throws(() => validateAgentGatewayModels(providers, [{ name: "local-small", targets: [target] }]), /alias collision/);
    assert.throws(() => validateAgentGatewayModels(providers, [{ name: "local-small", targets: [target], retainConcreteAlias: false }]), /alias collision/);
    assert.throws(() => validateAgentGatewayModels(providers, [{ name: "missing", targets: [target], retainConcreteAlias: true }]), /Missing retained concrete model alias/);
    const retained = { name: "local-embedding", targets: [target], retainConcreteAlias: true };
    assert.throws(() => validateAgentGatewayModels(providers, [retained, retained]), /alias collision/);
    const shadowedProviders = providers.map((provider) => provider.name === "codex"
      ? { ...provider, policies: { ai: { routes: defaultRoutes, modelPrefix: "codex/", modelAliases: { "codex/test": "test" } } } }
      : provider);
    assert.throws(() => validateAgentGatewayModels(shadowedProviders, [{ name: "codex/test", targets: [target], retainConcreteAlias: true }]), /alias collision/);
    assert.throws(() => validateAgentGatewayModels(providers, [{ name: "codex/test", targets: [target] }]), /alias collision/);
    assert.throws(() => validateAgentGatewayModels(providers, [{ name: "balanced", targets: [target] }, { name: "balanced", targets: [target] }]), /alias collision/);
    assert.throws(() => validateAgentGatewayModels(providers, [{ name: "balanced", targets: [{ ...target, priority: -1 }] }]), /Invalid virtual model priority/);
    assert.throws(() => generateAgentGatewayModelResources([...providers, providers[7]]), /alias collision/);
    assert.throws(() => generateAgentGatewayModelResources([{ ...providers[7], modelSettings: { missing: { visibility: "internal" } } }]), /Unknown model settings alias/);
  });

  (process.env.AGENT_GATEWAY_VALIDATION_BINARY ? it : it.skip)("validates separate policies with a supplied pinned executable", () => {
    const version = spawnSync(process.env.AGENT_GATEWAY_VALIDATION_BINARY!, ["-V"], { encoding: "utf8", timeout: 10_000 });
    assert.equal(version.status, 0, String(version.stderr));
    assert.equal(String(version.stdout).trim(), "1.7.0");
    const config = parse(readFileSync("programs/agent-gateway/Pulumi.pantheon.yaml", "utf8")).config;
    const configuredProviders: AgentGatewayProviderConfig[] = config["agent-gateway:providers"].map(
      (provider: AgentGatewayProviderConfig & { envVar?: string }) => ({ ...provider, credentialEnvVar: provider.envVar })
    );
    const retry: AgentGatewayRequestRetry = config["agent-gateway:requestRetry"];
    const bootstrap = generateAgentGatewayBootstrapConfig(configuredProviders, "database", "first-class",
      config["agent-gateway:modelExtractionExclusionPaths"], undefined, retry, {
        modelDiscovery: config["agent-gateway:modelDiscovery"],
        responseIdleTimeout: config["agent-gateway:responseIdleTimeout"],
        accessLogDatabaseLlm: config["agent-gateway:accessLogDatabaseLlm"],
      });
    const candidate = {
      ...bootstrap,
      llm: {
        ...bootstrap.llm,
        providers: generateAgentGatewayProviderResources(configuredProviders).map(({ value }) => value),
        models: generateAgentGatewayModelResources(configuredProviders).map(({ value }) => value),
        virtualModels: generateAgentGatewayVirtualModelResources(configuredProviders,
          config["agent-gateway:virtualModels"]).map(({ value }) => value),
      },
    };
    const validate = (value: unknown): ReturnType<typeof spawnSync> => spawnSync(
      process.env.AGENT_GATEWAY_VALIDATION_BINARY!, ["--validate-only", "-c", JSON.stringify(value)], {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          OPENAI_API_KEY: "synthetic-validation",
          ANTHROPIC_API_KEY: "synthetic-validation",
          CHUTES_API_KEY: "synthetic-validation",
          CEREBRAS_API_KEY: "synthetic-validation",
          BIFROST_API_KEY: "synthetic-validation",
        },
      }
    );
    const combined = validate({
      ...candidate,
      policies: [{ ...bootstrap.policies![0], policy: { ...bootstrap.policies![0].policy, retry } }],
    });
    assert.notEqual(combined.status, 0);
    assert.match(String(combined.stderr), /'policies' must contain exactly 1 policy/);
    const separate = validate(candidate);
    assert.equal(separate.status, 0, String(separate.stderr));
    assert.match(String(separate.stdout), /Configuration is valid!/);
    const legacy = validate(generateAgentGatewayBootstrapConfig(configuredProviders, "file", "routes"));
    assert.equal(legacy.status, 0, String(legacy.stderr));
  });

  it("normalizes chart labels and matching selectors", () => {
    const workloadLabels = {
      "app.kubernetes.io/name": "agent-gateway",
      "app.kubernetes.io/instance": "agent-gateway",
      "app.kubernetes.io/component": "llm-gateway",
      "app.kubernetes.io/part-of": "agent-gateway",
      "app.kubernetes.io/managed-by": "pulumi",
      "rholden.dev/workload-layer": "application",
    };
    const transformed = applyAgentGatewayChartResource(
      "kubernetes:apps/v1:Deployment",
      {
        metadata: {
          name: "agentgateway-standalone",
          labels: { "helm.sh/chart": "agentgateway-standalone-v1.7.0" },
          annotations: {
            "example.com/identity": "agent-gateway-standalone",
            "example.com/component": "standalone",
          },
        },
        spec: {
          selector: { matchLabels: { "app.kubernetes.io/component": "standalone" } },
          template: {
            metadata: {
              labels: { "app.kubernetes.io/name": "agentgateway-standalone" },
              annotations: { "example.com/identity": "agentgateway-standalone" },
            },
            spec: {
              serviceAccountName: "agentgateway-standalone",
              containers: [{
                name: "agentgateway-standalone",
                volumeMounts: [{ name: "agentgateway-standalone-config", mountPath: "/config" }],
                env: [{
                  name: "UPSTREAM_IDENTITY",
                  value: "agentgateway-standalone",
                }, {
                  name: "SECRET_VALUE",
                  valueFrom: { secretKeyRef: { name: "agent-gateway-standalone-env", key: "value" } },
                }],
              }],
              volumes: [{
                name: "agentgateway-standalone-config",
                configMap: { name: "agentgateway-standalone-config" },
              }],
            },
          },
        },
      },
      workloadLabels
    );
    assert.equal(transformed.spec.template.spec.terminationGracePeriodSeconds, AGENT_GATEWAY_TERMINATION_GRACE_PERIOD_SECONDS);
    assert.equal(transformed.metadata.labels["helm.sh/chart"], "agent-gateway-v1.7.0");
    assert.equal(transformed.metadata.labels["app.kubernetes.io/managed-by"], "pulumi");
    assert.equal(transformed.metadata.name, "agent-gateway");
    assert.equal(transformed.metadata.annotations["example.com/identity"], "agent-gateway");
    assert.equal(transformed.metadata.annotations["example.com/component"], "llm-gateway");
    assert.deepEqual(transformed.spec.selector.matchLabels, {
      "app.kubernetes.io/name": "agent-gateway",
      "app.kubernetes.io/instance": "agent-gateway",
      "app.kubernetes.io/component": "llm-gateway",
    });
    assert.deepEqual(transformed.spec.template.metadata.labels, workloadLabels);
    assert.equal(
      transformed.spec.template.metadata.annotations["example.com/identity"],
      "agent-gateway"
    );
    assert.equal(transformed.spec.template.spec.serviceAccountName, "agent-gateway");
    assert.equal(transformed.spec.template.spec.containers[0].name, "agent-gateway");
    assert.equal(transformed.spec.template.spec.containers[0].volumeMounts[0].name, "agent-gateway-config");
    assert.equal(transformed.spec.template.spec.volumes[0].name, "agent-gateway-config");
    assert.equal(transformed.spec.template.spec.volumes[0].configMap.name, "agent-gateway-config");
    assert.equal(
      transformed.spec.template.spec.containers[0].env[1].valueFrom.secretKeyRef.name,
      "agent-gateway-env"
    );
    assert.equal(
      transformed.spec.template.spec.containers[0].env[0].value,
      "agentgateway-standalone"
    );
    assert.equal(AGENT_GATEWAY_REPLICAS, 2);

    const service = applyAgentGatewayChartResource(
      "kubernetes:core/v1:Service",
      {
        metadata: { labels: { "app.kubernetes.io/name": "agentgateway-standalone" } },
        spec: { selector: { "app.kubernetes.io/component": "standalone" } },
      },
      workloadLabels
    );
    assert.deepEqual(service.spec.selector, transformed.spec.selector.matchLabels);
    assert.ok(!JSON.stringify(service).includes("standalone"));

    const configMap = applyAgentGatewayChartResource(
      "kubernetes:core/v1:ConfigMap",
      {
        metadata: { name: "agentgateway-standalone-config" },
        data: { "config.yaml": "provider: agentgateway-standalone\nmode: standalone\n" },
      },
      workloadLabels
    );
    assert.equal(configMap.metadata.name, "agent-gateway-config");
    assert.equal(configMap.metadata.annotations["pulumi.com/patchForce"], "true");
    assert.equal(
      configMap.data["config.yaml"],
      "provider: agentgateway-standalone\nmode: standalone\n"
    );

    const references = applyAgentGatewayChartResource(
      "kubernetes:example.dev/v1:Example",
      {
        metadata: { name: "agent-gateway-standalone-references" },
        spec: {
          parentRefs: [{ name: "agentgateway-standalone" }],
          backendRefs: [{ name: "agent-gateway-standalone" }],
          targetRefs: [{ name: "standalone" }],
          provider: { name: "agentgateway-standalone" },
        },
      },
      workloadLabels
    );
    assert.deepEqual(references.spec.parentRefs, [{ name: "agent-gateway" }]);
    assert.deepEqual(references.spec.backendRefs, [{ name: "agent-gateway" }]);
    assert.deepEqual(references.spec.targetRefs, [{ name: "agent-gateway" }]);
    assert.equal(references.spec.provider.name, "agentgateway-standalone");
  });

  it("bootstraps the CloudNativePG database and owner", () => {
    const transformed = applyAgentGatewayDatabaseBootstrap(
      CLOUD_NATIVE_PG_CLUSTER_RESOURCE_TOKEN,
      { kind: "Cluster", spec: { instances: 1 } },
      {
        "app.kubernetes.io/name": "agent-gateway-postgres",
        "rholden.dev/workload-layer": "data",
      }
    );
    assert.deepEqual(transformed.spec.bootstrap.initdb, {
      database: "agentgateway",
      owner: "agentgateway",
    });
    assert.equal(transformed.spec.instances, 1);
    assert.deepEqual(transformed.spec.inheritedMetadata.labels, {
      "app.kubernetes.io/name": "agent-gateway-postgres",
      "rholden.dev/workload-layer": "data",
    });
    const unrelated = { kind: "Service", spec: { ports: [] } };
    assert.equal(
      applyAgentGatewayDatabaseBootstrap("kubernetes:core/v1:Service", unrelated),
      unrelated
    );
  });

  it("registers the database, chart, route, and outputs", async () => {
    const resources: pulumi.runtime.MockResourceArgs[] = [];
    const labels = {
      "app.kubernetes.io/name": "agent-gateway-postgres",
      "rholden.dev/workload-layer": "data",
    };
    pulumi.runtime.setMocks({
      newResource: (args: pulumi.runtime.MockResourceArgs) => {
        resources.push(args);
        return {
          id: args.id ?? `${args.name}-id`,
          state: args.type === "kubernetes:core/v1:Secret"
            ? {
                ...args.inputs,
                data: {
                  username: Buffer.from("agentgateway").toString("base64"),
                  password: Buffer.from("synthetic").toString("base64"),
                  dbname: Buffer.from("agentgateway").toString("base64"),
                },
              }
            : args.inputs,
        };
      },
      call: (args: pulumi.runtime.MockCallArgs) => args.inputs,
    }, "agent-gateway-test", "test", false);

    await pulumi.runtime.runInPulumiStack(async () => {
      const database = new PostgreSQLModule("agent-gateway-postgres", {
        namespace: "agentgateway-system",
        workloadLabels: labels,
        implementation: PostgreSQLImplementation.CLOUDNATIVE_PG,
        instances: 1,
        storage: { size: "10Gi" },
      }, {
        transformations: [(resourceArgs) => {
          const props = applyAgentGatewayDatabaseBootstrap(
            resourceArgs.type,
            resourceArgs.props,
            labels
          );
          return props === resourceArgs.props
            ? undefined
            : { props, opts: resourceArgs.opts };
        }],
      });
      assert.ok("cluster" in database.instance);
      await (database.instance.cluster.id as unknown as { promise(): Promise<string> }).promise();

      const gateway = new AgentGateway("agent-gateway", {
        namespace: "agentgateway-system",
        workloadLabels: {
          "app.kubernetes.io/name": "agent-gateway",
          "rholden.dev/workload-layer": "application",
        },
        hostname: "agent-gateway.holdenitdown.net",
        providers,
        databaseUrl: pulumi.secret("postgresql://agentgateway:$DATABASE_PASSWORD@postgres:5432/agentgateway"),
        routeStorageMode: "prepare-database",
        routingRepresentationMode: "routes",
        modelExtractionExclusionPaths: [
          "/v1/audio/transcriptions",
          "/v1/audio/speech",
        ],
      });
      await (gateway.httpRoute.id as unknown as { promise(): Promise<string> }).promise();
      assert.ok(gateway.routeResources);
      await (gateway.routeResources.id as unknown as { promise(): Promise<string> }).promise();

      const fileGateway = new AgentGateway("agent-gateway-file", {
        namespace: "agentgateway-system",
        hostname: "agent-gateway.holdenitdown.net",
        providers,
        databaseUrl: pulumi.secret("postgresql://agentgateway:$DATABASE_PASSWORD@postgres:5432/agentgateway"),
        routeStorageMode: "file",
        routingRepresentationMode: "routes",
      });
      await (fileGateway.httpRoute.id as unknown as { promise(): Promise<string> }).promise();
      assert.equal(fileGateway.routeResources, undefined);

      const databaseGateway = new AgentGateway("agent-gateway-database", {
        namespace: "agentgateway-system",
        hostname: "agent-gateway.holdenitdown.net",
        providers,
        databaseUrl: pulumi.secret("postgresql://agentgateway:$DATABASE_PASSWORD@postgres:5432/agentgateway"),
        routeStorageMode: "database",
        routingRepresentationMode: "routes",
      });
      assert.ok(databaseGateway.routeResources);
      await (databaseGateway.routeResources.id as unknown as { promise(): Promise<string> }).promise();

      const firstClassGateway = new AgentGateway("agent-gateway-first-class", {
        namespace: "agentgateway-system",
        hostname: "agent-gateway.holdenitdown.net",
        providers,
        databaseUrl: pulumi.secret("postgresql://agentgateway:$DATABASE_PASSWORD@postgres:5432/agentgateway"),
        routeStorageMode: "database",
        routingRepresentationMode: "prepare-first-class",
      });
      assert.ok(firstClassGateway.providerResources);
      assert.ok(firstClassGateway.modelResources);
      assert.ok(firstClassGateway.routeResources);
      await (firstClassGateway.routeResources.id as unknown as { promise(): Promise<string> }).promise();

      const activeFirstClassGateway = new AgentGateway("agent-gateway-active-first-class", {
        namespace: "agentgateway-system",
        hostname: "agent-gateway.holdenitdown.net",
        providers,
        databaseUrl: pulumi.secret("postgresql://agentgateway:$DATABASE_PASSWORD@postgres:5432/agentgateway"),
        routeStorageMode: "database",
        routingRepresentationMode: "first-class",
      });
      assert.ok(activeFirstClassGateway.routeResources);
      await (activeFirstClassGateway.routeResources.id as unknown as { promise(): Promise<string> }).promise();

      const stackConfig = parse(readFileSync("programs/agent-gateway/Pulumi.pantheon.yaml", "utf8")).config;
      const balancedGateway = new AgentGateway("agent-gateway-balanced", {
        namespace: "agentgateway-system",
        hostname: "agent-gateway.holdenitdown.net",
        providers: stackConfig["agent-gateway:providers"].map(({ envVar, ...provider }: AgentGatewayProviderConfig & { envVar?: string }) =>
          envVar ? { ...provider, credentialEnvVar: envVar, secret: { value: pulumi.secret("synthetic") } } : provider),
        virtualModels: stackConfig["agent-gateway:virtualModels"],
        requestRetry: stackConfig["agent-gateway:requestRetry"],
        modelDiscovery: stackConfig["agent-gateway:modelDiscovery"],
        responseIdleTimeout: stackConfig["agent-gateway:responseIdleTimeout"],
        accessLogDatabaseLlm: stackConfig["agent-gateway:accessLogDatabaseLlm"],
        databaseUrl: pulumi.secret("postgresql://agentgateway:synthetic@postgres:5432/agentgateway"),
        routeStorageMode: "database",
        routingRepresentationMode: "first-class",
      });
      assert.ok(balancedGateway.virtualModelResources);
      await (balancedGateway.routeResources!.id as unknown as { promise(): Promise<string> }).promise();
      assert.deepEqual(resourceSetOptions.get("agent-gateway-balanced-virtual-models")?.dependsOn, [balancedGateway.modelResources]);
      assert.ok((resourceSetOptions.get("agent-gateway-balanced-routes")?.dependsOn as pulumi.Resource[]).includes(balancedGateway.virtualModelResources));
      assert.equal(resourceSetOptions.get("agent-gateway-balanced-virtual-models")?.parent, balancedGateway);

      const remainder = getDatabaseUrlRemainder(
        pulumi.secret("postgresql://agentgateway:$DATABASE_PASSWORD@postgres:5432/agentgateway")
      );
      assert.equal(
        await (remainder as unknown as { promise(): Promise<string> }).promise(),
        "agentgateway:$DATABASE_PASSWORD@postgres:5432/agentgateway"
      );
      assert.equal(await pulumi.isSecret(remainder), true);
      assert.equal(
        await (gateway.gatewayName as unknown as { promise(): Promise<string> }).promise(),
        "default-gateway"
      );
      assert.equal(
        await (gateway.gatewayNamespace as unknown as { promise(): Promise<string> }).promise(),
        "ingress"
      );
      assert.deepEqual(gateway.backendNames, providers.map((providerConfig) => providerConfig.name));
      assert.equal(
        await (gateway.getHttpRouteUrl() as unknown as { promise(): Promise<string> }).promise(),
        "https://agent-gateway.holdenitdown.net"
      );
      assert.equal(
        await (gateway.getAdminUiUrl() as unknown as { promise(): Promise<string> }).promise(),
        "https://agent-gateway.holdenitdown.net/ui/"
      );
    });

    const cluster = resources.find((resource) => resource.type === CLOUD_NATIVE_PG_CLUSTER_RESOURCE_TOKEN);
    assert.ok(cluster);
    assert.deepEqual(cluster.inputs.spec.bootstrap.initdb, {
      database: "agentgateway",
      owner: "agentgateway",
    });
    assert.deepEqual(cluster.inputs.spec.inheritedMetadata.labels, labels);
    assert.equal(cluster.inputs.spec.instances, 1);
    assert.deepEqual(cluster.inputs.spec.storage, { size: "10Gi" });

    const chart = resources.find((resource) =>
      resource.type === "kubernetes:helm.sh/v4:Chart" && resource.name === "agent-gateway-chart"
    );
    assert.ok(chart);
    assert.equal(chart.inputs.chart, HELM_CHARTS.AGENTGATEWAY_STANDALONE.chart);
    assert.equal(chart.inputs.version, HELM_CHARTS.AGENTGATEWAY_STANDALONE.version);
    assert.equal(chart.inputs.name, "agent-gateway");
    assert.equal(chart.inputs.values.fullnameOverride, "agent-gateway");
    assert.equal(chart.inputs.values.mode, "database");
    assert.equal(chart.inputs.values.database.postgres.url, "postgresql://$DATABASE_URL_REMAINDER");
    assert.equal(chart.inputs.values.config.routes.length, 10);
    assert.ok(!("database" in chart.inputs.values.config.config));
    assert.equal(chart.inputs.values.replicaCount, 2);
    assert.equal(chart.inputs.values.gateway.service.type, "ClusterIP");
    assert.equal(chart.inputs.values.gateway.service.ports[0].port, 4000);
    assert.equal(chart.inputs.values.podAnnotations["k8s.grafana.com/instance"], "agent-gateway");

    const component = resources.find((resource) => resource.name === "agent-gateway" &&
      resource.type === "homelab:components:AgentGateway");
    assert.ok(component);

    const secret = resources.find((resource) => resource.type === "kubernetes:core/v1:Secret" &&
      resource.name === "agent-gateway-env");
    assert.ok(secret);
    assert.equal(secret.inputs.metadata.name, "agent-gateway-env");
    const secretStringData = secret.inputs.stringData.value ?? secret.inputs.stringData;
    assert.ok("DATABASE_URL_REMAINDER" in secretStringData);
    assert.ok(!("DATABASE_URL" in secretStringData));

    const pdb = resources.find((resource) =>
      resource.type === "kubernetes:policy/v1:PodDisruptionBudget"
    );
    assert.ok(pdb);
    assert.equal(pdb.name, "agent-gateway-pdb");
    assert.equal(pdb.inputs.metadata.name, "agent-gateway");
    assert.equal(pdb.inputs.spec.maxUnavailable, 1);
    assert.deepEqual(pdb.inputs.spec.selector.matchLabels, {
      "app.kubernetes.io/name": "agent-gateway",
      "app.kubernetes.io/instance": "agent-gateway",
      "app.kubernetes.io/component": "llm-gateway",
    });

    const route = resources.find((resource) =>
      resource.type === "kubernetes:gateway.networking.k8s.io/v1:HTTPRoute"
    );
    assert.ok(route);
    assert.equal(route.name, "agent-gateway-httproute");
    assert.equal(route.inputs.metadata.name, "agent-gateway");
    assert.deepEqual(route.inputs.spec.hostnames, ["agent-gateway.holdenitdown.net"]);
    assert.deepEqual(route.inputs.spec.parentRefs, [{
      group: "gateway.networking.k8s.io",
      kind: "Gateway",
      name: "default-gateway",
      namespace: "ingress",
    }]);
    assert.equal(route.inputs.spec.rules[0].timeouts.request, "600s");
    assert.equal(
      route.inputs.metadata.annotations[EXTERNAL_DNS_HOSTNAME_ANNOTATION],
      "agent-gateway.holdenitdown.net"
    );

    const routeResourceSet = resources.find((resource) => resource.name === "agent-gateway-routes");
    assert.ok(routeResourceSet);
    assert.equal(routeResourceSet.inputs.endpoint, "https://agent-gateway.holdenitdown.net");
    assert.equal(routeResourceSet.inputs.kind, "traffic.route");
    assert.deepEqual(
      routeResourceSet.inputs.resources.map(({ id }: { id: string }) => id),
      providers.map((providerConfig) => `${AGENT_GATEWAY_MIGRATION_ROUTE_PREFIX}${providerConfig.name}`)
    );
    assert.ok(routeResourceSet.inputs.resources.every(
      ({ id, value }: { id: string; value: { name: string } }) => value.name === id
    ));
    assert.ok(!JSON.stringify(routeResourceSet.inputs.resources).includes("synthetic-secret-value"));

    const fileChart = resources.find((resource) => resource.name === "agent-gateway-file-chart");
    assert.ok(fileChart);
    assert.equal(fileChart.inputs.values.mode, "readonly");
    assert.equal(fileChart.inputs.values.config.routes.length, 10);
    assert.ok(!("database" in fileChart.inputs.values));
    assert.ok(!resources.some((resource) => resource.name === "agent-gateway-file-routes"));

    const databaseChart = resources.find((resource) => resource.name === "agent-gateway-database-chart");
    assert.ok(databaseChart);
    assert.equal(databaseChart.inputs.values.mode, "database");
    assert.ok(!("routes" in databaseChart.inputs.values.config));
    const databaseRouteSet = resources.find((resource) => resource.name === "agent-gateway-database-routes");
    assert.ok(databaseRouteSet);
    assert.deepEqual(
      databaseRouteSet.inputs.resources.map(({ id }: { id: string }) => id),
      providers.map(({ name }) => name)
    );

    const firstClassChart = resources.find((resource) => resource.name === "agent-gateway-first-class-chart");
    assert.ok(firstClassChart);
    assert.deepEqual(firstClassChart.inputs.values.config.llm, {
      gateways: ["default"],
      discovery: "disabled",
      models: [],
      policies: { apiKey: { mode: "permissive", keys: [] } },
    });
    assert.deepEqual(firstClassChart.inputs.values.config.policies[0].policy.timeout, { requestTimeout: "600s" });
    assert.ok(!("accessLog" in firstClassChart.inputs.values.config.frontendPolicies));
    const balancedChart = resources.find((resource) => resource.name === "agent-gateway-balanced-chart");
    assert.ok(balancedChart);
    assert.equal(balancedChart.inputs.values.config.llm.discovery, "catalog");
    assert.ok(!("modelCatalog" in balancedChart.inputs.values.config.config));
    assert.deepEqual(balancedChart.inputs.values.config.policies[0].policy.timeout, {
      requestTimeout: "600s", responseIdleTimeout: "120s",
    });
    assert.deepEqual(balancedChart.inputs.values.config.frontendPolicies.accessLog, { database: { llm: "metadata" } });
    assert.deepEqual(balancedChart.inputs.values.extraVolumeMounts, [{
      name: "model-route-credentials", mountPath: "/var/run/agent-gateway/credentials", readOnly: true,
    }]);
    assert.deepEqual(balancedChart.inputs.values.extraVolumes[0].secret.items, [{ key: "BIFROST_API_KEY", path: "BIFROST_API_KEY" }]);
    assert.equal(balancedChart.inputs.values.extraVolumes[0].name, "model-route-credentials");
    assert.ok(!("extraVolumes" in chart.inputs.values));
    const balancedHttpRoute = resources.find((resource) => resource.name === "agent-gateway-balanced-httproute");
    assert.ok(balancedHttpRoute);
    assert.deepEqual(balancedHttpRoute.inputs.spec.rules[0].timeouts, { request: "600s" });
    const firstClassProviders = resources.find((resource) => resource.name === "agent-gateway-first-class-providers");
    const firstClassModels = resources.find((resource) => resource.name === "agent-gateway-first-class-models");
    const firstClassRoutes = resources.find((resource) => resource.name === "agent-gateway-first-class-routes");
    assert.ok(firstClassProviders);
    assert.ok(firstClassModels);
    assert.ok(firstClassRoutes);
    assert.equal(firstClassProviders.inputs.kind, "llm.provider");
    assert.equal(firstClassModels.inputs.kind, "llm.model");
    assert.equal(firstClassRoutes.inputs.kind, "traffic.route");
    assert.equal(firstClassProviders.inputs.resources.length, 10);
    assert.equal(firstClassModels.inputs.resources.length, 16);
    assert.equal(firstClassRoutes.inputs.resources.length, 10);

    const activeFirstClassRoutes = resources.find((resource) =>
      resource.name === "agent-gateway-active-first-class-routes"
    );
    const activeFirstClassProviders = resources.find((resource) =>
      resource.name === "agent-gateway-active-first-class-providers"
    );
    const activeFirstClassModels = resources.find((resource) =>
      resource.name === "agent-gateway-active-first-class-models"
    );
    assert.ok(activeFirstClassRoutes);
    assert.ok(activeFirstClassProviders);
    assert.ok(activeFirstClassModels);
    assert.deepEqual(activeFirstClassRoutes.inputs.resources, []);
    const balancedVirtuals = resources.find((resource) => resource.name === "agent-gateway-balanced-virtual-models");
    assert.ok(balancedVirtuals);
    assert.equal(balancedVirtuals.inputs.kind, "llm.virtualModel");
    assert.deepEqual(balancedVirtuals.inputs.resources.map(({ id }: { id: string }) => id), ["local-embedding", "local-small"]);
    assert.equal(balancedVirtuals.inputs.endpoint, "https://agent-gateway.holdenitdown.net");

    for (const name of [
      "agent-gateway-first-class",
      "agent-gateway-active-first-class",
    ]) {
      const modeChart = resources.find((resource) => resource.name === `${name}-chart`);
      const modeProviders = resources.find((resource) => resource.name === `${name}-providers`);
      const modeModels = resources.find((resource) => resource.name === `${name}-models`);
      assert.ok(modeChart);
      assert.ok(modeProviders);
      assert.ok(modeModels);
      assert.deepEqual(modeChart.inputs.values.config.llm.policies.apiKey, {
        mode: "permissive", keys: [],
      });
      assert.deepEqual(modeProviders.inputs.resources, generateAgentGatewayProviderResources(providers));
      assert.deepEqual(modeModels.inputs.resources, generateAgentGatewayModelResources(providers));
    }
    assert.ok(!resources.some((resource) => resource.inputs.kind === "llm.apiKey"));
    assert.ok(!resources.some((resource) => resource.name === "agent-gateway-database-providers"));
    assert.ok(!resources.some((resource) => resource.name === "agent-gateway-database-models"));

    const programSource = readFileSync("programs/agent-gateway/index.ts", "utf8");
    assert.match(programSource, /new PostgreSQLModule\("agent-gateway-postgres",[\s\S]*?protect: true,/);
    assert.ok(
      programSource.indexOf("parseAgentGatewayRouteStorageMode(config.require")
      < programSource.indexOf("new pulumi.Stash")
    );
    assert.match(
      readFileSync("programs/agent-gateway/Pulumi.pantheon.yaml", "utf8"),
      /agent-gateway:routeStorageMode: database/
    );
    assert.match(
      readFileSync("programs/agent-gateway/Pulumi.pantheon.yaml", "utf8"),
      /agent-gateway:routingRepresentationMode: first-class/
    );
    assert.match(
      readFileSync("src/components/agent-gateway.ts", "utf8"),
      /dependsOn: \[this\.chart, this\.httpRoute, \.\.\.\(this\.modelResources \? \[this\.modelResources\] : \[\]\)/
    );
    assert.match(programSource, /input: pulumi\.secret\(process\.env\[provider\.envVar\] \?\? ""\)/);
    assert.match(
      programSource,
      /stash\.output\.apply\(\(value\) => validateResolvedProviderCredential\(value, provider\.envVar!\)\)/
    );
    assert.ok(resources.every((resource) => !resource.name.includes("standalone")));
  });
});

function provider(
  name: string,
  providerConfig: Record<string, unknown>,
  policies: Record<string, unknown>,
  credentialEnvVar?: string
): AgentGatewayProviderConfig {
  return {
    name,
    provider: providerConfig,
    policies,
    credentialEnvVar,
    ...(credentialEnvVar ? { secret: { value: "synthetic-secret-value" } } : {}),
  };
}

function prefix(
  modelPrefix: string,
  routes: Record<string, string> = defaultRoutes,
  sni?: string
): Record<string, unknown> {
  return {
    ...(sni ? { tls: { sni } } : {}),
    ai: { routes, modelPrefix },
  };
}

function aliases(
  modelAliases: Record<string, string>,
  sni?: string,
  routes: Record<string, string> = {
    "/v1/chat/completions": "Completions",
    "/v1/models": "Models",
    "*": "Passthrough",
  }
): Record<string, unknown> {
  return {
    ...(sni ? { tls: { sni } } : {}),
    ai: { routes, modelAliases },
  };
}

function assertPrefix(route: any, prefixValue: string): void {
  assert.ok(route.matches[0].headers[0].value.regex.includes(prefixValue.replace("/", "\\/")) ||
    route.matches[0].headers[0].value.regex.includes(prefixValue));
  assert.equal(route.backends[0].policies.ai.transformations.model, `llmRequest.model.stripPrefix("${prefixValue}")`);
}

function assertAliases(route: any, expected: Record<string, string>): void {
  assert.deepEqual(route.backends[0].policies.ai.modelAliases, expected);
  for (const alias of Object.keys(expected)) assert.ok(route.matches[0].headers[0].value.regex.includes(alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
}

function normalizeRoutes(routes: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(routes).map(([path, route]) => [path, route.charAt(0).toLowerCase() + route.slice(1)]));
}
