// Weather without an account: the US National Weather Service (api.weather.gov: official
// forecasts and active alerts) for US places, Open-Meteo elsewhere, and Open-Meteo's
// geocoder to turn a place name into coordinates. Both are free and keyless. Requests carry
// a generic client name only.

const UA = "mormo-weather/1.0 (personal assistant)";
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const STATE_NAMES: Record<string, string> = {
  al: "alabama", ak: "alaska", az: "arizona", ar: "arkansas", ca: "california", co: "colorado", ct: "connecticut", de: "delaware", dc: "district of columbia", fl: "florida", ga: "georgia", hi: "hawaii", id: "idaho",
  il: "illinois", in: "indiana", ia: "iowa", ks: "kansas", ky: "kentucky", la: "louisiana", me: "maine", md: "maryland", ma: "massachusetts", mi: "michigan", mn: "minnesota", ms: "mississippi", mo: "missouri", mt: "montana",
  ne: "nebraska", nv: "nevada", nh: "new hampshire", nj: "new jersey", nm: "new mexico", ny: "new york", nc: "north carolina", nd: "north dakota", oh: "ohio", ok: "oklahoma", or: "oregon", pa: "pennsylvania", pr: "puerto rico",
  ri: "rhode island", sc: "south carolina", sd: "south dakota", tn: "tennessee", tx: "texas", ut: "utah", vt: "vermont", va: "virginia", wa: "washington", wv: "west virginia", wi: "wisconsin", wy: "wyoming",
};
const STATES = new Set(Object.values(STATE_NAMES));

/**
 * The US state a query names after its first comma ("St. Augustine Beach, FL", "Burlington,
 * Vermont"), lowercased, or undefined. A named state is a hard constraint on the match.
 */
export function usState(query: string): string | undefined {
  const hint = query.split(",").slice(1).map((s) => s.trim()).filter(Boolean).join(" ").toLowerCase().replace(/\.$/, "").replace(/,?\s*(usa|us|united states)$/, "").trim();
  return STATE_NAMES[hint] ?? (STATES.has(hint) ? hint : undefined);
}

/** Whether a geocoder match lies in that state. Its region, not its name: Florida, New York is a town in New York. */
const inState = (p: Place, state: string) => p.countryCode === "US" && (p.region ?? "").toLowerCase() === state;

/** How else the geocoder may know a name: "St. Augustine Beach" is "Saint Augustine Beach" to it. */
function spellings(name: string): string[] {
  const out = [name];
  const expanded = name.replace(/\bSt\.?(?=\s)/gi, "Saint").replace(/\bMt\.?(?=\s)/gi, "Mount").replace(/\bFt\.?(?=\s)/gi, "Fort");
  if (expanded !== name) out.push(expanded);
  return out;
}

export interface Place {
  name: string;
  region?: string;
  country: string;
  countryCode: string;
  latitude: number;
  longitude: number;
  timezone: string;
}

async function getJson<T>(url: string, accept = "application/json"): Promise<T> {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: accept }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${new URL(url).hostname}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

/**
 * Best match for "place, area". If an area is given and none of the place's matches is in it
 * ("Williamsburg, NY" finds only Williamsburg, Virginia: the geocoder knows towns, not
 * neighbourhoods), use the area itself instead of a same-named town elsewhere.
 */
export async function resolvePlace(query: string): Promise<{ place: Place; approximate?: string } | undefined> {
  const parts = query.split(",").map((s) => s.trim()).filter(Boolean);
  const state = usState(query);
  if (state) return resolveInState(parts, state);
  const found = await geocode(query);
  if (parts.length < 2) return found[0] ? { place: found[0] } : undefined;
  const hint = parts.slice(1).join(" ").toLowerCase();
  const inArea = (p: Place) => `${p.region ?? ""} ${p.country} ${p.countryCode}`.toLowerCase().includes(hint);
  if (found[0] && inArea(found[0])) return { place: found[0] };
  const area = (await geocode(parts.slice(1).join(", ")))[0];
  if (area) return { place: area, approximate: `no "${parts[0]}" in ${parts.slice(1).join(", ")} in the geocoder; using ${area.name}${area.region ? `, ${area.region}` : ""}` };
  return found[0] ? { place: found[0], approximate: `couldn't place it in ${parts.slice(1).join(", ")}` } : undefined;
}

/**
 * "Place, ST": only a match in that state will do. The name is tried as given and spelled out
 * ("St." as "Saint"); with no match in the state, the state itself, never a same-named place
 * elsewhere ("St. Augustine Beach, FL" once came back as Florida, New York, a town that the
 * geocoder ranks first for "Florida"). A state abbreviation names a state, not a place called
 * "NY" (there's one in Belgium).
 */
async function resolveInState(parts: string[], state: string): Promise<{ place: Place; approximate?: string } | undefined> {
  const label = parts.slice(1).join(", ");
  for (const name of spellings(parts[0]!)) {
    const hit = (await geocode(`${name}, ${state}`)).find((p) => inState(p, state));
    if (hit) return { place: hit };
  }
  // The state's own entry may carry no region of its own; a town of that name has another state's.
  const area = (await geocode(state)).find((p) => p.countryCode === "US" && p.name.toLowerCase() === state && (!p.region || p.region.toLowerCase() === state));
  if (area) return { place: area, approximate: `no "${parts[0]}" in ${label} in the geocoder; using ${area.name}` };
  return undefined;
}

export async function geocode(query: string): Promise<Place[]> {
  // "Burlington, VT" → search the city, then prefer the matching region/country.
  const [city, ...rest] = query.split(",").map((s) => s.trim());
  const hint = rest.join(" ").toLowerCase();
  const state = usState(query);
  const r = await getJson<{ results?: { name: string; admin1?: string; country: string; country_code: string; latitude: number; longitude: number; timezone: string; population?: number }[] }>(
    `https://geocoding-api.open-meteo.com/v1/search?${new URLSearchParams({ name: city!, count: "10", language: "en", format: "json" })}`,
  );
  const places = (r.results ?? []).map((p) => ({ name: p.name, region: p.admin1, country: p.country, countryCode: p.country_code, latitude: p.latitude, longitude: p.longitude, timezone: p.timezone, pop: p.population ?? 0 }));
  places.sort((a, b) => {
    const m = (p: typeof a) => (state ? inState(p, state) : hint && `${p.region} ${p.country} ${p.countryCode}`.toLowerCase().includes(hint)) ? 1 : 0;
    return m(b) - m(a) || b.pop - a.pop;
  });
  return places.map(({ pop: _p, ...p }) => p);
}

const WMO: Record<number, string> = {
  0: "clear", 1: "mostly clear", 2: "partly cloudy", 3: "overcast", 45: "fog", 48: "freezing fog", 51: "light drizzle", 53: "drizzle", 55: "heavy drizzle", 56: "freezing drizzle", 57: "freezing drizzle",
  61: "light rain", 63: "rain", 65: "heavy rain", 66: "freezing rain", 67: "freezing rain", 71: "light snow", 73: "snow", 75: "heavy snow", 77: "snow grains", 80: "showers", 81: "showers", 82: "heavy showers", 85: "snow showers", 86: "heavy snow showers", 95: "thunderstorms", 96: "thunderstorms with hail", 99: "thunderstorms with hail",
};

export interface Forecast {
  place: string;
  source: string;
  issued?: string;
  alerts: { event: string; severity: string; headline: string; ends?: string }[];
  periods: { name: string; temp: string; summary: string; precip?: string; wind?: string }[];
  hourly?: { time: string; temp: string; summary: string; precip?: string }[];
}

async function nws(p: Place, days: number, hours: number): Promise<Forecast> {
  const pt = await getJson<{ properties: { forecast: string; forecastHourly: string } }>(`https://api.weather.gov/points/${p.latitude.toFixed(4)},${p.longitude.toFixed(4)}`, "application/geo+json");
  type Period = { name: string; startTime: string; temperature: number; temperatureUnit: string; windSpeed: string; windDirection: string; shortForecast: string; detailedForecast: string; probabilityOfPrecipitation?: { value: number | null } };
  const [fc, hr, al] = await Promise.all([
    getJson<{ properties: { updated?: string; periods: Period[] } }>(pt.properties.forecast, "application/geo+json"),
    hours ? getJson<{ properties: { periods: Period[] } }>(pt.properties.forecastHourly, "application/geo+json") : undefined,
    getJson<{ features: { properties: { event: string; severity: string; headline: string; ends?: string; expires?: string } }[] }>(`https://api.weather.gov/alerts/active?point=${p.latitude.toFixed(4)},${p.longitude.toFixed(4)}`, "application/geo+json").catch(() => ({ features: [] })),
  ]);
  const pct = (x?: { value: number | null }) => (x?.value ? `${x.value}%` : undefined);
  return {
    place: `${p.name}${p.region ? `, ${p.region}` : ""}`,
    source: "US National Weather Service",
    issued: fc.properties.updated,
    alerts: al.features.map((f) => ({ event: f.properties.event, severity: f.properties.severity, headline: f.properties.headline, ends: f.properties.ends ?? f.properties.expires })),
    periods: fc.properties.periods.slice(0, days * 2).map((x) => ({ name: x.name, temp: `${x.temperature}°${x.temperatureUnit}`, summary: x.detailedForecast || x.shortForecast, precip: pct(x.probabilityOfPrecipitation), wind: `${x.windDirection} ${x.windSpeed}` })),
    hourly: hr?.properties.periods.slice(0, hours).map((x) => ({ time: x.startTime, temp: `${x.temperature}°${x.temperatureUnit}`, summary: x.shortForecast, precip: pct(x.probabilityOfPrecipitation) })),
  };
}

async function openMeteo(p: Place, days: number, hours: number): Promise<Forecast> {
  const metric = !["US", "LR", "MM"].includes(p.countryCode);
  const q = new URLSearchParams({
    latitude: String(p.latitude),
    longitude: String(p.longitude),
    daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,wind_speed_10m_max",
    hourly: "temperature_2m,weather_code,precipitation_probability",
    forecast_days: String(Math.min(16, Math.max(1, days))),
    timezone: "auto",
    temperature_unit: metric ? "celsius" : "fahrenheit",
    wind_speed_unit: metric ? "kmh" : "mph",
  });
  const r = await getJson<{
    daily: { time: string[]; weather_code: number[]; temperature_2m_max: number[]; temperature_2m_min: number[]; precipitation_probability_max: (number | null)[]; wind_speed_10m_max: number[] };
    hourly: { time: string[]; temperature_2m: number[]; weather_code: number[]; precipitation_probability: (number | null)[] };
  }>(`https://api.open-meteo.com/v1/forecast?${q}`);
  const u = metric ? "°C" : "°F";
  const now = new Date().toISOString().slice(0, 13);
  const start = Math.max(0, r.hourly.time.findIndex((t) => t.slice(0, 13) >= now));
  return {
    place: `${p.name}${p.region ? `, ${p.region}` : ""}, ${p.country}`,
    source: "Open-Meteo (national weather models)",
    alerts: [],
    periods: r.daily.time.map((d, i) => ({
      // Open-Meteo's days are the place's own dates ("yyyy-mm-dd"); name them by weekday and date.
      name: `${DAY_NAMES[new Date(`${d}T12:00:00Z`).getUTCDay()]} ${d}`,
      temp: `${Math.round(r.daily.temperature_2m_max[i]!)}${u} / ${Math.round(r.daily.temperature_2m_min[i]!)}${u}`,
      summary: WMO[r.daily.weather_code[i]!] ?? "—",
      precip: r.daily.precipitation_probability_max[i] ? `${r.daily.precipitation_probability_max[i]}%` : undefined,
      wind: `up to ${Math.round(r.daily.wind_speed_10m_max[i]!)} ${metric ? "km/h" : "mph"}`,
    })),
    hourly: hours ? r.hourly.time.slice(start, start + hours).map((t, i) => ({ time: t, temp: `${Math.round(r.hourly.temperature_2m[start + i]!)}${u}`, summary: WMO[r.hourly.weather_code[start + i]!] ?? "—", precip: r.hourly.precipitation_probability[start + i] ? `${r.hourly.precipitation_probability[start + i]}%` : undefined })) : undefined,
  };
}

/**
 * A US place gets the NWS forecast for its coordinates, asked a second time if the first lookup
 * fails (api.weather.gov answers the odd 500 for a point it serves a moment later). Only then
 * Open-Meteo, which covers the US too, in °F and mph as the NWS would give them.
 */
export async function forecast(place: Place, days = 3, hours = 0, retryMs = 1500): Promise<Forecast> {
  if (place.countryCode === "US") {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await nws(place, days, hours);
      } catch {
        if (attempt === 0) await new Promise((r) => setTimeout(r, retryMs));
      }
    }
  }
  return openMeteo(place, days, hours);
}
