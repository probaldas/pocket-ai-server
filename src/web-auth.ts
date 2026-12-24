// Dashboard sign-in. The dashboard at `/` is for the Worker's owner, so a browser
// gets in only with something the owner already has:
//
//   1. The watch: AI › Configure › Web sign-in shows a QR and a code like "K7QM-4TZP".
//      A phone scans the QR (opens /?c=…); on a computer you type the code.
//   2. Memo: the browser shows a QR; Memo scans it, the person picks the number
//      the browser shows (so a QR someone else made can't be approved by mistake),
//      and the browser is signed in. Like approving a new Mac from your iPhone.
//   3. The Gemini key, as the way back in when no device is left.
//
// Each one ends in a normal 30-day browser session with the owner scope ("*"):
// a row in the `phones` table, the same as every other session.
// Requests live in D1 (`web_signins`), never KV, so polling costs no KV writes.

import type { Env } from "./env.ts";
import * as h from "./history.ts";
import { randomBytes, sameString, sha256hex } from "./tokens.ts";

export const WEB_TTL_SECONDS = 300; // a code or QR works for 5 minutes, once
export const OWNER_LABEL = "All devices";

// No 0/O, 1/I/L or U, so a code read off a small screen is typed right.
const ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789"; // 30 symbols, 8 of them ≈ 39 bits

function randomCode(n: number): string {
  let s = "";
  while (s.length < n) {
    for (const v of randomBytes(n * 2)) if (v < 240 && s.length < n) s += ALPHABET[v % 30]; // 240 = 8 × 30: no modulo bias
  }
  return s;
}

/** A random whole number in [lo, hi]. */
function randomInt(lo: number, hi: number): number {
  const n = new Uint32Array(1);
  crypto.getRandomValues(n);
  return lo + (n[0] % (hi - lo + 1));
}

/** "k7qm 4tzp", "K7QM-4TZP" -> "K7QM4TZP", or null if it can't be a code. */
export function normalizeCode(raw: unknown): string | null {
  const s = String(raw ?? "").toUpperCase().replace(/[\s-]/g, "");
  return new RegExp(`^[${ALPHABET}]{8}$`).test(s) ? s : null;
}
export const showCode = (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`;

// ---------------- the watch's code ----------------

/** A new code for the watch to show. Only its hash is stored. */
export async function newWatchCode(env: Env, device: string): Promise<{ code: string; expires_in: number }> {
  const d = await h.historyDb(env);
  const code = randomCode(8);
  const now = Date.now();
  await d.prepare("INSERT INTO web_signins (hash, kind, device, created, expires) VALUES (?1, 'watch', ?2, ?3, ?4)")
    .bind(await sha256hex("web:" + code), device, now, now + WEB_TTL_SECONDS * 1000).run();
  return { code, expires_in: WEB_TTL_SECONDS };
}

/** What the watch shows while its code is up: waiting, done (with the browser's name) or expired. */
export async function watchCodeStatus(env: Env, device: string, raw: string): Promise<{ status: "waiting" | "done" | "expired"; browser?: string }> {
  const code = normalizeCode(raw);
  if (!code) return { status: "expired" };
  const d = await h.historyDb(env);
  const r = await d.prepare("SELECT status, label, expires FROM web_signins WHERE hash = ? AND kind = 'watch' AND device = ?")
    .bind(await sha256hex("web:" + code), device).first<any>();
  if (!r) return { status: "expired" };
  if (r.status === "done") return { status: "done", browser: r.label };
  return Date.now() > r.expires ? { status: "expired" } : { status: "waiting" };
}

/** Uses up a watch code. Atomic: if two browsers race, one wins. Returns the watch id. */
export async function takeWatchCode(env: Env, raw: unknown, browser: string): Promise<string | null> {
  const code = normalizeCode(raw);
  if (!code) return null;
  const d = await h.historyDb(env);
  const r = await d.prepare("UPDATE web_signins SET status = 'done', label = ?1 WHERE hash = ?2 AND kind = 'watch' AND status = 'waiting' AND expires > ?3 RETURNING device")
    .bind(browser, await sha256hex("web:" + code), Date.now()).first<any>();
  return r ? r.device : null;
}

// ---------------- the Memo QR ----------------

export interface MemoRequest { id: string; secret: string; match: number; expires_in: number }

/**
 * The browser asks to be approved by Memo. `id` goes in the QR (Memo reads it);
 * `secret` stays in the browser, which polls with it, so whoever scans the QR
 * can't collect the session. `match` is the number the browser shows.
 */
export async function newMemoRequest(env: Env, browser: string): Promise<MemoRequest> {
  const d = await h.historyDb(env);
  const id = randomCode(16);
  const secret = randomCode(24);
  const match = randomInt(10, 99);
  const now = Date.now();
  await d.prepare("INSERT INTO web_signins (hash, kind, poll, match, label, created, expires) VALUES (?1, 'memo', ?2, ?3, ?4, ?5, ?6)")
    .bind(await sha256hex("memo:" + id), await sha256hex(secret), match, browser, now, now + WEB_TTL_SECONDS * 1000).run();
  return { id, secret, match, expires_in: WEB_TTL_SECONDS };
}

const memoIdOk = (id: string) => new RegExp(`^[${ALPHABET}]{16}$`).test(id);

async function memoRow(env: Env, id: string): Promise<any | null> {
  if (!memoIdOk(id)) return null;
  const d = await h.historyDb(env);
  const r = await d.prepare("SELECT hash, poll, match, label, status, created, expires FROM web_signins WHERE hash = ? AND kind = 'memo'")
    .bind(await sha256hex("memo:" + id)).first<any>();
  if (!r || Date.now() > r.expires) return null;
  return r;
}

/** For Memo's approve screen: which browser, and three numbers to pick from (one is right). */
export async function describeMemoRequest(env: Env, id: string): Promise<{ browser: string; created: number; choices: number[] } | null> {
  const r = await memoRow(env, id);
  if (!r || r.status !== "waiting") return null;
  const set = new Set<number>([r.match]);
  while (set.size < 3) set.add(randomInt(10, 99));
  const choices = [...set];
  for (let i = choices.length - 1; i > 0; i--) { const j = randomInt(0, i); [choices[i], choices[j]] = [choices[j], choices[i]]; }
  return { browser: r.label, created: r.created, choices };
}

/** Memo approves (with the right number) or declines. A wrong number declines it for good. */
export async function answerMemoRequest(env: Env, id: string, approve: boolean, match?: number): Promise<"approved" | "declined" | "wrong_number" | null> {
  const r = await memoRow(env, id);
  if (!r || r.status !== "waiting") return null;
  const ok = approve && Number(match) === r.match;
  const d = await h.historyDb(env);
  await d.prepare("UPDATE web_signins SET status = ? WHERE hash = ? AND status = 'waiting'").bind(ok ? "approved" : "declined", r.hash).run();
  if (ok) return "approved";
  return approve ? "wrong_number" : "declined";
}

/** The browser polls. An approved request is collected once, then marked done. */
export async function pollMemoRequest(env: Env, id: string, secret: string): Promise<"waiting" | "approved" | "declined" | "expired"> {
  const r = await memoRow(env, id);
  if (!r || !sameString(await sha256hex(String(secret ?? "")), r.poll)) return "expired";
  if (r.status === "waiting") return "waiting";
  if (r.status === "declined") return "declined";
  if (r.status !== "approved") return "expired";
  const d = await h.historyDb(env);
  const u = await d.prepare("UPDATE web_signins SET status = 'done' WHERE hash = ? AND status = 'approved' RETURNING hash").bind(r.hash).first<any>();
  return u ? "approved" : "expired";
}

/** The owner session every dashboard sign-in ends in. Returns the cookie value. */
export function ownerCookie(env: Env, browser: string): Promise<string> {
  return h.newCookieSession(env, h.ALL, browser, OWNER_LABEL);
}
