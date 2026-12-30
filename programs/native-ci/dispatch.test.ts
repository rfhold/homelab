import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { releaseRun } from "./dispatch";
import { authenticated } from "./apple";

const revision = "1".repeat(40);
for (const platform of ["ios", "macos", "android", "arch", "debian", "windows"]) {
  test(`BeamSpeak ${platform} release boundary`, () => {
    const run = releaseRun(`${revision} v0.1.0-rc.8-${platform}`);
    const { pipelineSpec, taskRunSpecs } = run.spec as {
      pipelineSpec: { tasks: { name: string; runAfter?: string[]; taskRef: { name: string }; params: { name: string; value: string }[] }[] };
      taskRunSpecs: { pipelineTaskName: string; serviceAccountName: string }[];
    };
    const tasks = pipelineSpec.tasks;
    expect(tasks[0].taskRef.name).toBe("native-build");
    expect(taskRunSpecs.some(t => t.pipelineTaskName === "build")).toBe(false);
    const signed = ["ios", "macos", "android"].includes(platform);
    const mobile = platform === "ios" || platform === "android";
    expect(tasks.map(t => t.name)).toEqual(["build", ...(signed ? ["sign"] : []), ...(platform === "ios" ? [] : ["publish"]), ...(mobile ? ["catalog"] : [])]);
    if (mobile) expect(tasks.at(-1)?.runAfter).toEqual([platform === "ios" ? "sign" : "publish"]);
    if (platform === "ios") {
      expect(JSON.stringify(run)).not.toContain("publish");
    } else {
      expect(tasks.at(-1)?.params.find(p => p.name === "signed")?.value).toBe(signed ? "$(tasks.sign.results.sha256)" : "");
      expect(taskRunSpecs.at(-1)?.serviceAccountName).toBe("beamspeak-publish-v1");
    }
  });
}

test("stable and unrelated tags stay out of native CI", () => {
  for (const tag of ["v0.1.0", "v0.1.0-7", "v0.1.0-rc.8", "v0.1.0-rc.08-ios", "v0.1.0-rc.8-server"]) {
    expect(() => releaseRun(`${revision} ${tag}`)).toThrow();
  }
});

test("only the signer token authorizes the Apple broker", () => {
  const key = "a".repeat(64);
  const hash = createHash("sha256").update(key).digest("hex");
  expect(authenticated(`Bearer ${key}`, hash)).toBe(true);
  for (const header of ["", key, `Bearer ${hash}`, `Bearer ${"b".repeat(64)}`]) {
    expect(authenticated(header, hash)).toBe(false);
  }
});
