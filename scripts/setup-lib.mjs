// Pure helpers for `npm run setup`, kept apart so `npm test` can check them without
// a Cloudflare account. Plain JavaScript so it runs on any Node before the version check.

export const MIN_NODE = [22, 12];

/** Is this Node version (like "v22.12.0") new enough? */
export function nodeOk(version) {
  const [maj, min] = version.replace(/^v/, "").split(".").map(Number);
  return maj > MIN_NODE[0] || (maj === MIN_NODE[0] && min >= MIN_NODE[1]);
}

/**
 * Why a Worker name can't be used, or null if it's fine. Worker names become part of the
 * address (`<name>.<subdomain>.workers.dev`), so they follow DNS label rules.
 */
export function nameProblem(name) {
  if (!name) return "The name can't be empty.";
  if (name.length > 63) return "Use 63 characters or fewer.";
  if (!/^[a-z0-9-]+$/.test(name)) return "Use only lowercase letters, digits and hyphens.";
  if (name.startsWith("-") || name.endsWith("-")) return "The name can't start or end with a hyphen.";
  return null;
}

/** The `name = "..."` value in a wrangler.toml, or null. */
export function tomlName(toml) {
  return toml.match(/^name\s*=\s*"([^"]*)"/m)?.[1] ?? null;
}

/** The same config with a different Worker name, for wrangler.local.toml. */
export function withName(toml, name) {
  const header =
    "# Your own settings for `npm run setup` and `npm run deploy:local`. Gitignored.\n" +
    "# Made by `npm run setup` from wrangler.toml. Changing `name` changes your Worker's address.\n\n";
  return header + toml.replace(/^name\s*=\s*"[^"]*"/m, `name = "${name}"`);
}

/** Does `wrangler secret list --format json` output include GEMINI_API_KEY? */
export function hasGeminiSecret(json) {
  try {
    const list = JSON.parse(json);
    return Array.isArray(list) && list.some((s) => s?.name === "GEMINI_API_KEY");
  } catch {
    return false;
  }
}

/** The workers.dev address from a Wrangler output file (ND-JSON), or null. */
export function deployedUrl(ndjson) {
  let url = null;
  for (const line of ndjson.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e.type === "deploy" && Array.isArray(e.targets)) {
        url = e.targets.find((t) => t.endsWith(".workers.dev")) ?? e.targets[0] ?? url;
      }
    } catch {
      // not a JSON line
    }
  }
  return url;
}

/**
 * Checks a Gemini key with Google the same way the Worker does: list one model, which is
 * free and uses no quota. Returns "ok", "bad" (Google said no) or "offline" (couldn't ask).
 */
export async function checkGeminiKey(key, fetchFn = fetch, base = "https://generativelanguage.googleapis.com") {
  try {
    const res = await fetchFn(`${base.replace(/\/$/, "")}/v1beta/models?pageSize=1`, {
      headers: { "x-goog-api-key": key },
    });
    if (res.ok) return "ok";
    return res.status === 400 || res.status === 401 || res.status === 403 ? "bad" : "offline";
  } catch {
    return "offline";
  }
}

/**
 * Is a Pocket AI Server answering at this address? Uses the same check as devices (API.md,
 * "Recognising a Pocket AI Server"): `GET /v1/status` with no token answers 401 `unpaired`.
 */
export async function isPocketAi(url, fetchFn = fetch) {
  try {
    const res = await fetchFn(new URL("/v1/status", url), { headers: { accept: "application/json" } });
    if (res.status !== 401) return false;
    const body = await res.json();
    return body?.error === "unpaired";
  } catch {
    return false;
  }
}
