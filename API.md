# Pocket AI Server HTTP API

API version: **1.2** (this document). It describes what devices in the field rely on.

Two kinds of clients depend on it:

- **Devices** such as the DasOrb watch, which pair with a setup code and use a device token.
- **Apps** such as Memo, which sign in as the owner (with the Worker's Gemini key) or with a watch's
  QR code, and use an app session.

**Compatibility rule.** Adding a route, an optional parameter or a new response field is fine.
Removing or renaming a route, field or error code, or changing a status code, is a breaking change.
A breaking change needs a firmware or app release first, and a note in this file.

## Basics

- Base URL: the Worker's address, for example `https://pocket-ai-server.<subdomain>.workers.dev`.
  Always HTTPS.
- Request and response bodies are JSON unless noted. Responses are `Cache-Control: no-store`.
- **Errors** are always `{"error": "<code>", "message": "<short sentence>"}`. The message is meant to
  be shown to the user as is. Clients should branch on `error`, never on `message`.

### Authentication

| Credential | Looks like | Sent as | Who has it |
| --- | --- | --- | --- |
| Device token | `pai_dev_` + 43 characters | `Authorization: Bearer pai_dev_…` | A paired device (watch). Never expires; revoked by unpairing. |
| App session | `pai_app_` + 43 characters | `Authorization: Bearer pai_app_…` | An app. Good for 30 days, extended each day it's used. |
| Browser session | cookie `__Host-pocket_ai_session` | Cookie | The `/history` page and the dashboard. 30 days. |

The Worker stores only SHA-256 hashes of all three. Treat them as opaque strings: clients should not
parse them.

An app session is either an **owner session** (`device: {"id": "*"}`, signed in with the Gemini key)
or a **one-device session** (signed in with a watch's QR code, or owner sign-in with `device`).

### Recognising a Pocket AI Server

`GET /v1/status` with no token answers `401 {"error": "unpaired"}`. Devices use this to check that an
address typed by the user really is one.

## Error codes

| Status | `error` | Meaning |
| --- | --- | --- |
| 400 | `bad_request` | Missing or malformed body or parameter. |
| 400 | `bad_key` | That isn't a Gemini key, or Google rejected it. |
| 400 | `too_short` | The recording is under ~1,000 bytes. |
| 400 | `bad_code` | Dashboard sign-in: that isn't an 8-character watch code. |
| 401 | `unpaired` | No device token, or it was revoked. Set the device up again. |
| 401 | `signed_out` | The app or browser session is missing, expired or signed out. |
| 401 | `bad_key` | Owner sign-in: the key doesn't match this Worker. |
| 403 | `forbidden` | Signed in, but this session can't do that. |
| 404 | `not_found` | No such route, item, watch or session. |
| 409 | `key_mismatch` | This Worker already has a different key. |
| 409 | `key_locked` | The key is a Cloudflare secret and can't be changed from a page. |
| 409 | `settings_mode` | The code came from an already-paired watch, so there's nothing to approve. |
| 409 | `not_set_up` | Dashboard sign-in with the Gemini key, but the Worker has no key yet. |
| 409 | `wrong_number` | Approving a browser: the number picked isn't the one the browser shows. The request is declined. |
| 410 | `expired` | The setup or sign-in code expired or was already used. |
| 413 | `too_long` | The recording is over 8 MB (about 4 minutes). |
| 415 | `bad_audio` | Audio must be `audio/wav`. |
| 429 | `too_many` | Too many wrong tries. |
| 500 | `server_error` | Unexpected error. |
| 502 | `gemini_error`, `bad_model`, `backup_error` | Gemini or the backup returned an error. |
| 502 | `places_unavailable` | City search (Open-Meteo) can't be reached. Try again in a few minutes. |
| 503 | `limit` | Out of free requests today (Gemini, and the backup if on). |
| 503 | `no_key` | No Gemini key saved yet and the backup is off. |
| 503 | `no_backup` | The backup was needed but isn't bound. |
| 503 | `no_history` | History needs the D1 binding, which isn't set up. |
| 503 | `busy` | Try again in a moment. |

## Pairing a device

1. **`POST /v1/pair/start`** `{hw?}` (the body is optional) → `{code, secret, url, expires_in, settings}`.
   `code` is 6 digits, valid for 10 minutes (`expires_in` = 600). The device shows `url`
   (`<origin>/s/<code>`) as a QR code. Sent **with** a device token, it opens "settings mode" for an
   already-paired device: the page can change the key and list or unpair devices, and no new token
   is issued (`settings: true`).
2. The user approves on a phone, in one of two ways:
   - opens `url` and pastes the Gemini key (`POST /s/<code>` `{key}`), or
   - approves it from an owner app session: `POST /history/api/watches/pair` `{code, label?}`.
3. **`POST /v1/pair/claim`** `{code, secret}`, polled every 2 seconds:
   - `202 {"status": "waiting"}`
   - `200 {"status": "done", "token": "pai_dev_…"}`. The token is handed out once.
   - `410 expired`

**Re-pairing keeps the device's id.** `hw` is the device's hardware id: exactly 32 lowercase hex
characters (the DasOrb firmware sends SHA-256(`"dasorb-hw:"` + eFuse MAC), first 16 bytes). It is an
identifier, not a secret; anything else, no body, `{}` or invalid JSON all mean "no `hw`". When a
setup code that carried `hw` is approved (either way) and a paired device already has that `hw`,
the new token takes over that device's id, name and pairing date, and its old token stops working
at once. Its history, settings and phones stay, since they are keyed by the id. Without a match, or
without `hw`, a new device id is made as before. Approval still needs the owner (the Gemini key or
an owner session), so knowing a device's `hw` is not enough to take it over. In settings mode, `hw`
is saved on the paired device if it has none yet.

The first key pasted on a fresh Worker is saved. After that, only the same key pairs a new device.
Five wrong tries end a setup code (`429 too_many`).

Setup page routes (used by the page itself): `GET /s/<code>`, `POST /s/<code>` `{key}`,
`GET /s/<code>/devices` and `POST /s/<code>/unpair` `{id}` (settings mode only). When the key is
accepted for a new device and no location is saved, the answer has a `location_grant`: the page may
send it as `X-Location-Grant` to `POST /s/<code>/location/search` and, once, `POST /s/<code>/location`
(same bodies as [Location](#location-owner-session-only)). It lasts 10 minutes.

## AI

Auth: a device token, or an **owner** app session. Items an app makes are saved under
`app:<session id>`.

| Call | Body | Returns |
| --- | --- | --- |
| `GET /v1/status` | | `{ok, key_saved, backup, day, models: {lite, flash, tts}, usage: {lite, flash, tts, backup}, limits: {lite, flash, tts}}`. `day` resets at midnight Pacific. A device may send its `hw` as header `X-Watch-HW`; the Worker saves it once if the device has none yet (for devices paired before `hw` existed). |
| `POST /v1/transcribe?model=lite\|flash&lang=en` | `audio/wav`, 16 kHz 16-bit mono | `{title, original, clean, provider, history_id}`. With no speech: the same fields, empty, plus `empty: true, reason: "no_speech"` (see below). |
| `POST /v1/live?model=lite\|flash&lang=en&new=1` | `audio/wav` | `{heard, reply, provider, history_id}`. Remembers about 10 minutes of context; `new=1` starts over. |
| `DELETE /v1/live` | | `{ok}`. Forgets the conversation. |
| `POST /v1/speak` | `{text, voice?}` (text up to 1,500 characters) | `audio/wav` 24 kHz from Gemini. The backup may send `audio/mpeg`. Header `x-provider`. |

- `model` defaults to `lite`. `lang` is an optional hint like `en` or `pt-BR`.
- `provider` is `gemini` or `workers-ai` (or `none` for a too-short "nothing heard" answer).
- `history_id` is `null` when history is off or saving failed. The AI answer is still returned.
- Live is two calls on purpose: text first, so captions appear, then `/v1/speak` for the audio.
- **Weather** (added in 1.2): Live can look up a 7-day forecast for a city the user names, or for the
  saved [location](#location-owner-session-only). The response doesn't change, but a weather question
  takes two Gemini requests, so it is slower and `usage` goes up by 2. The `workers-ai` backup can't
  look up the weather and says so.
- **Nothing heard** (added Dec 2026): when a recording has no speech, `/v1/transcribe` answers
  `200 {"title": "", "original": "", "clean": "", "provider": "...", "history_id": null, "empty": true, "reason": "no_speech"}`
  and saves nothing. "No speech" means the raw transcript is empty, or only markers like `[silence]`
  and fillers like "um", or fewer than 2 real words. Audio under 0.5 s gets this answer without
  calling any AI, with `provider` `none`. Show a short "Nothing heard" message. Callers that predate
  `empty` see empty `clean` text, which DasOrb firmware already treats as nothing heard.

## Device only

Auth: device token.

| Call | Returns |
| --- | --- |
| `DELETE /v1/device` | `{ok}`. Unpairs this device, deletes its history and signs out its phones. |
| `DELETE /v1/device?keep=1` | `{ok}`. Unpairs this device and signs out its phones, but keeps its history and settings (for a device about to forget its address and pair again). |
| `GET /v1/history?limit=20` | `{items, total, save, keep_days}`. Up to 50 items; snippets are short. |
| `GET /v1/history/<id>` | The full item. |
| `DELETE /v1/history/<id>` | `{ok}` |
| `DELETE /v1/history` | `{deleted}`. Deletes all of this device's items. |
| `POST /v1/history/link` `{item?}` | `{url, code, expires_in}`. A one-time, 5-minute browser sign-in link to show as a QR. |
| `GET /v1/history/link/<code>` | `{status: "waiting" \| "done" \| "expired", phone?}` |
| `GET /v1/history/settings` | `{save, keep_days, phones: [...]}` |
| `POST /v1/history/settings` `{save?, keep_days?}` | The settings. `keep_days` is 0 (never), 7, 30 or 90. |
| `DELETE /v1/history/phones/<id>` | `{ok}`. Signs out one phone. |
| `POST /v1/web/link` | `{code, url, expires_in}`. Dashboard sign-in: `code` looks like `K7QM-4TZP` (8 characters from `ABCDEFGHJKMNPQRSTVWXYZ23456789`, shown with a dash). Show `url` as a QR and `code` under it. Works once, for 5 minutes (`expires_in` 300). Needs the history database (`503 no_history` without it). |
| `GET /v1/web/link/<code>` | `{status: "waiting" \| "done" \| "expired", browser?}`. `browser` is a name like `Mac · Chrome` once used. Poll every 2 to 3 seconds while the code is shown. |

## History for apps and the browser

Auth: an app session (Bearer) or the browser cookie, unless noted.

### Signing in

| Call | Body | Returns |
| --- | --- | --- |
| `POST /history/api/signin` | `{code}` (from the watch's QR) | `{ok, item}` and sets the browser cookie |
| `POST /history/api/signin` | `{code, app: true, label?}` | `{ok, item, token, expires, device: {id, label}}` |
| `POST /history/api/owner` | `{key, label?, device?}` | `{token, expires, device: {id: "*"}, watches, set_up}`. On a fresh Worker the first key Google accepts is saved (`set_up: true`). With `device`: a session for that watch only. Wrong keys: 5 per address per 15 minutes, 30 per hour overall. |
| `POST /history/api/clone` | `{label?}` (Bearer) | `{token, expires}`. A second session (for example, a Mac) from a signed-in app. |
| `POST /history/api/signout` | | Signs out this session. |

`expires` is a Unix time in milliseconds.

### Items

| Call | Returns |
| --- | --- |
| `GET /history/api/items?q=&kind=&before=` | `{items, counts, next, save, keep_days, device}`. `kind` is `live` or `transcribe`; `before` pages with `next`. Each item has `source`: the watch id, or `app:…`. |
| `GET /history/api/items/<id>` | The full item. |
| `POST /history/api/items/<id>/rename` `{title}` | The item. |
| `POST /history/api/delete` `{ids}` | |
| `POST /history/api/delete-all` | |
| `POST /history/api/export` `{ids?}` | `{items}` in full. The client builds `.md`, `.txt` or `.json`. |
| `GET /history/api/settings` | Settings and signed-in phones. |
| `POST /history/api/settings` `{save?, keep_days?}` | The settings. For an owner session these apply to the app's own items. |
| `POST /history/api/phones/<id>/signout` | Signs out another phone. |

An owner session sees every device's items. A one-device session sees only that device's.

### Watches (owner session only)

| Call | Body | Returns |
| --- | --- | --- |
| `GET /history/api/watches` | | `{watches: [{id, label, created, items, last}]}` |
| `POST /history/api/watches/pair` | `{code, label?}` | `{ok, device: {id, label}, replaced}`. Approves a watch's setup code; the watch's `/v1/pair/claim` then gets its token. `replaced` is `true` when the same watch (same `hw`) was already paired: it keeps its id and name (`label` is ignored) and its old token stops working. Older Workers leave `replaced` out. |
| `POST /history/api/watches/<id>/rename` | `{label}` | `{ok, device}`. Labels are one line, up to 40 characters. |
| `POST /history/api/watches/<id>/unpair` | | Revokes its token and signs out its phones. Its items stay. |

### Location (owner session only)

Added in 1.2. One approximate location per Worker, shared by all its devices. Live uses it for the
weather and the local date and time; Transcribe never gets it. Other sessions get `403 forbidden`.

| Call | Body | Returns |
| --- | --- | --- |
| `GET /history/api/location` | | `{location}`: the record below, or `null` when none is saved. |
| `POST /history/api/location/search` | `{q, lang?}` | `{places: [{id, name, region, country, country_code, timezone}]}`, up to 5, best first. No match is `200` with an empty list. |
| `POST /history/api/location` | `{place_id, lang?}` or `{name, region?, country?, country_code?, latitude, longitude, timezone}` | `{location}` as saved. |
| `POST /history/api/location/remove` | `{}` | `{ok: true, location: null}`, also when none was saved. |

```json
{"name": "London", "region": "England", "country": "United Kingdom", "country_code": "GB",
 "latitude": 51.5, "longitude": -0.1, "timezone": "Europe/London", "source": "city", "updated": 1798140000000}
```

- **Older Workers** answer `404` on `GET /history/api/location`. Hide the feature then.
- **From a search**: send the picked `id` (a number) as `place_id`. The Worker looks the place up again
  and saves that, with `source` `city`; anything else in the body is ignored. An unknown id is
  `404 not_found`.
- **From a device**: `name`, `latitude`, `longitude` and `timezone` are required, and `source` is
  `device`. Coordinates are numbers. They are rounded to 1 decimal (about 10 km) before saving, but a
  client should round them before sending too.
- `timezone` is an IANA name like `Europe/London`. `region`, `country` and `country_code` (two letters,
  saved in capitals) may be `null` or left out.
- `q` and the names are one line of at most 80 characters, with no control characters. Anything else is
  `400 bad_request`.
- `lang` (like `en` or `pt-BR`) is the language for place names. The default is English.
- `updated` is Unix milliseconds.
- `502 places_unavailable`: the city list can't be reached. Its message can be shown as is.
- Like every POST here, `remove` needs `Content-Type: application/json`, even with an empty body.
- A change can take up to a minute to reach every device (Cloudflare KV caches reads).
- City data and forecasts are from [Open-Meteo.com](https://open-meteo.com/) (CC BY 4.0). Credit them
  where you show search results.

### Approving a browser for the dashboard (owner app session only)

The dashboard's sign-in page shows a QR with `https://<worker>/?m=<id>` (`id`: 16 characters, same
alphabet as watch codes) and a two-digit number. The app scans it and asks the user to pick that number.

| Call | Body | Returns |
| --- | --- | --- |
| `GET /history/api/web/<id>` | | `{browser, created, choices: [n, n, n]}`. Three numbers from 10 to 99, one of them right. `410 expired` once used, declined or past 5 minutes. |
| `POST /history/api/web/<id>/approve` | `{match}` | `{ok, status: "approved"}`. A wrong `match` gives `409 wrong_number` and declines the request. |
| `POST /history/api/web/<id>/decline` | | `{ok, status: "declined"}` |

A one-device app session or a browser cookie gets `403 forbidden`.

## Dashboard

`GET /` is the owner's dashboard. Its sign-in page offers the Memo QR, the watch code and the Gemini
key, and each ends in a browser session with the owner scope. The page calls `/dashboard/api/*`, which
is for that page only: it may change between releases, so devices and apps shouldn't depend on it.
Cloudflare numbers there come from Cloudflare's GraphQL Analytics API; Gemini numbers are the Worker's
own counters (see the README).

## Pages

| Route | What it is |
| --- | --- |
| `GET /` | The dashboard, or its sign-in page. Without the history database: a "running" page. |
| `GET /s/<code>` | Device setup page. |
| `GET /history[?c=<code>]` | The history page, or its sign-in page. |

## Changes

- **1** (2026-12): first release as Pocket AI Server. Compared with the earlier DasOrb proxy, token
  prefixes are now `pai_dev_` (was `dso_`) and `pai_app_` (was `dsm_`), the browser cookie is
  `__Host-pocket_ai_session`, and the default device label is `Watch`. Routes, fields and error
  codes are unchanged.
- **1** (2026-12, additive): optional `{hw}` body on `POST /v1/pair/start`, so a device that pairs
  again keeps its id, name and history; `replaced` in the `POST /history/api/watches/pair` reply;
  optional `X-Watch-HW` header on `GET /v1/status`; `DELETE /v1/device?keep=1`. Nothing was removed
  or renamed, and devices that send none of these behave as before.
- **1.1** (2026-12): added, nothing removed. Dashboard sign-in for devices (`/v1/web/link`) and for
  apps (`/history/api/web/<id>`), error codes `bad_code`, `not_set_up` and `wrong_number`. `GET /` is
  now the dashboard instead of the "running" page.
- **1.2** (2026-12): added, nothing removed. The saved location (`/history/api/location`), error code
  `places_unavailable`, and weather answers in Live. `/v1/live` keeps its response and status codes, so
  older apps and firmware work unchanged.
