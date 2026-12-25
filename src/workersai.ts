// The free backup: Cloudflare Workers AI (Whisper for speech-to-text, a small
// Llama for cleanup and replies, Aura for speech). Used only when Gemini
// is out of quota or down. Same answers shape, so the watch can't tell.

import { HttpError, type Env } from "./env.ts";
import { fromBase64, isWav, toBase64 } from "./audio.ts";
import { livePrompt, type LiveProgress, type LiveReply, type Transcript } from "./gemini.ts";
import type { Turn } from "./store.ts";
import { isNoSpeech } from "./speech.ts";
import { contextPrompt, withForecast, type LiveContext } from "./weather.ts";

function ai(env: Env): Ai {
  if (!env.AI) throw new HttpError(503, "no_backup", "The Workers AI backup isn't set up.");
  return env.AI;
}

async function stt(env: Env, wav: Uint8Array, lang?: string): Promise<string> {
  const r: any = await ai(env).run(env.FALLBACK_STT as any, { audio: toBase64(wav), ...(lang ? { language: lang } : {}) } as any);
  return String(r?.text ?? "").trim();
}

async function chat(env: Env, system: string, messages: { role: string; content: string }[]): Promise<string> {
  const r: any = await ai(env).run(env.FALLBACK_LLM as any, {
    messages: [{ role: "system", content: system }, ...messages],
    max_tokens: 600,
  } as any);
  return String(r?.response ?? "").trim();
}

export async function transcribe(env: Env, wav: Uint8Array, lang?: string): Promise<Transcript> {
  const original = await stt(env, wav, lang);
  // No speech: skip the cleanup model, which would otherwise make something up.
  if (isNoSpeech(original)) return { title: "", original, clean: "" };
  const out = await chat(
    env,
    "Clean up a voice-note transcript. Remove filler words, false starts and repeats. Fix punctuation " +
      "and capitalisation. Do not add, summarise or answer anything. If the transcript is empty or has no " +
      "real words, reply with nothing at all; never invent content. Otherwise reply in exactly this format:\n" +
      "TITLE: <2 to 5 word title>\n<cleaned text>",
    [{ role: "user", content: original }],
  );
  const m = /^\s*TITLE:\s*(.+)\n([\s\S]*)$/i.exec(out);
  return m ? { title: m[1].trim(), original, clean: m[2].trim() || original } : { title: "", original, clean: out || original };
}

/** `weather`: Gemini already heard the question and the forecast is here, so only the wording is left. */
export async function live(env: Env, wav: Uint8Array, history: Turn[], ctx: LiveContext, weather: LiveProgress["weather"], lang?: string): Promise<LiveReply> {
  const heard = weather?.heard ?? (await stt(env, wav, lang));
  if (!heard) return { heard: "", reply: "Sorry, I didn't catch that." };
  const msgs = history.map((t) => ({ role: t.role === "model" ? "assistant" : "user", content: t.text }));
  msgs.push({ role: "user", content: weather ? withForecast(heard, weather.forecast) : heard });
  // The small model isn't reliable at asking for a lookup, so without a forecast it says it can't check.
  return { heard, reply: await chat(env, livePrompt(env) + contextPrompt(ctx, weather ? "answer" : "none"), msgs) };
}

/** Returns audio bytes and their type. Asks for WAV; Aura may still send MP3. */
export async function speak(env: Env, text: string): Promise<{ bytes: Uint8Array; type: string }> {
  const r: any = await ai(env).run(env.FALLBACK_TTS as any, {
    text,
    speaker: env.FALLBACK_VOICE,
    encoding: "linear16",
    container: "wav",
    sample_rate: 24000,
  } as any);
  const bytes = r instanceof ReadableStream ? new Uint8Array(await new Response(r).arrayBuffer())
    : r instanceof Uint8Array ? r
    : r instanceof ArrayBuffer ? new Uint8Array(r)
    : typeof r?.audio === "string" ? fromBase64(r.audio)
    : null;
  if (!bytes) throw new HttpError(502, "backup_error", "The backup voice sent nothing.");
  return { bytes, type: isWav(bytes) ? "audio/wav" : "audio/mpeg" };
}
