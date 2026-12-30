import { page } from "./page";
import { obtainium } from "./obtainium";
import { registry, releases, manifest, origin } from "./store";
import type { App } from "./types";

export function respond(req: Request, root = "/catalog"): Response {
  const path = new URL(req.url).pathname;
  const headers = {
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow",
  };
  if (!["GET", "HEAD"].includes(req.method)) return new Response(null, { status: 405 });
  if (path === "/health") return new Response("ok");
  const apps: App[] = [];
  for (const app of registry) {
    const base = `/${app.id}`;
    if (path === `${base}/icon.png`) return new Response(Bun.file(`${import.meta.dir}/${app.id}.png`), { headers });
    const ios = releases(`${root}${base}/ios`);
    const [android] = releases(`${root}${base}/android`);
    const config = obtainium(app.repository, app.android, app.apk);
    const download = `${base}/obtainium.json`;
    if (android && path === download) return Response.json(config.config, {
      headers: { ...headers, "Content-Disposition": `attachment; filename="${app.id}-obtainium.json"` },
    });
    for (const release of ios) {
      const prefix = `${base}/${release.version}`;
      if (path === `${prefix}/manifest.plist`) return new Response(manifest(app, release), {
        headers: { ...headers, "Content-Type": "application/xml" },
      });
      if (path === `${prefix}/app.ipa`) return new Response(Bun.file(`${root}${base}/ios/${release.version}/app.ipa`), {
        headers: { ...headers, "Content-Type": "application/octet-stream", ETag: `"${release.sha256}"` },
      });
    }
    if (ios.length || android) apps.push({
      id: app.id, name: app.name, icon: `${base}/icon.png`,
      ios: ios.map(r => ({
        version: r.version, build: r.version.split(".").at(-1)!, date: r.date, expires: r.expires!, size: r.size,
        notes: r.notes ?? "", install: `itms-services://?action=download-manifest&url=${encodeURIComponent(`${origin}${base}/${r.version}/manifest.plist`)}`,
      })),
      android: android ? { version: android.version, repository: app.repository, apk: android.apk!, add: config.add, config: download } : undefined,
    });
  }
  if (path !== "/") return new Response(null, { status: 404 });
  return new Response(page(apps), { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
}

if (import.meta.main) Bun.serve({ port: 8080, fetch: (req: Request) => respond(req), error: () => new Response(null, { status: 503 }) });
