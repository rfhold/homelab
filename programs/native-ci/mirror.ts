import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const repo = "rfhold/beamspeak";
const forgejo = "https://git.holdenitdown.net";
const api = `https://api.github.com/repos/${repo}`;
const uploads = `https://uploads.github.com/repos/${repo}`;
type Request = (url: string, options?: RequestInit) => Promise<Response>;
type Asset = { name: string; state: string; digest: string };
type Release = { id: number; name: string; tag_name: string; draft: boolean; prerelease: boolean; body: string };

async function checked(response: Promise<Response>): Promise<Response> {
  const result = await response;
  if (!result.ok) throw Error(`HTTP ${result.status}`);
  return result;
}

async function credential(): Promise<string> {
  const { BAO, AUTH, ROLE, KEY_PATH } = process.env;
  const login = await checked(fetch(`${BAO}/v1/auth/${AUTH}/login`, {
    method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jwt: readFileSync("/jwt/token", "utf8"), role: ROLE }),
  }));
  const secret = await checked(fetch(`${BAO}/v1/${KEY_PATH}`, {
    redirect: "error", headers: { "X-Vault-Token": (await login.json()).auth.client_token },
  }));
  const token = (await secret.json()).data.data.token;
  if (typeof token !== "string" || !token.trim()) throw Error("Missing GitHub token");
  return token.trim();
}

export async function mirror(tag: string, revision: string, object: string, sums: string,
  token: () => Promise<string>, request: Request = fetch): Promise<void> {
  const match = /^v((?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d?)\.(?:0|[1-9]\d?)-rc\.([1-9]\d{0,3}))$/.exec(tag);
  if (!match || ![revision, object].every(value => /^[a-f0-9]{40}$/.test(value))) throw Error("Invalid RC");
  const [, version, number] = match;
  const build = `${version}-${number}`;
  const arches = ["amd64", "arm64"];
  const names = [
    [`beamspeak-android-${build}.apk`], [`beamspeak-macos-${build}.zip`],
    arches.map(arch => `beamspeak-windows-${arch}-${build}.zip`),
    [`beamspeak-${build.replace("-rc", "rc")}-x86_64.pkg.tar.zst`],
    arches.map(arch => `beamspeak_${build.replace("-rc", "~rc")}_${arch}.deb`),
  ];
  const expected = new Map<string, string>();
  const originals = new Map<string, string>();
  const sets = JSON.parse(sums);
  if (!Array.isArray(sets) || sets.length !== names.length) throw Error("Incomplete release");
  for (const [i, group] of names.entries()) {
    const files = JSON.parse(sets[i]);
    if (Object.keys(files).length !== group.length) throw Error("Unexpected files");
    for (const name of group) {
      if (typeof files[name] !== "string" || !/^[a-f0-9]{64}$/.test(files[name])) throw Error("Invalid digest");
      const asset = name.replace("~", ".");
      originals.set(asset, name);
      expected.set(asset, files[name]);
    }
  }
  const ref = encodeURIComponent(`release/${tag}`);
  const source = await (await checked(request(`${forgejo}/api/v1/repos/${repo}/tags/${ref}`))).json();
  if (source.name !== `release/${tag}` || source.commit?.sha !== revision) throw Error("Forgejo tag mismatch");
  const authorization = `Bearer ${await token()}`;
  async function github(path: string, method = "GET", data?: object) {
    const binary = data instanceof ArrayBuffer;
    const response = await checked(request((binary ? uploads : api) + path, {
      method, redirect: "error", headers: { authorization, "User-Agent": "beamspeak-native-ci",
        "Content-Type": binary ? "application/octet-stream" : "application/json" },
      body: binary ? data : JSON.stringify(data),
    }));
    return response.json();
  }
  async function checkRef() {
    const target = (await github(`/git/ref/tags/${tag}`)).object;
    if (target.type !== "tag" || target.sha !== object) throw Error("GitHub tag mismatch");
  }
  await checkRef();
  const body = `BeamSpeak ${tag} (source: ${revision})`;
  const matches: Release[] = [];
  for (let page = 1; ; page++) {
    const releases: Release[] = await github(`/releases?per_page=100&page=${page}`);
    matches.push(...releases.filter(r => r.tag_name === tag));
    if (releases.length < 100) break;
  }
  if (matches.length > 1) throw Error("Duplicate releases");
  const release: Release = matches[0] ?? await github("/releases", "POST", {
    tag_name: tag, target_commitish: revision, name: tag, body, draft: true, prerelease: true, make_latest: "false",
  });
  if (release.name !== tag || release.tag_name !== tag || release.body !== body || release.prerelease !== true ||
      !Number.isSafeInteger(release.id) || typeof release.draft !== "boolean") throw Error("Conflicting release");
  const path = `/releases/${release.id}`;
  async function missing() {
    const remaining = new Map(expected);
    const assets: Asset[] = await github(`${path}/assets?per_page=100`);
    for (const asset of assets) {
      if (!remaining.has(asset.name) || asset.state !== "uploaded" || asset.digest !== `sha256:${remaining.get(asset.name)}`) {
        throw Error("Conflicting asset");
      }
      remaining.delete(asset.name);
    }
    return remaining;
  }
  const pending = await missing();
  if (!release.draft) {
    if (pending.size) throw Error("Incomplete public release");
    return;
  }
  for (const [name, digest] of pending) {
    const file = await checked(request(`${forgejo}/${repo}/releases/download/${ref}/${originals.get(name)}`));
    const data = await file.arrayBuffer();
    if (createHash("sha256").update(new Uint8Array(data)).digest("hex") !== digest) throw Error("Download mismatch");
    await github(`${path}/assets?name=${encodeURIComponent(name)}`, "POST", data);
  }
  if ((await missing()).size) throw Error("Missing assets");
  await checkRef();
  const current = await github(path);
  if (current.name !== tag || current.tag_name !== tag || current.body !== body || !current.draft || !current.prerelease) throw Error("Draft changed");
  await github(path, "PATCH", { draft: false, prerelease: true, make_latest: "false" });
}

if (import.meta.main) {
  const { TAG, REVISION, OBJECT, SUMS } = process.env;
  await mirror(TAG!, REVISION!, OBJECT!, SUMS!, credential);
}
