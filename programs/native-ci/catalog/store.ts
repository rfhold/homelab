import { existsSync, readFileSync, readdirSync } from "node:fs";

export const origin = "https://install.holdenitdown.net";
export const registry = [{
  id: "beamspeak", name: "BeamSpeak", bundle: "io.beamspeak", android: "io.beamspeak",
  repository: "https://git.holdenitdown.net/rfhold/beamspeak",
  apk: String.raw`^beamspeak-android-[0-9]+\.[0-9]+\.[0-9]+-rc\.[1-9][0-9]{0,3}-[1-9][0-9]{0,3}\.apk$`,
}, {
  id: "screenroom", name: "Screenroom", bundle: "tv.screenroom", android: "tv.screenroom",
  repository: "https://git.holdenitdown.net/rfhold/screenroom",
  apk: String.raw`^screenroom-android-[0-9]+\.[0-9]+\.[0-9]+-rc\.[1-9][0-9]{0,3}-[1-9][0-9]{0,3}\.apk$`,
  androidTv: "tv.screenroom.tv",
  tvApk: String.raw`^screenroom-android-tv-[0-9]+\.[0-9]+\.[0-9]+-rc\.[1-9][0-9]{0,3}-[1-9][0-9]{0,3}\.apk$`,
  tvos: true,
}];
export type Entry = typeof registry[number];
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
  const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const base = `${origin}/${app.id}/${release.version}`;
  const asset = (kind: string, url: string) => `<dict><key>kind</key><string>${kind}</string><key>url</key><string>${escape(url)}</string></dict>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>items</key><array><dict>
<key>assets</key><array>${asset("software-package", `${base}/app.ipa`)}${asset("display-image", `${origin}/${app.id}/icon.png`)}</array>
<key>metadata</key><dict>
<key>bundle-identifier</key><string>${escape(app.bundle)}</string>
<key>bundle-version</key><string>${rc.exec(release.version)![4]}</string>
<key>kind</key><string>software</string>
<key>title</key><string>${escape(app.name)}</string>
</dict></dict></array></dict></plist>`;
}
