import { page } from "./page";
import { apkPattern, obtainium } from "./obtainium";
import { icon, registry, releases, manifest, origin } from "./store";
import type { App } from "./types";

export function respond(req: Request, root = "/catalog", entries = registry): Response {
  const path = new URL(req.url).pathname;
  const headers = {
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow",
  };
  if (!["GET", "HEAD"].includes(req.method)) return new Response(null, { status: 405 });
  if (path === "/health") return new Response("ok");
  const apps: App[] = [];
  for (const app of entries) {
    const base = `/${app.id}`;
    if (path === `${base}/icon.png`) return new Response(new Uint8Array(icon(app.id)), {
      headers: { ...headers, "Content-Type": "image/png" },
    });
    const android: App["android"] = [];
    for (const platform of ["android", "android-tv"] as const) {
      const packageId = app.platforms[platform];
      if (!packageId) continue;
      const tv = platform === "android-tv";
      const [latest] = releases(`${root}${base}/${platform}`);
      if (!latest) continue;
      const config = obtainium(app.repository, packageId, apkPattern(app.id, platform), tv ? `${app.name} TV` : app.name);
      const download = `${base}${tv ? "/android-tv" : ""}/obtainium.json`;
      if (path === download) return Response.json(config.config, {
        headers: { ...headers, "Content-Disposition": `attachment; filename="${app.id}${tv ? "-android-tv" : ""}-obtainium.json"` },
      });
      android.push({ label: tv ? "Android TV" : "Android", version: latest.version, apk: latest.apk, add: config.add, config: download });
    }
    const apple: App["apple"] = [];
    for (const platform of ["ios", "tvos"] as const) {
      const tv = platform === "tvos";
      if (!app.platforms[platform]) continue;
      const dir = `${root}${base}/${platform}`;
      const builds: App["apple"][number]["builds"] = [];
      for (const release of releases(dir)) {
        const prefix = `${base}${tv ? "/tvos" : ""}/${release.version}`;
        if (!tv && path === `${prefix}/manifest.plist`) return new Response(manifest(app, release), {
          headers: { ...headers, "Content-Type": "application/xml" },
        });
        if (path === `${prefix}/app.ipa`) return new Response(Bun.file(`${dir}/${release.version}/app.ipa`), {
          headers: {
            ...headers, "Content-Type": "application/octet-stream", ETag: `"${release.sha256}"`,
            ...(tv ? { "Content-Disposition": `attachment; filename="${app.id}-tvos-${release.version}.ipa"` } : {}),
          },
        });
        builds.push({
          version: release.version, build: release.version.split(".").at(-1)!, date: release.date,
          expires: release.expires, size: release.size, notes: release.notes ?? "",
          install: tv ? `${prefix}/app.ipa` : `itms-services://?action=download-manifest&url=${encodeURIComponent(`${origin}${prefix}/manifest.plist`)}`,
        });
      }
      if (builds.length) apple.push({ label: tv ? "tvOS" : "iOS", builds });
    }
    if (apple.length || android.length) apps.push({ id: app.id, name: app.name, icon: `${base}/icon.png`, apple, android });
  }
  if (path !== "/") return new Response(null, { status: 404 });
  return new Response(page(apps), { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
}

if (import.meta.main) Bun.serve({ port: 8080, fetch: (req: Request) => respond(req), error: () => new Response(null, { status: 503 }) });
