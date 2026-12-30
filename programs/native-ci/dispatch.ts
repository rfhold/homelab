import { readFileSync } from "node:fs";

export function releaseRun(line: string): { metadata: { name: string; annotations: Record<string,string> }; spec: object; apiVersion: string; kind: string } {
  const match = /^([a-f0-9]{40}) v((?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d?)\.(?:0|[1-9]\d?)-rc\.([1-9]\d{0,3}))-(android|android-tv|ios|tvos|macos|arch|debian|windows)(?: (beamspeak|screenroom))?$/.exec(line);
  if (!match) throw Error("Invalid verified tag");
  const [, revision, version, number, platform, application = "beamspeak"] = match;
  const android = platform === "android" || platform === "android-tv";
  const privateApple = platform === "ios" || platform === "tvos";
  if (application === "screenroom" ? !android && !privateApple : ["tvos", "android-tv"].includes(platform)) throw Error("Invalid platform");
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
        ...(privateApple ? [] : [{ pipelineTaskName: "publish", serviceAccountName: publish,
          podTemplate: { nodeSelector: { "kubernetes.io/arch": "amd64" } } }]),
      ],
      pipelineSpec: {
        results: [job],
        tasks: [{ name: "build", timeout: "3h5m", taskRef: { name: task }, params },
          ...(android || apple ? [{ name: "sign", timeout: apple ? "2h" : "15m", taskRef: { name: signer },
            params: apple ? identity : [job, { name: "revision", value: revision }, { name: "platform", value: platform }] }] : []),
          ...(privateApple ? [] : [{ name: "publish", timeout: "45m", taskRef: { name: publish },
            params: [...identity, { name: "signed", value: android || apple ? "$(tasks.sign.results.sha256)" : "" },
              { name: "mode", value: "publish" }] }]),
          ...(android || privateApple ? [{ name: "catalog", timeout: "5m", taskRef: { name: "catalog-ingest" },
            runAfter: [android ? "publish" : "sign"],
            params: [...identity, { name: "signed", value: "$(tasks.sign.results.sha256)" }] }] : [])],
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
