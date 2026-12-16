# Pocket AI Server

A Cloudflare Worker (TypeScript, Wrangler) that sits between a person's devices (the DasOrb watch,
the Memo iPhone app, a browser) and Google Gemini. Everyone deploys their own copy.
Read README.md for the full picture and API.md for the HTTP contract.

## Rules

- **No paid services, no recurring cost.** Cloudflare Workers free plan, Workers AI free allowance,
  Gemini API free tier. No hosted service of ours.
- **The Gemini key lives only on the Worker** (KV `cfg:gemini_key` or the `GEMINI_API_KEY`
  secret). Never in code, tests, logs, devices or apps. Devices hold only a revocable token.
- **Never log** prompts, transcripts, keys or tokens. Timings, token counts and error codes are fine.
- **Store only hashes** of tokens, sessions and sign-in codes.
- **API.md is a contract.** Devices in the field depend on it. Don't remove or rename routes,
  fields or error codes, or change status codes, without a firmware/app release and a note in
  API.md. Additive changes are fine.
- Keep each request within the free plan: 10 ms CPU, at most one KV write per AI request.
- No account-specific values in tracked files (Worker name overrides, KV/D1 ids): those go in
  `wrangler.local.toml`, which is gitignored.
- Pushes, merges, deploys and new GitHub repos need Probal's explicit go-ahead each time.

## Working on it

- Node 22.12+. On Probal's Mac: `export PATH=/opt/homebrew/opt/node@22/bin:$PATH`.
- `npm test` (fake Gemini, KV, D1 and Workers AI; no account) and `npm run check` before every commit.
- Add a test for every behaviour change.
- Don't run `npm install` in a folder shared with the Mac from a Linux VM (workerd binaries are
  per platform).
- Probal's own Worker uses the default name `pocket-ai-server` and deploys with
  `npm run deploy:local` (`wrangler.local.toml`, which holds its KV/D1 ids and `ASSISTANT_NAME`).
  Renaming it would change its URL and un-pair every device.

## About Probal

Veteran Swift developer, newer to web and Cloudflare. Explain Worker concepts with Apple-platform
analogies where it helps. Repo names are lowercase with hyphens.
