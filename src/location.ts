// The owner's saved location: one approximate place per Worker, shared by all its devices.
// One KV record, written only when the owner changes it.
//
// The same calls serve three callers, which check who may use them first:
//   Memo       /history/api/location*     (history-api.ts, owner session)
//   Dashboard  /dashboard/api/location*   (dashboard-api.ts, owner browser session)
//   Setup page /s/<code>/location*        (index.ts, right after the Gemini key was accepted)

import { HttpError, json, type Env } from "./env.ts";
import { BAD_CHARS, isTimeZone, placeById, round1, searchPlaces, type Place } from "./openmeteo.ts";

const KEY = "cfg:location";
const MAX_NAME = 80;

export interface SavedLocation {
  name: string;
  region: string | null;
  country: string | null;
  country_code: string | null;
  latitude: number;
  longitude: number;
  timezone: string;
  source: "device" | "city";
  updated: number; // Unix milliseconds
}

export const getLocation = (env: Env) => env.KV.get<SavedLocation>(KEY, "json");

/** "London, England, United Kingdom", without repeats like "Tokyo, Tokyo, Japan". */
export const placeName = (p: Pick<SavedLocation, "name" | "region" | "country">) =>
  [p.name, p.region, p.country].filter((s, i, all) => s && all.indexOf(s) === i).join(", ");

const bad = (message: string) => new HttpError(400, "bad_request", message);

/** One line of text from an app. Refused, not repaired, so nothing odd reaches the Gemini prompt. */
function line(v: unknown, field: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw bad(`${field} must be text.`);
  const s = v.trim();
  if (BAD_CHARS.test(s) || [...s].length > MAX_NAME) throw bad(`${field} must be one line of at most ${MAX_NAME} characters.`);
  return s || null;
}

function coordinate(v: unknown, field: string, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > max) throw bad(`${field} must be a number from -${max} to ${max}.`);
  return round1(v);
}

function fromDevice(b: Record<string, unknown>): Omit<SavedLocation, "source" | "updated"> {
  const name = line(b.name, "name");
  if (!name) throw bad("name is missing.");
  const code = line(b.country_code, "country_code");
  if (code && !/^[A-Za-z]{2}$/.test(code)) throw bad("country_code must be two letters.");
  if (!isTimeZone(b.timezone)) throw bad("timezone must be a time zone name like Europe/London.");
  return {
    name, region: line(b.region, "region"), country: line(b.country, "country"), country_code: code?.toUpperCase() ?? null,
    latitude: coordinate(b.latitude, "latitude", 90), longitude: coordinate(b.longitude, "longitude", 180), timezone: b.timezone,
  };
}

/** The city behind a place_id, looked up again here: a name sent along with it isn't trusted. */
async function fromPlaceId(raw: unknown, lang: unknown): Promise<Omit<SavedLocation, "source" | "updated">> {
  if (!/^[1-9]\d{0,14}$/.test(String(raw))) throw bad("That isn't a place_id from a search.");
  // Open-Meteo's ids are 32-bit; it calls a bigger one malformed, but to us it's just unknown.
  const place = Number(raw) <= 0x7fffffff ? await placeById(Number(raw), lang) : null;
  if (!place) throw new HttpError(404, "not_found", "That place wasn't found. Search for the city again.");
  const { id: _id, ...rest } = place;
  return rest;
}

const publicPlace = ({ id, name, region, country, country_code, timezone }: Place) => ({ id, name, region, country, country_code, timezone });

async function object(req: Request): Promise<Record<string, unknown>> {
  const b = await req.json().catch(() => null);
  if (!b || typeof b !== "object" || Array.isArray(b)) throw bad("Expected JSON.");
  return b as Record<string, unknown>;
}

/** `sub` is what follows ".../location": "", "/search" or "/remove". The caller has checked who is asking. */
export async function locationApi(req: Request, env: Env, sub: string): Promise<Response> {
  const m = req.method;
  if (sub === "" && m === "GET") return json({ location: await getLocation(env) });

  if (sub === "/search" && m === "POST") {
    const { q: raw, lang } = await object(req);
    const q = line(raw, "q");
    if (!q) throw bad("Type a city to search for.");
    return json({ places: (await searchPlaces(q, lang)).map(publicPlace) });
  }

  if (sub === "" && m === "POST") {
    const b = await object(req);
    const byId = b.place_id !== undefined && b.place_id !== null;
    const location: SavedLocation = {
      ...(byId ? await fromPlaceId(b.place_id, b.lang) : fromDevice(b)),
      source: byId ? "city" : "device", updated: Date.now(),
    };
    await env.KV.put(KEY, JSON.stringify(location));
    return json({ location });
  }

  if (sub === "/remove" && m === "POST") {
    await env.KV.delete(KEY);
    return json({ ok: true, location: null });
  }
  return json({ error: "not_found", message: "Not found." }, 404);
}
