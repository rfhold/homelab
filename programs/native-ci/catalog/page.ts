import type { App, AppleBuild } from "./types";

export function page(apps: App[]): string {
  const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
  const dates = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });
  const date = (iso: string) => `<time datetime="${escape(iso)}">${dates.format(new Date(iso))}</time>`;
  const icon = (path: string) => `<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    <path d="${path}"/></svg>`;
  const lock = icon("M7 10V7a5 5 0 0 1 10 0v3M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2ZM12 14v3");
  const download = icon("M12 3v12m-5-5 5 5 5-5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3");
  const plus = icon("M5 12h14M12 5v14");
  const release = (build: AppleBuild, latest: boolean, label: "iOS" | "tvOS") => {
    const tv = label === "tvOS";
    const guidance = tv ? "Download the IPA on a Mac. Use Apple Configurator to install it on a registered Apple TV."
      : "Open this page in Safari on a registered device.";
    const size = (build.size / 1_000_000).toLocaleString("en-US", { maximumFractionDigits: 1 });
    return `<div class="release">
      <div class="row">
        ${latest ? `<h3>${label}</h3>` : ""}
        <strong>${escape(build.version)} <span>· Build ${escape(build.build)}</span></strong>
      </div>
      <p class="meta">${date(build.date)} · ${size} MB${build.expires ? ` · Expires ${date(build.expires)}` : ""}</p>
      ${latest ? `<p>${guidance}</p>` : ""}
      <a class="action" href="${escape(build.install)}">${download}${tv ? "Download IPA" : "Install"}${latest ? ` for ${label}` : ` build ${escape(build.build)}`}</a>
      ${build.notes.trim() ? `<details><summary>Release notes</summary><p class="notes">${escape(build.notes)}</p></details>` : ""}
    </div>`;
  };

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Apps</title>
<style>
  :root {
    color-scheme: light dark;
    --paper: #f2f6f5; --card: #fff; --ink: #132c30; --quiet: #496166;
    --line: #dbe5e4; --accent: #006b60; --button: #fff; --tint: #e2f4ee;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --paper: #0c171a; --card: #152427; --ink: #f0faf7; --quiet: #acc4c3;
      --line: #314447; --accent: #80e4cb; --button: #07322d; --tint: #203f3d;
    }
  }
  * { box-sizing: border-box }
  body {
    margin: 0; background: var(--paper); color: var(--ink);
    font: 1rem/1.45 system-ui, sans-serif; overflow-wrap: anywhere;
  }
  main { max-width: 36rem; margin: auto; padding: clamp(1.5rem, 7vh, 5rem) 1rem 3rem }
  .row, header, nav, .action, aside { display: flex; align-items: center; gap: .5rem }
  .row { justify-content: space-between; flex-wrap: wrap }
  h1, h2, h3, p { margin: 0 }
  h1 { font-size: 2.5rem; letter-spacing: -.055em }
  h2 { font-size: 1.5rem; letter-spacing: -.035em }
  h3 { font-size: 1.125rem; letter-spacing: -.02em }
  aside, p, span, .meta { color: var(--quiet) }
  aside, .meta { font-size: .8125rem; font-weight: 500 }
  aside svg { width: 1rem }
  article {
    margin-top: 1.25rem; background: var(--card); border: 1px solid var(--line);
    border-radius: 1.5rem; box-shadow: 0 8px 28px #092f3410;
    padding-inline: clamp(1rem, 5vw, 1.75rem);
  }
  header, section { padding-block: 1.25rem }
  header { gap: 1rem }
  img { border-radius: 23%; object-fit: cover; flex: none; box-shadow: 0 2px 8px #092f341a }
  section, .release + .release { border-top: 1px solid var(--line) }
  strong { font-size: .9375rem; font-weight: 600 }
  span { font-weight: 400 }
  p { margin-top: .625rem; font-size: .9375rem }
  .meta { margin-top: .25rem; font-variant-numeric: tabular-nums }
  time { white-space: nowrap }
  a, summary { color: var(--accent); font-size: .9375rem; font-weight: 600; cursor: pointer }
  a { text-underline-offset: .2em }
  :focus-visible { outline: 3px solid var(--accent); outline-offset: 3px }
  .action {
    justify-content: center; min-height: 3rem; margin-top: 1rem; padding: .625rem;
    border-radius: .875rem; font-size: 1rem; text-decoration: none;
    color: var(--button); background: var(--accent);
  }
  svg { flex: none }
  .release:not(:first-child) { padding-top: 1rem }
  .release:not(:last-child) { padding-bottom: 1rem }
  details .action { color: var(--accent); background: var(--tint) }
  details, nav { margin-top: .5rem }
  summary, nav a { padding-block: .7rem; min-height: 44px }
  .notes { white-space: pre-wrap; margin: 0 0 .5rem; color: var(--ink) }
  nav { justify-content: space-between; flex-wrap: wrap }
  nav a:last-child { color: var(--quiet); font-weight: 500 }
  @media (hover: hover) {
    .action:hover { filter: brightness(.92) }
    summary:hover, nav a:hover { text-decoration: underline; text-decoration-thickness: 2px }
  }
</style>
</head>
<body>
<main>
  <div class="row"><h1>Apps</h1><aside>${lock}Private network</aside></div>
  ${apps.map(({ name, icon, apple, android }) => {
    return `<article>
      <header>${icon ? `<img src="${escape(icon)}" alt="" width="64" height="64">` : ""}<h2>${escape(name)}</h2></header>
      ${apple.length || android.length ? "" : "<p>No builds available yet.</p>"}
      ${apple.map(({ label, builds: [latest, ...previous] }) => `<section>
        ${release(latest, true, label)}
        ${previous.length ? `<details><summary>Previous builds (${previous.length})</summary>
          ${previous.map(build => release(build, false, label)).join("")}</details>` : ""}
      </section>`).join("")}
      ${android.map(({ label, version, add, config, apk }) => `<section>
        <div class="row"><h3>${escape(label)}</h3><strong>${escape(version)}</strong></div>
        <p>Use Obtainium to install the app and check for updates.</p>
        <a class="action" href="${escape(add)}">${plus}Add to Obtainium</a>
        <nav aria-label="${escape(label)} downloads for ${escape(name)}">
          <a download href="${escape(config)}">Download JSON</a>
          ${apk ? `<a href="${escape(apk)}">Download APK</a>` : ""}
        </nav>
      </section>`).join("")}
    </article>`;
  }).join("") || "<p>No apps available.</p>"}
</main>
</body>
</html>`;
}
