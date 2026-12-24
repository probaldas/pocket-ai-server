// Google Gemini over plain REST (generateContent). No SDK, so the Worker stays tiny.

import { HttpError, type Env } from "./env.ts";
import { fromBase64, isWav, pcmToWav, rateFromMime, toBase64 } from "./audio.ts";
import type { Turn } from "./store.ts";
import { WEATHER_TOOL, contextPrompt, getWeather, type LiveContext } from "./weather.ts";

/** Gemini said no for a reason the backup can cover (out of quota, overloaded, down). */
export class GeminiUnavailable extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const base = (env: Env) => (env.GEMINI_BASE || "https://generativelanguage.googleapis.com").replace(/\/$/, "");

async function call(env: Env, key: string, model: string, body: unknown): Promise<any> {
  let res: Response;
  const t0 = Date.now();
  try {
    res = await fetch(`${base(env)}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw new GeminiUnavailable(0, `Couldn't reach Gemini: ${(e as Error).message}`);
  }
  if (res.ok) {
    const out: any = await res.json();
    // Timing and token counts only (no content), to spot slow calls and hidden "thinking".
    const u = out?.usageMetadata ?? {};
    console.log(`gemini ${model} ${Date.now() - t0}ms in=${u.promptTokenCount ?? "?"} out=${u.candidatesTokenCount ?? "?"} thoughts=${u.thoughtsTokenCount ?? 0}`);
    return out;
  }
  const detail = await res.text().catch(() => "");
  console.log(`gemini ${model} ${res.status}: ${detail.slice(0, 300)}`);
  if (res.status === 429 || res.status >= 500) throw new GeminiUnavailable(res.status, "Gemini is busy or out of free requests for today.");
  if (res.status === 400 && /API key/i.test(detail)) throw new HttpError(502, "bad_key", "Gemini rejected the saved key. Change it in AI › Configure.");
  if (res.status === 403) throw new HttpError(502, "bad_key", "Gemini rejected the saved key. Change it in AI › Configure.");
  if (res.status === 404) throw new HttpError(502, "bad_model", `Gemini doesn't know the model "${model}". Update wrangler.toml.`);
  throw new HttpError(502, "gemini_error", `Gemini error ${res.status}.`);
}

function textOf(resp: any): string {
  const parts: any[] = resp?.candidates?.[0]?.content?.parts ?? [];
  return parts.map((p) => p.text ?? "").join("").trim();
}

function parseJson<T>(resp: any): T {
  const t = textOf(resp);
  try {
    return JSON.parse(t) as T;
  } catch {
    // Some models wrap JSON in ```fences``` despite being asked not to.
    const m = /\{[\s\S]*\}/.exec(t);
    try {
      if (m) return JSON.parse(m[0]) as T;
    } catch { /* the parser's message quotes the answer, so it must not reach the logs */ }
    throw new HttpError(502, "gemini_error", "Gemini sent an unreadable answer.");
  }
}

/** Is this a working key? Lists models, which is free and doesn't use quota. */
export async function checkKey(env: Env, key: string): Promise<boolean> {
  try {
    const res = await fetch(`${base(env)}/v1beta/models?pageSize=1`, { headers: { "x-goog-api-key": key } });
    return res.ok;
  } catch {
    return false;
  }
}

const audioPart = (wav: Uint8Array) => ({ inlineData: { mimeType: "audio/wav", data: toBase64(wav) } });

export interface Transcript {
  title: string;
  original: string;
  clean: string;
}

export async function transcribe(env: Env, key: string, model: string, wav: Uint8Array, lang?: string): Promise<Transcript> {
  const resp = await call(env, key, model, {
    systemInstruction: {
      parts: [{
        text:
          "You transcribe voice notes recorded on a watch. Return JSON only.\n" +
          "original: the exact words spoken, including filler words like um and uh.\n" +
          "clean: the same text with fillers, false starts and repeats removed, correct punctuation and " +
          "capitalisation, and paragraph breaks. Do not add, summarise or answer anything.\n" +
          "title: a 2 to 5 word title.\n" +
          "If there is no speech (silence, noise, music, or only sounds like um), return empty strings " +
          "for all three. Never guess or invent words: clean must only contain words that are in original, " +
          "so if original is empty, clean is empty too." +
          (lang ? ` The speaker is probably using language "${lang}".` : ""),
      }],
    },
    contents: [{ role: "user", parts: [audioPart(wav), { text: "Transcribe this recording." }] }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: { title: { type: "STRING" }, original: { type: "STRING" }, clean: { type: "STRING" } },
        required: ["title", "original", "clean"],
      },
    },
  });
  const r = parseJson<Partial<Transcript>>(resp);
  return { title: r.title ?? "", original: r.original ?? "", clean: r.clean ?? "" };
}

/** The Live chat instructions. ASSISTANT_NAME (wrangler.toml) sets the name it answers to. */
export const livePrompt = (env: Pick<Env, "ASSISTANT_NAME">) =>
  `You are ${env.ASSISTANT_NAME?.trim() || "Pocket AI"}, a voice assistant on a small device like a watch or a phone. ` +
  "Your reply is spoken through a small speaker and shown as captions, so answer in one to three short sentences " +
  "of plain text. No markdown, lists, emoji or URLs. Reply in the language the user speaks. If you didn't catch " +
  "what they said, say so briefly.";

export interface LiveReply {
  heard: string;
  reply: string;
  /** A short title for the conversation; asked for on the first turn only (for AI history). */
  title?: string;
}

const MAX_LOOKUPS = 3; // tool calls answered in one turn ("Paris or Rome?")

/**
 * One Live turn. A weather question takes two requests: Gemini asks for get_weather, the Worker runs it
 * and sends the result back. `spent.requests` counts the ones Gemini answered, also when a later one fails.
 */
export async function live(
  env: Env, key: string, model: string, wav: Uint8Array, history: Turn[], ctx: LiveContext, spent: { requests: number }, lang?: string,
): Promise<LiveReply> {
  const contents: { role: string; parts: any[] }[] = history.map((t) => ({ role: t.role, parts: [{ text: t.text }] }));
  const first = history.length === 0;
  const ask = `(Spoken question. If it is about the weather${ctx.location ? "" : " in a city I named"} and you have no get_weather result yet, call get_weather now. ` +
    `Otherwise put what I said in heard, your answer in reply${first ? ", and a 2 to 4 word title for this conversation in title" : ""}.)`;
  contents.push({ role: "user", parts: [audioPart(wav), { text: ask }] });
  const properties: Record<string, unknown> = { heard: { type: "STRING" }, reply: { type: "STRING" } };
  if (first) properties.title = { type: "STRING" };
  const request = {
    systemInstruction: { parts: [{ text: livePrompt(env) + (lang ? ` The user's language is probably "${lang}".` : "") + contextPrompt(ctx, true) }] },
    contents,
    tools: [WEATHER_TOOL],
    generationConfig: {
      temperature: 0.7,
      responseMimeType: "application/json",
      responseSchema: { type: "OBJECT", properties, required: ["heard", "reply"] },
    },
  };
  let resp = await call(env, key, model, request);
  spent.requests++;

  const turn = resp?.candidates?.[0]?.content;
  const calls: any[] = (turn?.parts ?? []).filter((p: any) => p.functionCall).map((p: any) => p.functionCall);
  if (calls.length) {
    const results = await Promise.all(calls.map(async (c, i) => ({
      functionResponse: {
        ...(c.id ? { id: c.id } : {}),
        name: c.name,
        response: c.name !== "get_weather" ? { error: "There is no such tool." }
          : i >= MAX_LOOKUPS ? { error: `Only ${MAX_LOOKUPS} places can be checked at once.` }
          : await getWeather(ctx, c.args?.city),
      },
    })));
    // The model's turn goes back exactly as it came: Gemini refuses it without its thoughtSignature.
    // One round only, so the second request may not call a tool again.
    resp = await call(env, key, model, {
      ...request, contents: [...contents, turn, { role: "user", parts: results }], toolConfig: { functionCallingConfig: { mode: "NONE" } },
    });
    spent.requests++;
  }
  const r = parseJson<Partial<LiveReply>>(resp);
  const out: LiveReply = { heard: r.heard ?? "", reply: r.reply ?? "" };
  if (first && r.title) out.title = r.title;
  return out;
}

/** Text to speech. Returns a WAV file (Gemini sends 24 kHz 16-bit PCM). */
export async function speak(env: Env, key: string, text: string, voice?: string): Promise<Uint8Array> {
  const resp = await call(env, key, env.MODEL_TTS, {
    contents: [{ role: "user", parts: [{ text }] }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice || env.TTS_VOICE } } },
    },
  });
  const part = (resp?.candidates?.[0]?.content?.parts ?? []).find((p: any) => p.inlineData?.data);
  if (!part) throw new HttpError(502, "gemini_error", "Gemini sent no audio.");
  const bytes = fromBase64(part.inlineData.data);
  return isWav(bytes) ? bytes : pcmToWav(bytes, rateFromMime(part.inlineData.mimeType ?? ""));
}
