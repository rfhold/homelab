import * as authentik from "@pulumi/authentik";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import * as tls from "@pulumi/tls";

export function browserApplication(origin: string, baseUrl: string, slug: string) {
  const issuerBase = new URL(baseUrl);
  if (issuerBase.protocol !== "https:" || issuerBase.origin !== baseUrl.replace(/\/$/, "")) {
    throw new Error("authentikBaseUrl requires a canonical HTTPS origin");
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error("Invalid Authentik slug");
  const clientId = `${slug}-browser`;
  const privateKey = new tls.PrivateKey("artifacts-oidc-signing-key", { algorithm: "RSA", rsaBits: 4096 });
  const certificate = new tls.SelfSignedCert("artifacts-oidc-signing-certificate", {
    privateKeyPem: privateKey.privateKeyPem,
    subject: { commonName: `${slug} OAuth signing` },
    validityPeriodHours: 87600,
    allowedUses: ["digital_signature", "key_encipherment"],
  });
  const signingKey = new authentik.CertificateKeyPair("artifacts-oidc-signing-keypair", {
    name: `${slug} OAuth signing key`,
    certificateData: certificate.certPem,
    keyData: privateKey.privateKeyPem,
  }, { additionalSecretOutputs: ["keyData"] });
  const clientSecret = new random.RandomPassword("artifacts-browser-client-secret", {
    length: 64, special: false,
  });
  const provider = new authentik.ProviderOauth2("artifacts-browser-provider", {
    name: "Artifacts Browser",
    clientId,
    clientSecret: clientSecret.result,
    clientType: "confidential",
    subMode: "hashed_user_id",
    authorizationFlow: authentik.getFlowOutput({ slug: "default-provider-authorization-implicit-consent" }).id,
    invalidationFlow: authentik.getFlowOutput({ slug: "default-provider-invalidation-flow" }).id,
    allowedRedirectUris: [{ matching_mode: "strict", url: `${origin}/auth/callback` }],
    accessTokenValidity: "minutes=10",
    refreshTokenValidity: "days=30",
    signingKey: signingKey.id,
    propertyMappings: ["openid", "profile", "email"].map(scope =>
      authentik.getPropertyMappingProviderScopeOutput({ managed: `goauthentik.io/providers/oauth2/scope-${scope}` }).id),
  }, { additionalSecretOutputs: ["clientSecret"] });
  const application = new authentik.Application("artifacts-browser-application", {
    name: "Artifacts Browser",
    slug: clientId,
    protocolProvider: provider.providerOauth2Id.apply((id: string) => Number.parseInt(id, 10)),
    metaLaunchUrl: origin,
  });
  return {
    application,
    clientId,
    clientSecret: pulumi.secret(clientSecret.result),
    issuer: `${issuerBase.origin}/application/o/${clientId}/`,
  };
}
