import * as assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { ForgejoPushMirrorProvider, ForgejoRepositoryProvider } from "./forgejo";

const repo = { origin: "https://forgejo.example.org", owner: "team", name: "example", private: true };
const mirror = {
  origin: repo.origin, owner: repo.owner, name: repo.name,
  url: "https://github.com/team/example.git", username: "bot",
  branches: ["main", "release/*"], interval: "1h", onPush: true, githubToken: "",
};
const currentMirror = {
  remote_address: "https://github.com/Team/example",
  remote_name: "remote_mirror",
  branch_filter: "release/*, main",
  interval: "1h0m0s",
  sync_on_commit: true,
};
const originalFetch = globalThis.fetch;
const originalToken = process.env.FORGEJO_ACCESS_TOKEN;

beforeEach(() => {
  process.env.FORGEJO_ACCESS_TOKEN = "test-forgejo-token";
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalToken === undefined) delete process.env.FORGEJO_ACCESS_TOKEN;
  else process.env.FORGEJO_ACCESS_TOKEN = originalToken;
});

function mockApi(...responses: Response[]): { url: string; init?: RequestInit }[] {
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const response = responses.shift();
    if (!response) throw new Error("Unexpected Forgejo API call");
    return response;
  };
  return calls;
}

test("adopts a repository with no write", async () => {
  const calls = mockApi(Response.json({ private: true }));
  assert.equal((await new ForgejoRepositoryProvider().create(repo)).id, "team/example");
  assert.deepEqual(calls.map(({ init }) => init?.method), ["GET"]);
});

test("creates an absent repository and stops on other lookup failures", async () => {
  const calls = mockApi(new Response(null, { status: 404 }), Response.json({ login: "bot" }), Response.json({}));
  await new ForgejoRepositoryProvider().create(repo);
  assert.equal(calls[2].url, `${repo.origin}/api/v1/orgs/team/repos`);
  assert.deepEqual(JSON.parse(String(calls[2].init?.body)), {
    name: "example", private: true, auto_init: false,
  });

  const denied = mockApi(new Response(null, { status: 403 }));
  await assert.rejects(new ForgejoRepositoryProvider().create(repo), /HTTP 403/);
  assert.equal(denied.length, 1);
});

test("adopts a matching push mirror with no GitHub token or write", async () => {
  const headers = { "x-total-count": "2" };
  const calls = mockApi(
    Response.json([{ ...currentMirror, remote_address: "https://github.com/team/other" }], { headers }),
    Response.json([currentMirror], { headers }),
  );
  const result = await new ForgejoPushMirrorProvider().create(mirror);
  assert.equal(result.outs?.remoteName, currentMirror.remote_name);
  assert.equal(result.outs?.status, "configured");
  assert.deepEqual(calls.map(({ init }) => init?.method), ["GET", "GET"]);
  assert.match(calls[1].url, /\?page=2$/);
});

test("defers an absent mirror with no token and creates it once the stash supplies one", async () => {
  const provider = new ForgejoPushMirrorProvider();
  const calls = mockApi(Response.json([]), Response.json([]), Response.json(currentMirror));
  const pending = await provider.create(mirror);
  assert.equal(pending.outs?.status, "awaiting-token");
  assert.equal(calls.length, 1);

  const desired = { ...mirror, githubToken: "test-github-token" };
  assert.equal((await provider.diff(pending.id, pending.outs!, desired)).changes, true);
  assert.equal((await provider.update(pending.id, pending.outs!, desired)).outs?.status, "configured");
  assert.deepEqual(JSON.parse(String(calls[2].init?.body)), {
    remote_address: desired.url,
    remote_username: desired.username,
    remote_password: desired.githubToken,
    branch_filter: "main,release/*",
    interval: "1h",
    sync_on_commit: true,
  });
});

test("reports conflicting and ambiguous mirrors with no write", async () => {
  const conflict = mockApi(Response.json([{ ...currentMirror, sync_on_commit: false }]));
  await assert.rejects(new ForgejoPushMirrorProvider().create(mirror), /differs from config/);
  assert.equal(conflict.length, 1);

  const duplicate = mockApi(Response.json([currentMirror, currentMirror]));
  await assert.rejects(new ForgejoPushMirrorProvider().create(mirror), /duplicate push mirrors/);
  assert.equal(duplicate.length, 1);
});

test("does not create a second destination or restore a removed mirror on update", async () => {
  const provider = new ForgejoPushMirrorProvider();
  const mirrorWithToken = { ...mirror, githubToken: "test-github-token" };
  mockApi(Response.json([currentMirror]));
  const current = await provider.create(mirrorWithToken);

  const newDestination = { ...mirrorWithToken, url: "https://github.com/team/new.git" };
  const diff = await provider.diff(current.id, current.outs!, newDestination);
  assert.equal(diff.changes, true);
  assert.deepEqual(diff.replaces, []);
  const existing = mockApi(Response.json([currentMirror]));
  await assert.rejects(provider.update(current.id, current.outs!, newDestination), /previous destination/);
  assert.deepEqual(existing.map(({ init }) => init?.method), ["GET"]);

  const missing = mockApi(Response.json([]));
  await assert.rejects(provider.update(current.id, current.outs!, mirrorWithToken), /is missing/);
  assert.deepEqual(missing.map(({ init }) => init?.method), ["GET"]);

  mockApi(Response.json([{ ...currentMirror, remote_address: newDestination.url }]));
  const adopted = await provider.update(current.id, current.outs!, newDestination);
  assert.equal(adopted.outs?.url, newDestination.url);
});

test("matches equivalent durations in Forgejo's response", async () => {
  mockApi(Response.json([{ ...currentMirror, interval: "500ms" }]));
  const current = await new ForgejoPushMirrorProvider().create({ ...mirror, interval: "0.5s" });
  assert.equal(current.outs?.status, "configured");
});
