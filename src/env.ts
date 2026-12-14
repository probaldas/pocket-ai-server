// The Worker's environment: bindings and settings from wrangler.toml.
// Like a Swift struct of dependencies that gets injected into every request.

export interface Env {
  KV: KVNamespace;
  AI?: Ai;
  ASSETS?: Fetcher;
  /** AI history (D1, Cloudflare's free SQLite). Optional: without it nothing is saved. */
  DB?: D1Database;

  /** Optional: set with `wrangler secret put GEMINI_API_KEY` instead of the setup page. */
  GEMINI_API_KEY?: string;
  /** Tests point this at a fake server. Defaults to Google's API. */
  GEMINI_BASE?: string;

  /** Optional, for the dashboard's Cloudflare section (secrets): an API token with only
   *  "Account Analytics: Read", and the account id it reads. */
  CF_API_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  /** Optional, for the dashboard's Gemini section (secret): the JSON key of a Google
   *  service account with only "Monitoring Viewer" in the Gemini key's project. */
  GCP_SERVICE_ACCOUNT?: string;
  /** Optional: read a different project than the service account's own. */
  GCP_PROJECT_ID?: string;

  /** Optional: the name the Live assistant answers to. Defaults to "Pocket AI". */
  ASSISTANT_NAME?: string;

  MODEL_LITE: string;
  MODEL_FLASH: string;
  MODEL_TTS: string;
  TTS_VOICE: string;
  LIMIT_LITE: string;
  LIMIT_FLASH: string;
  LIMIT_TTS: string;
  FALLBACK: string;
  FALLBACK_STT: string;
  FALLBACK_LLM: string;
  FALLBACK_TTS: string;
  FALLBACK_VOICE: string;
}

/** An error that turns into a JSON response with this status and a short message. */
export class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}
