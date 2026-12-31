import { readFileSync } from "node:fs";

interface Apple { bundleId: string; keyOwner: string }
export interface Application {
  name: string;
  repository: string;
  packageName?: string;
  androidCertificate?: string;
  androidVersionCode?: "semver";
  legacyWorkspace?: true;
  libvpx?: true;
  platforms: {
    android?: { package: string };
    "android-tv"?: { package: string };
    ios?: Apple & { extension?: { name: string; executable: string; bundleId: string } };
    tvos?: Apple;
    macos?: Apple & { executable: string; helpers: string[]; icon?: string; architectures?: ["arm64"]; sandboxClient?: true; helperIdentifiers?: Record<string,string> };
    appimage?: object;
    windows?: object;
    arch?: object;
    debian?: { architectures?: ["amd64"] };
  };
  distribution: { forgejo: boolean; obtainium: boolean; catalog: boolean };
}

function check(condition: unknown, field: string): asserts condition {
  if (!condition) throw Error(`Invalid native CI registration: ${field}`);
}

function fields(value: unknown, allowed: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key)), allowed.join(", "));
}

export function validateApplications(raw: unknown): Record<string, Application> {
  check(raw && typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length, "applications");
  const apps = raw as Record<string, Application>;
  const packages = new Set<string>();
  const artifacts = new Set<string>();
  const certificates = new Set<string>();
  const bundles = new Map<string, string>();
  const slug = /^[a-z][a-z0-9-]{0,22}[a-z0-9]$/;
  const identifier = /^[a-zA-Z][a-zA-Z0-9]*(?:\.[a-zA-Z][a-zA-Z0-9]*)+$/;
  let legacy = false;
  for (const [id, app] of Object.entries(apps)) {
    fields(app, ["name", "repository", "packageName", "androidCertificate", "androidVersionCode", "libvpx", "legacyWorkspace", "platforms", "distribution"]);
    check(slug.test(id) && !(id in Object.prototype) && app.repository === `rfhold/${id}`, id);
    const pkg = app.packageName ?? id;
    check(typeof pkg === "string" && slug.test(pkg) && !artifacts.has(pkg) && (pkg === id || !(pkg in apps)), `${id}.packageName`);
    artifacts.add(pkg);
    check(typeof app.name === "string" && app.name.length <= 64 && /^[A-Za-z][A-Za-z0-9]*(?: [A-Za-z0-9]+)*$/.test(app.name), `${id}.name`);
    if ("libvpx" in app) check(app.libvpx === true, `${id}.libvpx`);
    if ("legacyWorkspace" in app) {
      check(app.legacyWorkspace === true && !legacy, `${id}.legacyWorkspace`);
      legacy = true;
    }
    const { platforms: p, distribution: d } = app;
    fields(d, ["catalog", "obtainium", "forgejo"]);
    check([d.catalog, d.obtainium, d.forgejo].every(v => typeof v === "boolean"), `${id}.distribution`);
    fields(p, ["android", "android-tv", "ios", "tvos", "macos", "windows", "arch", "debian", "appimage"]);
    check(Object.keys(p).length, `${id}.platforms`);
    const android = "android" in p || "android-tv" in p;
    if ("androidVersionCode" in app) check(android && app.androidVersionCode === "semver", `${id}.androidVersionCode`);
    check(!d.obtainium || (android && d.catalog && d.forgejo), `${id}.obtainium`);
    check(!d.catalog || (android ? d.obtainium : p.ios || p.tvos), `${id}.catalog`);
    if (android) {
      const cert = app.androidCertificate;
      check(typeof cert === "string" && /^[a-f0-9]{64}$/.test(cert) && !certificates.has(cert), `${id}.androidCertificate`);
      certificates.add(cert);
    } else check(!("androidCertificate" in app), `${id}.androidCertificate`);
    for (const [platform, settings] of Object.entries<unknown>(p)) {
      const path = `${id}.${platform}`;
      if (platform === "android" || platform === "android-tv") {
        fields(settings, ["package"]);
        const pkg = settings.package;
        check(typeof pkg === "string" && identifier.test(pkg) && !packages.has(pkg), path);
        packages.add(pkg);
      } else if (platform === "ios" || platform === "tvos" || platform === "macos") {
        fields(settings, ["bundleId", "keyOwner", ...(platform === "macos" ? ["executable", "helpers", "icon", "architectures", "helperIdentifiers", "sandboxClient"] : platform === "ios" ? ["extension"] : [])]);
        const { bundleId, keyOwner } = settings;
        const bundle = /^[a-zA-Z][a-zA-Z0-9-]*(?:\.[a-zA-Z][a-zA-Z0-9-]*)+$/;
        const binary = /^[A-Za-z0-9][A-Za-z0-9_-]*(?: [A-Za-z0-9][A-Za-z0-9_-]*)*$/;
        check(typeof bundleId === "string" && bundle.test(bundleId) &&
          (!bundles.has(bundleId.toLowerCase()) || bundles.get(bundleId.toLowerCase()) === id), path);
        bundles.set(bundleId.toLowerCase(), id);
        check(typeof keyOwner === "string" && slug.test(keyOwner) && Object.prototype.hasOwnProperty.call(apps, keyOwner), path);
        if ("extension" in settings) {
          const ext = settings.extension;
          fields(ext, ["bundleId", "executable", "name"]);
          check(typeof ext.bundleId === "string" && bundle.test(ext.bundleId) && ext.bundleId.startsWith(bundleId + ".") &&
            !bundles.has(ext.bundleId.toLowerCase()) && [ext.name, ext.executable].every(x => typeof x === "string" && binary.test(x)), path);
          bundles.set(ext.bundleId.toLowerCase(), `${id}:extension`);
        }
        if (platform === "macos") {
          if ("architectures" in settings) check(JSON.stringify(settings.architectures) === '["arm64"]', path);
          if ("sandboxClient" in settings) check(settings.sandboxClient === true, path);
          check(Array.isArray(settings.helpers) && (settings.architectures && !("icon" in settings) || typeof settings.icon === "string" &&
            /^[A-Za-z0-9][A-Za-z0-9_-]*\.icns$/.test(settings.icon)), path);
          if ("helperIdentifiers" in settings) {
            fields(settings.helperIdentifiers, settings.helpers);
            check(Object.values(settings.helperIdentifiers).every(v => typeof v === "string" && v.startsWith(bundleId + ".") && bundle.test(v)), path);
          }
          const names = [settings.executable, ...settings.helpers];
          check(names.every((n,i) => typeof n === "string" && binary.test(i ? n.replace(/^Helpers\//, "") : n)) &&
            new Set(names.map(n => n.toLowerCase())).size === names.length, path);
        }
      } else if (platform === "debian") {
        fields(settings, ["architectures"]);
        if ("architectures" in settings) check(JSON.stringify(settings.architectures) === '["amd64"]', path);
      } else fields(settings, []);
    }
  }
  return apps;
}

export const applications = validateApplications(JSON.parse(readFileSync(`${__dirname}/applications.json`, "utf8")));

export function tagTargets(apps = applications): string {
  return Object.entries(apps).map(([id, app]) => `${id} ${Object.keys(app.platforms).join(" ")}\n`).join("");
}

export function registered(id: string, platform: string, apps = applications): Application {
  check(typeof id === "string" && typeof platform === "string" && Object.prototype.hasOwnProperty.call(apps, id) &&
    Object.prototype.hasOwnProperty.call(apps[id].platforms, platform), `${id}.${platform}`);
  return apps[id];
}

export function applePaths(id: string, platform: string, apps = applications): string[] {
  const { platforms } = registered(id, platform, apps);
  check(platform === "ios" || platform === "tvos" || platform === "macos", platform);
  const owner = platforms[platform]!.keyOwner;
  return [`${id}/${platform}-distribution`, `${owner}/${platform === "macos" ? "macos" : "ios"}-key`,
    ...(platform === "macos" ? [`${owner}/macos-notarization`] : [])];
}
