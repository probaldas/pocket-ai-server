// Device tokens and pairing codes.
//
// A device token is like an OAuth refresh token the watch keeps in flash.
// The Worker stores only its SHA-256 hash, so even someone reading KV can't
// use it. Deleting the hash revokes the watch instantly.

import { HttpError, type Env } from "./env.ts";

export interface Device {
  id: string;
  label: string;
  created: string; // ISO date
}

export interface Pairing {
  code: string;
  secretHash: string;
  created: number;
  /** Set when an already-paired watch opened setup from Configure. Allows changing the key and unpairing. */
  trustedDevice?: string;
  status: "waiting" | "done";
  /** The new token, held only until the watch collects it. */
  token?: string;
  attempts: number;
}

export const PAIR_TTL_SECONDS = 600; // a setup code lasts 10 minutes
export const MAX_ATTEMPTS = 5;

const enc = new TextEncoder();

export function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

export function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time compare, so response timing doesn't leak how much matched. */
export function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** A 6-digit code that isn't in use right now. */
export async function newPairCode(env: Env): Promise<string> {
  for (let i = 0; i < 10; i++) {
    const n = new Uint32Array(1);
    crypto.getRandomValues(n);
    const code = String(n[0] % 1_000_000).padStart(6, "0");
    if (!(await env.KV.get(`pair:${code}`))) return code;
  }
  throw new HttpError(503, "busy", "Try again in a moment.");
}

export async function getPairing(env: Env, code: string): Promise<Pairing | null> {
  if (!/^\d{6}$/.test(code)) return null;
  return env.KV.get<Pairing>(`pair:${code}`, "json");
}

export async function savePairing(env: Env, p: Pairing): Promise<void> {
  // Keep the original 10-minute window: never extend it on updates.
  const left = Math.ceil(PAIR_TTL_SECONDS - (Date.now() - p.created) / 1000);
  await env.KV.put(`pair:${p.code}`, JSON.stringify(p), { expirationTtl: Math.max(60, left) });
}

/** Creates a token for a new watch and returns it. Only the hash is stored. */
export async function mintToken(env: Env, label = "Watch"): Promise<string> {
  return (await mintDevice(env, label)).token;
}

/** Like mintToken, but also returns the new watch's id and name (for the Memo app). */
export async function mintDevice(env: Env, label = "Watch"): Promise<{ token: string; device: Device }> {
  const token = "pai_dev_" + base64url(randomBytes(32));
  const device: Device = { id: base64url(randomBytes(6)), label, created: new Date().toISOString() };
  await env.KV.put(`tok:${await sha256hex(token)}`, "1", { metadata: device });
  return { token, device };
}

/** Renames a watch: its name lives in the token's KV metadata. */
export async function renameDevice(env: Env, id: string, label: string): Promise<Device | null> {
  const hit = (await listDevices(env)).find((d) => d.device.id === id);
  if (!hit) return null;
  const device = { ...hit.device, label };
  await env.KV.put(hit.key, "1", { metadata: device });
  return device;
}

/** A watch's name from the Memo app: one line, at most 40 characters. */
export function watchLabel(raw: unknown): string {
  const s = String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
  return [...s].slice(0, 40).join("") || "Watch";
}

/** Looks up the watch behind an `Authorization: Bearer pai_dev_...` header. */
export async function authDevice(env: Env, req: Request): Promise<Device> {
  const m = /^Bearer\s+(pai_dev_[A-Za-z0-9_-]{20,})$/.exec(req.headers.get("authorization") ?? "");
  if (!m) throw new HttpError(401, "unpaired", "This watch isn't paired. Open AI › Set up.");
  const hash = await sha256hex(m[1]);
  const { value, metadata } = await env.KV.getWithMetadata<Device>(`tok:${hash}`);
  if (value === null || !metadata) throw new HttpError(401, "unpaired", "This watch was unpaired. Open AI › Set up.");
  return metadata;
}

export async function revokeToken(env: Env, req: Request): Promise<void> {
  const m = /^Bearer\s+(pai_dev_[A-Za-z0-9_-]{20,})$/.exec(req.headers.get("authorization") ?? "");
  if (m) await env.KV.delete(`tok:${await sha256hex(m[1])}`);
}

export async function listDevices(env: Env): Promise<{ key: string; device: Device }[]> {
  const out: { key: string; device: Device }[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.KV.list<Device>({ prefix: "tok:", cursor });
    for (const k of page.keys) if (k.metadata) out.push({ key: k.name, device: k.metadata });
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

export async function revokeDeviceById(env: Env, id: string): Promise<boolean> {
  const hit = (await listDevices(env)).find((d) => d.device.id === id);
  if (!hit) return false;
  await env.KV.delete(hit.key);
  return true;
}
