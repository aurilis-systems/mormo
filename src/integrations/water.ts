// Water temperature, waves and tides from the instruments themselves: NOAA's buoys and coastal
// stations, NOAA's tide predictions, and the US Geological Survey's lake and river gauges. All
// keyless. Requests carry a generic client name and a rounded position.

const UA = "mormo-water/1.0 (personal assistant)";
export interface Reading {
  station: string;
  name?: string;
  source: "NOAA" | "USGS";
  distance_miles: number;
  water_f?: number;
  waves_ft?: number;
  wind_mph?: number;
  at: string;
  url: string;
}
export interface Water {
  readings: Reading[];
  /** Sources that didn't answer, so nothing is said as if they had nothing. */
  unavailable?: string[];
  tides?: { station: string; distance_miles: number; next: { at: string; type: "high" | "low"; feet: number }[]; url: string };
}

const miles = (a: number, b: number, c: number, d: number) => {
  const r = Math.PI / 180;
  const h = Math.sin(((c - a) * r) / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(((d - b) * r) / 2) ** 2;
  return 7918 * Math.asin(Math.sqrt(h));
};
const tenth = (n: number) => Math.round(n * 10) / 10;
const fahrenheit = (c: number) => tenth(c * 1.8 + 32);

/** Asked twice: NOAA's gateway drops the odd request. */
async function get(url: string, fetchFn: typeof fetch): Promise<Response> {
  const ask = () => fetchFn(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(12_000) });
  let res = await ask().catch(() => undefined);
  if (!res || res.status >= 500) res = await ask();
  if (!res.ok) throw new Error(`${new URL(url).hostname}: HTTP ${res.status}`);
  return res;
}

/** Every NOAA station's latest report, one line each: https://www.ndbc.noaa.gov/data/latest_obs/ */
export function parseBuoys(text: string, lat: number, lon: number): Reading[] {
  return text.split("\n").flatMap((l): Reading[] => {
    const f = l.trim().split(/\s+/);
    if (l.startsWith("#") || f.length < 19) return [];
    const num = (i: number) => (f[i] === "MM" || !Number.isFinite(Number(f[i])) ? undefined : Number(f[i]));
    const [water, waves, wind] = [num(18), num(11), num(9)];
    if (water === undefined && waves === undefined) return [];
    return [{
      station: f[0]!, source: "NOAA", distance_miles: tenth(miles(lat, lon, Number(f[1]), Number(f[2]))),
      ...(water !== undefined ? { water_f: fahrenheit(water) } : {}), ...(waves !== undefined ? { waves_ft: tenth(waves * 3.281) } : {}), ...(wind !== undefined ? { wind_mph: tenth(wind * 2.237) } : {}),
      at: `${f[3]}-${f[4]}-${f[5]}T${f[6]}:${f[7]}Z`, url: `https://www.ndbc.noaa.gov/station_page.php?station=${f[0]!.toLowerCase()}`,
    }];
  });
}

async function gauges(lat: number, lon: number, now: number, fetchFn: typeof fetch): Promise<Reading[]> {
  const d = 0.4;
  const q = new URLSearchParams({ f: "json", parameter_code: "00010", bbox: [lon - d, lat - d, lon + d, lat + d].map((n) => n.toFixed(2)).join(","), limit: "200" });
  const b = (await (await get(`https://api.waterdata.usgs.gov/ogcapi/v0/collections/latest-continuous/items?${q}`, fetchFn)).json()) as { features?: { properties: { monitoring_location_id: string; time: string; value: string }; geometry: { coordinates: [number, number] } | null }[] };
  return (b.features ?? []).flatMap((x): Reading[] => {
    const { monitoring_location_id: id, time, value } = x.properties;
    // The list keeps gauges that stopped years ago.
    if (!x.geometry || !(now - Date.parse(time) < 86400_000) || !value || !Number.isFinite(Number(value))) return [];
    const [x0, y0] = x.geometry.coordinates;
    return [{ station: id, source: "USGS", distance_miles: tenth(miles(lat, lon, y0, x0)), water_f: fahrenheit(Number(value)), at: time, url: `https://waterdata.usgs.gov/monitoring-location/${id}/` }];
  });
}

/** What a gauge is on ("LAKE CHAMPLAIN AT BURLINGTON, VT"): a river's water isn't the lake's. */
async function named(r: Reading, fetchFn: typeof fetch): Promise<Reading> {
  if (r.source !== "USGS") return r;
  const b = (await (await get(`https://api.waterdata.usgs.gov/ogcapi/v0/collections/monitoring-locations/items/${r.station}?f=json`, fetchFn)).json().catch(() => ({}))) as { properties?: { monitoring_location_name?: string } };
  return { ...r, name: b.properties?.monitoring_location_name?.slice(0, 100) };
}

interface TideStation {
  id: string;
  name: string;
  lat: number;
  lng: number;
}
let tideStations: TideStation[] | undefined;

async function tides(lat: number, lon: number, now: number, fetchFn: typeof fetch): Promise<Water["tides"]> {
  const all = (tideStations ??= ((await (await get("https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json?type=tidepredictions", fetchFn)).json()) as { stations: TideStation[] }).stations.map(({ id, name, lat, lng }) => ({ id, name, lat, lng })));
  const near = all.map((s) => ({ s, mi: miles(lat, lon, s.lat, s.lng) })).sort((a, b) => a.mi - b.mi)[0];
  if (!near || near.mi > 25) return undefined;
  const day = new Date(now - 12 * 3600_000).toISOString().slice(0, 10).replaceAll("-", "");
  const q = new URLSearchParams({ begin_date: day, range: "72", station: near.s.id, product: "predictions", datum: "MLLW", interval: "hilo", units: "english", time_zone: "gmt", format: "json" });
  const b = (await (await get(`https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?${q}`, fetchFn)).json()) as { predictions?: { t: string; v: string; type: string }[] };
  const next = (b.predictions ?? []).map((p) => ({ at: `${p.t.replace(" ", "T")}Z`, type: p.type === "H" ? ("high" as const) : ("low" as const), feet: tenth(Number(p.v)) })).filter((p) => Date.parse(p.at) > now).slice(0, 5);
  return next.length ? { station: near.s.name, distance_miles: tenth(near.mi), next, url: `https://tidesandcurrents.noaa.gov/noaatidepredictions.html?id=${near.s.id}` } : undefined;
}

export async function waterNear(lat: number, lon: number, now = Date.now(), fetchFn: typeof fetch = fetch): Promise<Water> {
  const unavailable: string[] = [];
  const quiet = <T>(what: string, p: Promise<T>, none: T) => p.catch(() => (unavailable.push(what), none));
  const [buoys, usgs, tide] = await Promise.all([
    quiet("NOAA stations", get("https://www.ndbc.noaa.gov/data/latest_obs/latest_obs.txt", fetchFn).then(async (r) => parseBuoys(await r.text(), lat, lon)), []),
    quiet("USGS gauges", gauges(lat, lon, now, fetchFn), []),
    quiet("NOAA tides", tides(lat, lon, now, fetchFn), undefined),
  ]);
  if (unavailable.length === 3) throw new Error("NOAA and the USGS didn't answer");
  const nearest = (l: Reading[], within: number, n: number) => l.filter((r) => r.distance_miles <= within).sort((a, b) => a.distance_miles - b.distance_miles).slice(0, n);
  const picked = [...nearest(buoys.filter((r) => r.water_f !== undefined), 60, 3), ...nearest(buoys.filter((r) => r.waves_ft !== undefined), 60, 1), ...nearest(usgs, 30, 4)];
  const readings = await Promise.all([...new Map(picked.map((r) => [r.station, r])).values()].map((r) => named(r, fetchFn).catch(() => r)));
  return { readings, ...(tide ? { tides: tide } : {}), ...(unavailable.length ? { unavailable } : {}) };
}
