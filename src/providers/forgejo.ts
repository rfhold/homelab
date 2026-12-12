import * as pulumi from "@pulumi/pulumi";

type Inputs<T> = { [K in keyof T]: pulumi.Input<T[K]> };

interface Repository {
  origin: string;
  owner: string;
  name: string;
  private: boolean;
}

interface PushMirror {
  origin: string;
  owner: string;
  name: string;
  url: string;
  branches: string[];
  interval: string;
  onPush: boolean;
  username: string;
  githubToken: string;
}

interface PushMirrorResponse {
  remote_address: string;
  remote_name: string;
  branch_filter: string;
  interval: string;
  sync_on_commit: boolean;
}

type MirrorState = PushMirror & {
  remoteName: string;
  status: "configured" | "awaiting-token";
};

async function request(
  origin: string,
  path: string,
  body?: object,
  allowNotFound = false,
): Promise<Response> {
  const token = process.env.FORGEJO_ACCESS_TOKEN;
  if (!token) throw new Error("FORGEJO_ACCESS_TOKEN is required for Forgejo API requests");

  const response = await fetch(`${origin}/api/v1${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `token ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok && !(allowNotFound && response.status === 404)) {
    throw new Error(`Forgejo ${body ? "POST" : "GET"} ${path}: HTTP ${response.status}`);
  }
  return response;
}

function repositoryPath(owner: string, name: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

function githubDestination(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.origin !== "https://github.com" || url.username || url.password || url.search || url.hash) {
    return undefined;
  }
  const path = url.pathname.replace(/\/$/, "").replace(/\.git$/i, "");
  if (!/^\/[\w.-]+\/[\w.-]+$/.test(path)) return undefined;
  return `https://github.com${path.toLowerCase()}.git`;
}

function intervalSeconds(interval: string): number | undefined {
  if (interval === "0" || interval === "") return 0;
  if (!/^(?:\d+(?:\.\d+)?(?:ms|[µμu]s|ns|h|m|s))+$/.test(interval)) return undefined;
  const nanosecondsPerUnit: Record<string, number> = {
    h: 3.6e12, m: 6e10, s: 1e9, ms: 1e6, µs: 1e3, μs: 1e3, us: 1e3, ns: 1,
  };
  return Array.from(interval.matchAll(/(\d+(?:\.\d+)?)(ms|[µμu]s|ns|h|m|s)/g))
    .reduce((nanoseconds, [, amount, unit]) => nanoseconds + Math.round(Number(amount) * nanosecondsPerUnit[unit]), 0) / 1e9;
}

function branchFilter(branches: string[]): string {
  return [...new Set(branches.map(branch => branch.trim()))].sort().join(",");
}

async function listPushMirrors(origin: string, path: string): Promise<PushMirrorResponse[]> {
  const mirrors: PushMirrorResponse[] = [];
  let total: number | undefined;
  for (let page = 1; total === undefined || mirrors.length < total; page++) {
    const response = await request(origin, `${path}?page=${page}`);
    const batch = await response.json() as PushMirrorResponse[];
    const count = Number(response.headers.get("x-total-count") ?? batch.length);
    if (!Number.isSafeInteger(count) || count < mirrors.length + batch.length
      || (total !== undefined && (total !== count || batch.length === 0))) {
      throw new Error("Forgejo push mirror list changed during discovery");
    }
    total = count;
    mirrors.push(...batch);
  }
  return mirrors;
}

export class ForgejoRepositoryProvider implements pulumi.dynamic.ResourceProvider {
  async create(inputs: Repository): Promise<pulumi.dynamic.CreateResult<Repository>> {
    const { origin, owner, name } = inputs;
    const id = `${owner}/${name}`;
    const current = await request(origin, repositoryPath(owner, name), undefined, true);
    if (current.status === 404) {
      const user = await (await request(origin, "/user")).json() as { login: string };
      const path = user.login.toLowerCase() === owner.toLowerCase()
        ? "/user/repos"
        : `/orgs/${encodeURIComponent(owner)}/repos`;
      await request(origin, path, { name, private: inputs.private, auto_init: false });
    } else {
      const repo = await current.json() as { private: boolean };
      if (repo.private !== inputs.private) {
        throw new Error(`Forgejo repository ${id} has different visibility; align it before adoption`);
      }
    }
    return { id, outs: inputs };
  }

  async diff(
    _id: string,
    olds: Repository,
    news: Repository,
  ): Promise<pulumi.dynamic.DiffResult> {
    const replaces = (["origin", "owner", "name"] as const).filter(key => olds[key] !== news[key]);
    return { changes: replaces.length > 0 || olds.private !== news.private, replaces };
  }

  async update(
    id: string,
    _olds: Repository,
    news: Repository,
  ): Promise<pulumi.dynamic.UpdateResult<Repository>> {
    const current = await request(news.origin, repositoryPath(news.owner, news.name));
    const repo = await current.json() as { private: boolean };
    if (repo.private !== news.private) {
      throw new Error(`Forgejo repository ${id} has different visibility; align it before apply`);
    }
    return { outs: news };
  }
}

export class ForgejoPushMirrorProvider implements pulumi.dynamic.ResourceProvider {
  async create(inputs: PushMirror): Promise<pulumi.dynamic.CreateResult<MirrorState>> {
    return this.reconcileMirror(inputs);
  }

  private async reconcileMirror(
    inputs: PushMirror,
    previous?: MirrorState,
  ): Promise<pulumi.dynamic.CreateResult<MirrorState>> {
    const url = githubDestination(inputs.url);
    const seconds = intervalSeconds(inputs.interval);
    const branches = branchFilter(inputs.branches);
    const id = `${inputs.owner}/${inputs.name}`;
    if (!url || seconds === undefined || !Number.isFinite(seconds) || !inputs.interval
      || inputs.branches.some(branch => !branch.trim() || branch.includes(","))
      || !inputs.username.trim()) {
      throw new Error(`Forgejo push mirror for ${id} has an invalid GitHub URL, branch filter, interval, or username`);
    }

    const path = `${repositoryPath(inputs.owner, inputs.name)}/push_mirrors`;
    const mirrors = await listPushMirrors(inputs.origin, path);
    const oldUrl = previous && githubDestination(previous.url);
    if (previous?.status === "configured" && oldUrl !== url
      && mirrors.some(mirror => githubDestination(mirror.remote_address) === oldUrl)) {
      throw new Error(`Forgejo push mirror for ${id} still has the previous destination ${oldUrl}; reconcile it before apply`);
    }
    const matches = mirrors.filter(mirror => githubDestination(mirror.remote_address) === url);
    if (matches.length > 1) throw new Error(`Forgejo repository ${id} has duplicate push mirrors for ${url}`);

    let [mirror] = matches;
    if (mirror) {
      if (branchFilter(mirror.branch_filter.split(",")) !== branches
        || intervalSeconds(mirror.interval) !== seconds || mirror.sync_on_commit !== inputs.onPush) {
        throw new Error(`Forgejo push mirror for ${id} to ${url} differs from config; Forgejo cannot edit it in place`);
      }
    } else if (previous?.status === "configured") {
      throw new Error(`Forgejo push mirror for ${id} to ${url} is missing; restore it before apply`);
    } else if (!inputs.githubToken) {
      return { id, outs: { ...inputs, remoteName: "", status: "awaiting-token" } };
    } else {
      mirror = await (await request(inputs.origin, path, {
        remote_address: url,
        remote_username: inputs.username,
        remote_password: inputs.githubToken,
        branch_filter: branches,
        interval: seconds === 0 ? "0s" : inputs.interval,
        sync_on_commit: inputs.onPush,
      })).json() as PushMirrorResponse;
    }

    if (!mirror.remote_name) throw new Error(`Forgejo did not return a push mirror name for ${id}`);
    return { id, outs: { ...inputs, remoteName: mirror.remote_name, status: "configured" } };
  }

  async diff(
    _id: string,
    olds: MirrorState,
    news: PushMirror,
  ): Promise<pulumi.dynamic.DiffResult> {
    const replaces = (["origin", "owner", "name"] as const).filter(key => olds[key] !== news[key]);
    return {
      changes: replaces.length > 0 || olds.username !== news.username
        || olds.onPush !== news.onPush || olds.interval !== news.interval
        || branchFilter(olds.branches) !== branchFilter(news.branches)
        || olds.url !== news.url || olds.githubToken !== news.githubToken,
      replaces,
    };
  }

  async update(
    _id: string,
    olds: MirrorState,
    news: PushMirror,
  ): Promise<pulumi.dynamic.UpdateResult<MirrorState>> {
    if (olds.status === "configured" && olds.username !== news.username) {
      throw new Error(`Forgejo cannot edit push mirror credentials for ${news.owner}/${news.name}`);
    }
    const result = await this.reconcileMirror(news, olds);
    return { outs: result.outs };
  }
}

export class ForgejoRepository extends pulumi.dynamic.Resource {
  constructor(name: string, args: Inputs<Repository>, opts?: pulumi.CustomResourceOptions) {
    super(new ForgejoRepositoryProvider(), name, args, opts, "forgejo", "Repository");
  }
}

export class ForgejoPushMirror extends pulumi.dynamic.Resource {
  public readonly status!: pulumi.Output<MirrorState["status"]>;

  constructor(name: string, args: Inputs<PushMirror>, opts?: pulumi.CustomResourceOptions) {
    super(new ForgejoPushMirrorProvider(), name, { ...args, status: undefined },
      pulumi.mergeOptions(opts, { additionalSecretOutputs: ["githubToken"] }), "forgejo", "PushMirror");
  }
}
