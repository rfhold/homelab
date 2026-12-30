import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { commit, expiration } from "./ingest";
import { releases } from "./store";
import { respond } from "./serve";

const dirs: string[] = [];
const stage = () => {
  const root = mkdtempSync(`${tmpdir()}/catalog-`);
  dirs.push(root);
  return root;
};
afterEach(() => {
  for (const root of dirs.splice(0)) rmSync(root, { recursive: true, force: true });
});
const entry = {
  version: "0.1.0-rc.8", size: 3, revision: "1".repeat(40), date: "2026-12-30T00:00:00Z",
  expires: "2027-12-30T00:00:00Z", sha256: createHash("sha256").update("ipa").digest("hex"),
};
test("retain last five numeric releases and reject replacement", () => {
  const root = stage();
  for (const n of [8, 12, 9, 10, 11, 13, 7]) commit(root, { ...entry, version: `0.1.0-rc.${n}` });
  expect(releases(root).map(r => r.version)).toEqual([13,12,11,10,9].map(n => `0.1.0-rc.${n}`));
  expect(() => commit(root, { ...entry, version: "0.1.0-rc.10", sha256: "f".repeat(64) })).toThrow();
});
test("serve only listed files and link the signed package", async () => {
  const root = stage();
  writeFileSync(`${root}/input`, "ipa");
  const get = (path: string) => respond(new Request(`https://install.holdenitdown.net${path}`), root);
  commit(`${root}/beamspeak/ios`, entry, `${root}/input`);
  const html = await get("/").text();
  expect(html).toContain("itms-services://");
  expect(html).not.toContain("obtainium://");
  const base = "/beamspeak/0.1.0-rc.8";
  expect(await get(`${base}/manifest.plist`).text()).toContain(`https://install.holdenitdown.net${base}/app.ipa`);
  expect(await get(`${base}/app.ipa`).text()).toBe("ipa");
  for (const path of ["/input", "/beamspeak/ios/0.1.0-rc.8/release.json", "/artifacts", "/beamspeak/obtainium.json"]) {
    expect(get(path).status).toBe(404);
  }
  commit(`${root}/beamspeak/android`, entry);
  expect(await get("/").text()).toContain("obtainium://app/");
  expect((await get("/beamspeak/obtainium.json").json()).apps[0].id).toBe("io.beamspeak");
});
test("profile must match the app, have devices and be current", () => {
  const expiry = "2099-01-01T00:00:00Z";
  const xml = `<key>application-identifier</key><string>TEAM.io.app</string><key>ExpirationDate</key><date>${expiry}</date><key>ProvisionedDevices</key>`;
  expect(expiration(Buffer.from(xml), "io.app")).toBe(expiry);
  for (const part of ["io.app", "2099", "ProvisionedDevices"]) {
    expect(() => expiration(Buffer.from(xml.replace(part, "2001")), "io.app")).toThrow();
  }
});
