import { test } from "node:test";
import assert from "node:assert/strict";
import { chartPrintout, niceStep, plot } from "../src/charts.js";
import { massiveTicker, barSpec } from "../src/integrations/massive.js";

const bars = Array.from({ length: 96 }, (_, i) => ({ t: Date.UTC(2026, 10, 10) + i * 30 * 60_000, c: 3000 + Math.sin(i / 8) * 120 + (i === 50 ? -200 : 0) }));

test("chart: fits 80 columns, rules sit on labelled rows, big moves get ':' fill", () => {
  const { text, rules } = chartPrintout({ symbol: "ETH", rangeLabel: "48H", bars, source: "test", tz: "America/New_York", now: Date.UTC(2026, 10, 12, 18) });
  const lines = text.split("\n");
  for (const l of lines) assert.ok(l.length <= 80, `too wide: ${l}`);
  assert.ok(lines[0]!.startsWith("ZCZC") && lines.at(-1) === "NNNN");
  assert.ok(rules.length >= 3 && rules.length <= 7);
  for (const r of rules) assert.match(lines[r.row]!, /^\s*[\d,]+(\.\d+)? \+/, `rule row ${r.row} should be a labelled level: ${lines[r.row]}`);
  const plotLines = lines.filter((l) => /^\s+([\d,.]+ \+|\|)/.test(l));
  assert.ok(plotLines.some((l) => l.includes(":")), "the dip at bar 50 is filled with ':'");
  assert.equal(plotLines.join("").split("*").length - 1 >= 60, true, "about one * per column");
  assert.equal(niceStep(240), 100);
  assert.equal(niceStep(0.03), 0.01);
  const flat = plot([{ t: 0, c: 5 }, { t: 1000, c: 5 }], "UTC");
  assert.ok(flat.lines.length > 2, "a flat series still plots");
});

test("massive tickers and bar sizes", () => {
  assert.deepEqual(massiveTicker("btc"), { ticker: "X:BTCUSD", kind: "crypto" });
  assert.deepEqual(massiveTicker("EURUSD"), { ticker: "C:EURUSD", kind: "forex" });
  assert.deepEqual(massiveTicker("SPX"), { ticker: "I:SPX", kind: "index" });
  assert.deepEqual(massiveTicker("aapl"), { ticker: "AAPL", kind: "stock" });
  assert.deepEqual(massiveTicker("X:SOLUSD"), { ticker: "X:SOLUSD", kind: "crypto" });
  assert.equal(barSpec(2 * 86400_000).timespan, "minute");
  assert.equal(barSpec(365 * 86400_000).timespan, "day");
  assert.equal(barSpec(5 * 365 * 86400_000).timespan, "week");
});

import { resolvePlace } from "../src/integrations/weather.js";
test("weather: an area that doesn't contain the town wins over a same-named town elsewhere", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const name = new URL(String(url)).searchParams.get("name");
    const results = {
      Williamsburg: [{ name: "Williamsburg", admin1: "Virginia", country: "United States", country_code: "US", latitude: 37.27, longitude: -76.7, timezone: "America/New_York", population: 15000 }],
      "new york": [{ name: "Ny", admin1: "Wallonia", country: "Belgium", country_code: "BE", latitude: 50, longitude: 5, timezone: "Europe/Brussels", population: 10 }, { name: "New York", admin1: "New York", country: "United States", country_code: "US", latitude: 40.71, longitude: -74.0, timezone: "America/New_York", population: 8000000 }],
      Burlington: [{ name: "Burlington", admin1: "Vermont", country: "United States", country_code: "US", latitude: 44.47, longitude: -73.21, timezone: "America/New_York", population: 44000 }],
    }[name ?? ""] ?? [];
    return new Response(JSON.stringify({ results }), { status: 200 });
  }) as typeof fetch;
  try {
    const w = await resolvePlace("Williamsburg, NY");
    assert.equal(w?.place.name, "New York");
    assert.equal(w?.place.countryCode, "US");
    assert.match(w?.approximate ?? "", /no "Williamsburg" in NY/);
    const b = await resolvePlace("Burlington, VT");
    assert.equal(b?.place.region, "Vermont");
    assert.equal(b?.approximate, undefined);
  } finally {
    globalThis.fetch = real;
  }
});
