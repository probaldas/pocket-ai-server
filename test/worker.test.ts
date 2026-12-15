// Tests run in plain Node (`npm test`) with a fake KV, a fake Gemini and a fake
// Workers AI, like XCTest with mocked URLProtocol. No network, no Cloudflare account.

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.ts";
import { pcmToWav } from "../src/audio.ts";
import { DatabaseSync } from "node:sqlite";
import { _resetSchemaCache } from "../src/history.ts";

// ---------- fakes ----------

class FakeKV {
  m = new Map<string, { v: string; meta?: unknown }>();
  async get(k: string, type?: string) {
    const e = this.m.get(k);
    if (!e) return null;
    return type === "json" ? JSON.parse(e.v) : e.v;
  }
  async getWithMetadata(k: string) {
    const e = this.m.get(k);
    return { value: e?.v ?? null, metadata: e?.meta ?? null };
  }
  async put(k: string, v: string, o?: { metadata?: unknown }) { this.m.set(k, { v, meta: o?.metadata }); }
  async delete(k: string) { this.m.delete(k); }
  async list(o: { prefix?: string }) {
    const keys = [...this.m.entries()].filter(([k]) => k.startsWith(o.prefix ?? "")).map(([name, e]) => ({ name, metadata: e.meta }));
    return { keys, list_complete: true };
  }
}

// A fake D1 on Node's built-in SQLite (D1 *is* SQLite, so the SQL runs as is).
class FakeD1 {
  db = new DatabaseSync(":memory:");
  prepare(sql: string) {
    const db = this.db;
    const stmt = (args: any[]) => ({
      bind: (...a: any[]) => stmt(a),
      async all() { return { results: db.prepare(sql).all(...args), meta: {} }; },
      async first() { return db.prepare(sql).get(...args) ?? null; },
      async run() {
        if (/\bRETURNING\b/i.test(sql)) { const results = db.prepare(sql).all(...args); return { results, meta: { changes: results.length } }; }
        const r = db.prepare(sql).run(...args);
        return { results: [], meta: { changes: Number(r.changes) } };
      },
      _exec: async () => (/^\s*(SELECT|WITH)|RETURNING/i.test(sql) ? stmt(args).all() : stmt(args).run()),
    });
    return stmt([]);
  }
  async batch(stmts: any[]) { const out = []; for (const s of stmts) out.push(await s._exec()); return out; }
}

const GOOD_KEY = "AIzaGOODgoodGOODgoodGOOD1234";
const OTHER_KEY = "AIzaOTHERotherOTHERother5678";
let geminiMode: "ok" | "quota" = "ok";
let geminiCalls: { url: string; body: any }[] = [];
let aiCalls: string[] = [];

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input);
  if (!url.startsWith("https://gemini.test/")) return realFetch(input, init);
  const key = init?.headers?.["x-goog-api-key"];
  if (key !== GOOD_KEY && key !== OTHER_KEY) return new Response('{"error":{"message":"API key not valid"}}', { status: 400 });
  if (url.includes("/v1beta/models?")) return Response.json({ models: [] });
  const body = JSON.parse(init.body);
  geminiCalls.push({ url, body });
  if (geminiMode === "quota") return new Response("quota", { status: 429 });
  const reply = (text: string) => Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
  if (url.includes("tts")) {
    const pcm = Buffer.alloc(4800).toString("base64");
    return Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: pcm } }] } }] });
  }
  if (body.systemInstruction.parts[0].text.includes("transcribe")) {
    return reply(JSON.stringify({ title: "Shopping list", original: "um so milk uh eggs", clean: "Milk, eggs." }));
  }
  const asksTitle = JSON.stringify(body.contents.at(-1)).includes("title");
  return reply(JSON.stringify({ heard: "What time is it in Tokyo?", reply: "It's about 9 PM in Tokyo.", ...(asksTitle ? { title: "Tokyo time" } : {}) }));
}) as typeof fetch;

const fakeAI = {
  async run(model: string, input: any) {
    aiCalls.push(model);
    if (model.includes("whisper")) return { text: "backup heard this" };
    if (model.includes("llama")) return { response: input.messages[0].content.startsWith("Clean") ? "TITLE: Backup note\nBackup clean." : "Backup reply." };
    if (model.includes("aura")) return new Response(pcmToWav(new Uint8Array(100), 24000)).body;
    throw new Error("unknown model " + model);
  },
};

let env: any;
beforeEach(() => {
  _resetSchemaCache();
  geminiMode = "ok";
  geminiCalls = [];
  aiCalls = [];
  env = {
    KV: new FakeKV(), AI: fakeAI, DB: new FakeD1(), GEMINI_BASE: "https://gemini.test",
    MODEL_LITE: "lite-model", MODEL_FLASH: "flash-model", MODEL_TTS: "tts-model", TTS_VOICE: "Kore",
    LIMIT_LITE: "500", LIMIT_FLASH: "20", LIMIT_TTS: "15", FALLBACK: "on",
    FALLBACK_STT: "@cf/openai/whisper-large-v3-turbo", FALLBACK_LLM: "@cf/meta/llama-3.1-8b-instruct-fast",
    FALLBACK_TTS: "@cf/deepgram/aura-2-en", FALLBACK_VOICE: "luna",
  };
});

// ---------- helpers ----------

const ORIGIN = "https://pocket-ai-server.example.workers.dev";
async function call(method: string, path: string, opts: { json?: unknown; body?: BodyInit; type?: string; token?: string; cookie?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.cookie) headers["cookie"] = opts.cookie;
  if (opts.json !== undefined) headers["content-type"] = "application/json";
  if (opts.type) headers["content-type"] = opts.type;
  if (opts.token) headers["authorization"] = `Bearer ${opts.token}`;
  const res = await worker.fetch(new Request(ORIGIN + path, {
    method, headers, body: opts.json !== undefined ? JSON.stringify(opts.json) : opts.body,
  }), env);
  return res;
}
const j = async (res: Response) => res.json() as Promise<any>;
const wav = () => pcmToWav(new Uint8Array(32000), 16000); // 1 second of silence

async function pairNewWatch(key = GOOD_KEY): Promise<string> {
  const start = await j(await call("POST", "/v1/pair/start"));
  assert.match(start.code, /^\d{6}$/);
  assert.equal(start.url, `${ORIGIN}/s/${start.code}`);
  const waiting = await call("POST", "/v1/pair/claim", { json: { code: start.code, secret: start.secret } });
  assert.equal(waiting.status, 202);
  const page = await call("GET", `/s/${start.code}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Connect your device to/);
  const sub = await call("POST", `/s/${start.code}`, { json: { key } });
  assert.equal(sub.status, 200, JSON.stringify(await sub.clone().json()));
  const done = await j(await call("POST", "/v1/pair/claim", { json: { code: start.code, secret: start.secret } }));
  assert.equal(done.status, "done");
  assert.match(done.token, /^pai_dev_/);
  return done.token;
}

// ---------- tests ----------

test("pairing gives the watch a token, and stores only its hash", async () => {
  const token = await pairNewWatch();
  assert.equal(await env.KV.get("cfg:gemini_key"), GOOD_KEY);
  const stored = [...env.KV.m.keys()].join(" ");
  assert.ok(!stored.includes(token), "token must not be stored in plain text");
  assert.ok(!stored.includes("pair:"), "pairing is deleted once claimed");
  const st = await j(await call("GET", "/v1/status", { token }));
  assert.equal(st.key_saved, true);
  assert.equal(st.usage.lite, 0);
});

test("a token is handed out only once", async () => {
  const start = await j(await call("POST", "/v1/pair/start"));
  await call("POST", `/s/${start.code}`, { json: { key: GOOD_KEY } });
  await call("POST", "/v1/pair/claim", { json: { code: start.code, secret: start.secret } });
  const again = await call("POST", "/v1/pair/claim", { json: { code: start.code, secret: start.secret } });
  assert.equal(again.status, 410);
});

test("wrong secret can't collect the token", async () => {
  const start = await j(await call("POST", "/v1/pair/start"));
  await call("POST", `/s/${start.code}`, { json: { key: GOOD_KEY } });
  const r = await call("POST", "/v1/pair/claim", { json: { code: start.code, secret: "nope" } });
  assert.equal(r.status, 410);
});

test("bad keys are refused and attempts are limited", async () => {
  const start = await j(await call("POST", "/v1/pair/start"));
  for (let i = 0; i < 5; i++) {
    const r = await call("POST", `/s/${start.code}`, { json: { key: "AIzaBADbadBADbadBADbad0000" } });
    assert.equal(r.status, 400);
  }
  const r = await call("POST", `/s/${start.code}`, { json: { key: GOOD_KEY } });
  assert.equal(r.status, 429);
});

test("a second watch must use the same key; a different key is refused", async () => {
  await pairNewWatch(GOOD_KEY);
  const start = await j(await call("POST", "/v1/pair/start"));
  const r = await call("POST", `/s/${start.code}`, { json: { key: OTHER_KEY } });
  assert.equal(r.status, 409);
  assert.equal(await env.KV.get("cfg:gemini_key"), GOOD_KEY);
  await pairNewWatch(GOOD_KEY); // same key works
});

test("settings mode from a paired watch can change the key and unpair", async () => {
  const token = await pairNewWatch();
  const other = await pairNewWatch();
  const start = await j(await call("POST", "/v1/pair/start", { token }));
  assert.equal(start.settings, true);
  assert.match(await (await call("GET", `/s/${start.code}`)).text(), /Change your/);

  const devs = await j(await call("GET", `/s/${start.code}/devices`));
  assert.equal(devs.devices.length, 2);
  assert.equal(devs.devices.filter((d: any) => d.self).length, 1);

  const otherId = devs.devices.find((d: any) => !d.self).id;
  assert.equal((await call("POST", `/s/${start.code}/unpair`, { json: { id: otherId } })).status, 200);
  assert.equal((await call("GET", "/v1/status", { token: other })).status, 401, "unpaired watch is locked out");

  const r = await call("POST", `/s/${start.code}`, { json: { key: OTHER_KEY } });
  assert.equal(r.status, 200);
  assert.equal(await env.KV.get("cfg:gemini_key"), OTHER_KEY);
  const done = await j(await call("POST", "/v1/pair/claim", { json: { code: start.code, secret: start.secret } }));
  assert.equal(done.status, "done");
  assert.equal(done.token, undefined, "settings mode doesn't mint a new token");
});

test("device list is hidden from new-watch setup pages", async () => {
  await pairNewWatch();
  const start = await j(await call("POST", "/v1/pair/start"));
  assert.equal((await call("GET", `/s/${start.code}/devices`)).status, 403);
});

test("expired or unknown codes show the expired page", async () => {
  const r = await call("GET", "/s/123456");
  assert.equal(r.status, 410);
  assert.match(await r.text(), /expired/);
});

test("watch can unpair itself", async () => {
  const token = await pairNewWatch();
  assert.equal((await call("DELETE", "/v1/device", { token })).status, 200);
  assert.equal((await call("GET", "/v1/status", { token })).status, 401);
});

test("AI endpoints need a token", async () => {
  assert.equal((await call("POST", "/v1/transcribe", { body: wav(), type: "audio/wav" })).status, 401);
  assert.equal((await call("POST", "/v1/transcribe", { body: wav(), type: "audio/wav", token: "pai_dev_madeupmadeupmadeupmadeup" })).status, 401);
});

test("transcribe returns title, original and clean text from Gemini", async () => {
  const token = await pairNewWatch();
  const r = await j(await call("POST", "/v1/transcribe?lang=en", { body: wav(), type: "audio/wav", token }));
  assert.match(r.history_id, /^[A-Za-z0-9_-]{12}$/);
  delete r.history_id;
  assert.deepEqual(r, { title: "Shopping list", original: "um so milk uh eggs", clean: "Milk, eggs.", provider: "gemini" });
  const sent = geminiCalls.at(-1)!;
  assert.match(sent.url, /lite-model:generateContent$/);
  assert.equal(sent.body.contents[0].parts[0].inlineData.mimeType, "audio/wav");
  const st = await j(await call("GET", "/v1/status", { token }));
  assert.equal(st.usage.lite, 1);
});

test("model=flash uses the Flash model", async () => {
  const token = await pairNewWatch();
  await call("POST", "/v1/transcribe?model=flash", { body: wav(), type: "audio/wav", token });
  assert.match(geminiCalls.at(-1)!.url, /flash-model:generateContent$/);
});

test("live keeps a short conversation history, and new=1 resets it", async () => {
  const token = await pairNewWatch();
  const a = await j(await call("POST", "/v1/live", { body: wav(), type: "audio/wav", token }));
  assert.equal(a.reply, "It's about 9 PM in Tokyo.");
  await call("POST", "/v1/live", { body: wav(), type: "audio/wav", token });
  assert.equal(geminiCalls.at(-1)!.body.contents.length, 3, "1 earlier question + answer + new audio");
  await call("POST", "/v1/live?new=1", { body: wav(), type: "audio/wav", token });
  assert.equal(geminiCalls.at(-1)!.body.contents.length, 1);
});

test("speak returns a playable WAV", async () => {
  const token = await pairNewWatch();
  const r = await call("POST", "/v1/speak", { json: { text: "Hello" }, token });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "audio/wav");
  const b = new Uint8Array(await r.arrayBuffer());
  assert.equal(String.fromCharCode(...b.slice(0, 4)), "RIFF");
  assert.equal(new DataView(b.buffer).getUint32(24, true), 24000);
  assert.equal(b.length, 44 + 4800);
});

test("when Gemini is out of quota, the Workers AI backup answers", async () => {
  const token = await pairNewWatch();
  geminiMode = "quota";
  const t = await j(await call("POST", "/v1/transcribe", { body: wav(), type: "audio/wav", token }));
  delete t.history_id;
  assert.deepEqual(t, { title: "Backup note", original: "backup heard this", clean: "Backup clean.", provider: "workers-ai" });
  const l = await j(await call("POST", "/v1/live", { body: wav(), type: "audio/wav", token }));
  assert.equal(l.reply, "Backup reply.");
  const s = await call("POST", "/v1/speak", { json: { text: "Hi" }, token });
  assert.equal(s.headers.get("x-provider"), "workers-ai");
  const st = await j(await call("GET", "/v1/status", { token }));
  assert.equal(st.usage.backup, 3);
});

test("with the backup off, quota errors say so clearly", async () => {
  const token = await pairNewWatch();
  env.FALLBACK = "off";
  geminiMode = "quota";
  const r = await call("POST", "/v1/transcribe", { body: wav(), type: "audio/wav", token });
  assert.equal(r.status, 503);
  assert.equal((await j(r)).error, "limit");
});

test("audio is checked before anything is sent", async () => {
  const token = await pairNewWatch();
  assert.equal((await call("POST", "/v1/transcribe", { body: "x", type: "text/plain", token })).status, 415);
  assert.equal((await call("POST", "/v1/transcribe", { body: new Uint8Array(10), type: "audio/wav", token })).status, 400);
  assert.equal(geminiCalls.length, 0);
});

// ---------- AI history ----------

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1";
const SAME = { origin: ORIGIN, "user-agent": IPHONE };

/** Watch shows a QR, phone opens it and signs in. Returns the phone's cookie header. */
async function signInPhone(token: string, item?: string): Promise<{ cookie: string; code: string; item: string | null }> {
  const link = await j(await call("POST", "/v1/history/link", item ? { token, json: { item } } : { token }));
  assert.equal(link.url, `${ORIGIN}/history?c=${link.code}`);
  assert.equal(link.expires_in, 300);
  const page = await call("GET", `/history?c=${link.code}`, { headers: SAME });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Signing you/);
  const r = await call("POST", "/history/api/signin", { json: { code: link.code }, headers: SAME });
  assert.equal(r.status, 200);
  const set = r.headers.get("set-cookie")!;
  assert.match(set, /HttpOnly; Secure; SameSite=Strict/);
  assert.match(set, /Max-Age=2592000/);
  return { cookie: set.split(";")[0], code: link.code, item: (await j(r)).item };
}

const transcribeOnce = async (token: string) => j(await call("POST", "/v1/transcribe", { body: wav(), type: "audio/wav", token }));
const liveOnce = async (token: string, q = "") => j(await call("POST", "/v1/live" + q, { body: wav(), type: "audio/wav", token }));

test("history: a transcript is saved and shows in the watch's Recent list", async () => {
  const token = await pairNewWatch();
  const t = await transcribeOnce(token);
  const recent = await j(await call("GET", "/v1/history", { token }));
  assert.equal(recent.items.length, 1);
  assert.deepEqual({ ...recent.items[0], created: 0 },
    { id: t.history_id, kind: "transcribe", title: "Shopping list", snip: "Milk, eggs.", snip2: "", created: 0, seconds: 1, turns: 0 });
  assert.equal(recent.save, true);
  assert.equal(recent.keep_days, 30);
  const item = await j(await call("GET", `/v1/history/${t.history_id}`, { token }));
  assert.equal(item.clean, "Milk, eggs.");
  assert.equal(item.original, "um so milk uh eggs");
  assert.equal(item.model, "lite");
});

test("history: a Live chat is one item; later questions append; new=1 starts another", async () => {
  const token = await pairNewWatch();
  const a = await liveOnce(token);
  const b = await liveOnce(token);
  assert.equal(a.history_id, b.history_id);
  assert.equal(a.title, undefined, "the watch gets the same Live answer as before");
  const item = await j(await call("GET", `/v1/history/${a.history_id}`, { token }));
  assert.equal(item.kind, "live");
  assert.equal(item.title, "Tokyo time");
  assert.equal(item.turns, 2);
  assert.deepEqual(item.chat[1], { q: "What time is it in Tokyo?", a: "It's about 9 PM in Tokyo." });
  const c = await liveOnce(token, "?new=1");
  assert.notEqual(c.history_id, a.history_id);
  assert.equal((await j(await call("GET", "/v1/history", { token }))).items.length, 2);
});

test("history: turning it off saves nothing new", async () => {
  const token = await pairNewWatch();
  const s = await j(await call("POST", "/v1/history/settings", { token, json: { save: false } }));
  assert.equal(s.save, false);
  const t = await transcribeOnce(token);
  assert.equal(t.history_id, null);
  assert.equal(t.clean, "Milk, eggs.", "the AI answer still comes back");
  assert.equal((await j(await call("GET", "/v1/history", { token }))).items.length, 0);
  assert.equal((await call("POST", "/v1/history/settings", { token, json: { keep_days: 5 } })).status, 400);
});

test("history: without a database the AI still works", async () => {
  const token = await pairNewWatch();
  delete env.DB;
  const t = await transcribeOnce(token);
  assert.equal(t.history_id, null);
  assert.equal((await call("GET", "/v1/history", { token })).status, 503);
});

test("history: QR sign-in works once, gives a 30-day cookie, and the watch sees the phone", async () => {
  const token = await pairNewWatch();
  const t = await transcribeOnce(token);
  const { cookie, code, item } = await signInPhone(token, t.history_id);
  assert.equal(item, t.history_id, "Send to phone opens that item");

  const st = await j(await call("GET", `/v1/history/link/${code}`, { token }));
  assert.deepEqual(st, { status: "done", phone: "iPhone · Safari" });

  // used code: second phone gets "already used"; same signed-in phone is just sent to the list
  assert.equal((await call("POST", "/history/api/signin", { json: { code }, headers: SAME })).status, 410);
  const again = await call("GET", `/history?c=${code}`, { headers: SAME });
  assert.equal(again.status, 410);
  assert.match(await again.text(), /already used/);
  assert.equal((await call("GET", `/history?c=${code}`, { headers: SAME, cookie })).status, 303);

  const pageRes = await call("GET", "/history", { cookie });
  assert.equal(pageRes.status, 200);
  assert.match(await pageRes.text(), /history\.js/);
  assert.equal((await call("GET", "/history")).status, 401, "signed-out page");

  const s = await j(await call("GET", "/v1/history/settings", { token }));
  assert.equal(s.phones.length, 1);
  assert.equal(s.phones[0].label, "iPhone · Safari");
});

test("history: an unscanned code is waiting, then expires after 5 minutes", async () => {
  const token = await pairNewWatch();
  const link = await j(await call("POST", "/v1/history/link", { token }));
  assert.equal((await j(await call("GET", `/v1/history/link/${link.code}`, { token }))).status, "waiting");
  const realNow = Date.now;
  Date.now = () => realNow() + 301_000;
  try {
    assert.equal((await j(await call("GET", `/v1/history/link/${link.code}`, { token }))).status, "expired");
    assert.equal((await call("POST", "/history/api/signin", { json: { code: link.code }, headers: SAME })).status, 410);
  } finally { Date.now = realNow; }
});

test("history: the phone page lists, searches, filters, renames, exports and deletes", async () => {
  const token = await pairNewWatch();
  await transcribeOnce(token);
  await liveOnce(token);
  await liveOnce(token);
  const { cookie } = await signInPhone(token);

  const all = await j(await call("GET", "/history/api/items", { cookie }));
  assert.deepEqual(all.counts, { all: 2, live: 1, transcribe: 1 });
  assert.equal(all.items[0].kind, "live", "newest first");
  assert.equal(all.device, "Watch");

  const live = await j(await call("GET", "/history/api/items?kind=live", { cookie }));
  assert.equal(live.items.length, 1);
  assert.equal(live.counts.all, 2, "counts ignore the kind filter");

  const found = await j(await call("GET", "/history/api/items?q=EGGS", { cookie }));
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0].title, "Shopping list");
  const deep = await j(await call("GET", "/history/api/items?q=uh%20eggs", { cookie }));
  assert.match(deep.items[0].match, /uh eggs/, "a match only in the original shows an excerpt");
  assert.equal((await j(await call("GET", "/history/api/items?q=100%25", { cookie }))).items.length, 0, "% is literal");

  const id = all.items[1].id;
  assert.equal((await call("POST", `/history/api/items/${id}/rename`, { cookie, json: { title: "Groceries" }, headers: { origin: ORIGIN } })).status, 200);
  assert.equal((await j(await call("GET", `/history/api/items/${id}`, { cookie }))).title, "Groceries");

  const exp = await j(await call("POST", "/history/api/export", { cookie, json: {}, headers: { origin: ORIGIN } }));
  assert.equal(exp.items.length, 2);
  assert.equal(exp.items[0].chat.length, 2);

  const del = await j(await call("POST", "/history/api/delete", { cookie, json: { ids: [id] }, headers: { origin: ORIGIN } }));
  assert.equal(del.deleted, 1);
  assert.equal((await j(await call("GET", "/v1/history", { token }))).items.length, 1, "gone from the watch too");
});

test("history: each watch sees only its own history", async () => {
  const a = await pairNewWatch();
  const b = await pairNewWatch();
  const t = await transcribeOnce(a);
  const { cookie } = await signInPhone(b);
  assert.equal((await j(await call("GET", "/history/api/items", { cookie }))).items.length, 0);
  assert.equal((await call("GET", `/history/api/items/${t.history_id}`, { cookie })).status, 404);
  assert.equal((await call("GET", `/v1/history/${t.history_id}`, { token: b })).status, 404);
  assert.equal((await call("DELETE", `/v1/history/${t.history_id}`, { token: b })).status, 404);
  assert.equal((await j(await call("POST", "/history/api/delete", { cookie, json: { ids: [t.history_id] }, headers: { origin: ORIGIN } }))).deleted, 0);
  assert.equal((await call("GET", `/v1/history/${t.history_id}`, { token: a })).status, 200);
});

test("history: changes from another site or without a cookie are refused", async () => {
  const token = await pairNewWatch();
  const { cookie } = await signInPhone(token);
  assert.equal((await call("POST", "/history/api/delete-all", { cookie, json: {}, headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await call("POST", "/history/api/delete-all", { cookie, body: "{}", type: "text/plain" })).status, 415);
  assert.equal((await call("GET", "/history/api/items")).status, 401);
  assert.equal((await call("GET", "/history/api/items", { cookie: "__Host-pocket_ai_session=madeupmadeupmadeupmadeupmadeup" })).status, 401);
});

test("history: the watch can sign a phone out, and the phone can sign itself out", async () => {
  const token = await pairNewWatch();
  const p1 = await signInPhone(token);
  const p2 = await signInPhone(token);
  const s = await j(await call("GET", "/history/api/settings", { cookie: p1.cookie }));
  assert.equal(s.phones.length, 2);
  assert.equal(s.phones.filter((p: any) => p.self).length, 1);
  const other = s.phones.find((p: any) => !p.self).id;
  assert.equal((await call("DELETE", `/v1/history/phones/${other}`, { token })).status, 200);
  assert.equal((await call("GET", "/history/api/items", { cookie: p2.cookie })).status, 401);
  const out = await call("POST", "/history/api/signout", { cookie: p1.cookie, json: {}, headers: { origin: ORIGIN } });
  assert.match(out.headers.get("set-cookie")!, /Max-Age=0/);
  assert.equal((await call("GET", "/history/api/items", { cookie: p1.cookie })).status, 401);
});

test("history: nightly clean-up deletes items past each watch's auto-delete setting", async () => {
  const a = await pairNewWatch();
  const b = await pairNewWatch();
  await transcribeOnce(a);
  await transcribeOnce(b);
  await call("POST", "/v1/history/settings", { token: b, json: { keep_days: 0 } }); // never
  const later = Date.now() + 31 * 86_400_000;
  const { cleanUp } = await import("../src/history.ts");
  assert.deepEqual(await cleanUp(env, Date.now()), { items: 0 });
  assert.deepEqual(await cleanUp(env, later), { items: 1 });
  assert.equal((await j(await call("GET", "/v1/history", { token: a }))).items.length, 0);
  assert.equal((await j(await call("GET", "/v1/history", { token: b }))).items.length, 1);
  await worker.scheduled!({} as any, env); // the cron entry point runs
});

test("history: unpairing a watch deletes its history and signs its phones out", async () => {
  const token = await pairNewWatch();
  await transcribeOnce(token);
  const { cookie } = await signInPhone(token);
  await call("DELETE", "/v1/device", { token });
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM items").get().n, 0);
  assert.equal((await call("GET", "/history/api/items", { cookie })).status, 401);
});

test("history: Delete all from the watch", async () => {
  const token = await pairNewWatch();
  await transcribeOnce(token);
  await transcribeOnce(token);
  assert.equal((await j(await call("DELETE", "/v1/history", { token }))).deleted, 2);
});

// ---------- Memo app: Bearer sessions and owner sign-in ----------

const APP = { "user-agent": "Memo/1.0 CFNetwork Darwin" }; // a native app sends no Origin

test("app: QR sign-in with app:true returns a Bearer token instead of a cookie", async () => {
  const token = await pairNewWatch();
  const t = await transcribeOnce(token);
  const link = await j(await call("POST", "/v1/history/link", { token, json: { item: t.history_id } }));
  const r = await call("POST", "/history/api/signin", { json: { code: link.code, app: true, label: "iPhone · Memo" }, headers: APP });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("set-cookie"), null);
  const s = await j(r);
  assert.match(s.token, /^pai_app_/);
  assert.equal(s.item, t.history_id);
  assert.equal(s.device.label, "Watch");
  assert.ok(s.expires > Date.now() + 29 * 86_400_000);

  const list = await j(await call("GET", "/history/api/items", { token: s.token }));
  assert.equal(list.items.length, 1);
  assert.equal((await call("POST", `/history/api/items/${t.history_id}/rename`, { token: s.token, json: { title: "Renamed" }, headers: APP })).status, 200);
  assert.equal((await j(await call("GET", `/history/api/items/${t.history_id}`, { token: s.token }))).title, "Renamed");
  // only the hash is stored
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM phones WHERE hash = ?").get(s.token).n, 0);
  // the watch lists it like any phone, and can sign it out
  const ws = await j(await call("GET", "/v1/history/settings", { token }));
  assert.equal(ws.phones[0].label, "iPhone · Memo");
  await call("DELETE", `/v1/history/phones/${ws.phones[0].id}`, { token });
  assert.equal((await call("GET", "/history/api/items", { token: s.token })).status, 401);
});

test("app: a watch token or a made-up app token can't read phone history", async () => {
  const token = await pairNewWatch();
  assert.equal((await call("GET", "/history/api/items", { token })).status, 401);
  assert.equal((await call("GET", "/history/api/items", { token: "pai_app_madeupmadeupmadeupmadeupmadeup" })).status, 401);
});

test("app: tokens stay good while used, and run out after 30 idle days", async () => {
  const token = await pairNewWatch();
  const s = await j(await call("POST", "/history/api/owner", { json: { key: GOOD_KEY }, headers: APP }));
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 25 * 86_400_000;
    assert.equal((await call("GET", "/history/api/items", { token: s.token })).status, 200); // slides
    Date.now = () => realNow() + 50 * 86_400_000;
    assert.equal((await call("GET", "/history/api/items", { token: s.token })).status, 200);
    Date.now = () => realNow() + 81 * 86_400_000;
    assert.equal((await call("GET", "/history/api/items", { token: s.token })).status, 401);
  } finally { Date.now = realNow; }
  void token;
});

test("owner: the Gemini key signs the app in without the watch, seeing every device", async () => {
  const a = await pairNewWatch();
  const b = await pairNewWatch();
  await transcribeOnce(a);
  await transcribeOnce(b);
  await transcribeOnce(b);
  const r = await call("POST", "/history/api/owner", { json: { key: ` ${GOOD_KEY} `, label: "iPhone · Memo" }, headers: APP });
  assert.equal(r.status, 200);
  const s = await j(r);
  assert.match(s.token, /^pai_app_/);
  assert.equal(s.device.id, "*");
  assert.equal(s.set_up, false);
  assert.equal(s.watches.length, 2);
  assert.equal(s.watches[0].items, 2, "most recently used first");
  const list = await j(await call("GET", "/history/api/items", { token: s.token }));
  assert.equal(list.items.length, 3, "items from both watches");
  assert.equal(new Set(list.items.map((i: any) => i.source)).size, 2, "each item says which watch made it");
  // a watch still sees only its own
  assert.equal((await j(await call("GET", "/v1/history", { token: b }))).total, 2);
  // the app can rename and delete any of them
  const one = list.items[0].id;
  assert.equal((await call("POST", `/history/api/items/${one}/rename`, { token: s.token, json: { title: "Mine" }, headers: APP })).status, 200);
  assert.equal((await j(await call("POST", "/history/api/delete", { token: s.token, json: { ids: [one] }, headers: APP }))).deleted, 1);
  // a watch still sees only its own
});

test("owner: with a device, the session is for that watch only", async () => {
  const a = await pairNewWatch();
  const b = await pairNewWatch();
  await transcribeOnce(b);
  await transcribeOnce(b);
  await transcribeOnce(a);
  const all = await j(await call("POST", "/history/api/owner", { json: { key: GOOD_KEY }, headers: APP }));
  const bWatch = all.watches.find((w: any) => w.items === 2);
  const s = await j(await call("POST", "/history/api/owner", { json: { key: GOOD_KEY, device: bWatch.id }, headers: APP }));
  assert.equal(s.device.id, bWatch.id);
  assert.equal((await j(await call("GET", "/history/api/items", { token: s.token }))).items.length, 2);
  assert.equal((await call("POST", "/history/api/owner", { json: { key: GOOD_KEY, device: "nosuchwatch" }, headers: APP })).status, 404);
  // a one-watch session can't use the AI
  assert.equal((await call("POST", "/v1/transcribe", { body: wav(), type: "audio/wav", token: s.token })).status, 403);
});

test("owner: wrong keys are refused and limited per address and overall", async () => {
  await pairNewWatch();
  const tryKey = (key: string, ip = "198.51.100.7") =>
    call("POST", "/history/api/owner", { json: { key }, headers: { ...APP, "cf-connecting-ip": ip } });
  for (let i = 0; i < 5; i++) assert.equal((await tryKey(OTHER_KEY)).status, 401);
  const blocked = await tryKey(GOOD_KEY);
  assert.equal(blocked.status, 429, "even the right key waits once blocked");
  assert.match((await j(blocked)).message, /15 minutes/);
  assert.equal((await tryKey(GOOD_KEY, "203.0.113.9")).status, 200, "another address is fine");
  // raw addresses aren't stored
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM attempts WHERE key LIKE '%198.51%'").get().n, 0);

  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 16 * 60_000;
    assert.equal((await tryKey(GOOD_KEY)).status, 200, "the window runs out");
    // 30 wrong keys an hour from many addresses blocks everyone for a while
    for (let i = 0; i < 25; i++) await tryKey(OTHER_KEY, `192.0.2.${i}`);
    assert.equal((await tryKey(GOOD_KEY, "203.0.113.50")).status, 429);
  } finally { Date.now = realNow; }
});

test("owner: a fresh Worker with no watch is set up by the app with the first good key", async () => {
  // a key Google rejects is refused (and counted as a wrong try)
  const bad = await call("POST", "/history/api/owner", { json: { key: "AIzaNOPEnopeNOPEnopeNOPE0000" }, headers: APP });
  assert.equal(bad.status, 401);
  assert.equal(await env.KV.get("cfg:gemini_key"), null);
  const r = await j(await call("POST", "/history/api/owner", { json: { key: GOOD_KEY, label: "iPhone · Memo" }, headers: APP }));
  assert.equal(r.set_up, true);
  assert.deepEqual(r.watches, []);
  assert.equal(await env.KV.get("cfg:gemini_key"), GOOD_KEY);
  // after that, only the same key works, and a watch pairs with it as usual
  assert.equal((await call("POST", "/history/api/owner", { json: { key: OTHER_KEY }, headers: APP })).status, 401);
  const again = await j(await call("POST", "/history/api/owner", { json: { key: GOOD_KEY }, headers: APP }));
  assert.equal(again.set_up, false);
  const watch = await pairNewWatch();
  await transcribeOnce(watch);
  assert.equal((await j(await call("GET", "/history/api/items", { token: r.token }))).items.length, 1, "the watch's items show in the app");
});

test("app: an owner session transcribes and chats without a watch, saved to the shared history", async () => {
  const s = await j(await call("POST", "/history/api/owner", { json: { key: GOOD_KEY, label: "iPhone · Memo" }, headers: APP }));
  const st = await call("GET", "/v1/status", { token: s.token });
  assert.equal(st.status, 200);
  const t = await j(await call("POST", "/v1/transcribe", { body: wav(), type: "audio/wav", token: s.token }));
  assert.equal(t.clean, "Milk, eggs.");
  assert.ok(t.history_id);
  const l1 = await j(await call("POST", "/v1/live", { body: wav(), type: "audio/wav", token: s.token }));
  const l2 = await j(await call("POST", "/v1/live", { body: wav(), type: "audio/wav", token: s.token }));
  assert.equal(l1.history_id, l2.history_id, "turns append to one chat");
  assert.equal((await call("POST", "/v1/speak", { token: s.token, json: { text: "Hi" } })).headers.get("content-type"), "audio/wav");
  assert.equal((await call("DELETE", "/v1/live", { token: s.token })).status, 200);

  const list = await j(await call("GET", "/history/api/items", { token: s.token }));
  assert.equal(list.items.length, 2);
  assert.ok(list.items.every((i: any) => i.source.startsWith("app:")));
  const chat = await j(await call("GET", `/history/api/items/${l1.history_id}`, { token: s.token }));
  assert.equal(chat.chat.length, 2);
  // the Mac's cloned session sees the same items
  const mac = await j(await call("POST", "/history/api/clone", { token: s.token, json: { label: "Mac · Memo" }, headers: APP }));
  assert.equal((await j(await call("GET", "/history/api/items", { token: mac.token }))).items.length, 2);
  // watch-only endpoints stay closed to the app
  assert.equal((await call("GET", "/v1/history", { token: s.token })).status, 404);
  assert.equal((await call("DELETE", "/v1/device", { token: s.token })).status, 404);
  // signed out: no more AI
  await call("POST", "/history/api/signout", { token: s.token, json: {}, headers: APP });
  assert.equal((await call("POST", "/v1/transcribe", { body: wav(), type: "audio/wav", token: s.token })).status, 401);
  // the items stay
  assert.equal((await j(await call("GET", "/history/api/items", { token: mac.token }))).items.length, 2);
});

test("app: the owner's settings apply to the app's own items, not to a watch's", async () => {
  const watch = await pairNewWatch();
  const s = await j(await call("POST", "/history/api/owner", { json: { key: GOOD_KEY }, headers: APP }));
  await call("POST", "/history/api/settings", { token: s.token, json: { save: false }, headers: APP });
  const t = await j(await call("POST", "/v1/transcribe", { body: wav(), type: "audio/wav", token: s.token }));
  assert.equal(t.history_id, null, "the app's saving is off");
  assert.ok((await transcribeOnce(watch)).history_id, "the watch keeps its own setting");
  // auto-delete: the app's items follow the owner's keep_days
  await call("POST", "/history/api/settings", { token: s.token, json: { save: true, keep_days: 7 }, headers: APP });
  await call("POST", "/v1/transcribe", { body: wav(), type: "audio/wav", token: s.token });
  const { cleanUp } = await import("../src/history.ts");
  const r = await cleanUp(env, Date.now() + 10 * 86_400_000);
  assert.equal(r.items, 1, "only the app's item is older than 7 days; the watch keeps 30");
});

test("app: the Mac clones the iPhone's session into its own, signed out separately", async () => {
  await pairNewWatch();
  const phone = await j(await call("POST", "/history/api/owner", { json: { key: GOOD_KEY, label: "iPhone · Memo" }, headers: APP }));
  const mac = await j(await call("POST", "/history/api/clone", { token: phone.token, json: { label: "Mac · Memo" }, headers: APP }));
  assert.match(mac.token, /^pai_app_/);
  assert.notEqual(mac.token, phone.token);
  const s = await j(await call("GET", "/history/api/settings", { token: mac.token }));
  assert.deepEqual(s.phones.map((p: any) => p.label).sort(), ["Mac · Memo", "iPhone · Memo"]);
  assert.equal(s.phones.find((p: any) => p.self).label, "Mac · Memo");
  await call("POST", "/history/api/signout", { token: mac.token, json: {}, headers: APP });
  assert.equal((await call("GET", "/history/api/items", { token: mac.token })).status, 401);
  assert.equal((await call("GET", "/history/api/items", { token: phone.token })).status, 200);
  // a browser cookie can't clone
  const { cookie } = await signInPhone((await pairNewWatch()));
  assert.equal((await call("POST", "/history/api/clone", { cookie, json: {}, headers: { origin: ORIGIN } })).status, 403);
});

test("app: labels are cleaned up", async () => {
  const { appLabel } = await import("../src/history.ts");
  assert.equal(appLabel("iPhone · Memo"), "iPhone · Memo");
  assert.equal(appLabel("<script>alert(1)</script>"), "scriptalert(1)script");
  assert.equal(appLabel(""), "Memo");
  assert.equal(appLabel("x".repeat(99)).length, 40);
});

// ---------- Memo app: managing watches with the owner session ----------

const owner = async () => (await j(await call("POST", "/history/api/owner", { json: { key: GOOD_KEY, label: "iPhone · Memo" }, headers: APP }))).token as string;

test("watches: the app approves a watch's setup code, no key pasted", async () => {
  await pairNewWatch(); // the Worker has its key
  const s = await owner();
  const start = await j(await call("POST", "/v1/pair/start"));
  const claim = () => call("POST", "/v1/pair/claim", { json: { code: start.code, secret: start.secret } });
  assert.equal((await claim()).status, 202);
  const r = await call("POST", "/history/api/watches/pair", { token: s, json: { code: start.code, label: "  Kitchen\nwatch  " }, headers: APP });
  assert.equal(r.status, 200);
  const d = (await j(r)).device;
  assert.equal(d.label, "Kitchen watch");
  const done = await j(await claim());
  assert.equal(done.status, "done");
  assert.match(done.token, /^pai_dev_/);
  // the new watch works and is listed
  const t = await transcribeOnce(done.token);
  assert.ok(t.history_id);
  const list = (await j(await call("GET", "/history/api/watches", { token: s }))).watches;
  assert.equal(list.length, 2);
  assert.equal(list[0].id, d.id, "most recently used first");
  assert.equal(list[0].items, 1);
  // the code is used up
  assert.equal((await call("POST", "/history/api/watches/pair", { token: s, json: { code: start.code }, headers: APP })).status, 410);
});

test("watches: only an owner session may pair, and never a settings-mode code", async () => {
  const watch = await pairNewWatch();
  const start = await j(await call("POST", "/v1/pair/start"));
  // a one-watch session
  const all = await j(await call("POST", "/history/api/owner", { json: { key: GOOD_KEY }, headers: APP }));
  const one = await j(await call("POST", "/history/api/owner", { json: { key: GOOD_KEY, device: all.watches[0].id }, headers: APP }));
  assert.equal((await call("POST", "/history/api/watches/pair", { token: one.token, json: { code: start.code }, headers: APP })).status, 403);
  assert.equal((await call("GET", "/history/api/watches", { token: one.token })).status, 403);
  // no session, or a watch token
  assert.equal((await call("POST", "/history/api/watches/pair", { json: { code: start.code }, headers: APP })).status, 401);
  assert.equal((await call("POST", "/history/api/watches/pair", { token: watch, json: { code: start.code }, headers: APP })).status, 401);
  // made-up code
  assert.equal((await call("POST", "/history/api/watches/pair", { token: all.token, json: { code: "000000" }, headers: APP })).status, 410);
  // a paired watch's Configure › Change key
  const settings = await j(await call("POST", "/v1/pair/start", { token: watch }));
  assert.equal(settings.settings, true);
  assert.equal((await call("POST", "/history/api/watches/pair", { token: all.token, json: { code: settings.code }, headers: APP })).status, 409);
  // the original code still waits
  assert.equal((await call("POST", "/v1/pair/claim", { json: { code: start.code, secret: start.secret } })).status, 202);
});

test("watches: rename, and unpair keeps the watch's items", async () => {
  const watch = await pairNewWatch();
  await transcribeOnce(watch);
  const s = await owner();
  const id = (await j(await call("GET", "/history/api/watches", { token: s }))).watches[0].id;
  // a phone signed in through the watch's QR
  const link = await j(await call("POST", "/v1/history/link", { token: watch, json: {} }));
  const phone = await j(await call("POST", "/history/api/signin", { json: { code: link.code, app: true }, headers: APP }));

  const ren = await j(await call("POST", `/history/api/watches/${id}/rename`, { token: s, json: { label: "Desk" }, headers: APP }));
  assert.equal(ren.device.label, "Desk");
  assert.equal((await j(await call("GET", "/history/api/watches", { token: s }))).watches[0].label, "Desk");
  assert.equal((await call("GET", "/v1/status", { token: watch })).status, 200, "renaming doesn't unpair");

  assert.equal((await call("POST", `/history/api/watches/${id}/unpair`, { token: s, headers: APP, json: {} })).status, 200);
  assert.equal((await call("GET", "/v1/status", { token: watch })).status, 401);
  assert.equal((await call("GET", "/history/api/items", { token: phone.token })).status, 401, "its phones are signed out");
  assert.equal((await j(await call("GET", "/history/api/items", { token: s }))).items.length, 1, "its items stay");
  assert.equal((await j(await call("GET", "/history/api/watches", { token: s }))).watches.length, 0);
  assert.equal((await call("POST", `/history/api/watches/${id}/unpair`, { token: s, headers: APP, json: {} })).status, 404);
  assert.equal((await call("POST", `/history/api/watches/${id}/rename`, { token: s, json: { label: "x" }, headers: APP })).status, 404);
});

// ---------- re-pairing the same watch (hardware id) ----------

const HW = "0123456789abcdef0123456789abcdef";
const HW2 = "fedcba9876543210fedcba9876543210";
const tokKeys = () => [...env.KV.m.keys()].filter((k: string) => k.startsWith("tok:"));
const metaOf = (id: string) => [...env.KV.m.values()].map((e: any) => e.meta).find((m: any) => m?.id === id);

/** Pairs through the setup page (pasting the key), with `body` sent to /v1/pair/start. */
async function pairOnPage(body?: unknown): Promise<string> {
  const start = await j(await call("POST", "/v1/pair/start", body === undefined ? {} : { json: body }));
  assert.equal((await call("POST", `/s/${start.code}`, { json: { key: GOOD_KEY } })).status, 200);
  return (await j(await call("POST", "/v1/pair/claim", { json: { code: start.code, secret: start.secret } }))).token;
}

/** Pairs through Memo's owner session, with `body` sent to /v1/pair/start. */
async function pairInMemo(s: string, body: unknown, label = "My watch"): Promise<{ token: string; reply: any }> {
  const start = await j(await call("POST", "/v1/pair/start", { json: body }));
  const r = await call("POST", "/history/api/watches/pair", { token: s, json: { code: start.code, label }, headers: APP });
  assert.equal(r.status, 200);
  const reply = await j(r);
  const token = (await j(await call("POST", "/v1/pair/claim", { json: { code: start.code, secret: start.secret } }))).token;
  return { token, reply };
}

test("re-pair: the same hw keeps the watch's id, name and items; the old token stops working", async () => {
  await pairNewWatch(); // the Worker has its key (a watch with no hw)
  const s = await owner();
  const first = await pairInMemo(s, { hw: HW }, "Probal's DasOrb");
  assert.equal(first.reply.replaced, false);
  const id = first.reply.device.id;
  await transcribeOnce(first.token);
  // renamed in Memo before the re-pair
  await call("POST", `/history/api/watches/${id}/rename`, { token: s, json: { label: "Desk" }, headers: APP });

  const second = await pairInMemo(s, { hw: HW }, "Something else");
  assert.equal(second.reply.replaced, true);
  assert.deepEqual(second.reply.device, { id, label: "Desk" }, "same id, and the rename survives");
  assert.equal(tokKeys().length, 2, "one entry for this watch, one for the first watch");
  assert.equal(metaOf(id).hw, HW);
  assert.equal((await call("GET", "/v1/status", { token: first.token })).status, 401);
  assert.equal((await call("GET", "/v1/status", { token: second.token })).status, 200);
  // its items in D1 are still its own
  assert.equal((await j(await call("GET", "/v1/history", { token: second.token }))).total, 1);
  const w = (await j(await call("GET", "/history/api/watches", { token: s }))).watches.find((x: any) => x.id === id);
  assert.equal(w.items, 1);
  assert.equal(w.label, "Desk");
});

test("re-pair: the setup page (pasting the key) also keeps the id", async () => {
  const a = await pairOnPage({ hw: HW });
  const s = await owner();
  const id = (await j(await call("GET", "/history/api/watches", { token: s }))).watches[0].id;
  await transcribeOnce(a);
  const b = await pairOnPage({ hw: HW });
  const list = (await j(await call("GET", "/history/api/watches", { token: s }))).watches;
  assert.equal(list.length, 1);
  assert.equal(list[0].id, id);
  assert.equal(list[0].items, 1);
  assert.equal((await call("GET", "/v1/status", { token: a })).status, 401);
  assert.equal((await j(await call("GET", "/v1/history", { token: b }))).total, 1);
});

test("re-pair: with several matches the newest wins", async () => {
  await pairNewWatch();
  // two old entries with the same hw (made before this fix could merge them)
  env.KV.m.set("tok:old1", { v: "1", meta: { id: "oldOne", label: "Old", created: "2026-12-13T20:25:00.000Z", hw: HW } });
  env.KV.m.set("tok:old2", { v: "1", meta: { id: "newOne", label: "New", created: "2026-12-14T04:19:00.000Z", hw: HW } });
  const s = await owner();
  const { reply } = await pairInMemo(s, { hw: HW });
  assert.deepEqual(reply.device, { id: "newOne", label: "New" });
  assert.ok(env.KV.m.has("tok:old1"));
  assert.ok(!env.KV.m.has("tok:old2"));
  assert.equal(metaOf("newOne").created, "2026-12-14T04:19:00.000Z", "the pairing date stays");
});

test("re-pair: a different hw, or none, is a new watch", async () => {
  await pairNewWatch();
  const s = await owner();
  const a = await pairInMemo(s, { hw: HW });
  const b = await pairInMemo(s, { hw: HW2 });
  const c = await pairInMemo(s, {});
  assert.equal(b.reply.replaced, false);
  assert.equal(c.reply.replaced, false);
  assert.equal(new Set([a.reply.device.id, b.reply.device.id, c.reply.device.id]).size, 3);
  assert.equal(metaOf(c.reply.device.id).hw, undefined);
  for (const t of [a, b, c]) assert.equal((await call("GET", "/v1/status", { token: t.token })).status, 200);
  // a pair/start with no body, or bad JSON, still works
  const none = await pairOnPage();
  assert.match(none, /^pai_dev_/);
  const bad = await call("POST", "/v1/pair/start", { body: "{not json", type: "application/json" });
  assert.equal(bad.status, 200);
  assert.equal(tokKeys().length, 5);
});

test("re-pair: an invalid hw is ignored", async () => {
  await pairNewWatch();
  const s = await owner();
  for (const hw of [HW.slice(1), HW + "0", HW.toUpperCase(), "g".repeat(32), 12345, null]) {
    const first = await pairInMemo(s, { hw });
    const again = await pairInMemo(s, { hw });
    assert.equal(again.reply.replaced, false, String(hw));
    assert.notEqual(again.reply.device.id, first.reply.device.id);
    assert.equal(metaOf(first.reply.device.id).hw, undefined);
  }
});

test("re-pair: X-Watch-HW on /v1/status saves hw once, then costs no KV write", async () => {
  const token = await pairNewWatch(); // old firmware: no hw
  let writes = 0;
  const put = env.KV.put.bind(env.KV);
  env.KV.put = async (...a: any[]) => { writes++; return put(...a); };
  const id = [...env.KV.m.values()].find((e: any) => e.meta)!.meta.id;
  assert.equal((await call("GET", "/v1/status", { token, headers: { "x-watch-hw": "NOT-VALID" } })).status, 200);
  assert.equal(writes, 0);
  assert.equal((await call("GET", "/v1/status", { token, headers: { "x-watch-hw": HW } })).status, 200);
  assert.equal(writes, 1);
  assert.equal(metaOf(id).hw, HW);
  assert.equal((await call("GET", "/v1/status", { token, headers: { "x-watch-hw": HW } })).status, 200);
  assert.equal((await call("GET", "/v1/status", { token, headers: { "x-watch-hw": HW2 } })).status, 200);
  assert.equal(writes, 1, "a watch that has hw is never written again");
  assert.equal(metaOf(id).hw, HW);
  // and now a re-pair finds it
  const s = await owner();
  const { reply } = await pairInMemo(s, { hw: HW });
  assert.equal(reply.device.id, id);
});

test("re-pair: settings mode saves hw on a paired watch that has none", async () => {
  const token = await pairNewWatch();
  const id = [...env.KV.m.values()].find((e: any) => e.meta)!.meta.id;
  const r = await j(await call("POST", "/v1/pair/start", { token, json: { hw: HW } }));
  assert.equal(r.settings, true);
  assert.equal(metaOf(id).hw, HW);
  // the settings page's device list doesn't show it
  const devices = (await j(await call("GET", `/s/${r.code}/devices`))).devices;
  assert.deepEqual(Object.keys(devices[0]).sort(), ["created", "id", "label", "self"]);
});

test("re-pair: DELETE /v1/device?keep=1 keeps the history; without keep it goes", async () => {
  const a = await pairOnPage({ hw: HW });
  await transcribeOnce(a);
  const { cookie } = await signInPhone(a);
  assert.equal((await call("DELETE", "/v1/device?keep=1", { token: a })).status, 200);
  assert.equal((await call("GET", "/v1/status", { token: a })).status, 401);
  assert.equal((await call("GET", "/history/api/items", { cookie })).status, 401, "its phones are signed out");
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM items").get().n, 1);
  // the owner still sees it, and the watch is no longer listed (no duplicate when it pairs again)
  const s = await owner();
  assert.equal((await j(await call("GET", "/history/api/items", { token: s }))).items.length, 1);
  assert.equal((await j(await call("GET", "/history/api/watches", { token: s }))).watches.length, 0);
  // a plain unpair deletes the history as before
  const b = await pairOnPage({ hw: HW });
  await transcribeOnce(b);
  assert.equal((await call("DELETE", "/v1/device", { token: b })).status, 200);
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM items").get().n, 1, "only the kept item is left");
});

test("live prompt uses ASSISTANT_NAME, with a default", async () => {
  const { livePrompt } = await import("../src/gemini.ts");
  assert.match(livePrompt({}), /^You are Pocket AI, /);
  assert.match(livePrompt({ ASSISTANT_NAME: "DasOrb" }), /^You are DasOrb, /);
  assert.match(livePrompt({ ASSISTANT_NAME: "  " }), /^You are Pocket AI, /);
});
