import { existsSync, readFileSync } from "node:fs";
import { applications, registered } from "./registry";

export function releaseRun(line: string, apps = applications): { metadata: { name: string; annotations: Record<string,string> }; spec: object; apiVersion: string; kind: string } {
  const match = /^([a-f0-9]{40}) v((?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d?)\.(?:0|[1-9]\d?)-rc\.([1-9]\d{0,3}))-(android|android-tv|ios|tvos|macos|arch|debian|windows|appimage) ([a-z0-9-]+)$/.exec(line);
  if (!match) throw Error("Invalid verified tag");
  const [, revision, version, number, platform, application] = match;
  const { distribution } = registered(application, platform, apps);
  const android = platform === "android" || platform === "android-tv";
  const privateApple = platform === "ios" || platform === "tvos";
  const publishable = !privateApple && distribution.forgejo;
  const apple = privateApple || platform === "macos";
  const signer = android ? `${application}-android-sign-v1` : "beamspeak-apple-sign-v1";
  const publish = "beamspeak-publish-v1";
  const job = { name: "job", value: "$(tasks.build.results.job)" };
  const task = "native-build";
  const params = Object.entries({ revision, version, number, platform, application }).map(([name, value]) => ({ name, value }));
  const identity = [job, ...params.filter(p => p.name !== "number")];
  return {
    apiVersion: "tekton.dev/v1", kind: "PipelineRun",
    metadata: { name: `${application}-${version.replaceAll(".", "-")}-${platform}`, annotations: { "native-ci/revision": revision } },
    spec: {
      timeouts: { pipeline: "6h", tasks: "6h" },
      taskRunSpecs: [
        ...(android ? [{ pipelineTaskName: "sign", serviceAccountName: signer,
          podTemplate: { nodeSelector: { "kubernetes.io/arch": "amd64" } } }] : []),
        ...(!publishable ? [] : [{ pipelineTaskName: "publish", serviceAccountName: publish,
          podTemplate: { nodeSelector: { "kubernetes.io/arch": "amd64" } } }]),
      ],
      pipelineSpec: {
        results: [job, ...(application === "beamspeak" && publishable ?
          [{ name: "digests", value: "$(tasks.publish.results.digests)" }] : [])],
        tasks: [{ name: "build", timeout: "3h5m", taskRef: { name: task }, params },
          ...(android || apple ? [{ name: "sign", timeout: apple ? "2h" : "15m", taskRef: { name: signer },
            params: apple ? identity : [job, { name: "revision", value: revision }, { name: "platform", value: platform }] }] : []),
          ...(!publishable ? [] : [{ name: "publish", timeout: "45m", taskRef: { name: publish },
            params: [...identity, { name: "signed", value: android || apple ? "$(tasks.sign.results.sha256)" : "" },
              { name: "mode", value: "publish" }] }]),
          ...(distribution.catalog && (android || privateApple) ? [{ name: "catalog", timeout: "5m", taskRef: { name: "catalog-ingest" },
            runAfter: [android ? "publish" : "sign"],
            params: [...identity, { name: "signed", value: "$(tasks.sign.results.sha256)" }] }] : [])],
      },
    },
  };
}

type Status = {
  conditions?: { type: string; status: string }[];
  results?: { name: string; value: string }[];
};
const github = "beamspeak-github-v1";
export async function dispatch(lines: string[], aggregates: string[], request: (path: string, body?: object) => Promise<Response>): Promise<void> {
  const statuses = new Map<string, Status>();
  async function ensure(run: ReturnType<typeof releaseRun>): Promise<Status> {
    const current = await request(`/${run.metadata.name}`);
    if (current.ok) {
      const existing = await current.json();
      if (existing.metadata.annotations["native-ci/revision"] !== run.metadata.annotations["native-ci/revision"]) throw Error("Tag moved");
      return existing.status ?? {};
    }
    if (current.status !== 404) throw Error(`Lookup: ${current.status}`);
    const result = await request("", run);
    if (!result.ok) throw Error(`Dispatch: ${result.status}`);
    return {};
  }
  for (const line of new Set(lines)) statuses.set(line, await ensure(releaseRun(line)));
  for (const line of new Set(aggregates)) {
    const match = /^([a-f0-9]{40}) (v[\d.]+-rc\.\d+) beamspeak ([a-f0-9]{40})$/.exec(line);
    if (!match) throw Error("Invalid aggregate");
    const [, revision, tag, object] = match;
    const key = (platform: string) => `${revision} ${tag}-${platform} beamspeak`;
    if (!statuses.has(key("ios"))) continue;
    const publicRuns = ["android", "macos", "windows", "arch", "debian"].map(p => statuses.get(key(p)));
    if (!publicRuns.every(run => run?.conditions?.some(c => c.type === "Succeeded" && c.status === "True"))) continue;
    const sums = publicRuns.map(run => run?.results?.find(r => r.name === "digests")?.value);
    if (sums.some(value => !value)) {
      console.error(`Missing verified publisher digests for ${tag}`);
      continue;
    }
    await ensure({
      apiVersion: "tekton.dev/v1", kind: "PipelineRun",
      metadata: { name: `beamspeak-${tag.slice(1).replaceAll(".", "-")}-github`, annotations: { "native-ci/revision": revision } },
      spec: {
        taskRunTemplate: { serviceAccountName: github, podTemplate: { nodeSelector: { "kubernetes.io/arch": "amd64" } } },
        pipelineSpec: { tasks: [{ name: "mirror", taskRef: { name: github },
          params: Object.entries({ revision, tag, object, sums: JSON.stringify(sums) }).map(([name, value]) => ({ name, value })) }] },
      },
    });
  }
}

if (import.meta.main) {
  const base = "/var/run/secrets/kubernetes.io/serviceaccount/";
  const url = "https://kubernetes.default.svc/apis/tekton.dev/v1/namespaces/native-ci/pipelineruns";
  const options = { headers: { Authorization: `Bearer ${readFileSync(base + "token", "utf8").trim()}`, "Content-Type": "application/json" },
    tls: { ca: readFileSync(base + "ca.crt", "utf8") } };
  const lines = (path: string) => readFileSync(path, "utf8").split("\n").filter(Boolean);
  await dispatch(lines("/work/verified"), existsSync("/work/aggregates") ? lines("/work/aggregates") : [],
    (path, body) => fetch(url + path, body ? { ...options, method: "POST", body: JSON.stringify(body) } : options));
}
