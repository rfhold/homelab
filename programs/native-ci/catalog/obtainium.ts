export function apkPattern(id: string, platform: "android" | "android-tv"): string {
  return String.raw`^${id}-${platform}-[0-9]+\.[0-9]+\.[0-9]+-rc\.[1-9][0-9]{0,3}-[1-9][0-9]{0,3}\.apk$`;
}

export function obtainium(
  repo: string,
  packageId: string,
  pattern: string,
  name: string,
): { add: string; config: unknown } {
  const url = new URL(repo);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Expected a credential-free HTTPS repository URL");
  }
  const [, author] = url.pathname.split("/");
  const app = {
    id: packageId,
    url: repo,
    author,
    name,
    overrideSource: "Codeberg",
    additionalSettings: JSON.stringify({
      includePrereleases: true,
      fallbackToOlderReleases: true,
      apkFilterRegEx: pattern,
    }),
  };
  return {
    add: `obtainium://app/${encodeURIComponent(JSON.stringify(app))}`,
    config: { apps: [app] },
  };
}
