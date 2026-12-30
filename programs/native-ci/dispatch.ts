import { readFileSync } from "node:fs";

export function releaseRun(line: string): { metadata: { name: string; annotations: Record<string,string> }; spec: object; apiVersion: string; kind: string } {
  const match = /^([a-f0-9]{40}) v((?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d?)\.(?:0|[1-9]\d?)-rc\.([1-9]\d{0,3}))-(android|ios|macos|arch|debian|windows)$/.exec(line);
  if (!match) throw Error("Invalid verified tag");
  const [, revision, version, number, platform] = match;
  const signer = "beamspeak-android-sign-v1";
  const android = platform === "android";
  const task = "native-build";
  const params = Object.entries({ revision, version, number, platform }).map(([name, value]) => ({ name, value }));
  return {
    apiVersion: "tekton.dev/v1", kind: "PipelineRun",
    metadata: { name: `beamspeak-${version.replaceAll(".", "-")}-${platform}`, annotations: { "native-ci/revision": revision } },
    spec: {
      timeouts: { pipeline: "3h20m", tasks: "3h20m" },
      taskRunSpecs: android ? [{ pipelineTaskName: "sign", serviceAccountName: signer,
        podTemplate: { nodeSelector: { "kubernetes.io/arch": "amd64" } } }] : [],
      pipelineSpec: {
        results: [{ name: "job", value: "$(tasks.build.results.job)" }],
        tasks: [{ name: "build", timeout: "3h5m", taskRef: { name: task }, params },
          ...(android ? [{ name: "sign", timeout: "15m", taskRef: { name: signer },
            params: [{ name: "job", value: "$(tasks.build.results.job)" }, { name: "revision", value: revision }] }] : [])],
      },
    },
  };
}

if (import.meta.main) {
  const base = "/var/run/secrets/kubernetes.io/serviceaccount/";
  const url = "https://kubernetes.default.svc/apis/tekton.dev/v1/namespaces/native-ci/pipelineruns";
  const options = { headers: { Authorization: `Bearer ${readFileSync(base + "token", "utf8").trim()}`, "Content-Type": "application/json" },
    tls: { ca: readFileSync(base + "ca.crt", "utf8") } };
  for (const line of readFileSync("/work/verified", "utf8").split("\n").filter(Boolean)) {
    const run = releaseRun(line);
    const current = await fetch(`${url}/${run.metadata.name}`, options);
    if (current.ok) {
      if ((await current.json()).metadata.annotations["native-ci/revision"] !== line.split(" ")[0]) throw Error("Tag moved");
      continue;
    }
    if (current.status !== 404) throw Error(`Lookup: ${current.status}`);
    const result = await fetch(url, { ...options, method: "POST", body: JSON.stringify(run) });
    if (!result.ok) throw Error(`Dispatch: ${result.status}`);
    console.log(run.metadata.name);
  }
}
