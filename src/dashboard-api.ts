// The dashboard at `/`, for the Worker's owner only.
//
// Page:   GET /             the dashboard, or the sign-in page (Memo QR, watch code, Gemini key)
// Sign-in (no session needed; changing requests are same-origin JSON):
//   POST /dashboard/api/signin { code } | { key }     -> { ok } + Set-Cookie (owner session)
//   POST /dashboard/api/memo/start                    -> { id, secret, match, qr, expires_in }
//   POST /dashboard/api/memo/poll { id, secret }      -> { status: waiting|approved|declined|expired } (+ Set-Cookie)
// Signed in (cookie with the owner scope):
//   GET  /dashboard/api/overview                      -> worker health, which analytics are connected
//   GET  /dashboard/api/metrics/cloudflare?days=7|30  -> fetched from Cloudflare's GraphQL Analytics API
//   GET  /dashboard/api/metrics/gemini?days=7|30      -> the Worker's own Gemini counters (estimates)
//   GET  /dashboard/api/location, POST /dashboard/api/location[/search|/remove]   the saved location (location.ts)
//   GET  /dashboard/api/devices                       -> { watches, sessions }
//   POST /dashboard/api/watches/<id>/rename { label }  POST /dashboard/api/watches/<id>/unpair
//   POST /dashboard/api/sessions/<id>/signout         POST /dashboard/api/signout
//
// Watch side (index.ts, device token): POST /v1/web/link, GET /v1/web/link/<code>.
// Memo side (history-api.ts, owner app token): /history/api/web/<id>[/approve|/decline].

import { HttpError, json, type Env } from "./env.ts";
import * as h from "./history.ts";
import * as web from "./web-auth.ts";
import { checkOrigin, keyMatches, page } from "./history-api.ts";
import { cloudflareConfigured, cloudflareMetrics, geminiEstimates } from "./analytics.ts";
import { dashboardShell, noDatabasePage, signInShell } from "./dashboard-page.ts";
import { getGeminiKey } from "./store.ts";
import { listDevices, renameDevice, revokeDeviceById, sha256hex, watchLabel } from "./tokens.ts";
import { qrSvg } from "./qr.ts";
import { locationApi } from "./location.ts";

/** Memo QRs one network address may start a day, and all addresses together: keeps D1 writes bounded. */
export const MEMO_STARTS_PER_IP = 60;
export const MEMO_STARTS_TOTAL = 1000;

async function body<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new HttpError(400, "bad_request", "Expected JSON.");
  }
}

const browserName = (req: Request) => h.phoneLabel(req.headers.get("user-agent") ?? "");
const signedIn = (cookie: string) => ({ "set-cookie": h.sessionCookie(cookie) });
/**
 * Cloudflare doesn't tell a Worker its own name, so it comes from the address:
 * "dasorb.someone.workers.dev" -> "dasorb"; a custom domain shows whole. The optional WORKER_NAME var
 * overrides it (handy in `wrangler dev`, where the address is just localhost).
 */
export const workerName = (url: URL, env: Env) => {
  if (env.WORKER_NAME) return env.WORKER_NAME;
  const host = url.hostname;
  if (host.endsWith(".workers.dev")) return host.split(".")[0];
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") return `${env.ASSISTANT_NAME || "Pocket AI"} (local)`;
  return host;
};

/** A session made by the browser sign-in has a label like "Mac · Chrome"; the app names its own ("iPhone · Memo"). */
const BROWSER_LABEL = /^(iPhone|iPad|Android|Mac|Windows|Linux|Browser)( · (Edge|Firefox|Chrome|Safari))?$/;

export async function dashboard(req: Request, env: Env, url: URL): Promise<Response> {
  const p = url.pathname;
  const m = req.method;

  if (p === "/" && m === "GET") {
    const name = workerName(url, env);
    if (!h.historyEnabled(env)) return page(noDatabasePage(name));
    const phone = await h.phoneFor(env, req);
    return page(phone && !phone.app && phone.device === h.ALL ? dashboardShell(name) : signInShell(name));
  }
  if (!h.historyEnabled(env)) throw new HttpError(503, "no_history", "The dashboard needs the history database. See the README.");
  if (m !== "GET") checkOrigin(req, url);
  const api = p.slice("/dashboard/api".length);
  const ip = req.headers.get("cf-connecting-ip") ?? "unknown";

  // ---- sign-in ----
  if (api === "/signin" && m === "POST") {
    const wait = await h.ownerBlocked(env, ip);
    if (wait) return json({ error: "too_many", message: `Too many wrong tries. Try again in ${wait} minute${wait === 1 ? "" : "s"}.` }, 429);
    const { code, key } = await body<{ code?: string; key?: string }>(req);
    if (key !== undefined) {
      if (!(await getGeminiKey(env))) return json({ error: "not_set_up", message: "This Worker has no Gemini key yet. Set it up from a watch first." }, 409);
      if (!(await keyMatches(env, String(key).trim()))) {
        await h.ownerFailed(env, ip);
        return json({ error: "bad_key", message: "That key doesn't match this Worker." }, 401);
      }
    } else {
      if (!web.normalizeCode(code)) return json({ error: "bad_code", message: "Type the 8-character code from the watch, like K7QM-4TZP." }, 400);
      if (!(await web.takeWatchCode(env, code, browserName(req)))) {
        await h.ownerFailed(env, ip);
        return json({ error: "expired", message: "That code is wrong, used or expired. Show a new one on the watch." }, 410);
      }
    }
    await h.ownerSucceeded(env, ip);
    return json({ ok: true }, 200, signedIn(await web.ownerCookie(env, browserName(req))));
  }

  if (api === "/memo/start" && m === "POST") {
    const ipKey = "memo:" + (await sha256hex("pocket-ai-ip:" + ip)).slice(0, 32);
    if (!(await h.spendBudget(env, ipKey, MEMO_STARTS_PER_IP)) || !(await h.spendBudget(env, "memo:all", MEMO_STARTS_TOTAL))) {
      return json({ error: "too_many", message: "Too many sign-in codes today. Use the watch or try again tomorrow." }, 429);
    }
    const r = await web.newMemoRequest(env, browserName(req));
    return json({ ...r, qr: qrSvg(`${url.origin}/?m=${r.id}`) });
  }

  if (api === "/memo/poll" && m === "POST") {
    const { id, secret } = await body<{ id?: string; secret?: string }>(req);
    const status = await web.pollMemoRequest(env, String(id ?? ""), String(secret ?? ""));
    if (status !== "approved") return json({ status });
    return json({ status }, 200, signedIn(await web.ownerCookie(env, browserName(req))));
  }

  // ---- everything below needs the owner's browser session ----
  const phone = await h.phoneFor(env, req);
  if (!phone || phone.app) return json({ error: "signed_out", message: "Signed out. Sign in again." }, 401);
  if (phone.device !== h.ALL) return json({ error: "forbidden", message: "Sign in to the dashboard with Memo, a watch or your Gemini key." }, 403);
  let r: RegExpExecArray | null;
  const days = url.searchParams.get("days") === "30" ? 30 : 7;
  const fresh = url.searchParams.get("fresh") === "1";

  if (api === "/overview" && m === "GET") {
    return json({
      worker: workerName(url, env),
      me: { id: phone.id, label: phone.label },
      key: { saved: !!(await getGeminiKey(env)), source: env.GEMINI_API_KEY ? "secret" : "setup" },
      backup: { on: env.FALLBACK !== "off" && !!env.AI },
      history: { on: true },
      models: { lite: env.MODEL_LITE, flash: env.MODEL_FLASH, tts: env.MODEL_TTS },
      analytics: { cloudflare: cloudflareConfigured(env) },
    });
  }
  if (api === "/metrics/cloudflare" && m === "GET") return json(await cloudflareMetrics(env, days, fresh));
  if (api === "/metrics/gemini" && m === "GET") return json(await geminiEstimates(env, days));

  if (api === "/location" || api.startsWith("/location/")) return locationApi(req, env, api.slice("/location".length));

  if (api === "/devices" && m === "GET") {
    const [devices, sessions] = await Promise.all([listDevices(env), h.listSessions(env)]);
    return json({
      watches: devices.map(({ device: d }) => ({ id: d.id, label: d.label, created: d.created })).sort((a, b) => a.created.localeCompare(b.created)),
      sessions: sessions.map((s) => ({
        id: s.id, label: s.label, scope_label: s.device_label, owner: s.device === h.ALL, app: !BROWSER_LABEL.test(s.label),
        created: s.created, seen: s.seen, expires: s.expires, self: s.id === phone.id,
      })),
    });
  }
  if ((r = /^\/watches\/([A-Za-z0-9_-]{4,20})\/rename$/.exec(api)) && m === "POST") {
    const { label } = await body<{ label?: string }>(req);
    const d = await renameDevice(env, r[1], watchLabel(label));
    return d ? json({ ok: true, device: d }) : json({ error: "not_found", message: "That watch isn't paired anymore." }, 404);
  }
  if ((r = /^\/watches\/([A-Za-z0-9_-]{4,20})\/unpair$/.exec(api)) && m === "POST") {
    if (!(await revokeDeviceById(env, r[1]))) return json({ error: "not_found", message: "That watch is already unpaired." }, 404);
    await h.forgetWatchSessions(env, r[1]); // like Memo: its phones are signed out, its notes stay
    return json({ ok: true });
  }
  if ((r = /^\/sessions\/([A-Za-z0-9_-]{6,20})\/signout$/.exec(api)) && m === "POST") {
    await h.signOutPhone(env, h.ALL, r[1]);
    return json({ ok: true }, 200, r[1] === phone.id ? { "set-cookie": h.clearCookie() } : {});
  }
  if (api === "/signout" && m === "POST") {
    await h.signOutPhone(env, h.ALL, phone.id);
    return json({ ok: true }, 200, { "set-cookie": h.clearCookie() });
  }
  return json({ error: "not_found", message: "Not found." }, 404);
}
