import * as authentik from "@pulumi/authentik";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import * as tls from "@pulumi/tls";
import { validateClients } from "./policy";

export function identity(origin: string, base: string, group: string, mcpCallback: string): {
  env: Record<string, string>;
  secrets: Record<string, pulumi.Output<string>>;
  bindings: authentik.PolicyBinding[];
} {
  const ids = { spa: "recall-spa", mcp: "recall-mcp", submit: "recall-submit" };
  validateClients(Object.values(ids));
  if (!group.trim()) throw new Error("An operator group is required");
  const operators = authentik.getGroupOutput({ name: group });
  const authorization = authentik.getFlowOutput({ slug: "default-provider-authorization-explicit-consent" });
  const invalidation = authentik.getFlowOutput({ slug: "default-provider-invalidation-flow" });
  const key = new tls.PrivateKey("recall-signing", { algorithm: "RSA", rsaBits: 4096 });
  const certificate = new tls.SelfSignedCert("recall-signing", {
    privateKeyPem: key.privateKeyPem, subject: { commonName: "Recall OAuth signing" },
    validityPeriodHours: 87600, allowedUses: ["digital_signature", "key_encipherment"],
  });
  const signing = new authentik.CertificateKeyPair("recall-signing", {
    name: "Recall OAuth signing", certificateData: certificate.certPem, keyData: pulumi.secret(key.privateKeyPem),
  }, { additionalSecretOutputs: ["keyData"] });
  const openid = authentik.getPropertyMappingProviderScopeOutput({ managed: "goauthentik.io/providers/oauth2/scope-openid" });
  const scope = (role: string) => new authentik.PropertyMappingProviderScope(`recall-${role}-scope`, {
    name: `Recall ${role}`, scopeName: `recall:${role}`, expression: "return {}",
  });
  const read = scope("read");
  const submit = scope("submit");
  const bindings: authentik.PolicyBinding[] = [];
  const client = (
    id: string, redirect: string | undefined, mappings: pulumi.Input<string>[],
  ): pulumi.Output<string> => {
    const secret = new random.RandomPassword(`${id}-secret`, { length: 64, special: false });
    const provider = new authentik.ProviderOauth2(`${id}-provider`, {
      name: id, clientId: id, clientType: redirect ? "public" : "confidential",
      clientSecret: pulumi.secret(secret.result),
      authorizationFlow: authorization.id, invalidationFlow: invalidation.id,
      allowedRedirectUris: [{ matching_mode: "strict", url: redirect ?? `https://disabled.invalid/${id}` }],
      accessTokenValidity: "minutes=10", signingKey: signing.id, propertyMappings: mappings,
    }, { additionalSecretOutputs: ["clientSecret"] });
    const providerId = provider.providerOauth2Id.apply(Number);
    const application = new authentik.Application(`${id}-application`, {
      name: id === ids.spa ? "Recall" : id, slug: id, protocolProvider: providerId,
      policyEngineMode: "all", metaLaunchUrl: id === ids.spa ? `${origin}/` : "blank://blank",
    });
    const restriction = redirect ? { group: operators.id } : {
      policy: new authentik.PolicyExpression(`${id}-access`, {
        name: `${id}-access`,
        expression: `return request.user.username == "ak-${ids.submit}-client_credentials" and request.user.type == "service_account"`,
      }).id,
    };
    bindings.push(new authentik.PolicyBinding(`${id}-binding`, {
      ...restriction, target: application.uuid, order: 0, enabled: true, failureResult: false,
    }));
    return pulumi.secret(secret.result);
  };
  const spa = client(ids.spa, `${origin}/`, [openid.id, read.id]);
  const mcp = client(ids.mcp, mcpCallback, [read.id]);
  const producer = client(ids.submit, undefined, [submit.id]);
  return {
    bindings, secrets: { AUTHENTIK_SPA_SECRET: spa, AUTHENTIK_MCP_SECRET: mcp, AUTHENTIK_SUBMIT_SECRET: producer },
    env: {
      AUTHENTIK_ISSUER: `${base}/application/o/${ids.spa}/`, AUTHENTIK_SPA_ID: ids.spa,
      AUTHENTIK_MCP_ISSUER: `${base}/application/o/${ids.mcp}/`, AUTHENTIK_MCP_ID: ids.mcp,
      AUTHENTIK_SUBMIT_ID: ids.submit,
      AUTHENTIK_INTROSPECTION_URL: `${base}/application/o/introspect/`,
    },
  };
}
