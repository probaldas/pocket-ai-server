// Small pieces of state kept in KV.
//
// The free KV plan allows 1,000 writes a day, so each AI request does at most
// ONE write: usage counters and Live chat history share a single record.

import type { Env } from "./env.ts";

export interface Turn {
  role: "user" | "model";
  text: string;
}

interface State {
  day: string; // Pacific date, because Gemini's free limits reset at midnight Pacific
  usage: Record<string, number>;
  /** Recent Live turns per device, so follow-up questions have context. */
  history: Record<string, { at: number; turns: Turn[]; item?: string }>;
  /** Earlier days' counters, newest last, for the dashboard's estimates. Rides in the same record: no extra writes. */
  past?: { day: string; usage: Record<string, number> }[];
}

export const KEEP_PAST_DAYS = 30;

const HISTORY_MINUTES = 10; // a Live conversation forgets after 10 quiet minutes
const HISTORY_TURNS = 8;

export function pacificDay(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(now);
}

export async function getGeminiKey(env: Env): Promise<string | null> {
  return env.GEMINI_API_KEY || (await env.KV.get("cfg:gemini_key"));
}

export async function setGeminiKey(env: Env, key: string): Promise<void> {
  await env.KV.put("cfg:gemini_key", key);
}

async function load(env: Env): Promise<State> {
  const s = await env.KV.get<State>("state", "json");
  const day = pacificDay();
  if (!s) return { day, usage: {}, history: {} };
  if (s.day !== day) {
    if (Object.keys(s.usage).length) s.past = [...(s.past ?? []), { day: s.day, usage: s.usage }].slice(-KEEP_PAST_DAYS);
    s.day = day;
    s.usage = {};
  }
  return s;
}

export async function getUsage(env: Env): Promise<{ day: string; usage: Record<string, number> }> {
  const s = await load(env);
  return { day: s.day, usage: s.usage };
}

/** Today's counters and up to 30 earlier days (only days with use), oldest first. */
export async function getUsageHistory(env: Env): Promise<{ day: string; usage: Record<string, number> }[]> {
  const s = await load(env);
  return [...(s.past ?? []), { day: s.day, usage: s.usage }];
}

export async function getHistory(env: Env, deviceId: string): Promise<Turn[]> {
  return (await getConversation(env, deviceId)).turns;
}

/** The current Live conversation: recent turns plus the AI history item it is saved in. */
export async function getConversation(env: Env, deviceId: string): Promise<{ turns: Turn[]; item?: string }> {
  const s = await load(env);
  const h = s.history[deviceId];
  if (!h || Date.now() - h.at > HISTORY_MINUTES * 60_000) return { turns: [] };
  return { turns: h.turns, item: h.item };
}

/** Records what was used (e.g. {lite: 1, tts: 1}) and, for Live, the new turns. One KV write. */
export async function record(
  env: Env,
  used: Record<string, number>,
  live?: { deviceId: string; turns: Turn[]; item?: string },
): Promise<void> {
  const s = await load(env);
  for (const [k, v] of Object.entries(used)) s.usage[k] = (s.usage[k] ?? 0) + v;
  if (live) {
    s.history[live.deviceId] = { at: Date.now(), turns: live.turns.slice(-HISTORY_TURNS), item: live.item };
  }
  // Drop stale conversations so the record stays small.
  for (const [id, h] of Object.entries(s.history)) {
    if (Date.now() - h.at > HISTORY_MINUTES * 60_000) delete s.history[id];
  }
  await env.KV.put("state", JSON.stringify(s));
}

export async function clearHistory(env: Env, deviceId: string): Promise<void> {
  const s = await load(env);
  if (s.history[deviceId]) {
    delete s.history[deviceId];
    await env.KV.put("state", JSON.stringify(s));
  }
}
