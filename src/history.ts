// AI history: every Transcribe result and Live chat, saved in D1 (Cloudflare's
// free SQLite) and keyed by the device that made it: a watch's id, or `app:<session>`
// for the Memo app. Text only, never audio.
//
// A Worker has one owner (whoever holds its Gemini key), so the owner's app sees
// every device's items: its sessions use the scope ALL ("*") instead of one device.
//
// Why D1 and not KV: KV's free plan allows 1,000 writes a day and has no search.
// D1 allows 100,000 row writes and 5 million row reads a day, plus SQL.
// Think of this file as the Core Data stack for history: schema, saves, queries.
//
// Tables
//   items     one row per Transcribe result or Live chat
//   settings  per watch: save on/off, auto-delete days
//   phones    signed-in phones and apps (cookies or app tokens; only SHA-256 hashes are stored)
//   links     one-time sign-in codes the watch shows as a QR (5 minutes, used once)
//   attempts  failed owner sign-ins (Worker address + Gemini key), for retry limits
//   web_signins  dashboard sign-in requests (watch code or Memo QR), 5 minutes, used once
//   budgets   daily caps on calls to Google's metrics API

import { HttpError, type Env } from "./env.ts";
import { base64url, randomBytes, sha256hex } from "./tokens.ts";

export const LINK_TTL_SECONDS = 300; // a sign-in QR works for 5 minutes
export const SESSION_DAYS = 30; // a phone stays signed in for 30 days
export const KEEP_CHOICES = [0, 7, 30, 90]; // 0 = never auto-delete
export const DEFAULT_KEEP_DAYS = 30;
const DAY = 86_400_000;
const MAX_TEXT = 20_000; // per field; a 4-minute note is ~4,000 characters
const MAX_TURNS = 60; // a Live chat stops growing after this many questions

/** Scope of an owner session: every device's items. Never a real device id. */
export const ALL = "*";
/** Items the Memo app makes itself are saved under `app:<session id>`. */
export const appDevice = (sessionId: string) => `app:${sessionId}`;
/** SQL: rows of device ?n, or every row when ?n is ALL. */
const inScope = (n: number) => `(?${n} = '*' OR device = ?${n})`;

export type Kind = "live" | "transcribe";
export interface LiveTurn { q: string; a: string }

/** A row as the watch and the page see it in lists. */
export interface ItemSummary {
  id: string;
  kind: Kind;
  title: string;
  snip: string; // first question, or the start of the clean text
  snip2: string; // first answer (Live only)
  created: number; // ms since 1970, UTC
  updated: number;
  seconds: number; // audio length (summed over turns for Live)
  turns: number; // Live: questions asked; Transcribe: 0
  model: string; // lite | flash | backup
  source: string; // the device that made it: a watch id, or app:…
}

export interface Item extends ItemSummary {
  clean?: string;
  original?: string;
  chat?: LiveTurn[];
}

// ---------------- schema ----------------

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY, device TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL, snip TEXT NOT NULL DEFAULT '', snip2 TEXT NOT NULL DEFAULT '', search TEXT NOT NULL DEFAULT '',
    seconds INTEGER NOT NULL DEFAULT 0, turns INTEGER NOT NULL DEFAULT 0, model TEXT NOT NULL DEFAULT '',
    created INTEGER NOT NULL, updated INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS items_device_created ON items(device, created DESC)`,
  `CREATE TABLE IF NOT EXISTS settings (device TEXT PRIMARY KEY, save INTEGER NOT NULL DEFAULT 1, keep_days INTEGER NOT NULL DEFAULT ${DEFAULT_KEEP_DAYS})`,
  `CREATE TABLE IF NOT EXISTS phones (
    id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, device TEXT NOT NULL, label TEXT NOT NULL,
    device_label TEXT NOT NULL DEFAULT 'Watch', created INTEGER NOT NULL, seen INTEGER NOT NULL, expires INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS phones_device ON phones(device)`,
  `CREATE TABLE IF NOT EXISTS links (
    hash TEXT PRIMARY KEY, device TEXT NOT NULL, item TEXT, created INTEGER NOT NULL, expires INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0, phone TEXT NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS attempts (key TEXT PRIMARY KEY, fails INTEGER NOT NULL, since INTEGER NOT NULL)`,
  // Dashboard sign-in requests (web-auth.ts): a code the watch shows, or a QR the browser shows for Memo.
  `CREATE TABLE IF NOT EXISTS web_signins (
    hash TEXT PRIMARY KEY, kind TEXT NOT NULL, device TEXT NOT NULL DEFAULT '', poll TEXT NOT NULL DEFAULT '',
    match INTEGER NOT NULL DEFAULT 0, label TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'waiting',
    created INTEGER NOT NULL, expires INTEGER NOT NULL)`,
  // Daily counters that cap calls to outside services (analytics.ts), so a reload loop can't run up usage.
  `CREATE TABLE IF NOT EXISTS budgets (key TEXT PRIMARY KEY, day TEXT NOT NULL, n INTEGER NOT NULL)`,
];

// Creating the tables on first use saves a deploy step (no `wrangler d1 migrations`).
// Runs once per Worker instance; "IF NOT EXISTS" makes it a no-op after the first time.
let schemaReady: WeakSet<D1Database> = new WeakSet();
async function db(env: Env): Promise<D1Database> {
  const d = env.DB;
  if (!d) throw new HttpError(503, "no_history", "History isn't set up on the Worker. See the README, History section.");
  if (!schemaReady.has(d)) {
    await d.batch(SCHEMA.map((s) => d.prepare(s)));
    schemaReady.add(d);
  }
  return d;
}

export const historyEnabled = (env: Env) => !!env.DB;

// ---------------- helpers ----------------

const newId = () => base64url(randomBytes(9)); // 12 characters
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const searchText = (...parts: string[]) => oneLine(parts.join(" ")).toLowerCase();

export function wavSeconds(bytes: number): number {
  return Math.max(0, Math.round((bytes - 44) / 32000)); // 16 kHz, 16-bit mono
}

/** "The weather in Tokyo tomorrow please" -> "The weather in Tokyo". Used when no title came back. */
export function fallbackTitle(text: string): string {
  const words = oneLine(text).replace(/[?.!,;:]+$/, "").split(" ").filter(Boolean);
  const t = words.slice(0, 4).join(" ");
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : "Untitled";
}

function summary(r: any): ItemSummary {
  return {
    id: r.id, kind: r.kind, title: r.title, snip: r.snip, snip2: r.snip2, created: r.created, updated: r.updated,
    seconds: r.seconds, turns: r.turns, model: r.model, source: r.device,
  };
}

function full(r: any): Item {
  const item: Item = summary(r);
  let body: any = {};
  try { body = JSON.parse(r.body); } catch { /* keep empty */ }
  if (r.kind === "live") item.chat = Array.isArray(body.turns) ? body.turns : [];
  else { item.clean = body.clean ?? ""; item.original = body.original ?? ""; }
  return item;
}

// ---------------- settings ----------------

export interface Settings { save: boolean; keep_days: number }

export async function getSettings(env: Env, device: string): Promise<Settings> {
  const d = await db(env);
  // The app's own items follow the owner's settings (row ALL); a watch has its own row.
  const key = device.startsWith("app:") ? ALL : device;
  const r = await d.prepare("SELECT save, keep_days FROM settings WHERE device = ?").bind(key).first<any>();
  return r ? { save: !!r.save, keep_days: r.keep_days } : { save: true, keep_days: DEFAULT_KEEP_DAYS };
}

export async function setSettings(env: Env, device: string, change: Partial<Settings>): Promise<Settings> {
  if (device.startsWith("app:")) device = ALL;
  const cur = await getSettings(env, device);
  if (change.save !== undefined) cur.save = !!change.save;
  if (change.keep_days !== undefined) {
    const k = Number(change.keep_days);
    if (!KEEP_CHOICES.includes(k)) throw new HttpError(400, "bad_request", "Auto-delete must be 0, 7, 30 or 90 days.");
    cur.keep_days = k;
  }
  const d = await db(env);
  await d.prepare("INSERT INTO settings (device, save, keep_days) VALUES (?1, ?2, ?3) ON CONFLICT(device) DO UPDATE SET save = ?2, keep_days = ?3")
    .bind(device, cur.save ? 1 : 0, cur.keep_days).run();
  return cur;
}

// ---------------- saving (called after each AI request) ----------------

/** Saves a Transcribe result. Returns the new item id, or null when history is off or not set up. */
export async function saveTranscript(
  env: Env, device: string,
  t: { title: string; original: string; clean: string; seconds: number; model: string },
): Promise<string | null> {
  if (!historyEnabled(env)) return null;
  if (!t.clean && !t.original) return null; // nothing was said
  if (!(await getSettings(env, device)).save) return null;
  const clean = clip(t.clean || t.original, MAX_TEXT);
  const original = clip(t.original, MAX_TEXT);
  const title = clip(oneLine(t.title), 80) || fallbackTitle(clean);
  const id = newId();
  const now = Date.now();
  const d = await db(env);
  await d.prepare(
    `INSERT INTO items (id, device, kind, title, body, snip, snip2, search, seconds, turns, model, created, updated)
     VALUES (?1, ?2, 'transcribe', ?3, ?4, ?5, '', ?6, ?7, 0, ?8, ?9, ?9)`,
  ).bind(id, device, title, JSON.stringify({ clean, original }), clip(oneLine(clean), 200),
    searchText(title, clean, original), t.seconds, t.model, now).run();
  return id;
}

/**
 * Saves one Live question and answer. The first turn of a conversation creates
 * the item; later turns append to it (`item` is the id the first turn returned).
 * Returns the item id to pass next time, or null when nothing was saved.
 */
export async function saveLiveTurn(
  env: Env, device: string,
  t: { item?: string; title?: string; q: string; a: string; seconds: number; model: string },
): Promise<string | null> {
  if (!historyEnabled(env)) return null;
  if (!t.q) return t.item ?? null; // the watch heard nothing; keep the conversation as is
  if (!(await getSettings(env, device)).save) return null;
  const turn: LiveTurn = { q: clip(t.q, MAX_TEXT), a: clip(t.a, MAX_TEXT) };
  const now = Date.now();
  const d = await db(env);
  if (t.item) {
    // Append in SQL so there's no read first: json_insert(..., '$.turns[#]', ...) adds to the end.
    const r = await d.prepare(
      `UPDATE items SET body = json_insert(body, '$.turns[#]', json(?1)), search = search || ' ' || ?2,
         seconds = seconds + ?3, turns = turns + 1, updated = ?4
       WHERE id = ?5 AND device = ?6 AND turns < ${MAX_TURNS}`,
    ).bind(JSON.stringify(turn), searchText(turn.q, turn.a), t.seconds, now, t.item, device).run();
    if (r.meta.changes > 0) return t.item;
    // Deleted from the phone mid-chat, or very long: start a new item.
  }
  const title = clip(oneLine(t.title ?? ""), 80) || fallbackTitle(turn.q);
  const id = newId();
  await d.prepare(
    `INSERT INTO items (id, device, kind, title, body, snip, snip2, search, seconds, turns, model, created, updated)
     VALUES (?1, ?2, 'live', ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9, ?10, ?10)`,
  ).bind(id, device, title, JSON.stringify({ turns: [turn] }), clip(oneLine(turn.q), 200), clip(oneLine(turn.a), 200),
    searchText(title, turn.q, turn.a), t.seconds, t.model, now).run();
  return id;
}

// ---------------- reading ----------------

export interface ListQuery { q?: string; kind?: string; before?: number; limit?: number }

export interface ListResult {
  items: (ItemSummary & { match?: string })[];
  counts: { all: number; live: number; transcribe: number };
  next: number | null; // pass as `before` for the next page
}

/** Escapes % and _ so a search for "50%" means the text "50%". */
const likeArg = (q: string) => "%" + q.toLowerCase().replace(/[\\%_]/g, (c) => "\\" + c) + "%";

/** A short excerpt around the first match, so search results show why they matched. */
export function excerpt(text: string, q: string, width = 90): string {
  const t = oneLine(text);
  const i = t.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return "";
  const start = Math.max(0, i - Math.floor(width / 3));
  const end = Math.min(t.length, start + width);
  return (start > 0 ? "…" : "") + t.slice(start, end) + (end < t.length ? "…" : "");
}

export async function listItems(env: Env, device: string, query: ListQuery = {}): Promise<ListResult> {
  const d = await db(env);
  const q = oneLine(query.q ?? "").slice(0, 100);
  const kind = query.kind === "live" || query.kind === "transcribe" ? query.kind : "";
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 100);
  const before = Number(query.before) || 0;

  const where = [inScope(1)];
  const args: unknown[] = [device];
  if (q) { where.push(`search LIKE ?${args.length + 1} ESCAPE '\\'`); args.push(likeArg(q)); }
  const countSql = `SELECT kind, COUNT(*) AS n FROM items WHERE ${where.join(" AND ")} GROUP BY kind`;
  const countArgs = [...args];
  if (kind) { where.push(`kind = ?${args.length + 1}`); args.push(kind); }
  if (before) { where.push(`created < ?${args.length + 1}`); args.push(before); }
  const cols = q ? "*" : "id, device, kind, title, snip, snip2, created, updated, seconds, turns, model";
  const listSql = `SELECT ${cols} FROM items WHERE ${where.join(" AND ")} ORDER BY created DESC, rowid DESC LIMIT ${limit + 1}`;

  const [counted, listed] = await d.batch([d.prepare(countSql).bind(...countArgs), d.prepare(listSql).bind(...args)]);
  const counts = { all: 0, live: 0, transcribe: 0 };
  for (const r of counted.results as any[]) {
    if (r.kind === "live" || r.kind === "transcribe") counts[r.kind as Kind] = r.n;
    counts.all += r.n;
  }
  const rows = listed.results as any[];
  const more = rows.length > limit;
  const items = rows.slice(0, limit).map((r) => {
    const s: ItemSummary & { match?: string } = summary(r);
    if (q) {
      // Show the matching bit only when the list snippet doesn't already contain it.
      const shown = (s.title + " " + s.snip + " " + s.snip2).toLowerCase();
      if (!shown.includes(q.toLowerCase())) {
        const it = full(r);
        const text = it.kind === "live" ? (it.chat ?? []).map((t) => t.q + " " + t.a).join(" ") : `${it.clean} ${it.original}`;
        s.match = excerpt(text, q);
      }
    }
    return s;
  });
  return { items, counts, next: more ? items[items.length - 1].created : null };
}

export async function getItem(env: Env, device: string, id: string): Promise<Item | null> {
  const d = await db(env);
  const r = await d.prepare(`SELECT * FROM items WHERE id = ?1 AND ${inScope(2)}`).bind(id, device).first<any>();
  return r ? full(r) : null;
}

/** Full items for export, newest first. `ids` omitted = everything. */
export async function exportItems(env: Env, device: string, ids?: string[]): Promise<Item[]> {
  const d = await db(env);
  if (ids) {
    const list = ids.filter((x) => typeof x === "string" && /^[A-Za-z0-9_-]{6,20}$/.test(x)).slice(0, 500);
    if (!list.length) return [];
    const marks = list.map((_, i) => `?${i + 2}`).join(",");
    const r = await d.prepare(`SELECT * FROM items WHERE ${inScope(1)} AND id IN (${marks}) ORDER BY created DESC, rowid DESC`).bind(device, ...list).all();
    return (r.results as any[]).map(full);
  }
  const r = await d.prepare(`SELECT * FROM items WHERE ${inScope(1)} ORDER BY created DESC, rowid DESC`).bind(device).all();
  return (r.results as any[]).map(full);
}

export async function renameItem(env: Env, device: string, id: string, title: string): Promise<boolean> {
  const t = clip(oneLine(title), 80);
  if (!t) throw new HttpError(400, "bad_request", "The title can't be empty.");
  const d = await db(env);
  const r = await d.prepare(`UPDATE items SET title = ?1, search = ?2 || ' ' || search WHERE id = ?3 AND ${inScope(4)}`)
    .bind(t, t.toLowerCase(), id, device).run();
  return r.meta.changes > 0;
}

export async function deleteItems(env: Env, device: string, ids: string[]): Promise<number> {
  const list = ids.filter((x) => typeof x === "string").slice(0, 500);
  if (!list.length) return 0;
  const d = await db(env);
  const marks = list.map((_, i) => `?${i + 2}`).join(",");
  const r = await d.prepare(`DELETE FROM items WHERE ${inScope(1)} AND id IN (${marks})`).bind(device, ...list).run();
  return r.meta.changes;
}

export async function deleteAllItems(env: Env, device: string): Promise<number> {
  const d = await db(env);
  const r = await d.prepare(`DELETE FROM items WHERE ${inScope(1)}`).bind(device).run();
  return r.meta.changes;
}

/** Unpairing a watch: its history, settings, phones and codes all go. */
export async function forgetDevice(env: Env, device: string): Promise<void> {
  if (!historyEnabled(env)) return;
  const d = await db(env);
  await d.batch(["items", "settings", "phones", "links"].map((t) => d.prepare(`DELETE FROM ${t} WHERE device = ?`).bind(device)));
}

/** Unpaired from the Memo app: sign out the phones that watch signed in, but keep its items and settings. */
export async function forgetWatchSessions(env: Env, device: string): Promise<void> {
  if (!historyEnabled(env) || device === ALL) return;
  const d = await db(env);
  await d.batch(["phones", "links"].map((t) => d.prepare(`DELETE FROM ${t} WHERE device = ?`).bind(device)));
}

// ---------------- sign-in links (watch QR) ----------------

export interface Link { code: string; expires_in: number }

/** A one-time sign-in code for the watch to show as a QR. `item` opens that item directly. */
export async function newLink(env: Env, device: string, item?: string): Promise<Link> {
  const d = await db(env);
  const code = base64url(randomBytes(12)); // 16 characters, 96 bits
  const now = Date.now();
  await d.prepare("INSERT INTO links (hash, device, item, created, expires) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(await sha256hex(code), device, item ?? null, now, now + LINK_TTL_SECONDS * 1000).run();
  return { code, expires_in: LINK_TTL_SECONDS };
}

const codeOk = (code: string) => /^[A-Za-z0-9_-]{16}$/.test(code);

/** What the watch sees while it shows the QR. */
export async function linkStatus(env: Env, device: string, code: string): Promise<{ status: "waiting" | "done" | "expired"; phone?: string }> {
  if (!codeOk(code)) return { status: "expired" };
  const d = await db(env);
  const r = await d.prepare("SELECT expires, used, phone FROM links WHERE hash = ? AND device = ?").bind(await sha256hex(code), device).first<any>();
  if (!r) return { status: "expired" };
  if (r.used) return { status: "done", phone: r.phone };
  return Date.now() > r.expires ? { status: "expired" } : { status: "waiting" };
}

/** Is this code still good? Checked on GET, which must not use it up (link previews also GET). */
export async function peekLink(env: Env, code: string): Promise<{ device: string; item: string | null } | null> {
  if (!codeOk(code)) return null;
  const d = await db(env);
  const r = await d.prepare("SELECT device, item, expires, used FROM links WHERE hash = ?").bind(await sha256hex(code)).first<any>();
  if (!r || r.used || Date.now() > r.expires) return null;
  return { device: r.device, item: r.item };
}

/** Uses up the code. Returns the device and item, or null if it was already used or expired. */
async function takeLink(env: Env, code: string, phoneLabel: string): Promise<{ device: string; item: string | null } | null> {
  if (!codeOk(code)) return null;
  const d = await db(env);
  // The WHERE makes this atomic: if two phones race, only one UPDATE changes a row.
  const r = await d.prepare("UPDATE links SET used = 1, phone = ?1 WHERE hash = ?2 AND used = 0 AND expires > ?3 RETURNING device, item")
    .bind(phoneLabel, await sha256hex(code), Date.now()).first<any>();
  return r ? { device: r.device, item: r.item } : null;
}

// ---------------- phone sessions (cookie or app token) ----------------
//
// The web page signs in with an HttpOnly cookie. The Memo app can't use
// cookies well (and doesn't need to: no browser, no CSRF), so it gets a token it
// sends as `Authorization: Bearer pai_app_…`, kept in the iPhone's Keychain. Both are
// rows in the same `phones` table, so they share every rule: one watch's items
// only (or every device's, for an owner session), listed under Settings › Signed in,
// signed out from the watch or the page.
// An app token also slides: each day it's used, it's good for 30 more days.

export const COOKIE = "__Host-pocket_ai_session";
const APP_TOKEN = /^Bearer\s+(pai_app_[A-Za-z0-9_-]{20,})$/;

export interface Phone {
  id: string; device: string; label: string; created: number; seen: number; expires: number;
  device_label?: string; // the watch's name, copied at sign-in so pages don't need a KV list (1,000 a day free)
  app?: boolean; // signed in with an app token rather than a cookie
}

/** "iPhone · Memo", from the app. Letters, digits, spaces and a few marks only. */
export function appLabel(raw: unknown): string {
  const s = oneLine(String(raw ?? "").replace(/[^\p{L}\p{N} ·'’()\-]/gu, ""));
  return clip(s, 40) || "Memo";
}

export function readAppToken(req: Request): string | null {
  return APP_TOKEN.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
}

/** A new app session for this watch. Returns the token; only its hash is stored. */
export async function newAppSession(
  env: Env, device: string, label: string, deviceLabel: string,
): Promise<{ token: string; expires: number }> {
  const token = "pai_app_" + base64url(randomBytes(32));
  const now = Date.now();
  const expires = now + SESSION_DAYS * DAY;
  const d = await db(env);
  await d.prepare("INSERT INTO phones (id, hash, device, label, device_label, created, seen, expires) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7)")
    .bind(newId(), await sha256hex(token), device, label, deviceLabel, now, expires).run();
  return { token, expires };
}

/** "iPhone · Safari", "Mac · Chrome"… from the User-Agent, for the signed-in list. */
export function phoneLabel(ua: string): string {
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android"
    : /Macintosh|Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "Browser";
  const br = /EdgA?\//.test(ua) ? "Edge" : /Firefox|FxiOS/.test(ua) ? "Firefox" : /CriOS|Chrome\//.test(ua) ? "Chrome"
    : /Safari\//.test(ua) ? "Safari" : "";
  return br ? `${os} · ${br}` : os;
}

export function readCookie(req: Request): string | null {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE.replace(/[-]/g, "\\-")}=([A-Za-z0-9_-]{20,})`).exec(req.headers.get("cookie") ?? "");
  return m ? m[1] : null;
}

export const sessionCookie = (value: string) =>
  `${COOKIE}=${value}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Strict`;
export const clearCookie = () => `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;

/** The phone behind this request's cookie, or null. Updates "last seen" at most hourly to save writes. */
export async function phoneFor(env: Env, req: Request): Promise<Phone | null> {
  const app = readAppToken(req);
  const secret = app ?? readCookie(req);
  if (!secret || !historyEnabled(env)) return null;
  const d = await db(env);
  const p = await d.prepare("SELECT id, device, label, device_label, created, seen, expires FROM phones WHERE hash = ?").bind(await sha256hex(secret)).first<Phone>();
  if (!p || Date.now() > p.expires) return null;
  p.app = !!app;
  if (Date.now() - p.seen > 3_600_000) {
    p.seen = Date.now();
    // App tokens stay good while the app is used; cookies keep their fixed 30 days (the browser holds Max-Age).
    if (app) p.expires = p.seen + SESSION_DAYS * DAY;
    await d.prepare("UPDATE phones SET seen = ?, expires = ? WHERE id = ?").bind(p.seen, p.expires, p.id).run();
  }
  return p;
}

/**
 * Swaps a watch code for a 30-day session. If this browser is already signed in
 * to the same watch, it keeps its session (no duplicate in the phones list).
 * Returns the cookie to set (null = keep the current one) and the item to open.
 */
export async function signIn(
  env: Env, req: Request, code: string, watchName: (device: string) => Promise<string>,
  app?: { label: string },
): Promise<{ cookie: string | null; item: string | null; app?: { token: string; expires: number; device: string; device_label: string } } | null> {
  const label = app ? app.label : phoneLabel(req.headers.get("user-agent") ?? "");
  const current = app ? null : await phoneFor(env, req);
  const link = await takeLink(env, code, label);
  if (!link) return null;
  if (app) {
    const name = await watchName(link.device);
    const s = await newAppSession(env, link.device, label, name);
    return { cookie: null, item: link.item, app: { ...s, device: link.device, device_label: name } };
  }
  if (current && current.device === link.device) return { cookie: null, item: link.item };
  const cookie = await newCookieSession(env, link.device, label, await watchName(link.device));
  return { cookie, item: link.item };
}

/** A new 30-day browser session. Returns the cookie value; only its hash is stored. */
export async function newCookieSession(env: Env, device: string, label: string, deviceLabel: string): Promise<string> {
  const cookie = base64url(randomBytes(32));
  const now = Date.now();
  const d = await db(env);
  await d.prepare("INSERT INTO phones (id, hash, device, label, device_label, created, seen, expires) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7)")
    .bind(newId(), await sha256hex(cookie), device, label, deviceLabel, now, now + SESSION_DAYS * DAY).run();
  return cookie;
}

/** Every signed-in browser and app, with what each can see (for the dashboard's Devices list). */
export async function listSessions(env: Env): Promise<(Phone & { device_label: string })[]> {
  const d = await db(env);
  const r = await d.prepare("SELECT id, device, label, device_label, created, seen, expires FROM phones WHERE expires > ? ORDER BY seen DESC")
    .bind(Date.now()).all<Phone & { device_label: string }>();
  return r.results;
}

/**
 * Takes one from today's budget for `key`. False when today's `max` is used up.
 * One row write, and only when the dashboard really calls out (not on cache hits).
 */
export async function spendBudget(env: Env, key: string, max: number, day = new Date().toISOString().slice(0, 10)): Promise<boolean> {
  const d = await db(env);
  const r = await d.prepare(`INSERT INTO budgets (key, day, n) VALUES (?1, ?2, 1) ON CONFLICT(key) DO UPDATE SET
    n = CASE WHEN day = ?2 THEN n + 1 ELSE 1 END, day = ?2 RETURNING n`).bind(key, day).first<any>();
  return (r?.n ?? 1) <= max;
}

/** For web-auth.ts, which keeps its own table in the same database. */
export const historyDb = db;

export async function listPhones(env: Env, device: string): Promise<Phone[]> {
  const d = await db(env);
  const r = await d.prepare(`SELECT id, device, label, created, seen, expires FROM phones WHERE ${inScope(1)} AND expires > ?2 ORDER BY seen DESC`)
    .bind(device, Date.now()).all<Phone>();
  return r.results;
}

export async function signOutPhone(env: Env, device: string, id: string): Promise<boolean> {
  const d = await db(env);
  const r = await d.prepare(`DELETE FROM phones WHERE id = ?1 AND ${inScope(2)}`).bind(id, device).run();
  return r.meta.changes > 0;
}

// ---------------- owner sign-in (Worker address + Gemini key) ----------------
//
// The Gemini key is the Worker's owner proof: it's what pairs every watch. The app
// can trade it for a session without the watch. Guessing a 39-character key is
// hopeless anyway, but tries are still limited: 5 wrong keys per network address
// per 15 minutes, and 30 per hour across everyone. Addresses are stored hashed.

export const OWNER_IP_FAILS = 5;
export const OWNER_IP_WINDOW = 15 * 60_000;
export const OWNER_ALL_FAILS = 30;
export const OWNER_ALL_WINDOW = 60 * 60_000;

const ipKey = async (ip: string) => "ip:" + (await sha256hex("pocket-ai-ip:" + ip)).slice(0, 32);

/** null when allowed, else the minutes to wait. */
export async function ownerBlocked(env: Env, ip: string, now = Date.now()): Promise<number | null> {
  const d = await db(env);
  const ik = await ipKey(ip);
  const rows = (await d.prepare("SELECT key, fails, since FROM attempts WHERE key IN (?1, 'all')").bind(ik).all<any>()).results;
  for (const r of rows) {
    const [max, win] = r.key === "all" ? [OWNER_ALL_FAILS, OWNER_ALL_WINDOW] : [OWNER_IP_FAILS, OWNER_IP_WINDOW];
    if (r.fails >= max && now - r.since < win) return Math.max(1, Math.ceil((r.since + win - now) / 60_000));
  }
  return null;
}

export async function ownerFailed(env: Env, ip: string, now = Date.now()): Promise<void> {
  const d = await db(env);
  // A window that has run out starts again at 1.
  const bump = `INSERT INTO attempts (key, fails, since) VALUES (?1, 1, ?2) ON CONFLICT(key) DO UPDATE SET
    fails = CASE WHEN since < ?3 THEN 1 ELSE fails + 1 END, since = CASE WHEN since < ?3 THEN ?2 ELSE since END`;
  await d.batch([
    d.prepare(bump).bind(await ipKey(ip), now, now - OWNER_IP_WINDOW),
    d.prepare(bump).bind("all", now, now - OWNER_ALL_WINDOW),
  ]);
}

export async function ownerSucceeded(env: Env, ip: string): Promise<void> {
  const d = await db(env);
  await d.prepare("DELETE FROM attempts WHERE key = ?").bind(await ipKey(ip)).run();
}

/** Items and last activity per watch, for the "Choose a watch" list. One query. */
export async function watchStats(env: Env): Promise<Map<string, { items: number; last: number }>> {
  const d = await db(env);
  const r = await d.prepare("SELECT device, COUNT(*) AS n, MAX(updated) AS last FROM items GROUP BY device").all<any>();
  return new Map(r.results.map((x: any) => [x.device, { items: x.n, last: x.last ?? 0 }]));
}

// ---------------- nightly clean-up (cron) ----------------

/** Auto-delete old items per each watch's setting, and drop expired phones and codes. */
export async function cleanUp(env: Env, now = Date.now()): Promise<{ items: number }> {
  if (!historyEnabled(env)) return { items: 0 };
  const d = await db(env);
  const keep = `COALESCE((SELECT keep_days FROM settings s WHERE s.device = CASE WHEN items.device LIKE 'app:%' THEN '${ALL}' ELSE items.device END), ${DEFAULT_KEEP_DAYS})`;
  const [items] = await d.batch([
    d.prepare(`DELETE FROM items WHERE ${keep} > 0 AND created < ?1 - ${keep} * ${DAY}`).bind(now),
    d.prepare("DELETE FROM phones WHERE expires < ?").bind(now),
    d.prepare("DELETE FROM links WHERE expires < ?").bind(now - DAY), // keep a day so the page can say "already used"
    d.prepare("DELETE FROM attempts WHERE since < ?").bind(now - DAY),
    d.prepare("DELETE FROM web_signins WHERE expires < ?").bind(now - DAY),
  ]);
  return { items: items.meta.changes };
}

/** Only for tests: forget which databases have their tables. */
export function _resetSchemaCache() { schemaReady = new WeakSet(); }
