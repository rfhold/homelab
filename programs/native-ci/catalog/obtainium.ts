export function obtainium(
  repo: string,
  packageId: string,
  pattern: string,
  displayName?: string,
): { add: string; config: unknown } {
  const url = new URL(repo);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Expected a credential-free HTTPS repository URL");
  }
  const [, author, name] = url.pathname.split("/");
  const app = {
    id: packageId,
    url: repo,
    author,
    name: displayName ?? (packageId === "io.beamspeak" ? "BeamSpeak" : name),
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
