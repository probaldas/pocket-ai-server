// Dashboard metrics, fetched from the providers. The Worker never counts or
// computes these itself: it asks Cloudflare and Google, reshapes the answer for
// the page, and remembers it for a few minutes.
//
//   Cloudflare: the GraphQL Analytics API (Workers, KV, D1). Needs CF_ACCOUNT_ID
//   and CF_API_TOKEN (an API token with only "Account Analytics: Read").
//   Free plans keep 31 days.
//
//   Gemini: Google Cloud Monitoring for the Google Cloud project behind the
//   Gemini key. Needs GCP_SERVICE_ACCOUNT, the JSON key of a service account
//   with only "Monitoring Viewer". Google keeps about 6 weeks.
//
// Both credentials are read-only, live only on the Worker as secrets, and never
// reach the browser. Think of them like an App Store Connect API key with the
// "Sales and Reports" role: it can read numbers and change nothing.

import type { Env } from "./env.ts";
import { spendBudget } from "./history.ts";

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
/**
 * Fresh reads from Google per day, across all browsers. Each is about 4 API calls
 * returning ~10–30 time series; 200 a day stays far inside Google's free million a
 * month, so a reload loop can never reach a bill. Cloudflare's API is free, no cap needed.
 */
export const GOOGLE_READS_PER_DAY = 200;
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
export function _resetAnalyticsCache() { memo.clear(); googleToken = null; }

const clip = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").slice(0, 240);
const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export const cloudflareConfigured = (env: Env) => !!(env.CF_API_TOKEN && env.CF_ACCOUNT_ID);
export const geminiConfigured = (env: Env) => !!env.GCP_SERVICE_ACCOUNT;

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

// ---------------- Gemini (Google Cloud Monitoring) ----------------

interface ServiceAccount { client_email: string; private_key: string; project_id: string; token_uri?: string }

function serviceAccount(env: Env): ServiceAccount {
  let sa: any;
  try { sa = JSON.parse(env.GCP_SERVICE_ACCOUNT ?? ""); } catch { throw new Error("GCP_SERVICE_ACCOUNT isn't valid JSON. Paste the whole key file."); }
  if (!sa?.client_email || !sa?.private_key) throw new Error("GCP_SERVICE_ACCOUNT is missing client_email or private_key.");
  return { ...sa, project_id: env.GCP_PROJECT_ID || sa.project_id };
}

const b64url = (bytes: ArrayBuffer | Uint8Array) => {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const b64urlText = (t: string) => b64url(new TextEncoder().encode(t));

let googleToken: { token: string; exp: number; email: string } | null = null;

/** A one-hour OAuth token for the service account (a signed JWT swapped at Google), kept in memory. */
async function accessToken(sa: ServiceAccount): Promise<string> {
  if (googleToken && googleToken.email === sa.client_email && Date.now() < googleToken.exp - 60_000) return googleToken.token;
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const now = Math.floor(Date.now() / 1000);
  const tokenUri = sa.token_uri || "https://oauth2.googleapis.com/token";
  const unsigned = b64urlText(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." + b64urlText(JSON.stringify({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/monitoring.read", aud: tokenUri, iat: now, exp: now + 3600,
  }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const r = await fetch(tokenUri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: unsigned + "." + b64url(sig) }),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(clip(j.error_description || j.error || `Google sign-in answered ${r.status}.`));
  googleToken = { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000, email: sa.client_email };
  return googleToken.token;
}

const SERVICE = "generativelanguage.googleapis.com";

async function timeSeries(token: string, project: string, params: Record<string, string | string[]>): Promise<any[]> {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) for (const x of Array.isArray(v) ? v : [v]) q.append(k, x);
  const r = await fetch(`https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(project)}/timeSeries?${q}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(clip(j.error?.message ?? `Google Cloud Monitoring answered ${r.status}.`));
  return j.timeSeries ?? [];
}

const pointValue = (p: any) => Number(p?.value?.int64Value ?? p?.value?.doubleValue ?? 0);

/** Midnight Pacific, when Gemini's daily free quota resets. */
export function pacificMidnight(now = new Date()): Date {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hourCycle: "h23", hour: "numeric", minute: "numeric", second: "numeric" })
    .formatToParts(now).reduce<Record<string, number>>((a, p) => (p.type !== "literal" && (a[p.type] = Number(p.value)), a), {});
  return new Date(now.getTime() - ((parts.hour * 60 + parts.minute) * 60 + parts.second) * 1000 - now.getMilliseconds());
}

export async function geminiMetrics(env: Env, days: number, fresh = false) {
  if (!geminiConfigured(env)) return { configured: false as const };
  return cached(`gm:${days}`, fresh, async () => {
    if (!(await spendBudget(env, "google-metrics", GOOGLE_READS_PER_DAY))) {
      return { configured: true as const, error: `Gemini numbers were refreshed ${GOOGLE_READS_PER_DAY} times today, the daily cap that keeps Google's metrics API free. They come back tomorrow (UTC).` };
    }
    let sa: ServiceAccount, token: string;
    try {
      sa = serviceAccount(env);
      token = await accessToken(sa);
    } catch (e) {
      return { configured: true as const, error: clip((e as Error).message) };
    }
    const now = new Date();
    const end = now.toISOString();
    const midnight = pacificMidnight(now);
    const sinceToday = Math.max(60, Math.floor((now.getTime() - midnight.getTime()) / 1000));

    const [requests, limits, usage] = await Promise.all([
      // Requests per day, by result (2xx, 4xx, 5xx), summed by Google.
      part(async () => (await timeSeries(token, sa.project_id, {
        filter: `metric.type="serviceruntime.googleapis.com/api/request_count" AND resource.type="consumed_api" AND resource.label.service="${SERVICE}"`,
        "interval.startTime": new Date(now.getTime() - days * DAY).toISOString(), "interval.endTime": end,
        "aggregation.alignmentPeriod": "86400s", "aggregation.perSeriesAligner": "ALIGN_SUM",
        "aggregation.crossSeriesReducer": "REDUCE_SUM",
        "aggregation.groupByFields": "metric.label.response_code_class",
      })).map((s) => ({
        result: s.metric?.labels?.response_code_class ?? "",
        points: (s.points ?? []).map((p: any) => ({ end: p.interval?.endTime, value: pointValue(p) })).reverse(),
      }))),
      // The project's quota limits, as Google sets them (free tier included).
      part(async () => (await timeSeries(token, sa.project_id, {
        filter: `metric.type="serviceruntime.googleapis.com/quota/limit" AND resource.type="consumer_quota" AND resource.label.service="${SERVICE}"`,
        "interval.startTime": new Date(now.getTime() - DAY).toISOString(), "interval.endTime": end,
        "aggregation.alignmentPeriod": "86400s", "aggregation.perSeriesAligner": "ALIGN_MAX",
      })).map((s) => ({ ...labelsOf(s), value: pointValue(s.points?.[0]) }))),
      // Quota used since midnight Pacific.
      part(async () => (await timeSeries(token, sa.project_id, {
        filter: `metric.type="serviceruntime.googleapis.com/quota/rate/net_usage" AND resource.type="consumer_quota" AND resource.label.service="${SERVICE}"`,
        "interval.startTime": midnight.toISOString(), "interval.endTime": end,
        "aggregation.alignmentPeriod": `${sinceToday}s`, "aggregation.perSeriesAligner": "ALIGN_SUM",
      })).map((s) => ({ ...labelsOf(s), value: pointValue(s.points?.[0]) }))),
    ]);
    return { configured: true as const, project: sa.project_id, days, quota_day_start: midnight.toISOString(), requests, limits, usage };
  });
}

/** quota_metric, limit_name and any other labels (Google adds e.g. `model` for per-model limits). */
function labelsOf(s: any): { quota_metric: string; limit_name: string; labels: Record<string, string> } {
  const { quota_metric = "", ...rest } = { ...(s.resource?.labels ?? {}), ...(s.metric?.labels ?? {}) } as Record<string, string>;
  delete rest.service; delete rest.project_id; delete rest.location;
  const { limit_name = "", ...labels } = rest;
  return { quota_metric, limit_name, labels };
}
