// HTML shells for the dashboard at `/`. public/dashboard.js draws the page from
// /dashboard/api/*; styles are public/dashboard.css (the Slopstrap look Memo uses).

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function shell(title: string, page: "signin" | "dash" | "none", worker: string, body = ""): string {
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
</head><body data-page="${page}" data-worker="${esc(worker)}"><main id="app">${body}</main>${page === "none" ? "" : `<script src="/dashboard.js" defer></script>`}</body></html>`;
}

/** Not signed in: sign in with Memo, the watch or the Gemini key. */
export const signInShell = (worker: string) => shell(`Sign in · ${worker}`, "signin", worker);

/** Signed in with the owner scope. */
export const dashboardShell = (worker: string) => shell(`${worker} · Pocket AI`, "dash", worker);

/** Sessions live in D1, so without it there's no way to sign in. */
export const noDatabasePage = (worker: string) => shell(`${worker} · Pocket AI`, "none", worker, `<div class="wrap"><nav><div class="logo"><i></i>Pocket AI</div><span class="pill"><span class="dot"></span>${esc(worker)} · online</span></nav>
<div class="signin"><h1>Your Worker is <span class="serif grad">running</span></h1>
<p class="lede" style="margin-inline:auto">The dashboard needs the history database (D1) for sign-in. Add the <code>[[d1_databases]]</code> block from the README to your Wrangler config and deploy again.</p></div></div>`);
