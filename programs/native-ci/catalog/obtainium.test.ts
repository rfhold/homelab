import { expect, test } from "bun:test";
import { obtainium } from "./obtainium";
import { registry } from "./store";

const repo = "https://git.holdenitdown.net/rfhold/beamspeak";
const pattern = registry.find(app => app.id === "beamspeak")!.apk;

test("the Obtainium app link imports the same Forgejo app as the JSON download", () => {
  const { add, config } = obtainium(repo, "io.beamspeak", pattern);
  const link = new URL(add);
  expect(link.protocol).toBe("obtainium:");
  expect(link.host).toBe("app");
  const app = JSON.parse(decodeURIComponent(link.pathname.slice(1)));
  expect(JSON.parse(JSON.stringify(config))).toEqual({ apps: [app] });
  expect(app).toEqual({
    id: "io.beamspeak",
    url: repo,
    author: "rfhold",
    name: "BeamSpeak",
    overrideSource: "Codeberg",
    additionalSettings: expect.any(String),
  });
  const settings = JSON.parse(app.additionalSettings);
  expect(settings).toEqual({
    includePrereleases: true,
    fallbackToOlderReleases: true,
    apkFilterRegEx: pattern,
  });
  const filter = new RegExp(settings.apkFilterRegEx);
  expect(filter.test("beamspeak-android-0.1.0-rc.8-8.apk")).toBe(true);
  expect(filter.test("beamspeak-android-0.1.0-rc.8-8-unsigned.apk")).toBe(false);
});

test("rejects repository credentials and query tokens", () => {
  for (const url of [repo.replace("://", "://user:pass@"), `${repo}?token=example`]) {
    expect(() => obtainium(url, "io.beamspeak", pattern)).toThrow();
  }
});
