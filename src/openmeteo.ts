// Open-Meteo (https://open-meteo.com): city search and forecasts. Free, no key, CC BY 4.0.
//
// Privacy: never log a request URL, a city or coordinates from here, only what kind of call it was, the
// status and the time. Coordinates are always rounded (about 10 km) before they are sent.

import { HttpError } from "./env.ts";

const GEOCODING = "https://geocoding-api.open-meteo.com/v1";
const FORECAST = "https://api.open-meteo.com/v1/forecast";
const TIMEOUT_MS = 4000;

/** A city from Open-Meteo's list. `id` is a GeoNames id. */
export interface Place {
  id: number;
  name: string;
  region: string | null;
  country: string | null;
  country_code: string | null;
  latitude: number;
  longitude: number;
  timezone: string;
}

/** One decimal is about 10 km: enough for a forecast, too coarse for an address. */
export const round1 = (n: number) => Math.round(n * 10) / 10 + 0; // "+ 0" turns -0 into 0

/** Letters that break a line or hide text: control characters, line separators and direction overrides. */
export const BAD_CHARS = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

/** An IANA time zone name this runtime knows. Offsets like "+05:30" don't count. */
export function isTimeZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz.length > 60 || !/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Open-Meteo's language code: the "pt" of "pt-BR". */
const language = (lang: unknown) => (typeof lang === "string" && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(lang) ? lang.split("-")[0].toLowerCase() : "en");

const unavailable = (what: string) => new HttpError(502, "places_unavailable", `${what} isn't available right now. Try again in a few minutes.`);

/** GET with a short timeout. Returns null for a 400 or 404: Open-Meteo answered, but has nothing for this. */
async function get(kind: "search" | "place" | "forecast", url: string): Promise<any | null> {
  const t0 = Date.now();
  let status = 0;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    status = res.status;
    if (res.ok) {
      const out = await res.json();
      if (out && typeof out === "object") return out;
    }
  } catch {
    // Timed out, unreachable or not JSON. The error text can hold the URL or the answer, so it isn't logged.
  }
  console.log(`open-meteo ${kind} failed status=${status} ${Date.now() - t0}ms`);
  if (status === 400 || status === 404) return null;
  throw unavailable(kind === "forecast" ? "The weather forecast" : "City search");
}

const clean = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const s = v.replace(new RegExp(BAD_CHARS.source, "gu"), " ").replace(/\s+/g, " ").trim();
  return [...s].slice(0, 80).join("").trim() || null;
};

/** Only places we could save: a name, a position and a real time zone. */
function toPlace(r: any): Place | null {
  const name = clean(r?.name);
  const lat = r?.latitude, lon = r?.longitude;
  if (!name || !Number.isSafeInteger(r.id) || !Number.isFinite(lat) || !Number.isFinite(lon) || !isTimeZone(r.timezone)) return null;
  return {
    id: r.id, name, region: clean(r.admin1), country: clean(r.country),
    country_code: /^[A-Za-z]{2}$/.test(r.country_code ?? "") ? r.country_code.toUpperCase() : null,
    latitude: round1(lat), longitude: round1(lon), timezone: r.timezone,
  };
}

/** Cities matching what someone typed, best first. No match is an empty list. */
export async function searchPlaces(q: string, lang?: unknown, count = 5): Promise<Place[]> {
  const params = new URLSearchParams({ name: q, count: String(count), language: language(lang), format: "json" });
  const out = await get("search", `${GEOCODING}/search?${params}`);
  const list: unknown[] = Array.isArray(out?.results) ? out.results : []; // no match: `results` is missing
  return list.map(toPlace).filter((p) => p !== null).slice(0, count);
}

/** One city by its id, or null if there's no such place. */
export async function placeById(id: number, lang?: unknown): Promise<Place | null> {
  return toPlace(await get("place", `${GEOCODING}/get?${new URLSearchParams({ id: String(id), language: language(lang) })}`));
}

export type Units = "metric" | "uk" | "us";

/** A 7-day forecast as Open-Meteo sends it. */
export async function fetchForecast(latitude: number, longitude: number, units: Units): Promise<any> {
  const params = new URLSearchParams({
    latitude: String(round1(latitude)), longitude: String(round1(longitude)),
    current: "temperature_2m,apparent_temperature,weather_code,wind_speed_10m",
    daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max",
    timezone: "auto", forecast_days: "7",
    temperature_unit: units === "us" ? "fahrenheit" : "celsius",
    wind_speed_unit: units === "metric" ? "kmh" : "mph",
  });
  const out = await get("forecast", `${FORECAST}?${params}`);
  if (!out?.current || !Array.isArray(out.daily?.time)) throw unavailable("The weather forecast");
  return out;
}
