import * as pulumi from "@pulumi/pulumi";
import { ForgejoPushMirror, ForgejoRepository } from "../../src/providers/forgejo";

export interface RepositorySpec {
  private: boolean;
  pushMirror?: {
    url: string;
    branches: string[];
    interval: string;
    onPush: boolean;
    username: string;
  };
}

export function declareRepositories(
  specs: Record<string, RepositorySpec>,
  domain: string,
  forgejo: pulumi.Resource,
): Record<string, ForgejoPushMirror["status"]> {
  const entries = Object.entries(specs);
  const names = new Set<string>();
  for (const [slug, spec] of entries) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(slug) || slug.split("/").some(part => part === "." || part === "..")
      || names.has(slug.toLowerCase()) || typeof spec?.private !== "boolean") {
      throw new Error(`Invalid or duplicate Forgejo repository declaration: ${slug}`);
    }
    names.add(slug.toLowerCase());
  }

  const stash = entries.some(([, spec]) => spec.pushMirror)
    ? new pulumi.Stash("forgejo-github-token", {
      input: pulumi.secret(process.env.GITHUB_TOKEN ?? ""),
    })
    : undefined;
  const statuses: Record<string, ForgejoPushMirror["status"]> = {};
  for (const [slug, spec] of entries) {
    const [owner, name] = slug.split("/");
    const identity = { origin: `https://${domain}`, owner, name };
    const repo = new ForgejoRepository(slug, { ...identity, private: spec.private }, {
      dependsOn: [forgejo],
      retainOnDelete: true,
    });
    if (spec.pushMirror && stash) {
      const mirror = new ForgejoPushMirror(`${slug}/push-mirror`, {
        ...spec.pushMirror,
        ...identity,
        githubToken: pulumi.secret(stash.output),
      }, { dependsOn: [repo], retainOnDelete: true });
      statuses[slug] = mirror.status;
    }
  }
  return statuses;
}
