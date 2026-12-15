// Dashboard metrics.
//
//   Cloudflare: fetched from the GraphQL Analytics API (Workers, KV, D1), reshaped
//   for the page and remembered for a few minutes. Needs CF_ACCOUNT_ID and
//   CF_API_TOKEN (an API token with only "Account Analytics: Read"), read-only and
//   kept on the Worker, like an App Store Connect key with only "Sales and Reports".
//   Free plans keep 31 days, and the numbers are Cloudflare's sampled estimates.
//
//   Gemini: the Worker's own counters (see geminiEstimates below).

import type { Env } from "./env.ts";
import { getUsageHistory } from "./store.ts";

/** Free plan limits, shown next to the numbers. From Cloudflare's docs (Dec 2026). */
export const CF_FREE = {
  worker_requests_day: 100_000,
  kv_reads_day: 100_000,
  kv_writes_day: 1_000,
  kv_deletes_day: 1_000,
  kv_lists_day: 1_000,
  kv_bytes: 1_000_000_000,
  d1_rows_read_day: 5_000_000,
  d1_rows_written_day: 100_000,
  d1_bytes_per_db: 500_000_000,
  d1_bytes_total: 5_000_000_000,
};

const CACHE_MS = 5 * 60_000;

const DAY = 86_400_000;

// A per-isolate memo: free, needs no KV writes, and good enough for a page
// that one person opens now and then. (The Cache API is a no-op on workers.dev.)
const memo = new Map<string, { at: number; value: unknown }>();
async function cached<T>(key: string, fresh: boolean, load: () => Promise<T>): Promise<T & { fetched: number }> {
  const hit = memo.get(key);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.value as T & { fetched: number };
  const value = { ...(await load()), fetched: Date.now() };
  memo.set(key, { at: Date.now(), value });
  return value;
}
/** Only for tests. */
export function _resetAnalyticsCache() { memo.clear(); }

const clip = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").slice(0, 240);
const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export const cloudflareConfigured = (env: Env) => !!(env.CF_API_TOKEN && env.CF_ACCOUNT_ID);

// ---------------- Cloudflare ----------------

const CF_GRAPHQL = "https://api.cloudflare.com/client/v4/graphql";

async function gql(env: Env, query: string, variables: Record<string, unknown>): Promise<any> {
  const r = await fetch(CF_GRAPHQL, {
    method: "POST",
    headers: { authorization: `Bearer ${env.CF_API_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  let j: any = {};
  try { j = await r.json(); } catch { /* below */ }
  if (!r.ok || j.errors?.length) {
    const msg = j.errors?.[0]?.message ?? `Cloudflare answered ${r.status}.`;
    throw new Error(clip(msg));
  }
  return j.data?.viewer?.accounts?.[0] ?? {};
}

/** Runs one part; a failing part reports its error instead of failing the page. */
async function part<T>(f: () => Promise<T>): Promise<T | { error: string }> {
  try { return await f(); } catch (e) { return { error: clip((e as Error)?.message) }; }
}

export async function cloudflareMetrics(env: Env, days: number, fresh = false) {
  if (!cloudflareConfigured(env)) return { configured: false as const };
  return cached(`cf:${days}`, fresh, async () => {
    const now = Date.now();
    const v = {
      a: env.CF_ACCOUNT_ID,
      since: isoDate(now - (days - 1) * DAY), until: isoDate(now),
      sinceT: new Date(now - (days - 1) * DAY).toISOString().slice(0, 10) + "T00:00:00Z", untilT: new Date(now).toISOString(),
    };
    // Which datasets this account's plan includes. Cloudflare says to ask, not assume.
    const enabled: Record<string, boolean> = {};
    try {
      const st = (await gql(env, `query($a:String!){viewer{accounts(filter:{accountTag:$a}){settings{
        workersInvocationsAdaptive{enabled} kvOperationsAdaptiveGroups{enabled} kvStorageAdaptiveGroups{enabled}
        d1AnalyticsAdaptiveGroups{enabled} d1StorageAdaptiveGroups{enabled}}}}}`, { a: v.a })).settings ?? {};
      for (const [k, x] of Object.entries<any>(st)) enabled[k] = x?.enabled !== false;
    } catch { /* couldn't ask: try every dataset and show any error */ }
    const NOT_ON_PLAN = { error: "Not included in this Cloudflare plan's analytics." };
    const has = (k: string) => enabled[k] !== false;
    const [workers, scripts, kvOps, kvStore, d1, d1Store]: any[] = await Promise.all([
      !has("workersInvocationsAdaptive") ? NOT_ON_PLAN : part(async () => (await gql(env, `query($a:String!,$sinceT:Time!,$untilT:Time!){viewer{accounts(filter:{accountTag:$a}){
        rows:workersInvocationsAdaptive(limit:100,filter:{datetime_geq:$sinceT,datetime_leq:$untilT},orderBy:[date_ASC]){
          dimensions{date} sum{requests errors subrequests} quantiles{cpuTimeP50 cpuTimeP99}}}}}`, v)).rows ?? []),
      !has("workersInvocationsAdaptive") ? NOT_ON_PLAN : part(async () => (await gql(env, `query($a:String!,$sinceT:Time!,$untilT:Time!){viewer{accounts(filter:{accountTag:$a}){
        rows:workersInvocationsAdaptive(limit:50,filter:{datetime_geq:$sinceT,datetime_leq:$untilT},orderBy:[sum_requests_DESC]){
          dimensions{scriptName} sum{requests errors}}}}}`, v)).rows ?? []),
      !has("kvOperationsAdaptiveGroups") ? NOT_ON_PLAN : part(async () => (await gql(env, `query($a:String!,$since:Date!,$until:Date!){viewer{accounts(filter:{accountTag:$a}){
        rows:kvOperationsAdaptiveGroups(limit:1000,filter:{date_geq:$since,date_leq:$until},orderBy:[date_ASC]){
          dimensions{date actionType} sum{requests}}}}}`, v)).rows ?? []),
      !has("kvStorageAdaptiveGroups") ? NOT_ON_PLAN : part(async () => (await gql(env, `query($a:String!,$since:Date!,$until:Date!){viewer{accounts(filter:{accountTag:$a}){
        rows:kvStorageAdaptiveGroups(limit:1000,filter:{date_geq:$since,date_leq:$until},orderBy:[date_DESC]){
          dimensions{date namespaceId} max{keyCount byteCount}}}}}`, v)).rows ?? []),
      !has("d1AnalyticsAdaptiveGroups") ? NOT_ON_PLAN : part(async () => (await gql(env, `query($a:String!,$since:Date!,$until:Date!){viewer{accounts(filter:{accountTag:$a}){
        rows:d1AnalyticsAdaptiveGroups(limit:100,filter:{date_geq:$since,date_leq:$until},orderBy:[date_ASC]){
          dimensions{date} sum{readQueries writeQueries rowsRead rowsWritten}}}}}`, v)).rows ?? []),
      !has("d1StorageAdaptiveGroups") ? NOT_ON_PLAN : part(async () => (await gql(env, `query($a:String!,$since:Date!,$until:Date!){viewer{accounts(filter:{accountTag:$a}){
        rows:d1StorageAdaptiveGroups(limit:1000,filter:{date_geq:$since,date_leq:$until},orderBy:[date_DESC]){
          dimensions{date databaseId} max{databaseSizeBytes}}}}}`, v)).rows ?? []),
    ]);

    // Reshape only: Cloudflare already summed each day.
    const ok = (x: any) => !(x && typeof x === "object" && !Array.isArray(x) && "error" in x);
    const latest = (rows: any[], key: string) => {
      const seen = new Set<string>();
      return rows.filter((r) => !seen.has(r.dimensions[key]) && seen.add(r.dimensions[key]));
    };
    const kvDaily = (rows: any[]) => {
      const byDate = new Map<string, Record<string, number | string>>();
      for (const r of rows) {
        const d: Record<string, number | string> = byDate.get(r.dimensions.date) ?? { date: r.dimensions.date };
        d[r.dimensions.actionType] = r.sum.requests;
        byDate.set(r.dimensions.date, d);
      }
      return [...byDate.values()];
    };
    return {
      configured: true as const, days, since: v.since, until: v.until, limits: CF_FREE,
      workers: ok(workers) && ok(scripts) ? {
        daily: workers.map((r: any) => ({ date: r.dimensions.date, ...r.sum, cpu_p50_us: r.quantiles?.cpuTimeP50, cpu_p99_us: r.quantiles?.cpuTimeP99 })),
        scripts: scripts.map((r: any) => ({ name: r.dimensions.scriptName, ...r.sum })),
      } : { error: !ok(workers) ? workers.error : scripts.error },
      kv: ok(kvOps) && ok(kvStore) ? {
        daily: kvDaily(kvOps),
        storage: latest(kvStore, "namespaceId").map((r: any) => ({ namespace: r.dimensions.namespaceId, date: r.dimensions.date, keys: r.max.keyCount, bytes: r.max.byteCount })),
      } : { error: !ok(kvOps) ? kvOps.error : kvStore.error },
      d1: ok(d1) && ok(d1Store) ? {
        daily: d1.map((r: any) => ({ date: r.dimensions.date, ...r.sum })),
        storage: latest(d1Store, "databaseId").map((r: any) => ({ database: r.dimensions.databaseId, date: r.dimensions.date, bytes: r.max.databaseSizeBytes })),
      } : { error: !ok(d1) ? d1.error : d1Store.error },
    };
  });
}

// ---------------- Gemini (the Worker's own estimates) ----------------
//
// Google only serves Gemini usage (Cloud Monitoring) to projects with billing, and
// billing moves a key to the paid tier. So for Gemini the dashboard shows what this
// Worker counted: the same counters /v1/status has always kept, plus the last 30
// days, which ride in the same KV record (no extra writes). They're estimates:
// Google's own limits and counts can differ, for example if the key is used elsewhere.

export async function geminiEstimates(env: Env, days: number) {
  const hist = await getUsageHistory(env);
  const byDay = new Map(hist.map((h) => [h.day, h.usage]));
  const today = hist[hist.length - 1].day;
  const daily = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.parse(today + "T12:00:00Z") - i * DAY).toISOString().slice(0, 10);
    const u = byDay.get(d) ?? {};
    daily.push({ date: d, lite: u.lite ?? 0, flash: u.flash ?? 0, tts: u.tts ?? 0, backup: u.backup ?? 0 });
  }
  return {
    source: "worker" as const, days, today,
    tracked_since: hist[0].day,
    models: { lite: env.MODEL_LITE, flash: env.MODEL_FLASH, tts: env.MODEL_TTS },
    limits: { lite: Number(env.LIMIT_LITE), flash: Number(env.LIMIT_FLASH), tts: Number(env.LIMIT_TTS) },
    backup_on: env.FALLBACK !== "off" && !!env.AI,
    daily,
  };
}
