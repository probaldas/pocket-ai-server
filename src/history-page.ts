// HTML shells for the AI history phone page. The page itself is drawn by
// public/history.js (plain JavaScript, no framework) from /history/api/*.
// Styles: public/phone.css (shared Pocket AI look) + public/history.css.

const WATCH_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="6.5"/><path d="M12 9v3l2 1.5M9 5.5 9.5 2h5l.5 3.5M9 18.5 9.5 22h5l.5-3.5"/></svg>`;

function shell(title: string, body: string, opts: { script?: boolean; bodyClass?: string } = {}): string {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#050506">
<title>${title}</title>
<link rel="icon" type="image/svg+xml" href="/icon.svg">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="stylesheet" href="/phone.css">
<link rel="stylesheet" href="/history.css">
</head><body${opts.bodyClass ? ` class="${opts.bodyClass}"` : ""}><main id="app">
${body}
</main>${opts.script ? `<script src="/history.js" defer></script>` : ""}</body></html>`;
}

const top = `<div class="top"><div class="logo"><i></i>Pocket AI</div></div>`;

function stepsCard(): string {
  return `<ol class="steps2">
<li><b>AI</b> › <b>Recent</b></li>
<li>Tap <b>All on phone</b></li>
<li>Scan with your Camera</li>
</ol>`;
}

/** The app. history.js fills #app. */
export function historyPage(): string {
  return shell("AI history", `${top}<p class="loading">Loading…</p>`, { script: true });
}

/** Shown for a fresh watch code; history.js swaps it for a session and opens the list. */
export function signInPage(): string {
  return shell("AI history", `${top}<div class="expired"><div class="watchdot">${WATCH_ICON}</div>
<div class="eyebrow">Sign-in link</div>
<h1>Signing you <em>in…</em></h1>
<p class="lede" id="signin-msg">One moment.</p></div>`, { script: true, bodyClass: "signin" });
}

export function expiredPage(): string {
  return shell("AI history", `${top}<div class="expired"><div class="watchdot">${WATCH_ICON}</div>
<div class="eyebrow">Sign-in link</div>
<h1>This code was <em>already used.</em></h1>
<p class="lede">Each watch QR works once, for 5 minutes. Show a new one on your watch:</p>
${stepsCard()}</div>`);
}

export function signedOutPage(enabled: boolean): string {
  if (!enabled) {
    return shell("AI history", `${top}<div class="expired"><div class="eyebrow">AI history</div>
<h1>History isn't <em>set up.</em></h1>
<p class="lede">This Worker has no history database yet. See the README, History section.</p></div>`);
  }
  return shell("AI history", `${top}<div class="expired"><div class="watchdot">${WATCH_ICON}</div>
<div class="eyebrow">AI history</div>
<h1>Sign in from your <em>watch.</em></h1>
<p class="lede">Your history is private to your watch. To open it on this phone:</p>
${stepsCard()}</div>`);
}
