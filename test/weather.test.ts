import { test } from "node:test";
import assert from "node:assert/strict";
import { forecast, resolvePlace, usState } from "../src/integrations/weather.js";
import { WEATHER_TOOLS } from "../src/tools/weather.js";
import type { ToolCtx } from "../src/tools/types.js";

// The weather tool's place matching and its NWS / Open-Meteo choice (src/integrations/weather.ts),
// against stand-ins for the geocoder and both services. 2026-12-29: "St. Augustine Beach, FL"
// came back as Florida, New York.

type Geo = { name: string; admin1?: string; country: string; country_code: string; latitude: number; longitude: number; timezone: string; population?: number };
const ST_AUG: Geo = { name: "Saint Augustine Beach", admin1: "Florida", country: "United States", country_code: "US", latitude: 29.8505, longitude: -81.2648, timezone: "America/New_York", population: 7000 };
// What the geocoder gives for "Florida": the town in New York ranks above the state.
const FLORIDA: Geo[] = [
  { name: "Florida", admin1: "New York", country: "United States", country_code: "US", latitude: 41.3318, longitude: -74.3568, timezone: "America/New_York", population: 2800 },
  { name: "Florida", admin1: "Florida", country: "United States", country_code: "US", latitude: 28.75, longitude: -82.5, timezone: "America/New_York" },
  { name: "Florida", admin1: "Florida", country: "Uruguay", country_code: "UY", latitude: -34.1, longitude: -56.2, timezone: "America/Montevideo", population: 33000 },
];

interface Stub {
  geo?: Record<string, Geo[]>;
  /** How many NWS point lookups fail before one works (Infinity: NWS is down). */
  nwsFailures?: number;
}

/** Swaps global fetch for the stand-ins; returns the URLs asked for and a restore. */
function stub(s: Stub) {
  const real = globalThis.fetch;
  const urls: string[] = [];
  let failures = s.nwsFailures ?? 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    urls.push(url.toString());
    if (url.hostname === "geocoding-api.open-meteo.com") return json({ results: s.geo?.[url.searchParams.get("name")!] ?? [] });
    if (url.hostname === "api.weather.gov") {
      if (url.pathname.startsWith("/points/")) {
        if (failures-- > 0) return json({ title: "Unexpected Problem" }, 500);
        return json({ properties: { forecast: "https://api.weather.gov/gridpoints/JAX/80,60/forecast", forecastHourly: "https://api.weather.gov/gridpoints/JAX/80,60/forecast/hourly" } });
      }
      if (url.pathname.startsWith("/alerts/")) return json({ features: [] });
      return json({ properties: { updated: "2026-12-30T00:00:00Z", periods: [{ name: "Tonight", startTime: "2026-12-30T18:00:00-05:00", temperature: 58, temperatureUnit: "F", windSpeed: "10 mph", windDirection: "NE", shortForecast: "Clear", detailedForecast: "Clear, with a low around 58." }] } });
    }
    if (url.hostname === "api.open-meteo.com")
      return json({
        daily: { time: ["2026-12-30"], weather_code: [0], temperature_2m_max: [70], temperature_2m_min: [55], precipitation_probability_max: [0], wind_speed_10m_max: [12] },
        hourly: { time: [], temperature_2m: [], weather_code: [], precipitation_probability: [] },
      });
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  return { urls, restore: () => void (globalThis.fetch = real) };
}

test("a state abbreviation or name is read as a US state", () => {
  assert.equal(usState("St. Augustine Beach, FL"), "florida");
  assert.equal(usState("Burlington, Vermont"), "vermont");
  assert.equal(usState("Laramie, WY, USA"), "wyoming");
  assert.equal(usState("Lisbon"), undefined);
  assert.equal(usState("Williamsburg, Brooklyn"), undefined);
});

test("the given state constrains the match: St. Augustine Beach, FL is in Florida", async () => {
  const s = stub({ geo: { "Saint Augustine Beach": [ST_AUG], Florida: FLORIDA, florida: FLORIDA } });
  try {
    const r = await resolvePlace("St. Augustine Beach, FL");
    assert.equal(r?.place.name, "Saint Augustine Beach", "found by its spelled-out name");
    assert.equal(r?.place.region, "Florida");
    assert.equal(r?.approximate, undefined);
  } finally {
    s.restore();
  }
});

test("with no match in the state, the state itself, never Florida, New York", async () => {
  const s = stub({ geo: { Florida: FLORIDA, florida: FLORIDA } });
  try {
    const r = await resolvePlace("St. Augustine Beach, FL");
    assert.equal(r?.place.region, "Florida");
    assert.equal(r?.place.countryCode, "US");
    assert.match(r?.approximate ?? "", /no "St\. Augustine Beach" in FL/);
    // A same-named place in another state is no match either.
    const s2 = stub({ geo: { Springfield: [{ name: "Springfield", admin1: "Illinois", country: "United States", country_code: "US", latitude: 39.8, longitude: -89.6, timezone: "America/Chicago" }], florida: FLORIDA } });
    try {
      assert.equal((await resolvePlace("Springfield, FL"))?.place.region, "Florida");
    } finally {
      s2.restore();
    }
  } finally {
    s.restore();
  }
});

test("a US place gets a second NWS lookup by its coordinates before Open-Meteo", async () => {
  const s = stub({ nwsFailures: 1 });
  try {
    const place = { name: "Saint Augustine Beach", region: "Florida", country: "United States", countryCode: "US", latitude: ST_AUG.latitude, longitude: ST_AUG.longitude, timezone: ST_AUG.timezone };
    const f = await forecast(place, 1, 0, 0);
    assert.equal(f.source, "US National Weather Service");
    assert.equal(s.urls.filter((u) => u.includes("/points/29.8505,-81.2648")).length, 2);
    assert.ok(!s.urls.some((u) => u.includes("api.open-meteo.com")));
  } finally {
    s.restore();
  }
});

test("when NWS is down, a US place falls back to Open-Meteo in °F and mph", async () => {
  const s = stub({ nwsFailures: Infinity });
  try {
    const place = { name: "Saint Augustine Beach", region: "Florida", country: "United States", countryCode: "US", latitude: ST_AUG.latitude, longitude: ST_AUG.longitude, timezone: ST_AUG.timezone };
    const f = await forecast(place, 1, 0, 0);
    assert.match(f.source, /Open-Meteo/);
    const om = new URL(s.urls.find((u) => u.includes("api.open-meteo.com"))!);
    assert.equal(om.searchParams.get("temperature_unit"), "fahrenheit");
    assert.equal(om.searchParams.get("wind_speed_unit"), "mph");
    assert.equal(f.periods[0]!.temp, "70°F / 55°F");
    assert.equal(f.periods[0]!.wind, "up to 12 mph");
  } finally {
    s.restore();
  }
});

test("the tool: coordinates in a named state get the NWS even when the geocoder doesn't know the place", async () => {
  const s = stub({ geo: { florida: FLORIDA } });
  try {
    const tool = WEATHER_TOOLS[0]!;
    const out = (await tool.run(tool.input.parse({ place: "St. Augustine Beach, FL", latitude: ST_AUG.latitude, longitude: ST_AUG.longitude, days: 1 }), {} as ToolCtx)) as { untrusted_content: string };
    assert.match(out.untrusted_content, /US National Weather Service/);
    assert.ok(s.urls.some((u) => u.includes("/points/29.8505,-81.2648")), "the owner's coordinates, not the state's");
    assert.doesNotMatch(out.untrusted_content, /New York/);
  } finally {
    s.restore();
  }
});
