<p align="center"><img src="public/icon.svg" alt="Pocket AI Server icon" width="112" height="112"></p>

# Pocket AI Server

Your own free AI backend, running on your own Cloudflare account.

Pocket AI Server is a small [Cloudflare Worker](https://developers.cloudflare.com/workers/) that
sits between your devices and Google Gemini. It turns speech into clean notes, holds short voice
conversations, reads replies aloud and keeps a searchable history of everything, all on free plans.

```
watch / phone app ──(device token)──▶ your Worker ──(your Gemini key)──▶ Gemini
                                          ├── backup: Cloudflare Workers AI
                                          ├── weather: Open-Meteo
                                          ├── KV: settings, token hashes, usage
                                          └── D1: notes history
```

- **Your key stays on your Worker.** Your Gemini API key never goes onto a device or into an app.
  Each device gets its own token, and you can revoke it at any time.
- **One Worker per person.** You deploy your own copy. Nothing is hosted for you, and nobody else
  sees your data.
- **$0.** It uses the Cloudflare Workers free plan, the Workers AI free allowance and the Gemini API
  free tier. On the free plan, Cloudflare stops at a limit and never bills you.
- **No ads, no tracking, open source** (MIT).

### Clients

| Client | What it is |
| --- | --- |
| **[DasOrb](https://dasorb.probal.dev)** | Custom firmware for the M5Stack StopWatch: push-to-talk voice chat, Transcribe, and recent notes on your wrist. [Install guide](https://dasorb.probal.dev/docs/install.html), [source](https://github.com/probaldas/das-orb). |
| **[Memo](https://memo.probal.dev)** | An iPhone app for your notes history, recording and voice chat. It can also pair your watches. |
| **Any browser** | The Worker's own `/history` page, for reading, searching and exporting your notes. |

Building your own client? The HTTP API is documented in [API.md](API.md).

---

## Contents

1. [What you need](#what-you-need)
2. [Set it up](#set-it-up)
3. [Connect your devices](#connect-your-devices)
4. [Features](#features)
5. [Configuration](#configuration)
6. [Security and privacy](#security-and-privacy)
7. [Updating](#updating)
8. [Logs](#logs)
9. [Revoke, reset or remove](#revoke-reset-or-remove)
10. [Free plan limits](#free-plan-limits)
11. [Troubleshooting](#troubleshooting)
12. [Developing](#developing)
13. [Project layout](#project-layout)

---

## What you need

- A free **Cloudflare account**: <https://dash.cloudflare.com/sign-up>. Click the link in the
  email Cloudflare sends you: a new account needs a verified email address before it can deploy.
- A free **Gemini API key** from Google AI Studio: <https://aistudio.google.com/apikey>
- **Node.js 22.12 or newer** and **git** on your computer.
  - macOS with Homebrew: `brew install node@22`. If your default `node` is older, run
    `export PATH="$(brew --prefix node@22)/bin:$PATH"` first.
  - Windows and Linux: <https://nodejs.org>

You don't need a credit card, a domain or a server.

## Set it up

About ten minutes, once. Make the two accounts above first, then:

```sh
git clone https://github.com/probaldas/pocket-ai-server.git
cd pocket-ai-server
npm run setup
```

The setup script:

1. Checks your Node.js version and installs the dependencies.
2. Signs you in to Cloudflare in your browser (`wrangler login`), if you aren't already.
3. Asks for a Worker name, the first time only. The name is part of your address. If you pick
   something other than `pocket-ai-server`, it goes into `wrangler.local.toml` (gitignored), so
   `git pull` never conflicts.
4. Asks for your Gemini API key without showing it, and checks it with Google. Press Enter to skip
   and paste the key on a device's setup page instead.
5. Deploys the Worker. On a brand-new Cloudflare account, Wrangler first asks you to pick a
   **workers.dev subdomain**: the last part of your address, shared by all your Workers. Pick
   something you're happy to keep; changing it later changes every Worker's address.
6. Saves the key as a Cloudflare secret (`GEMINI_API_KEY`). The key is handed to Wrangler directly;
   it never goes into a file, onto a command line or into the output.
7. Checks the Worker answers, and prints its address.

Run it again any time to update. It skips what's already done.

On the first deploy, Wrangler also creates the Worker's storage on your account (see below). It
writes the new ids into the config; the setup script takes them out of `wrangler.toml` again, so
`git pull` never trips over them. Later deploys find the storage without them.

### By hand

If you'd rather see every step:

```sh
git clone https://github.com/probaldas/pocket-ai-server.git
cd pocket-ai-server
npm install
npx wrangler login      # opens Cloudflare in your browser; allow access
npx wrangler deploy     # on a new account, it first asks for a workers.dev subdomain
```

On the first deploy, Wrangler (Cloudflare's command-line tool) creates the two storage spaces the
Worker needs on your account: a **KV namespace** (`pocket-ai-server-kv`) for settings, and a
**D1 database** called `pocket-ai-history` for your notes. It writes their ids into
`wrangler.toml`. They aren't secrets, and later deploys find the storage without them, so you can
undo that change with `git checkout wrangler.toml` to keep `git pull` simple.

When it finishes, the deploy prints your Worker's address:

```
https://pocket-ai-server.<your-subdomain>.workers.dev
```

Open it in a browser. A page that says **"Your Worker is running"** means it worked. That address is
what you give your devices. It isn't a secret, but there's no need to post it publicly.

**Adding the Gemini key.** You don't paste the key into any file. You give it to the Worker the
first time you connect a device (see the next section), and the Worker checks it with Google before
saving it. If you'd rather set it from the command line, you can:

```sh
npx wrangler secret put GEMINI_API_KEY
```

A key set this way (by hand or by `npm run setup`) wins over one pasted on a page, and the pages
can't change it. To change it, run the same command again.

> **Want a different Worker name?** The name is part of the address. Set it before your first
> deploy: `npm run setup` asks for it, or by hand, copy `wrangler.toml` to `wrangler.local.toml`,
> change `name` there and deploy with `npm run deploy:local` (see
> [Your own settings](#your-own-settings-without-touching-wranglertoml)). If you change it later,
> you get a new address and every device has to be set up again.

## Connect your devices

No watch or Memo yet? Open your Worker's address in a browser and sign in to the dashboard with
your Gemini key (this works once the key is saved, for example by `npm run setup`). Any app that
speaks the [API](API.md) can connect too.

### DasOrb watch

First install DasOrb on the watch: see the [install guide](https://dasorb.probal.dev/docs/install.html).

1. On the watch, open **AI › Set up**. It shows a QR code with the address of the watch's own
   setup page.
2. Scan it with your phone, on the same Wi-Fi as the watch, and type in your Worker's address.
3. The watch checks that the address really is a Pocket AI Server, then shows a second QR code
   with a 6-digit setup code.
4. Scan that, and paste your Gemini key on the page that opens. **Or**, if you use Memo, scan it
   in Memo's Watch tab instead. Memo approves the watch for you, without the key.
5. The watch picks up its device token within a couple of seconds, and you're done.

Pairing more watches works the same way, but the page only accepts **the same key** you used the
first time. Strangers who see a setup code can't take over your Worker.

### Memo (iPhone)

Get Memo at <https://memo.probal.dev>.

Open Memo, choose **Set it up**, then enter your Worker's address and your Gemini key. On a fresh
Worker, the first key Google accepts is saved. After that, signing in needs the same key.
Memo keeps a session token in the Keychain, not the key.

Signed in on the iPhone, you can also sign in Memo on your Mac from the app, without typing the key
again.

### A browser

**Your notes** (`/history`): on the watch, open **AI › Recent** and choose **All on phone**. Scan
the QR code it shows. The code works once, for 5 minutes, and signs that browser in for 30 days.

**The dashboard** (your Worker's address, `/`): only you can open it. Sign the browser in with one of:

- **Memo**: the page shows a QR code and a two-digit number. In Memo, open **Settings › Sign in a
  browser**, scan the code, and tap the same number. The number check means a QR someone else made
  can't be approved by mistake.
- **The watch**: open **AI › Configure › Web sign-in**. On a computer, open your Worker's address,
  choose **Watch** and type the code (like `K7QM-4TZP`). On a phone, scan the QR code under it. The
  code works once, for 5 minutes, and the browser stays signed in for 30 days.
- **Your Gemini key**: the way back in if no watch or Memo is signed in any more.

The history page (`/history`) offers the same three when you're signed out, then shows
the history from all your devices.

## Features

### Transcribe

Record up to 2 minutes on the watch, or longer in Memo. The Worker returns a short **title**, the
**original** words, and a **clean** version without filler words and false starts. You can choose
the fast model (`lite`) or the better one (`flash`).

A recording with no speech (silence, noise, only "um") comes back as "nothing heard" and isn't
saved, so the AI never gets a chance to invent a note. Clips under half a second don't reach
Gemini at all.

### Live voice chat

Push to talk. The Worker sends back what it heard and a short spoken reply. It remembers about ten
minutes of the conversation. Text comes first, so captions show up straight away. The audio is a
second call.

**Weather, date and time.** Live knows the date and time, and can look up the weather: "Will I need an
umbrella tomorrow?", "What's the weather in Tokyo?". Save your city once and every device uses it: in
Memo, on the dashboard, or on the setup page right after pairing. With none saved, Live asks which
city. A weather question takes two Gemini requests instead of one. The backup can't look up the weather
by itself, and says so. Live can't look up news, traffic or shops.

Weather data by [Open-Meteo.com](https://open-meteo.com/), free for non-commercial use, under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

### Speech

Any text up to 1,500 characters, read aloud with a Gemini voice (24 kHz WAV).

### Backup when Gemini is busy

The Gemini free tier has small daily limits. When Gemini is out of quota or down, the Worker can
fall back to Cloudflare Workers AI, which has its own free allowance. It uses Whisper for speech to
text, Llama for chat and Deepgram Aura for speech. Every response says which one answered
(`provider`). Turn this off with `FALLBACK = "off"`.

### Notes history

Every Transcribe result and Live chat is saved as **text**, never audio, in your own D1 database.

- A Live chat is one item, and each new question is added to it. Gemini gives it a title.
- The watch shows the last 20. Memo and the `/history` page show everything, grouped by day, with
  search, a Live/Transcribe filter, Clean/Original, copy, share, rename, delete and export
  (`.md`, `.txt` or `.json`).
- **Auto-delete**: Never, 7, 30 or 90 days (30 by default). A nightly job runs at 03:30 UTC.
- Turn saving off and nothing new is saved. The AI keeps working.
- Each watch sees only its own notes. You, signed in as the owner (Memo), see everything, and each
  item says where it came from.
- History is optional. Remove the `[[d1_databases]]` block from `wrangler.toml` and the AI still
  works without it.

### Dashboard

Your Worker's home page, for you only (see [A browser](#a-browser) to sign in):

- **Health**: whether the Gemini key is saved, the backup is on, the history database is connected
  and Cloudflare analytics are set up.
- **Cloudflare free plan**: today's Worker requests, KV reads and writes and D1 rows against the free
  limits, daily charts for the last 7 or 30 days, KV and D1 storage, CPU time, and requests per
  Worker. Fetched from Cloudflare's analytics, which are sampled estimates, so at low traffic counts
  round to tens.
- **Gemini free tier**: requests per day by model and today's use against the limits in your config
  (`LIMIT_LITE`, `LIMIT_FLASH`, `LIMIT_TTS`), plus how often the backup answered. These are
  **estimates counted by your Worker**, kept for 30 days inside the record it already writes once per
  AI request, so they cost nothing extra. Google's own numbers can differ (for example, if you use the
  same key elsewhere); AI Studio has the exact ones. Google only offers usage data through an API to
  projects with billing, and turning billing on moves a key to the paid tier, so the Worker doesn't
  use it.
- **Location**: the city Live uses for the weather and the time. Search and pick, change or remove it.
- **Devices**: watches, apps and browsers, in three lists. Rename, unpair or revoke them. If removing
  one would leave no watch or Memo that can sign you in, it warns you first.

**Cloudflare analytics setup** (a read-only token, like an App Store Connect key with only "Sales and
Reports"). Until you add it, the section shows these steps.

1. In the Cloudflare dashboard, open **Manage account › Account API tokens › Create Token**, then
   **Custom token › Get started**. Set **Permissions** to **Account · Account Analytics · Read** and
   nothing else. Leave the rest as is, then **Continue to summary › Create Token**.
2. `npx wrangler secret put CF_API_TOKEN` and paste the token.
3. `npx wrangler secret put CF_ACCOUNT_ID` and paste your account ID: the long hex string in the
   dashboard's address, right after `dash.cloudflare.com/`.

**Costs.** None. The Cloudflare free plan never bills: at a limit, requests fail until the next day.
Cloudflare's analytics API is free (300 queries per 5 minutes; a dashboard load uses about 7, cached
for 5 minutes). Opening the dashboard writes nothing to KV. Analytics keep about 31 days on the free
plan, so charts go back 30 days at most. A dataset your plan doesn't include says so.

## Configuration

Everything lives in `wrangler.toml`. Change a value, then run `npx wrangler deploy`. Devices never
need an update.

| Setting | Default | What it does |
| --- | --- | --- |
| `ASSISTANT_NAME` | `Pocket AI` | The name the Live assistant answers to. |
| `WORKER_NAME` | the workers.dev subdomain | The name the dashboard shows. Set it in `.dev.vars` for `wrangler dev`, or for a custom domain. |
| `MODEL_LITE` | `gemini-3.5-flash-lite` | The fast model (`?model=lite`, the default). |
| `MODEL_FLASH` | `gemini-3.8-flash` | The better model (`?model=flash`). |
| `MODEL_TTS` | `gemini-3.8-flash-lite-tts` | Text to speech. |
| `TTS_VOICE` | `Kore` | The default Gemini voice. |
| `LIMIT_LITE`, `LIMIT_FLASH`, `LIMIT_TTS` | `500`, `20`, `15` | Rough free daily limits. They only drive the usage meters (watch and dashboard); Google enforces the real ones. |
| `FALLBACK` | `on` | Use Workers AI when Gemini is unavailable. `on` or `off`. |
| `FALLBACK_STT`, `FALLBACK_LLM`, `FALLBACK_TTS`, `FALLBACK_VOICE` | Whisper large v3 turbo, Llama 3.1 8B, Aura 2, `luna` | The backup models. |

Model names change often. Check the current ones at <https://ai.google.dev/gemini-api/docs/models>
and <https://developers.cloudflare.com/workers-ai/models/>.

Secrets (set with `npx wrangler secret put <NAME>`, never in a file):

| Secret | What it does |
| --- | --- |
| `GEMINI_API_KEY` | Optional. Sets the key here instead of on a setup page. |
| `CF_API_TOKEN`, `CF_ACCOUNT_ID` | Optional. The dashboard's Cloudflare numbers (read-only "Account Analytics: Read" token). |

### Your own settings without touching `wrangler.toml`

If you want to keep the tracked `wrangler.toml` unchanged (for example, to use an existing Worker
name or existing KV and D1 ids), copy it to `wrangler.local.toml`. That file is gitignored. Edit it,
then use:

```sh
npm run deploy:local     # npx wrangler deploy -c wrangler.local.toml
npm run dev:local
```

## Security and privacy

- **The Gemini key** is stored in your Worker's KV, or as a Cloudflare secret. It's never sent back
  out, logged, or stored on a device.
- **Device tokens** (`pai_dev_…`) and **app sessions** (`pai_app_…`) are random 256-bit values.
  The Worker stores only their SHA-256 hashes, so even someone who could read your KV or D1
  couldn't use them. Deleting a hash revokes that device at once.
- **Taking over a Worker is hard.** The first key is saved. After that, a new device pairs only by
  proving it knows the same key, or by being approved from Memo while you're signed in. Only a page
  opened by an already-paired watch can change the key or unpair watches. Five wrong tries end a
  setup code, and setup codes last 10 minutes.
- **Owner sign-in** compares key hashes in constant time and allows 5 wrong tries per address per
  15 minutes, and 30 an hour overall. Addresses are stored hashed.
- **The dashboard** opens only for a browser approved by a watch, by Memo (with a number check), or
  with the Gemini key. Watch codes and Memo requests are stored as hashes, work once and last 5
  minutes. Wrong codes count toward the same limit as wrong keys. The Cloudflare analytics token is
  read-only, stays on the Worker and is never sent to the browser.
- **Browser sessions** use a `__Host-` cookie that is `HttpOnly`, `Secure` and `SameSite=Strict`.
  The one-time sign-in code is used up by the page's own POST, not by opening the link, so link
  previews can't burn it.
- **Logs** hold timings, token counts and error codes, never prompts, transcripts or keys.
  Cloudflare shows the `Authorization` header as `REDACTED`.
- **Your location** is optional: one approximate place, saved in your Worker's KV (`cfg:location`) as a
  name, a time zone and coordinates rounded to about 10 km. It's never logged. Transcribe doesn't use it.
  - **Open-Meteo** gets the city you search for, and the rounded coordinates when you ask about the
    weather. The request comes from your Worker, without your name or your devices' addresses. Their logs
    can hold coordinates for up to 90 days ([terms](https://open-meteo.com/en/terms)).
  - **Gemini**, or the Workers AI backup, gets the place name, time zone and forecast with each Live
    question, never the coordinates.
  - With none saved, Live uses the time zone Cloudflare guesses for each request, for the date and time
    only. It isn't stored.
  - Remove it in Memo's settings or on the dashboard, and it's deleted at once.
- **What Google sees.** Audio and text go to Gemini to be processed. Google's free-tier terms let
  Google review free-tier prompts, so don't dictate passwords or anything you'd regret.

## Updating

```sh
cd pocket-ai-server
git pull
npm run setup
```

Or by hand: `git pull`, `npm install`, then `npx wrangler deploy` (or `npm run deploy:local` if you
use `wrangler.local.toml`).

Your key, devices and history live in your Cloudflare account, not in the code, so an update keeps
them. If `git pull` complains about `wrangler.toml`, keep your own ids, or move your settings into
`wrangler.local.toml` (see above).

## Logs

Workers Logs are on: 200,000 lines a day for free, kept for 3 days.

- Dashboard: **Workers & Pages › pocket-ai-server › Observability**
- Live in a terminal: `npx wrangler tail`

## Revoke, reset or remove

- **One watch**: from the watch, **AI › Configure** opens a page that lists paired watches, with an
  Unpair button. Memo's Watch tab can unpair too. Unpairing from the watch itself also deletes its
  history; unpairing from Memo keeps it. A watch that is still listed and runs **AI › Set up**
  again (after it lost its token, say) keeps its id, name and history instead of showing up twice,
  as long as its firmware sends its hardware id (`hw`, see API.md); older firmware pairs as a new
  watch.
- **A signed-in phone or browser**: in the history settings or the dashboard's Devices list, sign it out.
- **Everything** (panic button): delete the `tok:` keys and `cfg:gemini_key` in KV. Find your KV
  namespace's id first (the one named `<worker name>-kv`):
  ```sh
  npx wrangler kv namespace list
  npx wrangler kv key list --namespace-id <id> --remote
  npx wrangler kv key delete --namespace-id <id> --remote "cfg:gemini_key"
  ```
  If you set the key as a secret, also run `npx wrangler secret delete GEMINI_API_KEY`.
  Then delete the key in Google AI Studio and make a new one.
- **All history**: **Delete all** in the history settings, or
  `npx wrangler d1 execute pocket-ai-history --remote --command "DELETE FROM items"`.
- **Your location**: **Remove** on the dashboard or in Memo's settings, or
  `npx wrangler kv key delete --namespace-id <id> --remote "cfg:location"`.
- **Remove the Worker completely**: `npx wrangler delete`, then delete the KV namespace and D1
  database in the Cloudflare dashboard.

## Free plan limits

| What | Free allowance | What it means here |
| --- | --- | --- |
| Gemini API | Small, per model, changes often | The usage meter shows today's use. The backup takes over when it runs out. |
| Workers requests | 100,000 a day | Far more than one person needs. |
| Workers CPU | 10 ms per request | Waiting for Gemini doesn't count. Audio is encoded with native code to stay inside it. |
| KV writes | 1,000 a day | Each AI request does at most one KV write. |
| D1 | 5 GB, 100,000 row writes a day | A note is 2 to 3 KB, so that's over a million notes. |
| Open-Meteo | 10,000 calls a day, non-commercial | A weather question makes one or two. Forecasts are reused for 10 minutes. |
| Workers AI | 10,000 neurons a day | Enough for a good number of backup requests. |

## Troubleshooting

| You see | Do this |
| --- | --- |
| The watch says the address isn't a Pocket AI Server | Check the address starts with `https://` and opens the "running" page in a browser. |
| `unpaired` | The device token was revoked or the Worker was reset. Set the device up again. |
| `limit` | Gemini's free quota for today is used up and the backup is off or also out. Try again tomorrow (it resets at midnight Pacific time). |
| `key_mismatch` on the setup page | This Worker already has a different key. Paste the same one, or change it from a paired watch. |
| `no_history` | The D1 database isn't bound. Check the `[[d1_databases]]` block and deploy again. |
| `npm install` or `wrangler` fails | Check `node -v` is 22.12 or newer. |
| The deploy asks about email, or says your account can't deploy yet | Verify your email address: Cloudflare sent a link when you signed up (resend it under **My Profile** in the dashboard). Then run `npm run setup` again. |
| `You need to register a workers.dev subdomain` | Run `npm run setup` (or `npx wrangler deploy`) in a terminal and answer its question, or pick one in the Cloudflare dashboard under **Workers & Pages**. |
| Transcribe is slow | Long recordings take a while on the free tier. Try `lite`, or a shorter recording. |

## Developing

```sh
npm install
npm test          # tests with a fake Gemini, KV, D1, Workers AI and Wrangler; no account needed
npm run check     # TypeScript type check
npx wrangler dev  # runs the Worker locally at http://localhost:8787
```

For a test device token in local development, keep it in `.dev-token` (gitignored).

The HTTP API is a contract that devices in the field rely on. Read [API.md](API.md) before changing
a route, a field or an error code. A breaking change needs a firmware or app release.

## Project layout

| File | What it is |
| --- | --- |
| `wrangler.toml` | The Worker's settings: name, storage, cron, models. |
| `src/index.ts` | Router and the AI and pairing endpoints. |
| `src/env.ts` | The `Env` type (bindings and settings), errors, JSON helper. |
| `src/tokens.ts` | Setup codes and device tokens (hashes only). |
| `src/gemini.ts` | Gemini calls: transcribe, live reply, text to speech. |
| `src/workersai.ts` | The Workers AI backup. |
| `src/weather.ts` | What Live knows about the date and place, and its weather lookup. |
| `src/location.ts` | The saved location: checks, storage and its API. |
| `src/openmeteo.ts` | Open-Meteo: city search and forecasts. |
| `src/audio.ts` | WAV helpers. |
| `src/store.ts` | KV: the key, usage counters and the short Live context. |
| `src/history.ts` | D1: tables, saving, search, sign-in codes, sessions, rate limits, clean-up. |
| `src/history-api.ts` | History endpoints for watches, the page and apps. |
| `src/setup-page.ts`, `src/history-page.ts` | HTML for the setup and history pages. |
| `src/dashboard-api.ts`, `src/dashboard-page.ts` | The dashboard at `/` and its API. |
| `src/web-auth.ts` | Dashboard sign-in: the watch's code and the Memo QR. |
| `src/analytics.ts` | The dashboard's numbers: Cloudflare's analytics, and the Worker's own Gemini counts. |
| `src/qr.ts` | QR codes as SVG (uqr). |
| `public/` | Styles (`dashboard.css` for every page, plus `history.css`), the history and dashboard scripts, and the fonts (Inter, Instrument Serif; both OFL). |
| `scripts/setup.mjs`, `scripts/setup-lib.mjs` | `npm run setup`. |
| `test/` | `npm test`. |
| `API.md` | The HTTP API. |

## License

[MIT](LICENSE). The fonts in `public/` are under the
[SIL Open Font License 1.1](https://openfontlicense.org): Inter by the Inter Project Authors, and
Instrument Serif by the Instrument Serif Project Authors.
The pages' look follows [Slopstrap](https://slopstrap.mikelacher.com/), rewritten as plain CSS.
QR codes are drawn with [uqr](https://github.com/unjs/uqr) (MIT).
