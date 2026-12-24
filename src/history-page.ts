// HTML shells for the AI history phone page. The page itself is drawn by
// public/history.js (plain JavaScript, no framework) from /history/api/*.
// Styles: public/dashboard.css (the shared Pocket AI look) + public/history.css.

const WATCH_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="6.5"/><path d="M12 9v3l2 1.5M9 5.5 9.5 2h5l.5 3.5M9 18.5 9.5 22h5l.5-3.5"/></svg>`;

function shell(title: string, body: string, opts: { script?: boolean; bodyClass?: string } = {}): string {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#030712">
<title>${title}</title>
<link rel="icon" type="image/svg+xml" href="/icon.svg">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="stylesheet" href="/dashboard.css">
<link rel="stylesheet" href="/history.css">
</head><body${opts.bodyClass ? ` class="${opts.bodyClass}"` : ""}><main id="app" class="wrap">
${body}
</main>${opts.script ? `<script src="/history.js" defer></script>` : ""}</body></html>`;
}

const top = `<div class="top"><div class="logo"><i></i>Pocket AI</div></div>`;

function stepsCard(): string {
  return `<div class="card"><ol class="steps">
<li><span>On the watch, open <b>AI › Recent</b></span></li>
<li><span>Tap <b>All on phone</b></span></li>
<li><span>Scan the code with your camera</span></li>
</ol></div>`;
}

/** The app. history.js fills #app. */
export function historyPage(): string {
  return shell("AI history", `${top}<p class="loading">Loading…</p>`, { script: true });
}

/** Shown for a fresh watch code; history.js swaps it for a session and opens the list. */
export function signInPage(): string {
  return shell("AI history", `${top}<div class="gate"><div class="ibox">${WATCH_ICON}</div>
<h1>Signing you <span class="serif grad">in…</span></h1>
<p class="lede" id="signin-msg">One moment.</p></div>`, { script: true, bodyClass: "signing-in" });
}

export function expiredPage(): string {
  return shell("AI history", `${top}<div class="gate"><div class="ibox">${WATCH_ICON}</div>
<h1>This code was <span class="serif grad">already used</span></h1>
<p class="lede">Each watch QR works once, for 5 minutes. Show a new one on your watch:</p>
${stepsCard()}</div>`);
}

export function signedOutPage(enabled: boolean): string {
  if (!enabled) {
    return shell("AI history", `${top}<div class="gate"><h1>History isn't <span class="serif grad">set up</span></h1>
<p class="lede">This Worker has no history database yet. See the README, History section.</p></div>`);
  }
  return shell("AI history", `${top}<div class="gate"><div class="ibox">${WATCH_ICON}</div>
<h1>Sign in from your <span class="serif grad">watch</span></h1>
<p class="lede">Your history is private. To open it on your phone:</p>
${stepsCard()}
<p class="foot2">On a computer, or without a watch? <a href="/">Sign in on the dashboard</a>, then come back here.</p></div>`);
}
