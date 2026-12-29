import * as authentik from "@pulumi/authentik";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";

export interface OidcApplicationArgs {
  displayName: string;
  slug: string;
  issuerBaseUrl: string;
  redirectUri: string;
  signingKeyId: pulumi.Input<string>;
  propertyMappings: pulumi.Input<pulumi.Input<string>[]>;
}

export class OidcApplication extends pulumi.ComponentResource {
  readonly clientId: pulumi.Output<string>;
  readonly clientSecret: pulumi.Output<string>;
  readonly issuer: pulumi.Output<string>;

  constructor(name: string, args: OidcApplicationArgs, opts?: pulumi.ComponentResourceOptions) {
    // Keep the existing component token so Pulumi retains the provider and credentials.
    super("faktory:authentik:BrowserApplication", name, args, opts);
    const authorizationFlow = authentik.getFlowOutput({ slug: "default-provider-authorization-implicit-consent" }, { parent: this });
    const invalidationFlow = authentik.getFlowOutput({ slug: "default-provider-invalidation-flow" }, { parent: this });
    const secret = new random.RandomPassword(`${name}-client-secret`, { length: 64, special: false }, { parent: this });
    const provider = new authentik.ProviderOauth2(`${name}-provider`, {
      name: args.displayName,
      clientId: args.slug,
      clientSecret: secret.result,
      clientType: "confidential",
      authorizationFlow: authorizationFlow.id,
      invalidationFlow: invalidationFlow.id,
      allowedRedirectUris: [{ matching_mode: "strict", url: args.redirectUri }],
      accessTokenValidity: "minutes=10",
      refreshTokenValidity: "days=30",
      signingKey: args.signingKeyId,
      propertyMappings: args.propertyMappings,
    }, { parent: this });
    new authentik.Application(`${name}-application`, {
      name: args.displayName,
      slug: args.slug,
      protocolProvider: provider.providerOauth2Id.apply((id) => Number.parseInt(id, 10)),
      metaLaunchUrl: "blank://blank",
    }, { parent: this });
    this.clientId = pulumi.output(args.slug);
    this.clientSecret = secret.result;
    this.issuer = pulumi.interpolate`${args.issuerBaseUrl}/application/o/${args.slug}/`;
    this.registerOutputs({ clientId: this.clientId, clientSecret: this.clientSecret, issuer: this.issuer });
  }
}
