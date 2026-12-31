import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatch } from "./dispatch";
import { mirror } from "./mirror";

const revision = "1".repeat(40);
const object = "2".repeat(40);
const tag = "v0.1.0-rc.10";
const aggregate = `${revision} ${tag} beamspeak ${object}`;
const platforms = ["android", "macos", "windows", "arch", "debian", "ios"];
const lines = platforms.map(platform => `${revision} ${tag}-${platform} beamspeak`);
const names = [
  ["beamspeak-android-0.1.0-rc.10-10.apk"], ["beamspeak-macos-0.1.0-rc.10-10.zip"],
  ["beamspeak-windows-amd64-0.1.0-rc.10-10.zip", "beamspeak-windows-arm64-0.1.0-rc.10-10.zip"],
  ["beamspeak-0.1.0rc.10-10-x86_64.pkg.tar.zst"],
  ["beamspeak_0.1.0~rc.10-10_amd64.deb", "beamspeak_0.1.0~rc.10-10_arm64.deb"],
];
const digest = (name: string) => createHash("sha256").update(name).digest("hex");
const sums = JSON.stringify(names.map(group => JSON.stringify(Object.fromEntries(group.map(name => [name, digest(name)])))));

test("only verified BeamSpeak aggregate tags opt in; platform tags keep their own records", () => {
  const dir = mkdtempSync(join(tmpdir(), "native-tags-"));
  try {
    writeFileSync(join(dir, "git"), `#!/bin/sh
case "$1" in
  ls-remote) for name in ${tag} ${tag}-android v0.1.0 v0.1.0-rc.11 v0.1.0-rc.12; do
    echo "${object} refs/tags/$name"
  done ;;
  init) mkdir "$3" ;;
  show-ref) echo ${object} ;;
  cat-file) echo tag ;;
  for-each-ref) echo "\${3#refs/tags/}" ;;
  verify-tag) test "$tag" != v0.1.0-rc.11 ;;
  rev-parse) echo ${revision} ;;
  merge-base) test "$tag" != v0.1.0-rc.12 ;;
  fetch) ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    const script = readFileSync(join(import.meta.dirname, "tags.sh"), "utf8")
      .replaceAll("/tmp/", `${dir}/`).replaceAll("/work/", `${dir}/`).replace("  tag=", "  export tag=");
    for (const app of ["beamspeak", "screenroom"]) {
      execFileSync("sh", ["-c", script, "tags.sh", app, "android"], { env: { PATH: `${dir}:/bin` } });
    }
    expect(readFileSync(join(dir, "aggregates"), "utf8")).toBe(`${aggregate}\n`);
    expect(readFileSync(join(dir, "verified"), "utf8")).toBe(`${lines[0]}\n${revision} ${tag}-android screenroom\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one mirror requires aggregate, matching signed tags and successful public runs only", async () => {
  const runs = new Map<string, any>();
  const request = async (path: string, body?: any) => {
    if (body) {
      expect(runs.has("/" + body.metadata.name)).toBe(false);
      runs.set("/" + body.metadata.name, body);
      return Response.json(body);
    }
    return runs.has(path) ? Response.json(runs.get(path)) : new Response(null, { status: 404 });
  };
  await dispatch([...lines, ...lines], [aggregate], request);
  expect(runs.size).toBe(6);
  let i = 0;
  for (const run of runs.values()) {
    if (i === 5) break;
    run.status = { conditions: [{ type: "Succeeded", status: "True" }],
      results: [{ name: "digests", value: JSON.parse(sums)[i++] }] };
  }
  await dispatch(lines, [], request);
  await dispatch(lines.slice(0, 5), [aggregate], request);
  await dispatch(lines, [aggregate.replace(revision, object)], request);
  const android = runs.get("/beamspeak-0-1-0-rc-10-android");
  android.status.conditions[0].status = "False";
  await dispatch(lines, [aggregate], request);
  expect(runs.size).toBe(6);
  android.status.conditions[0].status = "True";
  await dispatch(lines, [aggregate], request);
  await dispatch(lines, [aggregate], request);
  expect(runs.size).toBe(7);
  const run = runs.get("/beamspeak-0-1-0-rc-10-github");
  expect(run.spec.taskRunTemplate.serviceAccountName).toBe("beamspeak-github-v1");
  expect(run.spec.pipelineSpec.tasks[0].params).toContainEqual({ name: "sums", value: sums });
  expect(JSON.stringify(run)).not.toContain("ios");
  await expect(dispatch(lines, [aggregate.replace("beamspeak", "screenroom")], request)).rejects.toThrow();
  await expect(dispatch([lines[0].replace(revision, object)], [], request)).rejects.toThrow("Tag moved");
});

function fixture() {
  const state = { source: revision, target: object, corrupt: "", rename: false, writes: 0, secrets: 0 };
  const assets: { name: string; state: string; digest: string }[] = [];
  let release: any;
  const request = async (url: string, options?: RequestInit) => {
    const { hostname, pathname, searchParams } = new URL(url);
    if (hostname === "git.holdenitdown.net") {
      expect(options).toBeUndefined();
      if (pathname.includes("/tags/")) return Response.json({ name: `release/${tag}`, commit: { sha: state.source } });
      const name = pathname.split("/").at(-1)!;
      return new Response(name === state.corrupt ? "bad" : name);
    }
    expect(new Headers(options?.headers).get("authorization")).toBe("Bearer fake");
    expect(options?.redirect).toBe("error");
    const path = pathname.replace("/repos/rfhold/beamspeak", "");
    if (options?.method === "GET") {
      if (path === `/git/ref/tags/${tag}`) return Response.json({ object: { type: "tag", sha: state.target } });
      if (path === "/releases") return Response.json(release ? [release] : []);
      if (path === "/releases/1/assets") return Response.json(assets);
      if (path === "/releases/1") {
        if (state.rename) release.name = "Another draft";
        return Response.json(release);
      }
      throw Error(path);
    }
    state.writes++;
    if (hostname === "uploads.github.com") {
      const name = searchParams.get("name")!;
      const original = new TextDecoder().decode(options!.body as ArrayBuffer);
      expect(original.replace("~", ".")).toBe(name);
      assets.push({ name, state: "uploaded", digest: `sha256:${digest(original)}` });
      return Response.json({});
    }
    const data = JSON.parse(String(options?.body));
    expect(data.make_latest).toBe("false");
    expect(data.prerelease).toBe(true);
    if (path === "/releases") {
      expect(data.draft).toBe(true);
      release = { ...data, id: 1 };
    } else {
      expect(options?.method).toBe("PATCH");
      expect(assets.map(a => a.name)).toEqual(names.flat().map(n => n.replace("~", ".")));
      Object.assign(release, data);
    }
    return Response.json(release);
  };
  return { state, assets, draft: () => release?.draft,
    run: (input = sums) => mirror(tag, revision, object, input, async () => { state.secrets++; return "fake"; }, request) };
}

test("a changed title prevents publication and draft reuse", async () => {
  const f = fixture();
  f.state.rename = true;
  await expect(f.run()).rejects.toThrow("Draft changed");
  await expect(f.run()).rejects.toThrow("Conflicting release");
  expect(f.draft()).toBe(true);
});

test("interrupted draft resumes without overwriting; identical published release is a no-op", async () => {
  const f = fixture();
  f.state.corrupt = names[1][0];
  await expect(f.run()).rejects.toThrow("Download mismatch");
  expect(f.draft()).toBe(true);
  expect(f.assets.length).toBe(1);
  f.state.corrupt = "";
  await f.run();
  expect(f.draft()).toBe(false);
  await f.run();
  expect(f.state.writes).toBe(9);
  f.assets[0].digest = "wrong";
  await expect(f.run()).rejects.toThrow("Conflicting asset");
  expect(f.state.writes).toBe(9);
});

test("reject private or incomplete inputs and mismatched refs before GitHub writes", async () => {
  const f = fixture();
  await expect(f.run("[]")).rejects.toThrow();
  await expect(f.run(sums.replace("android", "ios"))).rejects.toThrow();
  f.state.source = object;
  await expect(f.run()).rejects.toThrow("Forgejo tag mismatch");
  expect(f.state.secrets).toBe(0);
  f.state.source = revision;
  f.state.target = revision;
  await expect(f.run()).rejects.toThrow("GitHub tag mismatch");
  expect(f.state.writes).toBe(0);
});
