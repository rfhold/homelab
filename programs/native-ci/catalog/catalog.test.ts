import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { commit, expiration } from "./ingest";
import { applications, validateApplications } from "../registry";
import { catalog, manifest, releases } from "./store";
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
test("Nebula Edge and Waltr use their own icons and Forgejo imports, with private iOS for Nebula Edge", async () => {
  const root = stage();
  writeFileSync(`${root}/input`, "ipa");
  for (const [id, name, pkg, bundleId] of [
    ["nebula-edge", "NebulaEdge", "net.holdenitdown.nebulaedge", "net.holdenitdown.nebula-edge"],
    ["waltr", "Waltr", "dev.waltr.app", ""],
  ]) {
    const entries = catalog({
      [id]: {
        name, repository: `rfhold/${id}`,
        platforms: { android: { package: pkg }, ...(bundleId && { ios: { bundleId, keyOwner: id }, arch: {}, debian: {} }) },
        distribution: { catalog: true, forgejo: true, obtainium: true },
      },
    });
    const get = (path: string) => respond(new Request(`https://install.holdenitdown.net${path}`), root, entries);
    const repo = `https://git.holdenitdown.net/rfhold/${id}`;
    const file = `${id}-android-${entry.version}-8.apk`;
    const apk = `${repo}/releases/download/release%2Fv${entry.version}/${file}`;
    commit(`${root}/${id}/android`, { ...entry, apk });
    commit(`${root}/${id}/ios`, entry, `${root}/input`);
    const html = await get("/").text();
    expect(html).toContain(apk);
    expect(html.includes("itms-services://")).toBe(Boolean(bundleId));
    expect(html).not.toContain("github.com");
    const [config] = (await get(`/${id}/obtainium.json`).json()).apps;
    expect(config.id).toBe(pkg);
    expect(config.url).toBe(repo);
    expect(new RegExp(JSON.parse(config.additionalSettings).apkFilterRegEx).test(file)).toBe(true);
    const base = `/${id}/${entry.version}`;
    if (bundleId) {
      const plist = await get(`${base}/manifest.plist`).text();
      expect(plist).toContain(`<string>${bundleId}</string>`);
      expect(plist).toContain(`https://install.holdenitdown.net${base}/app.ipa`);
      expect(await get(`${base}/app.ipa`).text()).toBe("ipa");
    } else {
      expect(get(`${base}/manifest.plist`).status).toBe(404);
      expect(get(`${base}/app.ipa`).status).toBe(404);
    }
    expect(Buffer.from(await get(`/${id}/icon.png`).arrayBuffer())).toEqual(readFileSync(`${__dirname}/${id}.png`));
    expect(get(`/${id}/android/${entry.version}/${file}`).status).toBe(404);
  }
});
test("Screenroom separates Android and Android TV prerelease imports", async () => {
  const root = stage();
  const get = (path: string) => respond(new Request(`https://install.holdenitdown.net${path}`), root);
  const variants = [
    ["android-tv", "tv.screenroom.tv", "/screenroom/android-tv/obtainium.json"],
    ["android", "tv.screenroom", "/screenroom/obtainium.json"],
  ] as const;
  const filename = (platform: string) => `screenroom-${platform}-0.1.0-rc.20-20.apk`;
  for (const [platform, id, path] of variants) {
    expect(get(path).status).toBe(404);
    const apk = `https://git.holdenitdown.net/rfhold/screenroom/releases/download/release%2Fv0.1.0-rc.20/${filename(platform)}`;
    commit(`${root}/screenroom/${platform}`, { ...entry, version: "0.1.0-rc.20", apk });
    const { apps: [app] } = await get(path).json();
    expect(app.id).toBe(id);
    expect(app.url).toBe("https://git.holdenitdown.net/rfhold/screenroom");
    const settings = JSON.parse(app.additionalSettings);
    expect(settings.includePrereleases).toBe(true);
    const filter = new RegExp(settings.apkFilterRegEx);
    for (const [other] of variants) expect(filter.test(filename(other))).toBe(other === platform);
    expect(filter.test(filename(platform).replace(".apk", "-unsigned.apk"))).toBe(false);
    expect(filter.test(filename(platform).replace("-rc.20", ""))).toBe(false);
    const html = await get("/").text();
    expect(html).toContain(`obtainium://app/${encodeURIComponent(JSON.stringify(app))}`);
    expect(html).toContain(apk);
    expect(html).toContain(path);
  }
  expect(get("/beamspeak/android-tv/obtainium.json").status).toBe(404);
});
test("Screenroom serves a private tvOS IPA and an independent iOS install manifest", async () => {
  const root = stage();
  const get = (path: string) => respond(new Request(`https://install.holdenitdown.net${path}`), root);
  const tv = `/screenroom/tvos/${entry.version}`;
  const ios = `/screenroom/${entry.version}`;
  writeFileSync(`${root}/input`, "tv");
  commit(`${root}/screenroom/tvos`, { ...entry, size: 2, sha256: createHash("sha256").update("tv").digest("hex") }, `${root}/input`);
  const html = await get("/").text();
  expect(html).toContain("Apple Configurator");
  expect(html).toContain(`${tv}/app.ipa`);
  expect(html).not.toContain("Safari");
  expect(html).not.toContain("itms-services");
  expect(get(`${ios}/manifest.plist`).status).toBe(404);
  writeFileSync(`${root}/input`, "ipa");
  commit(`${root}/screenroom/ios`, entry, `${root}/input`);
  expect(get(`${tv}/manifest.plist`).status).toBe(404);
  const download = get(`${tv}/app.ipa`);
  expect(download.headers.get("Content-Disposition")).toContain("attachment");
  expect(download.headers.get("Cache-Control")).toContain("private");
  expect(await download.text()).toBe("tv");
  const plist = await get(`${ios}/manifest.plist`).text();
  expect(plist).toContain("<string>tv.screenroom</string>");
  expect(plist).toContain(`https://install.holdenitdown.net${ios}/app.ipa`);
  expect(await get(`${ios}/app.ipa`).text()).toBe("ipa");
  expect((await get("/").text()).match(/itms-services:/g)).toHaveLength(1);
  expect((await get("/screenroom/icon.png").arrayBuffer()).byteLength).toBeGreaterThan(0);
});
test("a TV-only registration ignores stale phone builds and provides a fallback icon", async () => {
  const root = stage();
  const entries = catalog(validateApplications({
    ...applications,
    "test-tv": {
      name: "TestTV", repository: "rfhold/test-tv", androidCertificate: "1".repeat(64),
      platforms: {
        "android-tv": { package: "net.example.androidtv" },
        tvos: { bundleId: "net.example.apple", keyOwner: "test-tv" },
      },
      distribution: { catalog: true, forgejo: true, obtainium: true },
    },
  }));
  const get = (path: string) => respond(new Request(`https://install.holdenitdown.net/test-tv/${path}`), root, entries);
  writeFileSync(`${root}/input`, "ipa");
  for (const platform of ["android", "android-tv", "ios", "tvos"]) {
    commit(`${root}/test-tv/${platform}`, entry, `${root}/input`);
  }
  for (const path of ["obtainium.json", `${entry.version}/manifest.plist`, `${entry.version}/app.ipa`]) {
    expect(get(path).status).toBe(404);
  }
  expect(await get(`tvos/${entry.version}/app.ipa`).text()).toBe("ipa");
  const tv = entries.find(app => app.id === "test-tv")!;
  expect(tv.platforms.tvos).toBe("net.example.apple");
  expect(() => manifest(tv, entry)).toThrow();
  const config = (await get("android-tv/obtainium.json").json()).apps[0];
  expect(config.name).toBe("TestTV TV");
  expect(config.url).toBe("https://git.holdenitdown.net/rfhold/test-tv");
  expect(config.id).toBe("net.example.androidtv");
  const filter = new RegExp(JSON.parse(config.additionalSettings).apkFilterRegEx);
  expect(filter.test("test-tv-android-tv-0.1.0-rc.8-8.apk")).toBe(true);
  expect(filter.test("test-tv-android-0.1.0-rc.8-8.apk")).toBe(false);
  expect(filter.test("screenroom-android-tv-0.1.0-rc.8-8.apk")).toBe(false);
  const icon = get("icon.png");
  expect(icon.headers.get("Content-Type")).toBe("image/png");
  expect(Buffer.from(await icon.arrayBuffer()).subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
});
test("catalog visibility requires all distribution flags for Android and only catalog for iOS", () => {
  const app = applications.beamspeak;
  for (const flag of ["catalog", "obtainium", "forgejo"]) {
    const distribution = { ...app.distribution, [flag]: false };
    expect(catalog({ beamspeak: { ...app, platforms: { android: app.platforms.android }, distribution } })).toEqual([]);
  }
  const [ios] = catalog(validateApplications({
    privateapp: {
      name: "PrivateApp", repository: "rfhold/privateapp",
      platforms: { ios: { bundleId: "net.example.private", keyOwner: "privateapp" } },
      distribution: { catalog: true, forgejo: false, obtainium: false },
    },
  }));
  expect(manifest(ios, entry)).toContain("<string>net.example.private</string>");
});
test("profile must match the app and platform, have devices and be current", () => {
  const expiry = "2099-01-01T00:00:00Z";
  const xml = `<key>application-identifier</key><string>TEAM.io.app</string><key>ExpirationDate</key><date>${expiry}</date><key>ProvisionedDevices</key><key>Platform</key><array><string>iOS</string></array>`;
  expect(expiration(Buffer.from(xml), "io.app")).toBe(expiry);
  expect(() => expiration(Buffer.from(xml), "io.app", "tvos")).toThrow();
  expect(expiration(Buffer.from(xml.replace("iOS", "tvOS")), "io.app", "tvos")).toBe(expiry);
  for (const part of ["io.app", "2099", "ProvisionedDevices"]) {
    expect(() => expiration(Buffer.from(xml.replace(part, "2001")), "io.app")).toThrow();
  }
});
