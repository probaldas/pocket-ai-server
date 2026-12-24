// Pocket AI Server. The watch talks only to this Worker; the Worker holds the
// Gemini key. Like a tiny server-side app with one `fetch` entry point.
//
// Watch API (all JSON unless noted; auth = `Authorization: Bearer <device token>`):
//   POST   /v1/pair/start  {hw?}          -> { code, secret, url, expires_in }  (auth optional: paired watch = settings mode)
//          hw = the watch's hardware id (32 lowercase hex); when the same watch pairs again it keeps its id.
//   POST   /v1/pair/claim  {code,secret}  -> 202 { status:"waiting" } | 200 { status:"done", token? }
//   GET    /v1/status                     -> usage today, limits, models               (auth)  X-Watch-HW: <hw> saves hw once
//   POST   /v1/transcribe  body: audio/wav -> { title, original, clean, provider }       (auth)  ?model=lite|flash&lang=en
//                          no speech -> same fields empty + { empty: true, reason: "no_speech" }, nothing saved
//   POST   /v1/live        body: audio/wav -> { heard, reply, provider }                (auth)  ?model=…&lang=…&new=1
//   POST   /v1/speak       { text, voice? } -> audio/wav (or audio/mpeg from the backup) (auth)
//   DELETE /v1/live                       -> forget the conversation                   (auth)
//   DELETE /v1/device                     -> unpair this watch (and delete its history) (auth)  ?keep=1 keeps its history
// The Memo app sends its owner session (`Bearer pai_app_…`, from POST /history/api/owner)
// instead of a device token, for /v1/status, /v1/transcribe, /v1/live and /v1/speak only.
// AI history (needs the DB binding; see history-api.ts for the full list):
//   GET /v1/history, GET|DELETE /v1/history/<id>, POST /v1/history/link, GET /v1/history/link/<code>,
//   GET|POST /v1/history/settings, DELETE /v1/history/phones/<id>, DELETE /v1/history   (auth)
// Dashboard sign-in from the watch: POST /v1/web/link -> { code, url, expires_in }, GET /v1/web/link/<code> -> { status }
// Dashboard: GET / (owner only) + /dashboard/api/* (see dashboard-api.ts)
// Phone pages: GET /s/<code>, POST /s/<code> {key}, GET /s/<code>/devices, POST /s/<code>/unpair {id}
//              POST /s/<code>/location/search, POST /s/<code>/location (only with the grant a good key just returned)
//              GET /history (sign in with ?c=<code> from the watch QR) + /history/api/*

import { HttpError, json, type Env } from "./env.ts";
import * as gemini from "./gemini.ts";
import * as backup from "./workersai.ts";
import { clearHistory, getConversation, getGeminiKey, getUsage, record, setGeminiKey } from "./store.ts";
import * as history from "./history.ts";
import { historyPhone, historyWatch } from "./history-api.ts";
import {
  MAX_ATTEMPTS, PAIR_TTL_SECONDS, authDeviceEntry, base64url, getPairing, listDevices, newPairCode, pairDevice,
  randomBytes, rememberHw, revokeDeviceById, revokeToken, sameString, savePairing, sha256hex, watchHw, type Pairing,
} from "./tokens.ts";
import { expiredPage, setupPage } from "./setup-page.ts";
import { dashboard } from "./dashboard-api.ts";
import { getLocation, locationApi } from "./location.ts";
import { liveContext } from "./weather.ts";
import * as web from "./web-auth.ts";
import { MIN_SPEECH_SECONDS, isNoSpeech, wavDuration } from "./speech.ts";

const MAX_AUDIO_BYTES = 8 * 1024 * 1024; // ~4 minutes of 16 kHz 16-bit mono
const MAX_SPEAK_CHARS = 1500;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await route(req, env);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.code, message: e.message }, e.status);
      console.log("unhandled", (e as Error)?.stack ?? e);
      return json({ error: "server_error", message: "Something went wrong on the Worker." }, 500);
    }
  },

  // Nightly cron (wrangler.toml [triggers]): AI history auto-delete.
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    const r = await history.cleanUp(env);
    console.log(`history clean-up: ${r.items} old items deleted`);
  },
} satisfies ExportedHandler<Env>;

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const p = url.pathname;
  const m = req.method;

  // ---- the dashboard (owner only; sign in with Memo, a watch or the Gemini key) ----
  if ((p === "/" && m === "GET") || p.startsWith("/dashboard/api/")) return dashboard(req, env, url);

  // ---- pairing (watch side) ----
  if (p === "/v1/pair/start" && m === "POST") return pairStart(req, env, url);
  if (p === "/v1/pair/claim" && m === "POST") return pairClaim(req, env);

  // ---- phone pages ----
  const s = /^\/s\/(\d{6})(\/devices|\/unpair)?$/.exec(p);
  if (s) return phone(req, env, s[1], s[2] ?? "");
  const sl = /^\/s\/(\d{6})\/location(\/search)?$/.exec(p);
  if (sl && m === "POST") return setupLocation(req, env, sl[1], sl[2] ?? "");
  if (p === "/history" || p.startsWith("/history/")) return historyPhone(req, env, url);

  // ---- AI (watch side, needs a device token) ----
  if (p.startsWith("/v1/")) {
    // The Memo app (owner session) may use the AI, but not the watch-only endpoints.
    if (history.readAppToken(req)) return appAi(req, env, url);
    const entry = await authDeviceEntry(env, req);
    const device = entry.device;
    if (p === "/v1/history" || p.startsWith("/v1/history/")) return historyWatch(req, env, url, device.id);
    if (p === "/v1/web/link" && m === "POST") {
      if (!history.historyEnabled(env)) throw new HttpError(503, "no_history", "The dashboard needs the history database. See the README.");
      const { code, expires_in } = await web.newWatchCode(env, device.id);
      return json({ code: web.showCode(code), url: `${url.origin}/?c=${code}`, expires_in });
    }
    const wl = /^\/v1\/web\/link\/([A-Za-z0-9-]{1,12})$/.exec(p);
    if (wl && m === "GET") {
      if (!history.historyEnabled(env)) throw new HttpError(503, "no_history", "The dashboard needs the history database. See the README.");
      return json(await web.watchCodeStatus(env, device.id, wl[1]));
    }
    if (p === "/v1/status" && m === "GET") {
      await rememberHw(env, entry, req.headers.get("x-watch-hw")); // older pairings learn their hw here
      return status(env);
    }
    if (p === "/v1/transcribe" && m === "POST") return transcribe(req, env, url, device.id);
    if (p === "/v1/live" && m === "POST") return live(req, env, url, device.id);
    if (p === "/v1/live" && m === "DELETE") { await clearHistory(env, device.id); return json({ ok: true }); }
    if (p === "/v1/speak" && m === "POST") return speak(req, env);
    if (p === "/v1/device" && m === "DELETE") {
      await revokeToken(env, req);
      // keep=1: the watch is tidying up before it forgets its address; its history stays for a re-pair.
      if (url.searchParams.get("keep") === "1") await history.forgetWatchSessions(env, device.id);
      else await history.forgetDevice(env, device.id);
      return json({ ok: true });
    }
  }
  return json({ error: "not_found", message: "Not found." }, 404);
}

/** AI calls from the Memo app. Its items are saved under app:<session>, which the owner's list includes. */
async function appAi(req: Request, env: Env, url: URL): Promise<Response> {
  const p = url.pathname;
  const m = req.method;
  const phone = await history.phoneFor(env, req);
  if (!phone || !phone.app) throw new HttpError(401, "signed_out", "Signed out. Sign in again with your Worker address and key.");
  if (phone.device !== history.ALL) throw new HttpError(403, "forbidden", "Sign in with your Worker's key to use the AI from the app.");
  const device = history.appDevice(phone.id);
  if (p === "/v1/status" && m === "GET") return status(env);
  if (p === "/v1/transcribe" && m === "POST") return transcribe(req, env, url, device);
  if (p === "/v1/live" && m === "POST") return live(req, env, url, device);
  if (p === "/v1/live" && m === "DELETE") { await clearHistory(env, device); return json({ ok: true }); }
  if (p === "/v1/speak" && m === "POST") return speak(req, env);
  return json({ error: "not_found", message: "Not found." }, 404);
}

const html = (body: string, status = 200) =>
  new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
    },
  });

async function body<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new HttpError(400, "bad_request", "Expected JSON.");
  }
}

// ---------------- pairing ----------------

async function pairStart(req: Request, env: Env, url: URL): Promise<Response> {
  // Optional body { hw }: the watch's hardware id. No body, {} or bad JSON all mean "none".
  let hw: string | undefined;
  try {
    hw = watchHw((JSON.parse(await req.text()) as { hw?: unknown } | null)?.hw);
  } catch {
    hw = undefined;
  }

  // A paired watch opening setup from Configure gets "settings mode".
  let trustedDevice: string | undefined;
  if (req.headers.get("authorization")) {
    const entry = await authDeviceEntry(env, req);
    trustedDevice = entry.device.id;
    await rememberHw(env, entry, hw);
  }

  const code = await newPairCode(env);
  const secret = base64url(randomBytes(24));
  const pairing: Pairing = { code, secretHash: await sha256hex(secret), created: Date.now(), trustedDevice, status: "waiting", attempts: 0 };
  if (hw) pairing.hw = hw;
  await savePairing(env, pairing);
  return json({ code, secret, url: `${url.origin}/s/${code}`, expires_in: PAIR_TTL_SECONDS, settings: !!trustedDevice });
}

async function pairClaim(req: Request, env: Env): Promise<Response> {
  const { code, secret } = await body<{ code?: string; secret?: string }>(req);
  const pairing = await getPairing(env, String(code ?? ""));
  if (!pairing || !secret || !sameString(await sha256hex(secret), pairing.secretHash)) {
    return json({ error: "expired", message: "This setup code expired. Start again." }, 410);
  }
  if (pairing.status === "waiting") return json({ status: "waiting" }, 202);
  // Done: hand over the token once, then forget the pairing.
  await env.KV.delete(`pair:${pairing.code}`);
  return json(pairing.token ? { status: "done", token: pairing.token } : { status: "done" });
}

async function phone(req: Request, env: Env, code: string, sub: string): Promise<Response> {
  const pairing = await getPairing(env, code);
  const m = req.method;

  if (sub === "" && m === "GET") {
    if (!pairing) return html(expiredPage(), 410);
    return html(setupPage(code, { trusted: !!pairing.trustedDevice, done: pairing.status === "done" }));
  }
  if (!pairing || pairing.status !== "waiting") {
    return json({ error: "expired", message: "This code expired. On the watch, open AI › Set up again." }, 410);
  }

  if (sub === "" && m === "POST") return submitKey(req, env, pairing);

  // Device list and unpair are only for settings mode (opened by a paired watch).
  if (!pairing.trustedDevice) return json({ error: "forbidden", message: "Open this from AI › Configure on a paired watch." }, 403);
  if (sub === "/devices" && m === "GET") {
    const devices = (await listDevices(env)).map(({ device: { id, label, created } }) => ({ id, label, created, self: id === pairing.trustedDevice }));
    devices.sort((a, b) => a.created.localeCompare(b.created));
    return json({ devices });
  }
  if (sub === "/unpair" && m === "POST") {
    const { id } = await body<{ id?: string }>(req);
    if (!id || !(await revokeDeviceById(env, id))) return json({ error: "not_found", message: "That watch is already unpaired." }, 404);
    await history.forgetDevice(env, id);
    return json({ ok: true });
  }
  return json({ error: "not_found", message: "Not found." }, 404);
}

async function submitKey(req: Request, env: Env, pairing: Pairing): Promise<Response> {
  if (pairing.attempts >= MAX_ATTEMPTS) {
    return json({ error: "too_many", message: "Too many tries. Start setup again on the watch." }, 429);
  }
  const { key: raw } = await body<{ key?: string }>(req);
  const key = String(raw ?? "").trim();
  const fail = async (status: number, code: string, message: string) => {
    pairing.attempts++;
    await savePairing(env, pairing);
    return json({ error: code, message }, status);
  };

  if (!/^[A-Za-z0-9_\-.]{20,200}$/.test(key)) return fail(400, "bad_key", "That doesn't look like a Gemini API key.");
  if (!(await gemini.checkKey(env, key))) return fail(400, "bad_key", "Google didn't accept that key. Check you copied all of it.");

  const saved = await getGeminiKey(env);
  let message = "✓ Key works. Your device is ready.";
  if (!saved) {
    await setGeminiKey(env, key);
  } else if (!sameString(saved, key)) {
    // Only a watch that's already paired may swap the key; otherwise anyone
    // who saw a setup code could replace it.
    if (!pairing.trustedDevice) {
      return fail(409, "key_mismatch", "This Worker already has a different key. Paste the same key, or change it from AI › Configure on a paired watch.");
    }
    if (env.GEMINI_API_KEY) return json({ error: "key_locked", message: "The key is set as a Cloudflare secret. Change it with wrangler." }, 409);
    await setGeminiKey(env, key);
    message = "✓ New key saved.";
  } else if (pairing.trustedDevice) {
    message = "✓ That's already your key. Nothing changed.";
  }

  pairing.status = "done";
  // The same watch pairing again (same hw) keeps its id, name and history.
  if (!pairing.trustedDevice) pairing.token = (await pairDevice(env, "Watch", pairing.hw)).token;
  await savePairing(env, pairing);
  // A new device's setup page offers to save a location once, if there is none yet.
  const grant = !pairing.trustedDevice && !(await getLocation(env)) ? await newLocationGrant(env, pairing.code) : undefined;
  return json({ ok: true, message, ...(grant ? { location_grant: grant } : {}) });
}

// The right to save a location from the setup page. The 6-digit code alone is no proof, and the pairing is
// gone as soon as the watch collects its token, so a good key returns a random grant to that page only.
// Stored as a hash, good for 10 minutes and one save.
const GRANT_TTL_SECONDS = 600;
const grantKey = async (code: string, grant: string) => `locgrant:${await sha256hex(`${code}:${grant}`)}`;

async function newLocationGrant(env: Env, code: string): Promise<string> {
  const grant = base64url(randomBytes(24));
  await env.KV.put(await grantKey(code, grant), "1", { expirationTtl: GRANT_TTL_SECONDS });
  return grant;
}

async function setupLocation(req: Request, env: Env, code: string, sub: string): Promise<Response> {
  const grant = req.headers.get("x-location-grant") ?? "";
  const key = await grantKey(code, grant);
  if (!grant || !(await env.KV.get(key))) {
    return json({ error: "forbidden", message: "This page can't save a location any more. Use Memo or the dashboard." }, 403);
  }
  const res = await locationApi(req, env, sub);
  if (sub === "" && res.ok) await env.KV.delete(key);
  return res;
}

// ---------------- AI ----------------

type Provider = "gemini" | "workers-ai";

/** Runs on Gemini; if Gemini is out of quota or down (and the backup is on), runs the backup. */
async function withBackup<T>(env: Env, viaGemini: (key: string) => Promise<T>, viaBackup: () => Promise<T>): Promise<{ value: T; provider: Provider }> {
  const key = await getGeminiKey(env);
  const backupOn = env.FALLBACK !== "off" && !!env.AI;
  if (key) {
    try {
      return { value: await viaGemini(key), provider: "gemini" };
    } catch (e) {
      if (!(e instanceof gemini.GeminiUnavailable) || !backupOn) {
        if (e instanceof gemini.GeminiUnavailable) throw new HttpError(503, "limit", e.message);
        throw e;
      }
    }
  } else if (!backupOn) {
    throw new HttpError(503, "no_key", "No Gemini key saved yet. Open AI › Set up.");
  }
  try {
    return { value: await viaBackup(), provider: "workers-ai" };
  } catch (e) {
    if (e instanceof HttpError) throw e;
    console.log("backup failed", (e as Error)?.message);
    throw new HttpError(503, "limit", "Gemini and the backup are both unavailable. Try again later.");
  }
}

async function readAudio(req: Request): Promise<Uint8Array> {
  const type = req.headers.get("content-type") ?? "";
  if (!/^audio\/(wav|x-wav|wave)/i.test(type)) throw new HttpError(415, "bad_audio", "Send audio as audio/wav.");
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > MAX_AUDIO_BYTES) throw new HttpError(413, "too_long", "That recording is too long.");
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.length > MAX_AUDIO_BYTES) throw new HttpError(413, "too_long", "That recording is too long.");
  if (buf.length < 1000) throw new HttpError(400, "too_short", "That recording is too short.");
  return buf;
}

const pickModel = (env: Env, url: URL) =>
  url.searchParams.get("model") === "flash" ? { tier: "flash", model: env.MODEL_FLASH } : { tier: "lite", model: env.MODEL_LITE };

const lang = (url: URL) => {
  const l = url.searchParams.get("lang") ?? "";
  return /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(l) ? l : undefined;
};

async function transcribe(req: Request, env: Env, url: URL, deviceId: string): Promise<Response> {
  const wav = await readAudio(req);
  // Too short to hold a note: answer "nothing heard" without spending a Gemini request.
  if (wavDuration(wav) < MIN_SPEECH_SECONDS) return noSpeech("none");
  const { tier, model } = pickModel(env, url);
  const r = await withBackup(env, (k) => gemini.transcribe(env, k, model, wav, lang(url)), () => backup.transcribe(env, wav, lang(url)));
  const used = r.provider === "gemini" ? tier : "backup";
  await record(env, { [used]: 1 });
  // No real words: drop the cleaned text (a model may invent one) and save nothing.
  if (isNoSpeech(r.value.original)) return noSpeech(r.provider);
  const saved = await saveSafely(() => history.saveTranscript(env, deviceId, { ...r.value, seconds: history.wavSeconds(wav.length), model: used }));
  return json({ ...r.value, provider: r.provider, history_id: saved });
}

/**
 * The answer for a recording with no speech. Keeps every field of a normal answer
 * (empty strings, no history item), so older firmware and apps that read only
 * title/original/clean see an empty result, which they already treat as "nothing
 * heard". Newer callers check `empty`.
 */
const noSpeech = (provider: string) =>
  json({ title: "", original: "", clean: "", provider, history_id: null, empty: true, reason: "no_speech" });

/** History is a nice-to-have: if saving fails, the watch still gets its answer. */
async function saveSafely(save: () => Promise<string | null>): Promise<string | null> {
  try {
    return await save();
  } catch (e) {
    console.log("history save failed", (e as Error)?.message);
    return null;
  }
}

async function live(req: Request, env: Env, url: URL, deviceId: string): Promise<Response> {
  const wav = await readAudio(req);
  const { tier, model } = pickModel(env, url);
  const convo = url.searchParams.get("new") === "1" ? { turns: [] } : await getConversation(env, deviceId);
  const past = convo.turns;
  const ctx = await liveContext(env, req);
  const progress: gemini.LiveProgress = { requests: 0 };
  const r = await withBackup(env, (k) => gemini.live(env, k, model, wav, past, ctx, progress, lang(url)), () => backup.live(env, wav, past, ctx, progress.weather, lang(url)));
  const { heard, reply, title } = r.value;
  const turns = heard
    ? [...past, { role: "user" as const, text: heard }, { role: "model" as const, text: reply }]
    : past;
  const used = r.provider === "gemini" ? tier : "backup";
  // Save before `record`, so the conversation remembers which history item it appends to.
  const item = await saveSafely(() => history.saveLiveTurn(env, deviceId, {
    item: convo.item, title, q: heard, a: reply, seconds: history.wavSeconds(wav.length), model: used,
  }));
  // A weather question is two Gemini requests. If only the first got through, the backup answered.
  const counts: Record<string, number> = {};
  if (progress.requests) counts[tier] = progress.requests;
  if (r.provider !== "gemini") counts.backup = 1;
  await record(env, counts, { deviceId, turns, item: item ?? undefined });
  return json({ heard, reply, provider: r.provider, history_id: item });
}

async function speak(req: Request, env: Env): Promise<Response> {
  const { text: raw, voice } = await body<{ text?: string; voice?: string }>(req);
  const text = String(raw ?? "").trim().slice(0, MAX_SPEAK_CHARS);
  if (!text) throw new HttpError(400, "bad_request", "Nothing to say.");
  const v = voice && /^[A-Za-z]{2,20}$/.test(voice) ? voice : undefined;
  const r = await withBackup(
    env,
    async (k) => ({ bytes: await gemini.speak(env, k, text, v), type: "audio/wav" }),
    () => backup.speak(env, text),
  );
  await record(env, { [r.provider === "gemini" ? "tts" : "backup"]: 1 });
  return new Response(r.value.bytes, {
    headers: { "content-type": r.value.type, "cache-control": "no-store", "x-provider": r.provider },
  });
}

async function status(env: Env): Promise<Response> {
  const { day, usage } = await getUsage(env);
  return json({
    ok: true,
    key_saved: !!(await getGeminiKey(env)),
    backup: env.FALLBACK !== "off" && !!env.AI,
    day, // resets at midnight Pacific
    models: { lite: env.MODEL_LITE, flash: env.MODEL_FLASH, tts: env.MODEL_TTS },
    usage: { lite: usage.lite ?? 0, flash: usage.flash ?? 0, tts: usage.tts ?? 0, backup: usage.backup ?? 0 },
    limits: { lite: Number(env.LIMIT_LITE), flash: Number(env.LIMIT_FLASH), tts: Number(env.LIMIT_TTS) },
  });
}
