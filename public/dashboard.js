// Pocket AI dashboard and its sign-in page. Plain JavaScript, no framework or build step.
// The Worker serves the HTML shell (src/dashboard-page.ts); this file draws everything
// from /dashboard/api/*. Numbers come from Cloudflare and Google as the Worker fetched
// them: this script only lays them out. Charts are plain SVG drawn at their own width.
"use strict";
{
const app = document.getElementById("app");
/** The Worker's name, from the page shell ("dasorb"); the mock page has none. */
const WORKER = document.body.dataset.worker || "Your Worker";
const MOCK = window.POCKET_MOCK || null; // the design mockup feeds sample data here

// ---------------- helpers ----------------

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const nf = new Intl.NumberFormat();
const num = (n) => (n == null || Number.isNaN(+n) ? "–" : nf.format(Math.round(+n)));
const compact = (n) => (Math.abs(n) >= 10000 ? new Intl.NumberFormat([], { notation: "compact", maximumFractionDigits: 1 }).format(n) : nf.format(Math.round(n)));
function bytes(n) {
  if (n == null) return "–";
  const u = ["B", "KB", "MB", "GB"]; let i = 0; n = +n;
  while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
  return (i ? n.toFixed(n < 10 ? 1 : 0) : n) + " " + u[i];
}
const shortDate = (d) => new Date(d.length === 10 ? d + "T12:00:00Z" : d).toLocaleDateString([], { month: "short", day: "numeric" });
const ago = (ms) => {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 90) return "just now";
  if (s < 3600) return Math.round(s / 60) + " min ago";
  if (s < 86400) return Math.round(s / 3600) + " h ago";
  return new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });
};

async function api(path, body) {
  if (MOCK) return MOCK.api(path, body);
  const opts = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const r = await fetch("/dashboard/api" + path, { credentials: "same-origin", ...opts });
  let j = {};
  try { j = await r.json(); } catch { /* empty */ }
  if (r.status === 401 && document.body.dataset.page === "dash") { location.replace("/"); throw new Error("Signed out."); }
  if (!r.ok) { const e = new Error(j.message || "Something went wrong. Try again."); e.code = j.error; e.status = r.status; throw e; }
  return j;
}

const IC = {
  // The M5Stack StopWatch: the same outline as Memo's m5stopwatch symbol, traced for DasOrb.
  watch: `<svg viewBox="0 -79 88 88" fill="currentColor" fill-rule="evenodd"><path d="M66.03 -69.4Q66.21 -69.51 66.57 -69.68Q66.7 -69.74 66.76 -69.77Q66.96 -69.87 67.16 -69.92L68.95 -70.4Q70.75 -70.88 72.19 -69.71Q72.21 -69.69 72.23 -69.68L73.58 -68.52Q75.65 -66.71 77.45 -64.66L78.63 -63.27Q78.65 -63.25 78.66 -63.23Q79.84 -61.79 79.36 -60L78.88 -58.2Q78.87 -58.16 78.86 -58.11Q78.63 -57.41 78.33 -56.96Q78.08 -56.58 77.8 -56.34C81.7 -50.17 83.96 -42.86 83.96 -35.02C83.96 -12.95 66.07 4.94 43.99 4.94C36.06 4.94 28.69 2.64 22.47 -1.34Q22.46 -1.31 22.44 -1.29Q21.87 -0.49 20.89 -0.42Q19.75 -0.33 18.91 -1.04Q17.25 -2.25 15.74 -3.6Q15.69 -3.6 15.63 -3.61Q15.56 -3.61 15.49 -3.62Q15.32 -3.65 15.16 -3.69Q14.24 -3.91 13.55 -4.6Q12.59 -5.56 12.54 -6.8Q11.15 -8.36 9.94 -10.02Q9.33 -10.9 9.41 -11.91Q9.5 -13.13 10.26 -13.59C6.32 -19.78 4.04 -27.12 4.04 -35.01C4.04 -42.87 6.31 -50.2 10.23 -56.37Q10.21 -56.38 10.19 -56.4Q9.87 -56.62 9.65 -56.95Q9.35 -57.4 9.13 -58.1Q9.12 -58.14 9.1 -58.19L8.63 -59.98Q8.15 -61.78 9.32 -63.22L10.5 -64.61Q12.37 -66.74 14.4 -68.49L15.76 -69.65Q15.78 -69.66 15.8 -69.68Q17.24 -70.85 19.03 -70.38L20.83 -69.9Q20.89 -69.88 20.95 -69.86Q21.62 -69.63 22.05 -69.35Q22.43 -69.09 22.68 -68.81C27.81 -72.05 33.52 -74.02 39.34 -74.7C40.86 -74.87 42.43 -74.97 44.01 -74.97C45.6 -74.97 47.18 -74.89 48.72 -74.7C54.54 -74.02 60.25 -72.04 65.38 -68.79Q65.39 -68.8 65.4 -68.82Q65.66 -69.17 66.03 -69.4ZM77 -35C77 -53.23 62.23 -68 44 -68C25.77 -68 11 -53.23 11 -35C11 -16.77 25.77 -2 44 -2C62.23 -2 77 -16.77 77 -35Z"/></svg>`,
  phone: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M11 18.5h2"/></svg>`,
  laptop: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/></svg>`,
  pin: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s7-6.1 7-11.5a7 7 0 0 0-14 0C5 14.9 12 21 12 21Z"/><circle cx="12" cy="9.5" r="2.5"/></svg>`,
  key: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M16 7l3 3M14 9l2 2"/></svg>`,
};

function sheet(html) {
  const s = document.createElement("div");
  s.className = "scrim";
  s.innerHTML = `<div class="card sheet" role="dialog" aria-modal="true">${html}</div>`;
  document.body.appendChild(s);
  s.addEventListener("click", (e) => { if (e.target === s) s.remove(); });
  return s;
}
/** A confirm dialog built into the page. Resolves true for Yes. */
function ask(title, text, yes, danger = true) {
  return new Promise((done) => {
    const s = sheet(`<h3>${esc(title)}</h3><p class="muted">${text}</p><div class="acts"><button class="btn sm" data-a="no">Cancel</button><button class="btn sm ${danger ? "danger" : "primary"}" data-a="yes">${esc(yes)}</button></div>`);
    s.querySelector('[data-a="no"]').onclick = () => { s.remove(); done(false); };
    s.querySelector('[data-a="yes"]').onclick = () => { s.remove(); done(true); };
  });
}
function askText(title, value, yes) {
  return new Promise((done) => {
    const s = sheet(`<h3>${esc(title)}</h3><input maxlength="40" value="${esc(value)}"><div class="acts"><button class="btn sm" data-a="no">Cancel</button><button class="btn sm primary" data-a="yes">${esc(yes)}</button></div>`);
    const i = s.querySelector("input"); i.focus(); i.select();
    s.querySelector('[data-a="no"]').onclick = () => { s.remove(); done(null); };
    s.querySelector('[data-a="yes"]').onclick = () => { s.remove(); done(i.value.trim()); };
  });
}

// ---------------- charts ----------------
// Column chart for one or two series (stacked), one y-axis, optional dashed limit line.
// Marks follow the dataviz rules: <=24px columns, 4px rounded tops, 2px gaps, hairline grid.

const charts = [];
const chartObserver = new ResizeObserver((entries) => { for (const e of entries) charts.find((c) => c.el === e.target)?.draw(); });

function niceMax(v) {
  if (v <= 0) return 4;
  const p = 10 ** Math.floor(Math.log10(v)); const m = v / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
}

function columnChart(el, rows, opts) {
  const c = { el, draw };
  const NS = "http://www.w3.org/2000/svg";
  function draw() {
    const W = el.clientWidth, H = el.clientHeight;
    if (!W) return;
    const L = 46, R = 8, T = opts.ref ? 22 : 10, B = 26;
    const pw = W - L - R, ph = H - T - B;
    const totals = rows.map((r) => opts.series.reduce((a, s) => a + (+r[s.key] || 0), 0));
    const raw = Math.max(...totals, opts.ref ? opts.ref.value : 0, 1);
    const max = raw <= 20 ? Math.ceil(raw / 4) * 4 : niceMax(raw); // small counts keep whole-number ticks
    const y = (v) => T + ph - (v / max) * ph;
    const band = pw / Math.max(rows.length, 1);
    const bw = Math.max(3, Math.min(24, band * 0.62));
    let s = "";
    for (let i = 0; i <= 4; i++) {
      const v = (max / 4) * i, yy = Math.round(y(v)) + 0.5;
      s += `<line class="gl" x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}"/><text class="axis" x="${L - 8}" y="${yy + 4}" text-anchor="end">${compact(v)}</text>`;
    }
    const every = Math.ceil(rows.length / Math.max(2, Math.floor(pw / 64)));
    rows.forEach((r, i) => {
      const cx = L + band * i + band / 2;
      let base = 0;
      opts.series.forEach((ser, si) => {
        const v = +r[ser.key] || 0;
        if (v <= 0) return;
        const top = opts.series.slice(si + 1).every((x) => !(+r[x.key] > 0));
        const y0 = y(base) - (base > 0 ? 2 : 0), y1 = y(base + v);
        const h = Math.max(1, y0 - y1), x0 = cx - bw / 2, rr = top ? Math.min(4, h, bw / 2) : 0;
        s += `<path fill="${ser.color}" d="M${x0},${y0}V${y1 + rr}${rr ? `Q${x0},${y1} ${x0 + rr},${y1}` : ""}H${x0 + bw - rr}${rr ? `Q${x0 + bw},${y1} ${x0 + bw},${y1 + rr}` : ""}V${y0}Z"/>`;
        base += v;
      });
      if (i % every === 0 || i === rows.length - 1 && rows.length < 10) s += `<text class="axis" x="${cx}" y="${H - 6}" text-anchor="middle">${esc(shortDate(r.date))}</text>`;
    });
    if (opts.ref) {
      const yy = Math.round(y(opts.ref.value)) + 0.5;
      s += `<line class="ref" x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}"/><text class="reflbl" x="${W - R}" y="${yy - 6}" text-anchor="end">${esc(opts.ref.label)} ${num(opts.ref.value)}</text>`;
    }
    rows.forEach((r, i) => { s += `<rect class="hit" data-i="${i}" x="${L + band * i}" y="${T}" width="${band}" height="${ph}"/>`; });
    el.innerHTML = `<svg xmlns="${NS}" role="img" aria-label="${esc(opts.label)}">${s}</svg><div class="tip"></div>`;
    const tip = $(".tip", el);
    $$(".hit", el).forEach((h) => {
      const show = () => {
        const r = rows[+h.dataset.i];
        tip.innerHTML = `<b>${esc(shortDate(r.date))}</b>` + opts.series.map((ser) => `${opts.series.length > 1 ? `<i style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${ser.color};margin-right:6px"></i>${esc(ser.label)}: ` : ""}${num(r[ser.key])}`).join("<br>");
        tip.style.display = "block";
        tip.style.left = Math.min(W - 60, Math.max(60, +h.getAttribute("x") + band / 2)) + "px";
        tip.style.top = y(opts.series.reduce((a, x) => a + (+r[x.key] || 0), 0)) + "px";
      };
      h.addEventListener("mouseenter", show); h.addEventListener("click", show);
      h.addEventListener("mouseleave", () => (tip.style.display = "none"));
    });
  }
  charts.push(c); chartObserver.observe(el); draw();
}

function legend(series) {
  return series.length < 2 ? "" : `<div class="legend">${series.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.label)}</span>`).join("")}</div>`;
}
function tableView(rows, series) {
  return `<details><summary class="muted" style="cursor:pointer;margin-top:10px">Show as table</summary><div class="scroll"><table><thead><tr><th>Day</th>${series.map((s) => `<th class="num">${esc(s.label)}</th>`).join("")}</tr></thead>
<tbody>${rows.map((r) => `<tr><td>${esc(shortDate(r.date))}</td>${series.map((s) => `<td class="num">${num(r[s.key])}</td>`).join("")}</tr>`).join("")}</tbody></table></div></details>`;
}
function chartCard(id, title, sub, rows, series, ref) {
  return { html: `<div class="card"><header><div><h3>${esc(title)}</h3><div class="muted">${sub}</div></div>${legend(series)}</header><div class="chart" id="${id}"></div>${tableView(rows, series)}</div>`,
    mount: () => columnChart($("#" + id), rows, { series, ref, label: title }) };
}

function meter(label, used, limit, fmt = num, note = "") {
  const pct = limit > 0 ? Math.min(100, (used / limit) * 100) : 0;
  const cls = pct >= 90 ? "crit" : pct >= 70 ? "warn" : "";
  return `<div class="meter"><div class="lbl">${esc(label)}${cls ? ` <span class="badge ${cls === "crit" ? "bad" : "warn"}">${cls === "crit" ? "Near limit" : "Getting close"}</span>` : ""}</div>
<div class="row"><b>${used == null ? "–" : fmt(used)}</b><span>of ${fmt(limit)}${note}</span></div><div class="bar ${cls}"><i style="width:${pct}%"></i></div></div>`;
}

// ---------------- sign-in page ----------------

function signInPage() {
  const params = new URLSearchParams(location.search);
  let tab = params.get("c") ? "watch" : "memo";
  let poll = null;
  // Where to go once signed in: "/" or, when /history showed this page, "/history".
  const next = document.body.dataset.next || "/";
  const forHistory = next === "/history";
  const stopPoll = () => { clearTimeout(poll); poll = null; };

  const shell = (inner) => `<div class="wrap"><nav><div class="logo"><i></i>Pocket AI</div><span class="pill"><span class="dot"></span>${esc(WORKER)} · online</span></nav>
<div class="signin"><h1>Sign in to <span class="serif grad">${forHistory ? "your history" : esc(WORKER)}</span></h1>
<p class="lede" style="margin-inline:auto">Approve this browser from a device that's already yours. ${forHistory ? "You'll see the history from all your devices." : "Nothing on this page works without it."}</p>
<div class="card beam">${inner}</div></div><p class="foot">Pocket AI Server · open source, running in your own Cloudflare account</p></div>`;

  const tabs = () => `<div class="tabs" role="tablist">
<button role="tab" class="${tab === "memo" ? "on" : ""}" data-tab="memo">${IC.phone}Memo app</button>
<button role="tab" class="${tab === "watch" ? "on" : ""}" data-tab="watch">${IC.watch}Watch</button></div>`;

  async function draw() {
    stopPoll();
    if (params.get("m")) {
      // A phone's Camera opened the QR meant for Memo.
      app.innerHTML = shell(`<h3>Scan this in Memo</h3><p class="muted">This QR signs in the browser that's showing it. Open <b>Memo › Settings › Sign in a browser</b> and scan it there, then tap the matching number.</p>
<div class="alt"><button id="here">Sign in on this phone instead</button></div>`);
      $("#here").onclick = () => { params.delete("m"); history.replaceState(null, "", "/"); draw(); };
      return;
    }
    if (tab === "key") {
      app.innerHTML = shell(`<h3>Use your Gemini key</h3><p class="muted">The way back in when no watch or Memo is signed in. It's checked against the key on your Worker and not stored again.</p>
<div class="field"><input class="key" id="key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="AIza…" aria-label="Gemini API key"><button class="btn primary" id="go">Sign in</button></div>
<div class="msg" id="msg"></div><div class="alt"><button data-tab="memo">Back to Memo or watch</button></div>`);
      $("#go").onclick = () => submit({ key: $("#key").value.trim() });
      $("#key").onkeydown = (e) => { if (e.key === "Enter") $("#go").click(); };
    } else if (tab === "watch") {
      app.innerHTML = shell(`${tabs()}<ol class="steps"><li><span>On the watch, open <b>AI › Configure › Web sign-in</b></span></li>
<li><span>On a phone, scan the QR it shows. On a computer, type the code above it.</span></li></ol>
<div class="field"><input id="code" inputmode="text" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="9" placeholder="XXXX-XXXX" aria-label="Code from the watch" value="${esc(params.get("c") || "")}"><button class="btn primary" id="go">Sign in</button></div>
<div class="msg" id="msg">The code works once, for 5 minutes.</div>${forHistory ? `<p class="muted">On your phone, you can also open <b>AI › Recent › All on phone</b> on the watch and scan its QR. That shows only that watch's history.</p>` : ""}<div class="alt">Lost your devices? <button data-tab="key">Use your Gemini key</button></div>`);
      $("#go").onclick = () => submit({ code: $("#code").value });
      $("#code").onkeydown = (e) => { if (e.key === "Enter") $("#go").click(); };
      if (params.get("c")) { history.replaceState(null, "", "/"); submit({ code: params.get("c") }); }
    } else {
      app.innerHTML = shell(`${tabs()}<div class="qr"><div class="code" id="qr" aria-label="QR code for Memo"></div>
<div><ol class="steps"><li><span>Open <b>Memo › Settings › Sign in a browser</b></span></li><li><span>Scan this code</span></li><li><span>Tap the number you see here</span></li></ol>
<div style="margin-top:16px"><div class="muted">Your number</div><div class="match grad" id="match">··</div></div></div></div>
<div class="msg" id="msg" style="margin-top:14px">Waiting for Memo…</div><div class="alt">Lost your devices? <button data-tab="key">Use your Gemini key</button></div>`);
      startMemo();
    }
    $$("[data-tab]").forEach((b) => (b.onclick = () => { tab = b.dataset.tab; draw(); }));
  }

  async function startMemo() {
    const msg = $("#msg");
    try {
      const r = await api("/memo/start", {});
      $("#qr").innerHTML = r.qr;
      $("#match").textContent = r.match;
      const until = Date.now() + r.expires_in * 1000;
      const tick = async () => {
        if (tab !== "memo") return;
        if (Date.now() > until) return expired("This code expired.");
        try {
          const p = await api("/memo/poll", { id: r.id, secret: r.secret });
          if (p.status === "approved") { msg.className = "msg ok"; msg.textContent = `Approved. Opening your ${forHistory ? "history" : "dashboard"}…`; location.replace(next); return; }
          if (p.status === "declined") return expired("Memo declined this sign-in.");
          if (p.status === "expired") return expired("This code expired.");
        } catch { /* network blip: keep waiting */ }
        poll = setTimeout(tick, 2000);
      };
      poll = setTimeout(tick, 2000);
    } catch (e) { msg.className = "msg err"; msg.textContent = e.message; }
  }
  function expired(text) {
    const msg = $("#msg");
    msg.className = "msg err";
    msg.innerHTML = `${esc(text)} <button class="btn sm" id="again" style="margin-left:8px">New code</button>`;
    $("#again").onclick = () => draw();
  }
  async function submit(body) {
    const msg = $("#msg"), go = $("#go");
    go.disabled = true; msg.className = "msg"; msg.textContent = "Checking…";
    try { await api("/signin", body); msg.className = "msg ok"; msg.textContent = "Signed in."; location.replace(next); }
    catch (e) { msg.className = "msg err"; msg.textContent = e.message; go.disabled = false; }
  }
  draw();
}

// ---------------- dashboard ----------------

const state = { days: 7, overview: null, devices: null };

async function dashboard() {
  app.innerHTML = `<div class="wrap"><nav><div class="logo"><i></i>Pocket AI <span class="muted">/ ${esc(WORKER)}</span></div><span class="who" id="who"></span><button class="btn sm" id="signout">Sign out</button></nav>
<div id="hero"><p class="muted">Loading…</p></div>
<section id="loc"></section><section id="cf"></section><section id="gm"></section><section id="devs"></section>
<p class="foot">Cloudflare numbers come from Cloudflare. Gemini numbers are your Worker's own estimates.</p></div>`;
  $("#signout").onclick = async () => { try { await api("/signout", {}); } finally { location.replace("/"); } };
  try { state.overview = await api("/overview"); } catch (e) { $("#hero").innerHTML = `<div class="alert bad"><div><b>Couldn't load</b><p>${esc(e.message)}</p></div></div>`; return; }
  hero();
  loadLocation();
  loadMetrics();
  loadDevices();
}

function hero() {
  const o = state.overview;
  $("#who").textContent = "Signed in on " + o.me.label;
  const tile = (dot, k, v, sub) => `<div class="card tile"><div class="k"><span class="dot ${dot}"></span>${esc(k)}</div><div class="v">${esc(v)}</div><small>${sub}</small></div>`;
  $("#hero").innerHTML = `<span class="pill"><span class="dot"></span>Online</span>
<h1>${esc(o.worker)}, <span class="serif grad">at a glance</span></h1>
<p class="lede">Free-plan usage from Cloudflare and Gemini, and every device that can reach your Worker.</p>
<div class="grid g4">
${tile(o.key.saved ? "" : "red", "Gemini key", o.key.saved ? "Saved" : "Missing", o.key.saved ? (o.key.source === "secret" ? "Set as a Cloudflare secret" : "Saved from the setup page") : "Open AI › Set up on a watch")}
${tile(o.backup.on ? "" : "off", "Backup AI", o.backup.on ? "On" : "Off", o.backup.on ? "Workers AI answers when Gemini is busy" : "Gemini only")}
${tile(o.history.on ? "" : "amber", "History database", o.history.on ? "Connected" : "Not set up", o.history.on ? "Notes are saved in D1" : "Add the D1 block to wrangler.toml")}
${tile(o.analytics.cloudflare ? "" : "amber", "Cloudflare analytics", o.analytics.cloudflare ? "Connected" : "Not connected", o.analytics.cloudflare ? "Read-only token saved" : "See the steps below")}
</div>`;
}

function rangeSeg() {
  return `<div class="seg" role="group" aria-label="Range">${[7, 30].map((d) => `<button class="${state.days === d ? "on" : ""}" data-days="${d}">${d} days</button>`).join("")}</div>`;
}
function bindRange(root) {
  $$("[data-days]", root).forEach((b) => (b.onclick = () => { state.days = +b.dataset.days; loadMetrics(); }));
}

async function loadMetrics(fresh = false) {
  charts.splice(0).forEach((c) => chartObserver.unobserve(c.el));
  $("#cf").innerHTML = `<div class="sechead"><div><h2>Cloudflare</h2><p class="muted">Loading…</p></div></div>`;
  $("#gm").innerHTML = `<div class="sechead"><div><h2>Gemini</h2><p class="muted">Loading…</p></div></div>`;
  const q = `?days=${state.days}${fresh ? "&fresh=1" : ""}`;
  const [cf, gm] = await Promise.all([api("/metrics/cloudflare" + q).catch((e) => ({ error: e.message })), api("/metrics/gemini" + q).catch((e) => ({ error: e.message }))]);
  drawCloudflare(cf);
  drawGemini(gm);
}

const errBox = (e) => `<div class="alert bad"><div><b>Couldn't read this</b><p>${esc(e)}</p></div></div>`;

function connectCard() {
  const steps = [
    `In the Cloudflare dashboard, open <b>Manage account › Account API tokens › Create Token › Custom token</b>. Set Permissions to <b>Account · Account Analytics · Read</b> only, then <b>Create Token</b>.`,
    `Run <code>npx wrangler secret put CF_API_TOKEN</code> and paste the token.`,
    `Run <code>npx wrangler secret put CF_ACCOUNT_ID</code> and paste your account ID: the long hex string after <b>dash.cloudflare.com/</b> in the address bar.`,
  ];
  return `<div class="card"><header><div><h3>Connect Cloudflare analytics</h3><div class="muted">Read-only, free, stays on your Worker. Reload this page when done.</div></div><span class="badge">Not connected</span></header>
<ol class="steps">${steps.map((s) => `<li><span>${s}</span></li>`).join("")}</ol></div>`;
}

function drawCloudflare(m) {
  const root = $("#cf");
  const head = (sub) => `<div class="sechead"><div><h2>Cloudflare <span class="serif">free plan</span></h2><p class="muted">${sub}</p></div>${m.configured ? `<div style="display:flex;gap:10px;align-items:center">${rangeSeg()}<button class="btn sm" id="refresh">Refresh</button></div>` : ""}</div>`;
  if (m.error) { root.innerHTML = head("") + errBox(m.error); return; }
  if (!m.configured) { root.innerHTML = head("Requests, storage and database use for your whole Cloudflare account.") + connectCard(); return; }
  const L = m.limits;
  const today = (rows, key) => (rows && rows.length && rows[rows.length - 1].date === m.until ? rows[rows.length - 1][key] ?? 0 : 0);
  const w = m.workers, kv = m.kv, d1 = m.d1;
  const parts = [];
  let meters = "";
  if (!w.error) meters += `<div class="card">${meter("Worker requests today", today(w.daily, "requests"), L.worker_requests_day)}</div>`;
  if (!kv.error) meters += `<div class="card">${meter("KV writes today", today(kv.daily, "write"), L.kv_writes_day)}</div><div class="card">${meter("KV reads today", today(kv.daily, "read"), L.kv_reads_day)}</div>`;
  if (!d1.error) meters += `<div class="card">${meter("D1 rows written today", today(d1.daily, "rowsWritten"), L.d1_rows_written_day)}</div>`;
  if (!w.error) parts.push(chartCard("c-req", "Worker requests", "Every request to every Worker on the account, per day (UTC)", w.daily, [{ key: "requests", label: "Requests", color: "var(--one)" }]));
  if (!kv.error) parts.push(chartCard("c-kvw", "KV writes", "The tightest free limit. Each AI request writes once.", kv.daily, [{ key: "write", label: "Writes", color: "var(--one)" }], { value: L.kv_writes_day, label: "Daily limit" }));
  if (!d1.error) parts.push(chartCard("c-d1", "D1 rows read", "History database reads per day. The free plan allows 5 million.", d1.daily, [{ key: "rowsRead", label: "Rows read", color: "var(--one)" }]));
  const cpu = !w.error && w.daily.length ? w.daily[w.daily.length - 1].cpu_p99_us : null;
  const storage = `<div class="card"><header><h3>Storage</h3><span class="muted">latest</span></header>
${kv.error ? errBox(kv.error) : kv.storage.map((s) => meter(`KV namespace ${s.namespace.slice(0, 8)}… · ${num(s.keys)} keys`, s.bytes, L.kv_bytes, bytes)).join("<div style='height:14px'></div>") || `<p class="muted">No KV data yet.</p>`}
<div style="height:14px"></div>
${d1.error ? errBox(d1.error) : d1.storage.map((s) => meter(`D1 database ${s.database.slice(0, 8)}…`, s.bytes, L.d1_bytes_per_db, bytes)).join("<div style='height:14px'></div>") || `<p class="muted">No D1 data yet.</p>`}
${cpu != null ? `<div style="height:18px"></div><div class="meter"><div class="lbl">CPU per request today, slowest 1%</div><div class="row"><b>${(cpu / 1000).toFixed(1)} ms</b><span>of 10 ms</span></div><div class="bar ${cpu > 9000 ? "crit" : cpu > 7000 ? "warn" : ""}"><i style="width:${Math.min(100, cpu / 100)}%"></i></div></div>` : ""}</div>`;
  root.innerHTML = head(`Whole account · ${esc(shortDate(m.since))} – ${esc(shortDate(m.until))} · Cloudflare's sampled estimates, so small counts round to tens · fetched ${ago(m.fetched)}`) +
    `<div class="grid g4">${meters}</div><div style="height:16px"></div>
<div class="grid g2">${parts.map((p) => p.html).join("")}${storage}</div>
${w.error ? errBox("Workers: " + w.error) : `<div style="height:16px"></div><div class="card"><header><h3>By Worker</h3><span class="muted">last ${m.days} days</span></header><div class="scroll"><table><thead><tr><th>Worker</th><th class="num">Requests</th><th class="num">Errors</th></tr></thead><tbody>
${w.scripts.map((s) => `<tr><td>${esc(s.name)}</td><td class="num">${num(s.requests)}</td><td class="num">${num(s.errors)}</td></tr>`).join("")}</tbody></table></div></div>`}`;
  parts.forEach((p) => p.mount());
  bindRange(root);
  $("#refresh", root).onclick = () => loadMetrics(true);
}

function drawGemini(m) {
  const root = $("#gm");
  const head = `<div class="sechead"><div><h2>Gemini <span class="serif">free tier</span></h2><p class="muted">Estimates counted by your Worker${m.tracked_since ? ` since ${esc(shortDate(m.tracked_since))}` : ""}, by day in Pacific time, when Google's quota resets. Google's own limits and counts can differ; <a href="https://aistudio.google.com/" rel="noreferrer">AI Studio</a> has the exact numbers.</p></div></div>`;
  if (m.error) { root.innerHTML = head + errBox(m.error); return; }
  const t = m.daily[m.daily.length - 1] || {};
  const series = [{ key: "lite", label: "Flash-Lite", color: "var(--s1)" }, { key: "flash", label: "Flash", color: "var(--s2)" }, { key: "tts", label: "Speech", color: "var(--s3)" }];
  const chart = chartCard("c-gm", "Gemini requests", "Per day, by model", m.daily, series);
  const quota = [
    meter(`Flash-Lite · ${m.models.lite}`, t.lite, m.limits.lite),
    meter(`Flash · ${m.models.flash}`, t.flash, m.limits.flash),
    meter(`Speech · ${m.models.tts}`, t.tts, m.limits.tts),
  ].join("<div style='height:14px'></div>");
  const backup = m.backup_on ? `<div style="height:18px"></div><div class="meter"><div class="lbl">Answered by the Workers AI backup today</div><div class="row"><b>${num(t.backup)}</b><span>when Gemini was busy or out of quota</span></div></div>` : "";
  root.innerHTML = head + `<div class="grid g2">${chart.html}<div class="card"><header><h3>Today</h3><span class="muted">against the limits in your config</span></header>${quota}${backup}</div></div>`;
  chart.mount();
}

// ---------------- location ----------------

const placeRest = (p) => [p.region, p.country].filter((s, i, all) => s && s !== p.name && all.indexOf(s) === i).join(", ");

async function loadLocation() {
  try { drawLocation((await api("/location")).location); } catch (e) { $("#loc").innerHTML = errBox(e.message); }
}

function drawLocation(l) {
  const root = $("#loc");
  root.innerHTML = `<div class="sechead"><div><h2>Location</h2><p class="muted">Lets Live answer questions about the weather and your local time, on every device.</p></div></div>
<div class="card"><div class="dev"><span class="ibox">${IC.pin}</span><div class="t">${l
    ? `<b>${esc(l.name)}</b><span>${esc([placeRest(l), l.timezone.replace(/_/g, " ") + " time"].filter(Boolean).join(" · "))}</span>`
    : `<b>No location saved</b><span>Live asks which city you mean.</span>`}</div>
<div class="acts">${l ? `<button class="btn sm" id="loc-set">Change</button><button class="btn sm danger" id="loc-rm">Remove</button>` : `<button class="btn sm primary" id="loc-set">Choose a city</button>`}</div></div>
<p class="muted fine">Saved on your Worker, rounded to about 10 km. Gemini gets the name, never the coordinates. Weather data by <a href="https://open-meteo.com/" rel="noreferrer">Open-Meteo.com</a> (<a href="https://creativecommons.org/licenses/by/4.0/" rel="noreferrer">CC BY 4.0</a>).</p></div>`;
  $("#loc-set").onclick = pickCity;
  if (l) $("#loc-rm").onclick = async () => {
    if (!(await ask("Remove your location?", "Live won't know where you are, and asks for a city when you ask about the weather.", "Remove"))) return;
    try { drawLocation((await api("/location/remove", {})).location); } catch (e) { ask("Couldn't remove", esc(e.message), "OK", false); }
  };
}

/** Search for a city and pick a real match. What was typed is never saved. */
function pickCity() {
  const s = sheet(`<h3>Choose a city</h3><form class="find"><input id="city" type="search" maxlength="80" autocomplete="off" placeholder="London" aria-label="City"><button class="btn sm primary">Search</button></form>
<div class="msg" id="city-msg" role="status"></div><div class="places" id="places"></div><div class="acts"><button class="btn sm" id="city-no">Cancel</button></div>`);
  const msg = (t, c = "") => { const m = $("#city-msg", s); m.textContent = t; m.className = "msg " + c; };
  const list = $("#places", s);
  $("#city", s).focus();
  $("#city-no", s).onclick = () => s.remove();
  let turn = 0;
  $("form", s).onsubmit = async (e) => {
    e.preventDefault();
    const q = $("#city", s).value.trim(), mine = ++turn;
    if (!q) return;
    list.innerHTML = ""; msg("Searching…");
    try {
      const { places } = await api("/location/search", { q, lang: navigator.language });
      if (mine !== turn) return;
      msg(places.length ? "" : "No city found. Check the spelling, or try a bigger city nearby.");
      list.innerHTML = places.map((p) => `<button type="button" data-id="${esc(p.id)}"><b>${esc(p.name)}</b><span>${esc(placeRest(p))}</span></button>`).join("");
      $$("button", list).forEach((b) => (b.onclick = async () => {
        $$("button", list).forEach((x) => (x.disabled = true)); msg("Saving…");
        try { const r = await api("/location", { place_id: +b.dataset.id, lang: navigator.language }); s.remove(); drawLocation(r.location); }
        catch (err) { msg(err.message, "err"); $$("button", list).forEach((x) => (x.disabled = false)); }
      }));
    } catch (err) { if (mine === turn) msg(err.message, "err"); }
  };
}

// ---------------- devices ----------------

async function loadDevices() {
  try { state.devices = await api("/devices"); } catch (e) { $("#devs").innerHTML = errBox(e.message); return; }
  drawDevices();
}

/** Ways back in, besides the Gemini key: paired watches and Memo apps with the owner scope. */
const waysIn = (d, minus = {}) => d.watches.filter((w) => w.id !== minus.watch).length + d.sessions.filter((s) => s.app && s.owner && s.id !== minus.session).length;

function drawDevices() {
  const d = state.devices;
  const fmt = (iso) => new Date(iso).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
  const apps = d.sessions.filter((s) => s.app), browsers = d.sessions.filter((s) => !s.app);
  const session = (s) => `<div class="dev"><span class="ibox">${s.app ? IC.phone : IC.laptop}</span><div class="t"><b>${esc(s.label)}${s.self ? ` <span class="badge ok">This browser</span>` : ""}</b>
<span>${s.owner ? "Everything" : "History of " + esc(s.scope_label)} · last seen ${esc(ago(s.seen))}</span></div>
<div class="acts"><button class="btn sm danger" data-out="${esc(s.id)}">${s.self ? "Sign out" : "Revoke"}</button></div></div>`;
  const card = (title, n, body, empty) => `<div class="card"><header><h3>${title}</h3><span class="badge">${n}</span></header>${body || `<p class="muted">${empty}</p>`}</div>`;
  $("#devs").innerHTML = `<div class="sechead"><div><h2>Devices</h2><p class="muted">Everything that can reach your Worker. Revoking works instantly.</p></div></div>
<div class="grid g3">
${card("Watches", d.watches.length, d.watches.map((w) => `<div class="dev"><span class="ibox">${IC.watch}</span><div class="t"><b>${esc(w.label)}</b><span>Paired ${esc(fmt(w.created))}</span></div>
<div class="acts"><button class="btn sm" data-rename="${esc(w.id)}">Rename</button><button class="btn sm danger" data-unpair="${esc(w.id)}">Unpair</button></div></div>`).join(""), "No watches paired. On a watch, open AI › Set up.")}
${card("Apps", apps.length, apps.map(session).join(""), "No apps signed in. Sign in to Memo with your Worker's address and key.")}
${card("Browsers", browsers.length, browsers.map(session).join(""), "No browsers signed in.")}
</div>`;

  $$("[data-unpair]").forEach((b) => (b.onclick = async () => {
    const w = d.watches.find((x) => x.id === b.dataset.unpair);
    const last = waysIn(d, { watch: w.id }) === 0;
    const text = `It stops working right away and needs AI › Set up again. Its notes stay.${last ? "<br><br><b>After this, no watch or Memo can sign you in: only your Gemini key.</b> Keep it somewhere safe." : ""}`;
    if (!(await ask(`Unpair ${w.label}?`, text, "Unpair"))) return;
    try { await api(`/watches/${encodeURIComponent(w.id)}/unpair`, {}); loadDevices(); } catch (e) { ask("Couldn't unpair", esc(e.message), "OK", false); }
  }));
  $$("[data-rename]").forEach((b) => (b.onclick = async () => {
    const w = d.watches.find((x) => x.id === b.dataset.rename);
    const label = await askText("Rename watch", w.label, "Save");
    if (!label) return;
    try { await api(`/watches/${encodeURIComponent(w.id)}/rename`, { label }); loadDevices(); } catch (e) { ask("Couldn't rename", esc(e.message), "OK", false); }
  }));
  $$("[data-out]").forEach((b) => (b.onclick = async () => {
    const s = d.sessions.find((x) => x.id === b.dataset.out);
    const last = s.app && s.owner && waysIn(d, { session: s.id }) === 0;
    const text = s.self ? (waysIn(d) === 0 ? "No watch or Memo is signed in, so <b>only your Gemini key</b> will get you back in. Keep it somewhere safe." : "You'll need a watch, Memo or your Gemini key to sign in again.")
      : `${esc(s.label)} is signed out right away.${last ? "<br><br><b>After this, no watch or Memo can sign you in: only your Gemini key.</b> Keep it somewhere safe." : ""}`;
    if (!(await ask(s.self ? "Sign out of this browser?" : `Revoke ${s.label}?`, text, s.self ? "Sign out" : "Revoke"))) return;
    try {
      await api(`/sessions/${encodeURIComponent(s.id)}/signout`, {});
      if (s.self) location.replace("/"); else loadDevices();
    } catch (e) { ask("Couldn't revoke", esc(e.message), "OK", false); }
  }));
}

window.PocketAI = { signInPage, dashboard };
if (!MOCK) { if (document.body.dataset.page === "signin") signInPage(); else dashboard(); }
}
