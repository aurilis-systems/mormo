// Weather without an account: the US National Weather Service (api.weather.gov: official
// forecasts and active alerts) for US places, Open-Meteo elsewhere, and Open-Meteo's
// geocoder to turn a place name into coordinates. Both are free and keyless. Requests carry
// a generic client name only.

const UA = "mormo-weather/1.0 (personal assistant)";
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const STATE_NAMES: Record<string, string> = { vt: "vermont", ny: "new york", ma: "massachusetts", ca: "california", nh: "new hampshire", me: "maine", ct: "connecticut", nj: "new jersey", pa: "pennsylvania", fl: "florida", tx: "texas", il: "illinois", wa: "washington", co: "colorado", dc: "district of columbia", ri: "rhode island", va: "virginia", md: "maryland", ga: "georgia", nc: "north carolina", az: "arizona", or: "oregon", nv: "nevada", mi: "michigan", oh: "ohio", mn: "minnesota", la: "louisiana", tn: "tennessee", ut: "utah", hi: "hawaii" };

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
  const found = await geocode(query);
  if (parts.length < 2) return found[0] ? { place: found[0] } : undefined;
  const hint = parts.slice(1).join(" ").toLowerCase();
  const inArea = (p: Place) => `${p.name} ${p.region ?? ""} ${p.country} ${p.countryCode}`.toLowerCase().includes(STATE_NAMES[hint] ?? hint);
  if (found[0] && inArea(found[0])) return { place: found[0] };
  // A US state abbreviation names a state, not a place called "NY" (there's one in Belgium).
  const state = STATE_NAMES[hint];
  const area = state ? (await geocode(state)).find((p) => p.countryCode === "US") : (await geocode(parts.slice(1).join(", ")))[0];
  if (area) return { place: area, approximate: `no "${parts[0]}" in ${parts.slice(1).join(", ")} in the geocoder; using ${area.name}${area.region ? `, ${area.region}` : ""}` };
  return found[0] ? { place: found[0], approximate: `couldn't place it in ${parts.slice(1).join(", ")}` } : undefined;
}

export async function geocode(query: string): Promise<Place[]> {
  // "Burlington, VT" → search the city, then prefer the matching region/country.
  const [city, ...rest] = query.split(",").map((s) => s.trim());
  const hint = rest.join(" ").toLowerCase();
  const r = await getJson<{ results?: { name: string; admin1?: string; country: string; country_code: string; latitude: number; longitude: number; timezone: string; population?: number }[] }>(
    `https://geocoding-api.open-meteo.com/v1/search?${new URLSearchParams({ name: city!, count: "10", language: "en", format: "json" })}`,
  );
  const want = STATE_NAMES[hint] ?? hint;
  const places = (r.results ?? []).map((p) => ({ name: p.name, region: p.admin1, country: p.country, countryCode: p.country_code, latitude: p.latitude, longitude: p.longitude, timezone: p.timezone, pop: p.population ?? 0 }));
  places.sort((a, b) => {
    const m = (p: typeof a) => (want && `${p.region} ${p.country} ${p.countryCode}`.toLowerCase().includes(want) ? 1 : 0);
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

export async function forecast(place: Place, days = 3, hours = 0): Promise<Forecast> {
  if (place.countryCode === "US") {
    try {
      return await nws(place, days, hours);
    } catch {
      /* NWS is occasionally down; Open-Meteo covers the US too */
    }
  }
  return openMeteo(place, days, hours);
}
