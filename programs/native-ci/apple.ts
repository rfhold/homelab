import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { registered } from "./registry";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync, unlinkSync, linkSync, existsSync } from "node:fs";

const id = /^[a-f0-9]{32}$/;
const digest = /^[a-f0-9]{64}$/;
const queue = "/artifacts/apple-requests";
const lifetime = 110 * 60 * 1000;
type RequestData = { application: string; job: string; platform: string; revision: string; version: string; expires: number; request: string };
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const blank = (status = 204) => new Response(null, { status });

export function locate(req: RequestData): { dir: string; archive: string; filename: string; sha256: string } {
  const { application, job, platform, revision, version, expires } = req;
  const match = /^\d{1,5}\.\d{1,2}\.\d{1,2}-rc\.([1-9]\d{0,3})$/.exec(version);
  registered(application, platform);
  if (!id.test(job) || !["macos", "ios", "tvos"].includes(platform) || !/^[a-f0-9]{40}$/.test(revision)
      || !match || !Number.isSafeInteger(expires) || expires <= Date.now()) throw Error("Invalid signing request");
  const attempts = readdirSync(`/artifacts/${job}`).filter(a => id.test(a) && existsSync(`/artifacts/${job}/${a}/manifest.json`));
  if (attempts.length !== 1) throw Error("Expected one completed build");
  const dir = `/artifacts/${job}/${attempts[0]}`;
  const manifest = read(`${dir}/manifest.json`);
  const stem = `${application}-${platform}-${version}-${match[1]}`;
  const archive = stem + (platform === "macos" ? ".zip" : ".xcarchive.zip");
  if (manifest.application !== application || manifest.id !== job || manifest.attempt !== attempts[0] ||
      manifest.platform !== platform || manifest.version !== version || manifest.number !== Number(match[1]) ||
      manifest.revision !== revision || Object.keys(manifest.files).length !== 1 || !digest.test(manifest.files[archive])) {
    throw Error("Build manifest mismatch");
  }
  return { dir, archive, filename: stem + (platform === "macos" ? ".zip" : ".ipa"), sha256: manifest.files[archive] };
}

async function enqueue(): Promise<void> {
  const { JOB: job, PLATFORM: platform, REVISION: revision, VERSION: version } = process.env as Record<string, string>;
  const req = { application: process.env.APPLICATION!, job, platform, revision, version, expires: Date.now() + lifetime, request: randomBytes(16).toString("hex") };
  const { dir, filename } = locate(req);
  mkdirSync(queue, { recursive: true, mode: 0o700 });
  const path = `${queue}/${job}`;
  const temp = `${path}.${randomBytes(8).toString("hex")}`;
  writeFileSync(temp, JSON.stringify(req), { flag: "wx", mode: 0o600 });
  try { linkSync(temp, path); } finally { unlinkSync(temp); }
  try {
    while (Date.now() < req.expires) {
      if (existsSync(`${dir}/signed/failed-${req.request}`)) throw Error("Apple signing failed");
      if (existsSync(`${dir}/signed/sha256`)) {
        const hash = readFileSync(`${dir}/signed/sha256`, "utf8");
        if (!digest.test(hash)) throw Error("Invalid signature receipt");
        const signed = Bun.file(`${dir}/signed/${filename}`);
        const verify = createHash("sha256");
        for await (const chunk of signed.stream()) verify.update(chunk);
        if (verify.digest("hex") !== hash) throw Error("Signature receipt mismatch");
        writeFileSync(process.env.RESULT!, hash);
        return;
      }
      await pause(3000);
    }
    throw Error("Apple signer timeout");
  } finally {
    if (existsSync(path) && read(path).request === req.request) unlinkSync(path);
  }
}

export function authenticated(header: string, expected: string): boolean {
  if (!/^Bearer [0-9a-f]{64}$/.test(header) || !digest.test(expected)) return false;
  return timingSafeEqual(createHash("sha256").update(header.slice(7)).digest(), Buffer.from(expected, "hex"));
}

function serve(): void {
  const { FINGERPRINT, BAO, AUTH, ROLE } = process.env;
  if (!FINGERPRINT || BAO !== "https://openbao.holdenitdown.net" || !AUTH || !ROLE) throw Error("Invalid signing configuration");
  mkdirSync(queue, { recursive: true, mode: 0o700 });
  const claims = new Map<string, { lease: string; issued: boolean; writing: boolean; expires: number; request: string }>();
  Bun.serve({
    port: 8080, maxRequestBodySize: 512 * 1024 * 1024, idleTimeout: 120,
    async fetch(r: Request) {
      const path = new URL(r.url).pathname;
      if (path === "/health") return blank();
      if (!authenticated(r.headers.get("Authorization") ?? "", FINGERPRINT)) return blank(403);
      if (path === "/apple/v1/claim" && r.method === "POST") {
        for (const [job, claim] of claims) if (Date.now() > claim.expires) claims.delete(job);
        for (const job of readdirSync(queue).filter(j => id.test(j))) {
          const request: RequestData = read(`${queue}/${job}`);
          if (claims.get(job)?.request === request.request) continue;
          if (request.expires <= Date.now()) { unlinkSync(`${queue}/${job}`); continue; }
          if (request.job !== job || !id.test(request.request)) continue;
          const { dir, sha256 } = locate(request);
          if (existsSync(`${dir}/signed/failed-${request.request}`) || existsSync(`${dir}/signed/sha256`)) continue;
          const lease = randomBytes(16).toString("hex");
          claims.set(job, { lease, expires: request.expires, request: request.request, issued: false, writing: false });
          const { platform, revision, version } = request;
          return Response.json({ application: request.application, job, platform, revision, version, lease, sha256,
            registration: registered(request.application, platform) });
        }
        return blank();
      }
      const match = /^\/apple\/v1\/([a-f0-9]{32})\/(archive|credentials|signed|failed)$/.exec(path);
      if (!match) return blank(404);
      const [, job, action] = match;
      const claim = claims.get(job);
      if (!claim || claim.lease !== r.headers.get("X-Lease") || claim.writing || claim.expires <= Date.now()) return blank(409);
      const req: RequestData = read(`${queue}/${job}`);
      if (req.request !== claim.request || req.job !== job) return blank(409);
      const { dir, filename, archive } = locate(req);
      if (action === "archive" && r.method === "GET") return new Response(Bun.file(`${dir}/${archive}`));
      if (action === "credentials" && r.method === "POST" && !claim.issued) {
        claim.issued = true;
        const login = await fetch(`${BAO}/v1/auth/${AUTH}/login`, {
          method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jwt: readFileSync("/jwt/token","utf8"), role: `${req.application}-apple-sign-v1-${req.platform}` }),
          signal: AbortSignal.timeout(20000),
        });
        if (!login.ok) return blank(502);
        const auth = (await login.json()).auth;
        if (!auth.client_token || auth.lease_duration > 300) return blank(502);
        return Response.json({ token: auth.client_token }, { headers: { "Cache-Control": "no-store" } });
      }
      const signed = `${dir}/signed`;
      mkdirSync(signed, { recursive: true, mode: 0o700 });
      if (action === "failed" && r.method === "POST") {
        writeFileSync(`${signed}/failed-${req.request}`, "", { flag: "wx" });
        claims.delete(job);
        return blank();
      }
      const sha = r.headers.get("X-SHA256") ?? "";
      if (action !== "signed" || r.method !== "PUT" || !digest.test(sha) || !r.body) return blank(400);
      claim.writing = true;
      const temp = `${signed}/.${randomBytes(12).toString("hex")}`;
      const hash = createHash("sha256");
      const writer = Bun.file(temp).writer();
      let closed = false;
      try {
        let bytes = 0;
        for await (const chunk of r.body) {
          bytes += chunk.length;
          hash.update(chunk);
          await writer.write(chunk);
        }
        await writer.end();
        closed = true;
        if (!bytes || hash.digest("hex") !== sha || Date.now() >= claim.expires || !existsSync(`${queue}/${job}`)) return blank(400);
        chmodSync(temp, 0o600);
        if (read(`${queue}/${job}`).request !== claim.request) return blank(409);
        if (existsSync(`${signed}/${filename}`)) {
          const prior = createHash("sha256");
          for await (const chunk of Bun.file(`${signed}/${filename}`).stream()) prior.update(chunk);
          if (prior.digest("hex") !== sha) return blank(409);
        } else linkSync(temp, `${signed}/${filename}`);
        const receipt = `${temp}.sha256`;
        writeFileSync(receipt, sha, { flag: "wx", mode: 0o600 });
        try { linkSync(receipt, `${signed}/sha256`); } finally { unlinkSync(receipt); }
        claims.delete(job);
        return blank();
      } finally {
        claim.writing = false;
        if (!closed) await writer.end();
        if (existsSync(temp)) unlinkSync(temp);
      }
    },
    error: () => blank(500),
  });
}

if (import.meta.main) {
  if (process.argv[2] === "enqueue") await enqueue();
  else serve();
}
