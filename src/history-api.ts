// AI history endpoints: one set for the watch (device token) and one for the
// phone page (session cookie). The data layer is history.ts.
//
// Watch (Authorization: Bearer <device token>):
//   GET    /v1/history?limit=20              -> { items, save, keep_days }       Recent list
//   GET    /v1/history/<id>                  -> item (clean/original or chat)
//   DELETE /v1/history/<id>                  -> { ok }
//   DELETE /v1/history                       -> { deleted }                      Delete all
//   POST   /v1/history/link  { item? }       -> { url, code, expires_in }        QR to sign a phone in
//   GET    /v1/history/link/<code>           -> { status: waiting|done|expired, phone? }
//   GET    /v1/history/settings              -> { save, keep_days, phones: [...] }
//   POST   /v1/history/settings { save?, keep_days? } -> settings
//   DELETE /v1/history/phones/<id>           -> { ok }                           Sign a phone out
//
// Phone (cookie __Host-pocket_ai_session, set by POST /history/api/signin) or the
// Memo app (Authorization: Bearer pai_app_…, from signin with app:true, or owner):
//   GET  /history[?c=<code>]                 the page (or the sign-in / expired page)
//   POST /history/api/signin { code }        -> { ok, item }   + Set-Cookie
//   POST /history/api/signin { code, app: true, label? }
//                                            -> { ok, item, token, expires, device: {id, label} }
//   POST /history/api/owner { key, label?, device? }   sign in with the Worker's Gemini key, no watch needed.
//                                            A Worker with no key yet saves this one (set_up: true).
//                                            -> { token, expires, device: {id:"*"}, watches, set_up }
//                                            The token sees every device's items and can call /v1/transcribe,
//                                            /v1/live, /v1/speak and /v1/status. With `device`: one watch only.
//   POST /history/api/clone { label? }       -> { token, expires }   a second session (the Mac) from a signed-in app
//   GET  /history/api/items?q=&kind=&before= -> { items, counts, next, save, keep_days, device }
//                                            each item has `source`: the watch id, or app:… for the app
//   GET  /history/api/items/<id>             -> item
//   POST /history/api/items/<id>/rename { title }
//   POST /history/api/delete { ids }         POST /history/api/delete-all
//   POST /history/api/export { ids? }        -> { items } (full; the page builds the .md/.txt/.json)
//   GET  /history/api/settings               POST /history/api/settings { save?, keep_days? }
//   POST /history/api/phones/<id>/signout    POST /history/api/signout (this phone)
//
// Watches, for an owner session only (device "*"; the Memo app's Watch tab):
//   GET  /history/api/watches                -> { watches: [{ id, label, created, items, last }] }
//   POST /history/api/watches/pair { code, label? }   approve a watch's setup code (AI › Set up, step 2)
//                                            instead of pasting the Gemini key on /s/<code>.
//                                            -> { ok, device: { id, label }, replaced }; the watch's /v1/pair/claim gets its token
//                                            replaced: true when the same watch (same hw) was paired before: it keeps
//                                            its id, name and history, `label` is ignored, and its old token stops working.
//   POST /history/api/watches/<id>/rename { label }  -> { ok, device }
//   POST /history/api/watches/<id>/unpair    revoke its token and sign out its phones; its items stay
//
// The saved location, for an owner session only (see location.ts):
//   GET  /history/api/location               -> { location } (null when none is saved)
//   POST /history/api/location/search { q, lang? }        -> { places }
//   POST /history/api/location { place_id, lang? } | { name, region?, country?, country_code?, latitude, longitude, timezone }
//   POST /history/api/location/remove        -> { ok, location: null }

import { HttpError, json, type Env } from "./env.ts";
import * as h from "./history.ts";
import {
  getPairing, listDevices, pairDevice, renameDevice, revokeDeviceById, sameString, savePairing, sha256hex, watchLabel,
} from "./tokens.ts";
import { getGeminiKey, setGeminiKey } from "./store.ts";
import * as gemini from "./gemini.ts";
import { expiredPage, historyPage, noHistoryPage, signInPage } from "./history-page.ts";
import { historySignInShell, workerName } from "./dashboard-page.ts";
import * as web from "./web-auth.ts";
import { locationApi } from "./location.ts";

const ID = "([A-Za-z0-9_-]{6,20})";

async function body<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new HttpError(400, "bad_request", "Expected JSON.");
  }
}

const notFound = () => json({ error: "not_found", message: "That item is gone." }, 404);

// ---------------- watch ----------------

export async function historyWatch(req: Request, env: Env, url: URL, device: string): Promise<Response> {
  const p = url.pathname;
  const m = req.method;
  let r: RegExpExecArray | null;

  if (p === "/v1/history" && m === "GET") {
    const limit = Math.min(Number(url.searchParams.get("limit")) || 20, 50);
    const [list, settings] = await Promise.all([h.listItems(env, device, { limit }), h.getSettings(env, device)]);
    // The watch only needs the basics; keep the payload small.
    const items = list.items.map(({ id, kind, title, snip, snip2, created, seconds, turns }) =>
      ({ id, kind, title, snip: snip.slice(0, 120), snip2: snip2.slice(0, 120), created, seconds, turns }));
    return json({ items, total: list.counts.all, ...settings });
  }
  if (p === "/v1/history" && m === "DELETE") return json({ deleted: await h.deleteAllItems(env, device) });

  if (p === "/v1/history/link" && m === "POST") {
    const { item } = req.headers.get("content-type")?.includes("json") ? await body<{ item?: string }>(req) : {};
    if (item && !(await h.getItem(env, device, String(item)))) return notFound();
    const link = await h.newLink(env, device, item ? String(item) : undefined);
    return json({ ...link, url: `${url.origin}/history?c=${link.code}` });
  }
  if ((r = /^\/v1\/history\/link\/([A-Za-z0-9_-]{1,40})$/.exec(p)) && m === "GET") {
    return json(await h.linkStatus(env, device, r[1]));
  }

  if (p === "/v1/history/settings" && m === "GET") {
    const [settings, phones] = await Promise.all([h.getSettings(env, device), h.listPhones(env, device)]);
    return json({ ...settings, phones: phones.map(({ id, label, seen, expires }) => ({ id, label, seen, expires })) });
  }
  if (p === "/v1/history/settings" && m === "POST") {
    return json(await h.setSettings(env, device, await body<Partial<h.Settings>>(req)));
  }
  if ((r = new RegExp(`^/v1/history/phones/${ID}$`).exec(p)) && m === "DELETE") {
    return (await h.signOutPhone(env, device, r[1])) ? json({ ok: true }) : json({ error: "not_found", message: "Already signed out." }, 404);
  }

  if ((r = new RegExp(`^/v1/history/${ID}$`).exec(p))) {
    if (m === "GET") {
      const item = await h.getItem(env, device, r[1]);
      return item ? json(item) : notFound();
    }
    if (m === "DELETE") return (await h.deleteItems(env, device, [r[1]])) ? json({ ok: true }) : notFound();
  }
  return json({ error: "not_found", message: "Not found." }, 404);
}

// ---------------- phone ----------------

export const page = (body: string, status = 200, extra: Record<string, string> = {}) =>
  new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; form-action 'self'",
      ...extra,
    },
  });

/** Changing requests must come from our own page: same-origin JSON. With SameSite=Strict this blocks CSRF. */
export function checkOrigin(req: Request, url: URL) {
  const origin = req.headers.get("origin");
  if (origin && origin !== url.origin) throw new HttpError(403, "forbidden", "Wrong origin.");
  if (!(req.headers.get("content-type") ?? "").includes("application/json")) throw new HttpError(415, "bad_request", "Expected JSON.");
}

/** The watch's name. Lists KV (1,000 lists a day free), so only called once per sign-in. */
async function watchName(env: Env, device: string): Promise<string> {
  const d = (await listDevices(env)).find((x) => x.device.id === device);
  return d?.device.label ?? "Watch";
}

export async function historyPhone(req: Request, env: Env, url: URL): Promise<Response> {
  const p = url.pathname;
  const m = req.method;

  if (!h.historyEnabled(env)) {
    if (p === "/history" && m === "GET") return page(noHistoryPage(), 503);
    throw new HttpError(503, "no_history", "History isn't set up on this Worker.");
  }

  // ---- the page ----
  if (p === "/history" && m === "GET") {
    const code = url.searchParams.get("c");
    const phone = await h.phoneFor(env, req);
    if (code) {
      // Checking the code doesn't use it up: only the page's POST does. So a link
      // preview or a prefetch can't burn the code before the person sees it.
      const link = await h.peekLink(env, code);
      if (link) return page(signInPage());
      if (phone) return Response.redirect(`${url.origin}/history`, 303);
      return page(expiredPage(), 410);
    }
    if (!phone) return page(historySignInShell(workerName(url, env)), 401);
    return page(historyPage());
  }

  if (p === "/history/api/signin" && m === "POST") {
    checkOrigin(req, url);
    const { code, app, label } = await body<{ code?: string; app?: boolean; label?: string }>(req);
    const r = await h.signIn(env, req, String(code ?? ""), (dev) => watchName(env, dev), app ? { label: h.appLabel(label) } : undefined);
    if (!r) return json({ error: "expired", message: "This code was already used or has expired." }, 410);
    if (r.app) {
      const { token, expires, device, device_label } = r.app;
      return json({ ok: true, item: r.item, token, expires, device: { id: device, label: device_label } });
    }
    return json({ ok: true, item: r.item }, 200, r.cookie ? { "set-cookie": h.sessionCookie(r.cookie) } : {});
  }

  if (p === "/history/api/owner" && m === "POST") return ownerSignIn(req, env, url);

  // ---- everything below needs a signed-in phone ----
  if (!p.startsWith("/history/api/")) return json({ error: "not_found", message: "Not found." }, 404);
  const phone = await h.phoneFor(env, req);
  if (!phone) return json({ error: "signed_out", message: "Signed out. Scan the QR on your watch again." }, 401, { "set-cookie": h.clearCookie() });
  const device = phone.device;
  const label = phone.device_label ?? "Watch";
  const api = p.slice("/history/api".length);
  if (m !== "GET") checkOrigin(req, url);
  let r: RegExpExecArray | null;

  if (api === "/items" && m === "GET") {
    const q = url.searchParams;
    const [list, settings] = await Promise.all([
      h.listItems(env, device, { q: q.get("q") ?? "", kind: q.get("kind") ?? "", before: Number(q.get("before")) || 0 }),
      h.getSettings(env, device),
    ]);
    return json({ ...list, ...settings, device: label });
  }
  if ((r = new RegExp(`^/items/${ID}$`).exec(api)) && m === "GET") {
    const item = await h.getItem(env, device, r[1]);
    return item ? json({ ...item, device: label }) : notFound();
  }
  if ((r = new RegExp(`^/items/${ID}/rename$`).exec(api)) && m === "POST") {
    const { title } = await body<{ title?: string }>(req);
    return (await h.renameItem(env, device, r[1], String(title ?? ""))) ? json({ ok: true }) : notFound();
  }
  if (api === "/delete" && m === "POST") {
    const { ids } = await body<{ ids?: string[] }>(req);
    return json({ deleted: await h.deleteItems(env, device, Array.isArray(ids) ? ids : []) });
  }
  if (api === "/delete-all" && m === "POST") return json({ deleted: await h.deleteAllItems(env, device) });
  if (api === "/export" && m === "POST") {
    const { ids } = await body<{ ids?: string[] }>(req);
    return json({ items: await h.exportItems(env, device, Array.isArray(ids) ? ids : undefined) });
  }
  if (api === "/settings" && m === "GET") {
    const [settings, phones, list] = await Promise.all([
      h.getSettings(env, device), h.listPhones(env, device), h.listItems(env, device, { limit: 1 }),
    ]);
    return json({
      ...settings, device: label, total: list.counts.all,
      phones: phones.map((p) => ({ id: p.id, label: p.label, seen: p.seen, expires: p.expires, self: p.id === phone.id })),
    });
  }
  if (api === "/settings" && m === "POST") return json(await h.setSettings(env, device, await body<Partial<h.Settings>>(req)));
  if ((r = new RegExp(`^/phones/${ID}/signout$`).exec(api)) && m === "POST") {
    await h.signOutPhone(env, device, r[1]);
    return json({ ok: true }, 200, r[1] === phone.id ? { "set-cookie": h.clearCookie() } : {});
  }
  if (api === "/clone" && m === "POST") {
    // The Mac reuses the iPhone's sign-in (shared through iCloud Keychain) to get
    // its own session, so it shows and signs out separately.
    if (!phone.app) return json({ error: "forbidden", message: "Only the app can do this." }, 403);
    const { label: raw } = await body<{ label?: string }>(req);
    return json(await h.newAppSession(env, device, h.appLabel(raw), label));
  }
  if (api.startsWith("/watches")) return watchesApi(req, env, api, m, device);
  if (api === "/location" || api.startsWith("/location/")) {
    if (device !== h.ALL) return json({ error: "forbidden", message: "Sign in with your Worker's key to see or change the location." }, 403);
    return locationApi(req, env, api.slice("/location".length));
  }
  if (api.startsWith("/web/")) return memoApprove(req, env, api, m, phone);
  if (api === "/signout" && m === "POST") {
    await h.signOutPhone(env, device, phone.id);
    return json({ ok: true }, 200, { "set-cookie": h.clearCookie() });
  }
  return json({ error: "not_found", message: "Not found." }, 404);
}

// ---------------- owner sign-in (Memo app, no watch) ----------------
//
// The app signs in with the Worker's address and Gemini key. On a Worker that has
// no key yet, the first working key is saved, exactly like the watch's setup page,
// so the app can set up a fresh Worker on its own. The session sees every device's
// items (scope ALL) and may also use the AI endpoints (see index.ts).
// Passing `device` still gives a session for one watch only.

interface Watch { id: string; label: string; created: string; items: number; last: number }

/** Does this match the Worker's Gemini key? Compares hashes in constant time. */
export async function keyMatches(env: Env, key: string): Promise<boolean> {
  const saved = await getGeminiKey(env);
  return !!saved && !!key && sameString(await sha256hex(key), await sha256hex(saved));
}

async function ownerSignIn(req: Request, env: Env, url: URL): Promise<Response> {
  checkOrigin(req, url);
  const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
  const wait = await h.ownerBlocked(env, ip);
  if (wait) return json({ error: "too_many", message: `Too many wrong keys. Try again in ${wait} minute${wait === 1 ? "" : "s"}.` }, 429);

  const { key: raw, device, label } = await body<{ key?: string; device?: string; label?: string }>(req);
  const key = String(raw ?? "").trim();
  const saved = await getGeminiKey(env);
  let setUp = false;
  if (!saved) {
    // A fresh Worker: the first key Google accepts becomes the Worker's key.
    if (!/^[A-Za-z0-9_\-.]{20,200}$/.test(key) || !(await gemini.checkKey(env, key))) {
      await h.ownerFailed(env, ip);
      return json({ error: "bad_key", message: "Google didn't accept that key. Check you copied all of it." }, 401);
    }
    await setGeminiKey(env, key);
    setUp = true;
  } else if (!key || !sameString(await sha256hex(key), await sha256hex(saved))) {
    // Compare hashes, in constant time: equal length, and nothing leaks through timing.
    await h.ownerFailed(env, ip);
    return json({ error: "bad_key", message: "That key doesn't match this Worker. Use the Gemini key you set it up with." }, 401);
  }
  await h.ownerSucceeded(env, ip);

  const watches = await watchList(env);

  if (device) {
    const pick = watches.find((w) => w.id === device);
    if (!pick) return json({ error: "not_found", message: "That watch isn't paired anymore." }, 404);
    const s = await h.newAppSession(env, pick.id, h.appLabel(label), pick.label);
    return json({ ...s, device: { id: pick.id, label: pick.label }, watches, set_up: setUp });
  }
  const s = await h.newAppSession(env, h.ALL, h.appLabel(label), ALL_LABEL);
  return json({ ...s, device: { id: h.ALL, label: ALL_LABEL }, watches, set_up: setUp });
}

const ALL_LABEL = "All devices";

/** Every paired watch with its item count, most recently used first. One KV list (1,000 a day free) and one D1 query. */
async function watchList(env: Env): Promise<Watch[]> {
  const [devices, stats] = await Promise.all([listDevices(env), h.watchStats(env)]);
  const watches: Watch[] = devices.map(({ device: d }) => ({
    id: d.id, label: d.label, created: d.created, items: stats.get(d.id)?.items ?? 0, last: stats.get(d.id)?.last ?? 0,
  }));
  return watches.sort((a, b) => b.last - a.last || a.created.localeCompare(b.created));
}

// ---------------- approving a browser for the dashboard (Memo app, owner session) ----------------
//   GET  /history/api/web/<id>               -> { browser, created, choices: [n, n, n] }
//   POST /history/api/web/<id>/approve { match }   -> { ok }   (a wrong number declines it)
//   POST /history/api/web/<id>/decline       -> { ok }

async function memoApprove(req: Request, env: Env, api: string, m: string, phone: h.Phone): Promise<Response> {
  if (!phone.app || phone.device !== h.ALL) return json({ error: "forbidden", message: "Sign in to Memo with your Worker's key to approve browsers." }, 403);
  const r = /^\/web\/([A-Z0-9]{16})(\/approve|\/decline)?$/.exec(api);
  if (!r) return json({ error: "not_found", message: "Not found." }, 404);
  const gone = () => json({ error: "expired", message: "This sign-in request expired. Show a new QR in the browser." }, 410);
  if (!r[2] && m === "GET") {
    const d = await web.describeMemoRequest(env, r[1]);
    return d ? json(d) : gone();
  }
  if (r[2] && m === "POST") {
    const { match } = r[2] === "/approve" ? await body<{ match?: number }>(req) : { match: undefined };
    const out = await web.answerMemoRequest(env, r[1], r[2] === "/approve", match);
    if (!out) return gone();
    if (out === "wrong_number") return json({ error: "wrong_number", message: "That wasn't the number in the browser, so the sign-in was declined. Start again in the browser." }, 409);
    return json({ ok: true, status: out });
  }
  return json({ error: "not_found", message: "Not found." }, 404);
}

// ---------------- watches (Memo app, owner session) ----------------

async function watchesApi(req: Request, env: Env, api: string, m: string, device: string): Promise<Response> {
  // Only the owner (signed in with the Gemini key) may add or remove watches.
  if (device !== h.ALL) return json({ error: "forbidden", message: "Sign in with your Worker's key to manage watches." }, 403);
  let r: RegExpExecArray | null;

  if (api === "/watches" && m === "GET") return json({ watches: await watchList(env) });

  if (api === "/watches/pair" && m === "POST") {
    const { code, label } = await body<{ code?: string; label?: string }>(req);
    const pairing = await getPairing(env, String(code ?? "").trim());
    if (!pairing || pairing.status !== "waiting") {
      return json({ error: "expired", message: "This setup code expired or was already used. On the watch, open AI › Set up again." }, 410);
    }
    // A paired watch's settings mode (Configure › Change key) isn't a new watch.
    if (pairing.trustedDevice) return json({ error: "settings_mode", message: "This watch is already paired. Nothing to do." }, 409);
    // The same watch pairing again (same hw) keeps its id and name; the label sent here is then ignored.
    const { token, device: d, replaced } = await pairDevice(env, watchLabel(label), pairing.hw);
    pairing.status = "done";
    pairing.token = token;
    await savePairing(env, pairing);
    return json({ ok: true, device: { id: d.id, label: d.label }, replaced });
  }

  if ((r = /^\/watches\/([A-Za-z0-9_-]{4,20})\/rename$/.exec(api)) && m === "POST") {
    const { label } = await body<{ label?: string }>(req);
    const d = await renameDevice(env, r[1], watchLabel(label));
    return d ? json({ ok: true, device: { id: d.id, label: d.label } }) : json({ error: "not_found", message: "That watch isn't paired anymore." }, 404);
  }

  if ((r = /^\/watches\/([A-Za-z0-9_-]{4,20})\/unpair$/.exec(api)) && m === "POST") {
    if (!(await revokeDeviceById(env, r[1]))) return json({ error: "not_found", message: "That watch is already unpaired." }, 404);
    await h.forgetWatchSessions(env, r[1]);
    return json({ ok: true });
  }
  return json({ error: "not_found", message: "Not found." }, 404);
}
