// HTML shells for the dashboard at `/`. public/dashboard.js draws the page from
// /dashboard/api/*; styles are public/dashboard.css (the Slopstrap look Memo uses).

import type { Env } from "./env.ts";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Cloudflare doesn't tell a Worker its own name, so it comes from the address:
 * "dasorb.someone.workers.dev" -> "dasorb"; a custom domain shows whole. The optional WORKER_NAME var
 * overrides it (handy in `wrangler dev`, where the address is just localhost).
 */
export const workerName = (url: URL, env: Env) => {
  if (env.WORKER_NAME) return env.WORKER_NAME;
  const host = url.hostname;
  if (host.endsWith(".workers.dev")) return host.split(".")[0];
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") return `${env.ASSISTANT_NAME || "Pocket AI"} (local)`;
  return host;
};

function shell(title: string, page: "signin" | "dash" | "none", worker: string, body = "", next = "/"): string {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#030712">
<title>${esc(title)}</title>
<link rel="icon" type="image/svg+xml" href="/icon.svg">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="stylesheet" href="/dashboard.css">
</head><body data-page="${page}" data-worker="${esc(worker)}" data-next="${next}"><main id="app">${body}</main>${page === "none" ? "" : `<script src="/dashboard.js" defer></script>`}</body></html>`;
}

/** Signed-out /history: the same sign-in, which then opens the history instead of the dashboard. */
export const historySignInShell = (worker: string) => shell("Sign in · AI history", "signin", worker, "", "/history");

/** Not signed in: sign in with Memo, the watch or the Gemini key. */
export const signInShell = (worker: string) => shell(`Sign in · ${worker}`, "signin", worker);

/** Signed in with the owner scope. */
export const dashboardShell = (worker: string) => shell(`${worker} · Pocket AI`, "dash", worker);

/** Sessions live in D1, so without it there's no way to sign in. */
export const noDatabasePage = (worker: string) => shell(`${worker} · Pocket AI`, "none", worker, `<div class="wrap"><nav><div class="logo"><i></i>Pocket AI</div><span class="pill"><span class="dot"></span>${esc(worker)} · online</span></nav>
<div class="signin"><h1>Your Worker is <span class="serif grad">running</span></h1>
<p class="lede" style="margin-inline:auto">The dashboard needs the history database (D1) for sign-in. Add the <code>[[d1_databases]]</code> block from the README to your Wrangler config and deploy again.</p></div></div>`);
