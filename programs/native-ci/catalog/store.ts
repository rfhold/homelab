import { existsSync, readFileSync, readdirSync } from "node:fs";
import { applications, type Application } from "../registry";

export const origin = "https://install.holdenitdown.net";
export interface Entry {
  id: string;
  name: string;
  repository: string;
  platforms: Partial<Record<"ios" | "tvos" | "android" | "android-tv", string>>;
}

export function catalog(apps: Record<string, Application>): Entry[] {
  const entries: Entry[] = [];
  for (const [id, { name, repository, platforms, distribution }] of Object.entries(apps)) {
    if (!distribution.catalog) continue;
    const android = distribution.obtainium && distribution.forgejo;
    const identities = {
      ios: platforms.ios?.bundleId,
      tvos: platforms.tvos?.bundleId,
      android: android ? platforms.android?.package : undefined,
      "android-tv": android ? platforms["android-tv"]?.package : undefined,
    };
    if (Object.values(identities).some(Boolean)) {
      entries.push({ id, name, repository: `https://git.holdenitdown.net/${repository}`, platforms: identities });
    }
  }
  return entries;
}

export const registry = catalog(applications);

export function icon(id: string): Buffer {
  const path = `${__dirname}/${id}.png`;
  if (existsSync(path)) return readFileSync(path);
  return Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAAABlBMVEUkY6v///99HEtkAAAAXElEQVR42u2WOw4AEBQE37v/pRVEIojYLRRmKs1OhPWJAIAj2UCAAAGCV4LsuWmQl4aJ6zmI+Z1BWgcxvzKoW6h3wc2PBq+IepftsxBuvhrcF/7fX418JyAA+JcCqU0CCxLwDswAAAAASUVORK5CYII=", "base64");
}

export interface Release {
  version: string;
  revision: string;
  sha256: string;
  date: string;
  size: number;
  expires?: string;
  notes?: string;
  apk?: string;
}
export const rc = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d?)\.(0|[1-9]\d?)-rc\.([1-9]\d{0,3})$/;
export function releases(dir: string): Release[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(name => rc.test(name)).map(version => {
    const data: Release = JSON.parse(readFileSync(`${dir}/${version}/release.json`, "utf8"));
    if (version !== data.version || !/^[a-f0-9]{64}$/.test(data.sha256)) throw Error("Invalid catalog entry");
    return data;
  }).sort((a, b) => {
    const left = rc.exec(a.version)!;
    const right = rc.exec(b.version)!;
    for (let i = 1; i <= 4; i++) {
      const diff = Number(right[i]) - Number(left[i]);
      if (diff) return diff;
    }
    return 0;
  });
}

export function manifest(app: Entry, release: Release): string {
  if (!app.platforms.ios) throw Error("Missing iOS bundle identifier");
  const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const base = `${origin}/${app.id}/${release.version}`;
  const asset = (kind: string, url: string) => `<dict><key>kind</key><string>${kind}</string><key>url</key><string>${escape(url)}</string></dict>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>items</key><array><dict>
<key>assets</key><array>${asset("software-package", `${base}/app.ipa`)}${asset("display-image", `${origin}/${app.id}/icon.png`)}</array>
<key>metadata</key><dict>
<key>bundle-identifier</key><string>${escape(app.platforms.ios)}</string>
<key>bundle-version</key><string>${rc.exec(release.version)![4]}</string>
<key>kind</key><string>software</string>
<key>title</key><string>${escape(app.name)}</string>
</dict></dict></array></dict></plist>`;
}
