// AI history phone page. Plain JavaScript, no framework or build step.
// Routes live in the URL hash (like a tiny UINavigationController):
//   #/          the list (search, filters, select)
//   #/i/<id>    one item
//   #/settings  settings
// Data comes from /history/api/* with the session cookie the watch QR gave this phone.
"use strict";

const app = document.getElementById("app");

// ---------------- tiny helpers ----------------

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

async function api(path, body) {
  const opts = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const r = await fetch("/history/api" + path, { credentials: "same-origin", ...opts });
  let j = {};
  try { j = await r.json(); } catch { /* empty */ }
  if (r.status === 401) { location.replace("/history"); throw new Error("signed out"); }
  if (!r.ok) throw new Error(j.message || "Something went wrong. Try again.");
  return j;
}

let toastTimer;
function toast(text) {
  let t = $(".toast");
  if (!t) { t = document.createElement("div"); t.className = "toast"; document.body.appendChild(t); }
  t.textContent = text;
  t.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("on"), 1800);
}

const MODEL = { lite: "Flash-Lite", flash: "Flash", backup: "Backup" };
const KIND = { live: "Live", transcribe: "Transcribe" };
const who = (it) => (it.model === "backup" ? "Backup" : "Gemini");

function dur(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  return Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0");
}
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
function dayDiff(ms) { return Math.round((startOfDay(new Date()) - startOfDay(new Date(ms))) / 86400000); }

/** Group heading for the list: Today, Yesterday, This week, then month names. */
function groupOf(ms) {
  const d = dayDiff(ms);
  if (d <= 0) return "Today";
  if (d === 1) return "Yesterday";
  if (d < 7) return "This week";
  return new Date(ms).toLocaleDateString([], { month: "long", year: "numeric" });
}
/** Time on the right of a row: 10:40 today, a weekday this week, else a date. */
function rowTime(ms, grouped) {
  const d = dayDiff(ms);
  if (d <= 0) return grouped ? clock(ms) : "Today";
  if (d === 1) return grouped ? clock(ms) : "Yest.";
  if (d < 7) return new Date(ms).toLocaleDateString([], { weekday: "short" });
  return new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });
}
function longWhen(ms) {
  const d = dayDiff(ms);
  if (d <= 0) return "Today " + clock(ms);
  if (d === 1) return "Yesterday " + clock(ms);
  return new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" }) + " " + clock(ms);
}
const metaLine = (it) => it.kind === "live" ? `Live · ${it.turns} turn${it.turns === 1 ? "" : "s"}` : `Transcribe · ${dur(it.seconds)}`;

/** Escapes text and wraps every match of q in <mark>. */
function hl(text, q) {
  const t = esc(text);
  if (!q) return t;
  const re = new RegExp(esc(q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  return t.replace(re, (m) => `<mark>${m}</mark>`);
}

// ---------------- icons (from the mockups) ----------------

const IC = {
  live: `<svg viewBox="0 0 24 24"><g stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M5 10v4M9 7v10M13 4v16M17 8v8M21 11v2"/></g></svg>`,
  tr: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"><path d="M6 3h8l4 4v14H6z"/><path d="M9 11h6M9 14.5h6M9 18h4"/></svg>`,
  gear: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M10.2 5.2L10.5 2.5L13.5 2.5L13.8 5.2L15.5 5.9L17.6 4.2L19.8 6.4L18.1 8.5L18.8 10.2L21.5 10.5L21.5 13.5L18.8 13.8L18.1 15.5L19.8 17.6L17.6 19.8L15.5 18.1L13.8 18.8L13.5 21.5L10.5 21.5L10.2 18.8L8.5 18.1L6.4 19.8L4.2 17.6L5.9 15.5L5.2 13.8L2.5 13.5L2.5 10.5L5.2 10.2L5.9 8.5L4.2 6.4L6.4 4.2L8.5 5.9Z"/><circle cx="12" cy="12" r="2.8"/></svg>`,
  out: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 4H5v16h5M15 8l4 4-4 4M19 12H9"/></svg>`,
  search: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5 20 20"/></svg>`,
  tick: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>`,
  copy: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="8" y="8" width="12" height="12" rx="3"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>`,
  share: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M7.5 7.5 12 3l4.5 4.5"/><path d="M6 11H5v10h14V11h-1"/></svg>`,
  export: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 20h14"/></svg>`,
  trash: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13"/></svg>`,
};
const kindIcon = (k, big) => `<span class="kind ${k === "live" ? "live" : "tr"}${big ? " big" : ""}">${k === "live" ? IC.live : IC.tr}</span>`;
const pill = (label) => `<span class="pill"><span class="dot"></span>${esc(label || "Watch")}</span>`;
const signOutButton = `<button class="iconbtn out" data-signout aria-label="Sign out" title="Sign out">${IC.out}<span>Sign out</span></button>`;
/** Ends this browser's session. The dashboard uses the same one, so it's signed out there too. */
document.addEventListener("click", async (e) => {
  if (!e.target.closest?.("[data-signout]")) return;
  try { await api("/signout", {}); location.replace("/history"); } catch (err) { toast(err.message); }
});

// ---------------- export formats ----------------

function asMarkdown(items, originals) {
  return items.map((it) => {
    const head = `# ${it.title}\n\n_${KIND[it.kind]} · ${new Date(it.created).toLocaleString()}${it.kind === "live" ? "" : " · " + dur(it.seconds)}_\n\n`;
    if (it.kind === "live") return head + (it.chat || []).map((t) => `**You:** ${t.q}\n\n**${who(it)}:** ${t.a}`).join("\n\n");
    return head + it.clean + (originals && it.original && it.original !== it.clean ? `\n\n## Original\n\n${it.original}` : "");
  }).join("\n\n---\n\n") + "\n";
}

function asText(items, originals) {
  return items.map((it) => {
    const head = `${it.title}\n${KIND[it.kind]} · ${new Date(it.created).toLocaleString()}\n\n`;
    if (it.kind === "live") return head + (it.chat || []).map((t) => `You: ${t.q}\n${who(it)}: ${t.a}`).join("\n\n");
    return head + it.clean + (originals && it.original && it.original !== it.clean ? `\n\nOriginal:\n${it.original}` : "");
  }).join("\n\n----------\n\n") + "\n";
}

function asJson(items, originals) {
  const out = items.map((it) => {
    const o = { id: it.id, kind: it.kind, title: it.title, created: new Date(it.created).toISOString(), seconds: it.seconds, model: it.model };
    if (it.kind === "live") o.turns = (it.chat || []).map((t) => ({ you: t.q, reply: t.a }));
    else { o.text = it.clean; if (originals) o.original = it.original; }
    return o;
  });
  return JSON.stringify({ exported: new Date().toISOString(), items: out }, null, 2) + "\n";
}

const FORMATS = {
  md: { name: "Markdown", hint: ".md · Notes, Obsidian, Bear", type: "text/markdown", fn: asMarkdown },
  txt: { name: "Plain text", hint: ".txt · anywhere", type: "text/plain", fn: asText },
  json: { name: "JSON", hint: ".json · for scripts and backups", type: "application/json", fn: asJson },
};

function download(text, ext, type) {
  const name = `pocket-ai-history-${new Date().toISOString().slice(0, 10)}.${ext}`;
  const url = URL.createObjectURL(new Blob([text], { type: type + ";charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast("Copied"); }
  catch { toast("Couldn't copy"); }
}

/** The iOS share sheet (Notes, Mail, Bear…). Falls back to copying where there isn't one. */
async function shareText(title, text) {
  if (navigator.share) {
    try { await navigator.share({ title, text }); } catch (e) { if (e.name !== "AbortError") toast("Couldn't share"); }
  } else copyText(text);
}

// ---------------- sheets ----------------

function closeSheet() { $$(".scrim, .sheet").forEach((n) => n.remove()); }
function openSheet(html, cls = "") {
  closeSheet();
  const scrim = document.createElement("div"); scrim.className = "scrim"; scrim.onclick = closeSheet;
  const sheet = document.createElement("section"); sheet.className = "sheet " + cls;
  sheet.innerHTML = `<i class="grab"></i>` + html;
  document.body.append(scrim, sheet);
  return sheet;
}

function exportSheet(getItems, count) {
  let fmt = "md";
  let originals = false;
  const sheet = openSheet(`<h2>Export ${count} item${count === 1 ? "" : "s"}</h2>
<div class="opts">${Object.entries(FORMATS).map(([k, f]) => `<div class="opt${k === fmt ? " on" : ""}" data-f="${k}"><b>${f.name}</b><span>${f.hint}</span><i></i></div>`).join("")}</div>
<div class="sw"><span>Include original transcripts</span><button class="toggle" aria-label="Include original transcripts"></button></div>
<button class="btn primary" data-act="dl">${IC.export} Download</button>
<button class="btn ghost" data-act="share">Share…</button>`);
  $$(".opt", sheet).forEach((o) => (o.onclick = () => { fmt = o.dataset.f; $$(".opt", sheet).forEach((x) => x.classList.toggle("on", x === o)); }));
  const tg = $(".toggle", sheet);
  tg.onclick = () => { originals = !originals; tg.classList.toggle("on", originals); };
  const run = async (share) => {
    try {
      const items = await getItems();
      const f = FORMATS[fmt];
      const text = f.fn(items, originals);
      if (share) await shareText(items.length === 1 ? items[0].title : "Pocket AI history", text);
      else download(text, fmt, f.type);
      closeSheet();
    } catch (e) { toast(e.message); }
  };
  $('[data-act="dl"]', sheet).onclick = () => run(false);
  $('[data-act="share"]', sheet).onclick = () => run(true);
}

function confirmSheet(title, text, button, onYes) {
  const sheet = openSheet(`<span class="bigicon">${IC.trash}</span><h2>${esc(title)}</h2><p>${esc(text)}</p>
<button class="btn dangerfill" data-act="yes">${esc(button)}</button><button class="btn ghost" data-act="no">Cancel</button>`, "center");
  $('[data-act="no"]', sheet).onclick = closeSheet;
  $('[data-act="yes"]', sheet).onclick = async () => {
    $('[data-act="yes"]', sheet).disabled = true;
    try { await onYes(); closeSheet(); } catch (e) { toast(e.message); $('[data-act="yes"]', sheet).disabled = false; }
  };
}

// ---------------- list ----------------

const list = {
  q: "", kind: "", items: [], counts: { all: 0, live: 0, transcribe: 0 }, next: null,
  keep: 30, device: "", selecting: false, sel: new Set(), loaded: false, searchTimer: 0,
};

async function loadList(more = false) {
  const p = new URLSearchParams();
  if (list.q) p.set("q", list.q);
  if (list.kind) p.set("kind", list.kind);
  if (more && list.next) p.set("before", String(list.next));
  const r = await api("/items?" + p);
  list.items = more ? list.items.concat(r.items) : r.items;
  list.counts = r.counts; list.next = r.next; list.keep = r.keep_days; list.device = r.device; list.save = r.save;
  list.loaded = true;
}

function rowHtml(it, grouped) {
  const sel = list.sel.has(it.id);
  const tick = list.selecting ? `<span class="tick${sel ? " on" : ""}">${sel ? IC.tick : ""}</span>` : "";
  const q = list.q;
  let snip = it.kind === "live" ? `${hl(it.snip, q)} <i>${hl(it.snip2, q)}</i>` : hl(it.snip, q);
  if (it.match) snip = hl(it.match, q);
  return `<a class="item${sel ? " sel" : ""}" data-id="${esc(it.id)}">${tick}${kindIcon(it.kind)}
<span class="txt"><span class="row1"><b>${hl(it.title, q)}</b><time>${esc(rowTime(it.created, grouped))}</time></span>
<span class="snip">${snip}</span><span class="meta">${esc(metaLine(it))}</span></span></a>`;
}

function renderList() {
  const searching = !!list.q;
  const c = list.counts;
  const chip = (k, label, n) => `<button class="chip${list.kind === k ? " sel" : ""}" data-kind="${k}">${label} <small>${n}</small></button>`;
  let head;
  if (list.selecting) {
    head = `<div class="top"><button class="link big" data-act="cancel">Cancel</button><b class="selcount">${list.sel.size} selected</b><button class="link big" data-act="all">All</button></div>`;
  } else {
    head = `<div class="top"><div class="logo"><i></i>Pocket AI</div><div class="topr">${pill(list.device)}<a class="iconbtn" href="#/settings" aria-label="Settings" title="Settings">${IC.gear}</a>${signOutButton}</div></div>`;
    if (!searching) head += `<h1>Everything you <span class="serif grad">asked</span></h1>`;
  }
  const search = `<div class="search">${IC.search}<input type="search" enterkeyhint="search" placeholder="Search everything" value="${esc(list.q)}" autocomplete="off">${searching ? `<button data-act="clear">Cancel</button>` : ""}</div>`;
  const chips = `<div class="chips">${chip("", "All", c.all)}${chip("live", "Live", c.live)}${chip("transcribe", "Transcribe", c.transcribe)}</div>`;
  const total = list.kind ? c[list.kind] : c.all;
  const kept = list.keep ? `kept ${list.keep} days` : "kept until you delete";
  const info = searching
    ? `<div class="listhead"><span>${total} result${total === 1 ? "" : "s"} for “${esc(list.q)}”</span></div>`
    : list.selecting ? "" : `<div class="listhead"><span>${total} item${total === 1 ? "" : "s"} · ${kept}</span>${total ? `<button class="link" data-act="select">Select</button>` : ""}</div>`;

  let body = "";
  if (!list.items.length) {
    body = searching
      ? `<p class="empty"><b>No results</b>Try another word.</p>`
      : `<p class="empty"><b>Nothing yet</b>${list.save === false ? "History is off. Turn it on in settings." : "Use Live or Transcribe on your watch and it shows up here."}</p>`;
  } else if (searching) {
    body = `<div class="items">${list.items.map((it) => rowHtml(it, false)).join("")}</div><p class="foot2">Searches titles, clean text, originals and replies.</p>`;
  } else {
    let g = "";
    for (const it of list.items) {
      const name = groupOf(it.created);
      if (name !== g) { body += (g ? "</div>" : "") + `<h3 class="group">${esc(name)}</h3><div class="items">`; g = name; }
      body += rowHtml(it, name === "Today" || name === "Yesterday");
    }
    body += "</div>";
  }
  if (list.next) body += `<button class="btn ghost more" data-act="more">Show more</button>`;
  const bar = list.selecting
    ? `<nav class="selbar"><button data-act="copy"${list.sel.size ? "" : " disabled"}>${IC.copy}<span>Copy</span></button><button data-act="export"${list.sel.size ? "" : " disabled"}>${IC.export}<span>Export</span></button><button class="del" data-act="delete"${list.sel.size ? "" : " disabled"}>${IC.trash}<span>Delete</span></button></nav>`
    : "";
  document.body.classList.toggle("has-actions", list.selecting);

  const hadFocus = document.activeElement?.matches?.(".search input");
  app.innerHTML = head + search + chips + info + body + bar;
  const input = $(".search input");
  if (hadFocus) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
  input.oninput = () => {
    clearTimeout(list.searchTimer);
    list.searchTimer = setTimeout(async () => { list.q = input.value.trim(); await loadList().catch((e) => toast(e.message)); renderList(); }, 250);
  };
  $$("[data-kind]").forEach((b) => (b.onclick = async () => { list.kind = b.dataset.kind; await loadList().catch((e) => toast(e.message)); renderList(); }));
  $$(".item").forEach((a) => (a.onclick = () => {
    const id = a.dataset.id;
    if (!list.selecting) { location.hash = "#/i/" + id; return; }
    list.sel.has(id) ? list.sel.delete(id) : list.sel.add(id);
    renderList();
  }));
  const act = (name, fn) => { const b = $(`[data-act="${name}"]`); if (b) b.onclick = fn; };
  act("clear", async () => { list.q = ""; await loadList(); renderList(); });
  act("select", () => { list.selecting = true; list.sel.clear(); renderList(); });
  act("cancel", () => { list.selecting = false; list.sel.clear(); renderList(); });
  act("all", () => {
    const all = list.items.every((it) => list.sel.has(it.id));
    list.items.forEach((it) => (all ? list.sel.delete(it.id) : list.sel.add(it.id)));
    renderList();
  });
  act("more", async () => { await loadList(true).catch((e) => toast(e.message)); renderList(); });
  const selected = async () => (await api("/export", { ids: [...list.sel] })).items;
  act("copy", async () => copyText(asText(await selected(), false)));
  act("export", () => exportSheet(selected, list.sel.size));
  act("delete", () => {
    const n = list.sel.size;
    confirmSheet(`Delete ${n} item${n === 1 ? "" : "s"}?`, "They're removed from your Worker and from Recent on your watch. This can't be undone.", "Delete", async () => {
      await api("/delete", { ids: [...list.sel] });
      list.selecting = false; list.sel.clear();
      await loadList(); renderList(); toast("Deleted");
    });
  });
}

// ---------------- one item ----------------

async function showItem(id) {
  let it;
  try { it = await api("/items/" + encodeURIComponent(id)); }
  catch (e) { app.innerHTML = `<div class="top"><a class="backlink" href="#/"><span class="back">‹</span>History</a></div><p class="empty"><b>Not found</b>${esc(e.message)}</p>`; return; }
  let view = "clean";
  document.body.classList.add("has-actions");

  const paras = (t) => esc(t).split(/\n{2,}/).map((p) => `<p>${p}</p>`).join("") || "<p></p>";
  const words = (t) => (t.trim() ? t.trim().split(/\s+/).length : 0);
  const draw = () => {
    const meta = it.kind === "live"
      ? `Live · ${longWhen(it.created)} · ${it.turns} turn${it.turns === 1 ? "" : "s"} · ${MODEL[it.model] || it.model}`
      : `Transcribe · ${longWhen(it.created)} · ${dur(it.seconds)} · ${words(it.clean)} words`;
    let content;
    if (it.kind === "live") {
      content = `<div class="chat">${(it.chat || []).map((t) => `<div class="b me">${esc(t.q)}</div><div class="b ai"><small>${who(it)}</small>${esc(t.a)}</div>`).join("")}</div>`;
    } else {
      const hasOrig = it.original && it.original !== it.clean;
      content = (hasOrig ? `<div class="seg"><button class="${view === "clean" ? "on" : ""}" data-v="clean">Clean</button><button class="${view === "original" ? "on" : ""}" data-v="original">Original</button></div>` : "")
        + `<article class="prose">${paras(view === "clean" ? it.clean : it.original)}</article>`;
    }
    app.innerHTML = `<div class="top"><a class="backlink" href="#/"><span class="back">‹</span>History</a>${pill(it.device)}</div>
<div class="narrow detail"><div class="detailhead">${kindIcon(it.kind, true)}<div><h2>${esc(it.title)}</h2><p>${esc(meta)}</p></div></div>
${content}
<div class="rename">Title made by ${who(it)} · <button class="link" data-act="rename">Rename</button></div></div>
<nav class="actions"><button data-act="copy">${IC.copy}<span>Copy</span></button><button data-act="share">${IC.share}<span>Share</span></button><button data-act="export">${IC.export}<span>Export</span></button><button class="del" data-act="delete">${IC.trash}<span>Delete</span></button></nav>`;
    $$("[data-v]").forEach((b) => (b.onclick = () => { view = b.dataset.v; draw(); }));
    const text = () => it.kind === "live" ? asText([it], false) : (view === "clean" ? it.clean : it.original);
    $('[data-act="copy"]').onclick = () => copyText(text());
    $('[data-act="share"]').onclick = () => shareText(it.title, text());
    $('[data-act="export"]').onclick = () => exportSheet(async () => [it], 1);
    $('[data-act="delete"]').onclick = () => confirmSheet("Delete this item?", "It's removed from your Worker and from Recent on your watch. This can't be undone.", "Delete", async () => {
      await api("/delete", { ids: [it.id] });
      list.loaded = false; location.hash = "#/"; toast("Deleted");
    });
    $('[data-act="rename"]').onclick = () => {
      const sheet = openSheet(`<h2>Rename</h2><input class="title" maxlength="80" value="${esc(it.title)}"><button class="btn primary" data-act="ok">Save</button><button class="btn ghost" data-act="no">Cancel</button>`);
      const input = $("input", sheet); input.focus(); input.select();
      $('[data-act="no"]', sheet).onclick = closeSheet;
      $('[data-act="ok"]', sheet).onclick = async () => {
        try { await api(`/items/${it.id}/rename`, { title: input.value }); it.title = input.value.trim(); list.loaded = false; closeSheet(); draw(); }
        catch (e) { toast(e.message); }
      };
    };
  };
  draw();
}

// ---------------- settings ----------------

async function showSettings() {
  document.body.classList.remove("has-actions");
  let s;
  try { s = await api("/settings"); } catch (e) { toast(e.message); return; }
  const draw = () => {
    const keep = [[0, "Never"], [7, "7 days"], [30, "30 days"], [90, "90 days"]];
    const fmtDate = (ms) => new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });
    const phones = s.phones.map((p) => `<div class="srow"><div><b>${esc(p.label)}</b><span>${p.self ? `Until ${fmtDate(p.expires)} · this browser` : `Last seen ${fmtDate(p.seen)}`}</span></div><button class="link" data-out="${esc(p.id)}">Sign out</button></div>`).join("");
    app.innerHTML = `<div class="top"><a class="backlink" href="#/"><span class="back">‹</span>History</a><div class="topr">${pill(s.device)}${signOutButton}</div></div>
<div class="narrow"><h1>History <span class="serif grad">settings</span></h1>
<div class="group-card">
<div class="srow"><div><b>Save history</b><span>Live chats and transcripts are kept on your Worker</span></div><button class="toggle${s.save ? " on" : ""}" data-act="save" aria-label="Save history"></button></div>
<div class="srow col"><div><b>Auto-delete</b><span>Older items are removed every night</span></div>
<div class="seg small">${keep.map(([d, l]) => `<button class="${s.keep_days === d ? "on" : ""}" data-keep="${d}">${l}</button>`).join("")}</div></div>
</div>
<h3 class="cap2">Signed in</h3>
<div class="group-card">${phones || `<div class="srow"><span>No browsers</span></div>`}</div>
<div class="group-card">
<button class="srow sbtn" data-act="export"><div><b>Export everything</b><span>${s.total} item${s.total === 1 ? "" : "s"} as Markdown, text or JSON</span></div><span class="chev">›</span></button>
<button class="srow sbtn" data-act="wipe"><div><b class="red">Delete all history</b><span>From the Worker and the watch</span></div></button>
</div>
<p class="foot2">Stored in your own Cloudflare account. Only devices and browsers you sign in can see it.</p></div>`;
    $('[data-act="save"]').onclick = async () => { try { s = { ...s, ...(await api("/settings", { save: !s.save })) }; draw(); } catch (e) { toast(e.message); } };
    $$("[data-keep]").forEach((b) => (b.onclick = async () => {
      try { s = { ...s, ...(await api("/settings", { keep_days: Number(b.dataset.keep) })) }; list.loaded = false; draw(); } catch (e) { toast(e.message); }
    }));
    $$("[data-out]").forEach((b) => (b.onclick = async () => {
      const id = b.dataset.out;
      const self = s.phones.find((p) => p.id === id)?.self;
      try {
        await api(`/phones/${id}/signout`, {});
        if (self) { location.replace("/history"); return; }
        s.phones = s.phones.filter((p) => p.id !== id); draw();
      } catch (e) { toast(e.message); }
    }));
    $('[data-act="export"]').onclick = () => exportSheet(async () => (await api("/export", {})).items, s.total);
    $('[data-act="wipe"]').onclick = () => confirmSheet("Delete all history?", `All ${s.total} items are removed from your Worker and from Recent on your watch. This can't be undone.`, "Delete all", async () => {
      await api("/delete-all", {});
      s.total = 0; list.loaded = false; draw(); toast("Deleted");
    });
  };
  draw();
}

// ---------------- router ----------------

async function route() {
  closeSheet();
  window.scrollTo(0, 0);
  const h = location.hash;
  let m;
  if ((m = /^#\/i\/([A-Za-z0-9_-]+)$/.exec(h))) return showItem(m[1]);
  if (h === "#/settings") return showSettings();
  if (!list.loaded) {
    try { await loadList(); } catch (e) { app.innerHTML = `<p class="empty"><b>Couldn't load</b>${esc(e.message)}</p>`; return; }
  }
  list.selecting = false; list.sel.clear();
  renderList();
}

/** Opened from a watch QR (/history?c=...): swap the one-time code for this phone's session. */
async function signIn() {
  const code = new URLSearchParams(location.search).get("c");
  const msg = $("#signin-msg");
  try {
    const r = await fetch("/history/api/signin", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { location.replace("/history?c=" + encodeURIComponent(code || "")); return; } // shows "already used"
    location.replace("/history" + (j.item ? "#/i/" + j.item : ""));
  } catch {
    if (msg) msg.textContent = "Couldn't reach your Worker. Check your connection and scan again.";
  }
}

if (document.body.classList.contains("signing-in")) signIn();
else { window.addEventListener("hashchange", route); route(); }
