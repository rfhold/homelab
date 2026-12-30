import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { registry, releases, rc, type Release } from "./store";

function check(value: unknown): asserts value {
  if (!value) throw Error("Invalid signed catalog input");
}

export function expiration(data: Buffer, bundle: string, platform: "ios" | "tvos" = "ios"): string {
  const xml = data.toString("utf8");
  const expiry = /<key>ExpirationDate<\/key>\s*<date>([\d:T-]+Z)<\/date>/.exec(xml)?.[1];
  check(expiry && Date.parse(expiry) > Date.now() && xml.includes("<key>ProvisionedDevices</key>"));
  const application = /<key>application-identifier<\/key>\s*<string>[A-Z0-9]+\.([^<]+)<\/string>/.exec(xml)?.[1];
  check(application === bundle && !/<key>get-task-allow<\/key>\s*<true/.test(xml));
  const platforms = /<key>Platform<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml)?.[1];
  check(platforms?.includes(`<string>${platform === "ios" ? "iOS" : "tvOS"}</string>`));
  return expiry;
}

export function commit(dir: string, release: Release, ipa?: string): void {
  check(rc.test(release.version));
  mkdirSync(dir, { recursive: true });
  const existing = releases(dir).find(r => r.version === release.version);
  if (existing) {
    check(existing.sha256 === release.sha256 && existing.revision === release.revision);
  } else {
    const temp = `${dir}/.${randomUUID()}`;
    mkdirSync(temp);
    try {
      if (ipa) {
        copyFileSync(ipa, `${temp}/app.ipa`);
        check(createHash("sha256").update(readFileSync(`${temp}/app.ipa`)).digest("hex") === release.sha256);
      }
      writeFileSync(`${temp}/release.json`, JSON.stringify(release));
      renameSync(temp, `${dir}/${release.version}`);
    } finally { rmSync(temp, { force: true, recursive: true }); }
  }
  for (const old of releases(dir).slice(5)) rmSync(`${dir}/${old.version}`, { recursive: true, force: true });
}

if (import.meta.main) {
  const { JOB: job, REVISION: revision, PLATFORM: platform, VERSION: version, SIGNED: sha256 } = process.env;
  check(job && /^[a-f0-9]{32}$/.test(job) && revision && /^[a-f0-9]{40}$/.test(revision));
  check(version && rc.test(version) && sha256 && /^[a-f0-9]{64}$/.test(sha256));
  const base = `/artifacts/${job}`;
  const attempts = readdirSync(base).filter(a => /^[a-f0-9]{32}$/.test(a));
  check(attempts.length === 1);
  const dir = `${base}/${attempts[0]}`;
  const m = JSON.parse(readFileSync(`${dir}/manifest.json`, "utf8"));
  const app = registry.find(a => a.id === m.application);
  check(app && m.id === job && m.attempt === attempts[0] && m.platform === platform && m.revision === revision &&
    m.version === version && m.number === Number(rc.exec(version)![4]));
  check(!process.env.APPLICATION || process.env.APPLICATION === app.id);
  check(platform === "ios" || platform === "android" || (platform === "tvos" && app.tvos) ||
    (platform === "android-tv" && app.androidTv));
  const apple = platform === "ios" || platform === "tvos";
  const file = `${app.id}-${platform}-${version}-${m.number}.${apple ? "ipa" : "apk"}`;
  const src = `${dir}/signed/${file}`;
  const { size, mtime } = statSync(src);
  check(size > 0 && size < 512 * 1024 * 1024);
  const hash = createHash("sha256");
  for await (const chunk of Bun.file(src).stream()) hash.update(chunk);
  check(hash.digest("hex") === sha256);
  const release: Release = { revision, version, sha256, size, date: mtime.toISOString() };
  if (apple) {
    const profile = execFileSync("/usr/bin/unzip", ["-p", src, "Payload/*.app/embedded.mobileprovision"], { stdio: ["ignore", "pipe", "ignore"] });
    release.expires = expiration(profile, app.bundle, platform);
  } else {
    release.apk = `${app.repository}/releases/download/release%2Fv${version}/${file}`;
  }
  commit(`/catalog/${app.id}/${platform}`, release, apple ? src : undefined);
  console.log(app.id, platform, version, sha256);
}
