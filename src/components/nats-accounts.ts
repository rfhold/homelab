import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import {
  claimIdentity, reuseClaim, natsAccount, natsAccountId, natsBootstrap, validateNatsRepositories,
  type NatsBrokerConfig, type NatsRepositoryAccounts, type NatsPipelineCredential,
} from "../nats-accounts";

export interface NatsAccountsArgs {
  repositories: NatsRepositoryAccounts[];
}

export class NatsAccounts extends pulumi.ComponentResource {
  public readonly broker: pulumi.Output<NatsBrokerConfig>;
  public readonly pipelineCredentials: pulumi.Output<NatsPipelineCredential[]>;

  private retain(name: string, value: pulumi.Output<string>): pulumi.Output<string> {
    return pulumi.secret(value.apply(text => {
      if (text === "") return "";
      const jwt = text.startsWith("-----BEGIN NATS USER JWT-----\n") ? text.split("\n")[1] : text;
      const saved = new pulumi.Stash(`${name}-${claimIdentity(jwt)}`, { input: pulumi.secret(jwt) }, {
        parent: this, ignoreChanges: ["input"], additionalSecretOutputs: ["output"],
      });
      return saved.output.apply(token => text.replace(jwt, reuseClaim(jwt, token)));
    }));
  }

  constructor(name: string, args: NatsAccountsArgs, opts?: pulumi.ComponentResourceOptions) {
    super("homelab:components:NatsAccounts", name, {}, opts);
    validateNatsRepositories(args.repositories);
    if (!args.repositories.length) throw new Error("NATS requires at least one declared repository");
    const bootstrapEntropy = new random.RandomBytes(`${name}-operator`, { length: 96 }, { parent: this, protect: true });
    const bootstrap = pulumi.secret(bootstrapEntropy.base64.apply(value => natsBootstrap(Buffer.from(value, "base64"))));
    const operatorJwt = this.retain(`${name}-operator-claim`, bootstrap.operatorJwt);
    const systemJwt = this.retain(`${name}-system-claim`, bootstrap.systemJwt);
    const adminCredentials = this.retain(`${name}-admin-claim`, bootstrap.adminCredentials);
    const routePassword = new random.RandomPassword(`${name}-route`, { length: 48, special: false }, { parent: this, protect: true }).result;
    const accounts: pulumi.Output<Record<string, string>>[] = [];
    const credentials: pulumi.Output<NatsPipelineCredential>[] = [];
    for (const repository of args.repositories) {
      for (const [environment, declaration] of Object.entries(repository.environments)) {
        const id = natsAccountId(repository.repository, environment);
        const accountEntropy = new random.RandomBytes(`${name}-${id}-account`, { length: 32 }, { parent: this, protect: true });
        const users = Array.from({ length: declaration.credentialGeneration }, (_, generation) =>
          new random.RandomBytes(`${name}-${id}-user-${generation + 1}`, { length: 32 }, { parent: this, protect: true }).base64);
        const account = pulumi.secret(pulumi.all([bootstrap, accountEntropy.base64, pulumi.all(users)])
          .apply(([identity, entropy, history]) => natsAccount(
            identity.operatorSeed, repository, environment,
            Buffer.from(entropy, "base64"), history.map(value => Buffer.from(value, "base64")),
          )));
        const user = this.retain(`${name}-${id}-user-claim`, account.credentials);
        const jwt = this.retain(`${name}-${id}-account-claim`, account.accountJwt);
        credentials.push(pulumi.all([account, user]).apply(([value, retained]) => ({
          repository: repository.repository, environment,
          account: value.account, credentialGeneration: declaration.credentialGeneration,
          revoked: declaration.revoked ?? false, credentials: retained,
        })));
        accounts.push(pulumi.all([account.account, jwt]).apply(([key, claim]) => ({ [key]: claim })));
      }
    }
    this.broker = pulumi.secret(pulumi.all([bootstrap.systemAccount, routePassword, pulumi.all(accounts), operatorJwt, systemJwt, adminCredentials])
      .apply(([systemAccount, password, claims, operatorJwt, systemJwt, adminCredentials]) => ({
        operatorJwt, systemAccount,
        systemJwt, adminCredentials,
        routePassword: password, accounts: claims.reduce((result, claim) => ({ ...result, ...claim }), {} as Record<string, string>),
      })));
    this.pipelineCredentials = pulumi.secret(pulumi.all(credentials));
    this.registerOutputs({ broker: this.broker, pipelineCredentials: this.pipelineCredentials });
  }
}
