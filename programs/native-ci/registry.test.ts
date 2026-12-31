import { expect, test } from "bun:test";
import { applications, applePaths, tagTargets, validateApplications } from "./registry";
import { releaseRun } from "./dispatch";
import { catalog } from "./catalog/store";
import { respond } from "./catalog/serve";

const tag = `${"a".repeat(40)} v1.0.0-rc.4-`;
test("registered mobile apps appear before their first release without download links", async () => {
  const html = await respond(new Request("https://install.holdenitdown.net/"), "/nonexistent").text();
  expect(html).toContain("Nebula Edge");
  expect(html).toContain("Waltr");
  expect(html).toContain("No builds available yet.");
  expect(html).not.toMatch(/itms-services:|Download APK|Add to Obtainium/);
  expect(html).not.toContain("N1 Deck");
});

test("separate desktop and mobile destinations", () => {
  for (const [app, config] of Object.entries(applications)) {
    for (const platform of Object.keys(config.platforms)) {
      const run = releaseRun(`${tag}${platform} ${app}`);
      const spec = run.spec as { pipelineSpec: { tasks: { name: string }[] } };
      const names = spec.pipelineSpec.tasks.map(t => t.name);
      expect(names.includes("publish")).toBe(!["ios", "tvos"].includes(platform));
      expect(names.includes("catalog")).toBe(["android", "android-tv", "ios", "tvos"].includes(platform));
    }
  }
  expect(applications["n1-deck-mcp"].packageName).toBe("n1-deck");
  expect(applePaths("nebula-edge", "ios")).toEqual(["nebula-edge/ios-distribution", "beamspeak/ios-key"]);
});
const sample = {
  name: "Sample", repository: "rfhold/sample", androidCertificate: "1".repeat(64),
  platforms: { "android-tv": { package: "net.sample.tv" }, tvos: { bundleId: "net.sample.tv", keyOwner: "sample" } },
  distribution: { forgejo: true, obtainium: true, catalog: true },
};

test("one registration creates only its declared routes, signing roles and catalog identities", () => {
  const apps = validateApplications({ ...applications, sample });
  expect(tagTargets(apps)).toContain("sample android-tv tvos\n");
  const run = (platform: string) => releaseRun(`${tag}${platform} sample`, apps);
  expect(JSON.stringify(run("android-tv"))).toContain("sample-android-sign-v1");
  expect(JSON.stringify(run("tvos"))).not.toContain("publish");
  expect(applePaths("sample", "tvos", apps)).toEqual(["sample/tvos-distribution", "sample/ios-key"]);
  expect(catalog(apps).find(a => a.id === "sample")?.platforms).toEqual({
    "android-tv": "net.sample.tv", tvos: "net.sample.tv", ios: undefined, android: undefined,
  });
  for (const p of ["android", "ios", "windows", "macos"]) expect(() => run(p)).toThrow();
  expect(() => releaseRun(`${tag}ios`)).toThrow();
  expect(() => applePaths("sample", "android-tv", apps)).toThrow();
  expect(applePaths("screenroom", "tvos")).toEqual(["screenroom/tvos-distribution", "beamspeak/ios-key"]);
});

test("disabled distribution omits both publication and catalog tasks", () => {
  const apps = validateApplications({ sample: { ...sample, distribution: { forgejo: false, catalog: false, obtainium: false } } });
  const run = releaseRun(`${tag}android-tv sample`, apps);
  expect(JSON.stringify(run)).not.toMatch(/publish|catalog/);
  expect(catalog(apps)).toEqual([]);
});

test("reject conflicting identities, unknown fields and unsafe destinations", () => {
  for (const change of [
    { repository: "rfhold/other" }, { repository: "https://example.com" }, { name: "../Sample" },
    { androidCertificate: applications.beamspeak.androidCertificate }, { androidCertificate: "x" },
    { platforms: { android: { package: "tv.screenroom" } } },
    { platforms: { ...sample.platforms, ios: { bundleId: "io.beamspeak", keyOwner: "sample" } } },
    { platforms: { ...sample.platforms, ios: { bundleId: "io.BeamSpeak", keyOwner: "sample" } } },
    { platforms: { ...sample.platforms, tvos: { bundleId: "net.sample.tv", keyOwner: "../other" } } },
    { platforms: { ...sample.platforms, server: {} } }, { platforms: {} },
    { distribution: { ...sample.distribution, forgejo: false } }, { legacyWorkspace: true },
    { distribution: { ...sample.distribution, github: true } }, { keyPath: "another/secret" },
  ]) expect(() => validateApplications({ ...applications, sample: { ...sample, ...change } })).toThrow();
});
