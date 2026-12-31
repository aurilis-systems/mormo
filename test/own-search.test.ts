import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { addState, openForBuild, Places } from "../src/data/places.js";
import { article, articleUrl, openReference, Reference } from "../src/data/reference.js";
import { readManifest } from "../src/data/manifest.js";
import { refresh } from "../src/data/worker.js";
import { openDb } from "../src/db.js";
import { toolByName } from "../src/tools/index.js";
import type { ToolCtx } from "../src/tools/types.js";
import { OwnSearch, type OwnResults } from "../src/integrations/ownsearch.js";
import type { WebQuery } from "../src/integrations/websearch.js";
import { waterNear } from "../src/integrations/water.js";

// Mormo's own search (docs/own-search.md): the map and Wikipedia readers, when their answers are used
// instead of Google's, and the worker that keeps them fresh.

const tmp = () => mkdtempSync(join(tmpdir(), "own-search-"));

// ── A small .osm.pbf, written by hand ───────────────────────────────────────

const varint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) | 128, ...varint(Math.floor(n / 128))]);
const zig = (n: number) => varint(n < 0 ? -n * 2 - 1 : n * 2);
const field = (f: number, b: ArrayLike<number>) => [...varint(f * 8 + 2), ...varint(b.length), ...Array.from(b)];
const deltas = (l: number[]) => l.flatMap((n, i) => zig(n - (l[i - 1] ?? 0)));
type Tags = Record<string, string>;

function pbf(nodes: { id: number; at: [number, number]; tags?: Tags }[], ways: { id: number; node: number; tags: Tags }[], relations: { id: number; way: number; tags: Tags }[]): Buffer {
  const strings = [""];
  const s = (t: string) => (strings.includes(t) ? strings.indexOf(t) : strings.push(t) - 1);
  const keysVals = (t: Tags) => [...field(2, Object.keys(t).flatMap((k) => varint(s(k)))), ...field(3, Object.values(t).flatMap((v) => varint(s(v))))];
  const dense = [
    ...field(1, deltas(nodes.map((n) => n.id))),
    ...field(8, deltas(nodes.map((n) => Math.round(n.at[0] * 1e7)))),
    ...field(9, deltas(nodes.map((n) => Math.round(n.at[1] * 1e7)))),
    ...field(10, nodes.flatMap((n) => [...Object.entries(n.tags ?? {}).flatMap(([k, v]) => [...varint(s(k)), ...varint(s(v))]), 0])),
  ];
  const group = [
    field(2, field(2, dense)),
    field(2, ways.flatMap((w) => field(3, [8, ...varint(w.id), ...keysVals(w.tags), ...field(8, zig(w.node))]))),
    field(2, relations.flatMap((r) => field(4, [8, ...varint(r.id), ...keysVals(r.tags), ...field(9, zig(r.way)), ...field(10, [1])]))),
  ].flat();
  const block = Buffer.from([...field(1, strings.flatMap((t) => field(1, Buffer.from(t)))), ...group]);
  const blob = (type: string, data: number[]) => {
    const h = Buffer.from([...field(1, Buffer.from(type)), 24, ...varint(data.length)]);
    const n = Buffer.alloc(4);
    n.writeUInt32BE(h.length);
    return Buffer.concat([n, h, Buffer.from(data)]);
  };
  return Buffer.concat([blob("OSMHeader", field(1, [0])), blob("OSMData", [16, ...varint(block.length), ...field(3, deflateSync(block))])]);
}

function placesFile(): string {
  const dir = tmp();
  const map = join(dir, "state.osm.pbf");
  writeFileSync(map, pbf(
    [
      { id: 1, at: [40.69, -73.97], tags: { place: "neighbourhood", name: "Gloam Hill" } },
      { id: 2, at: [40.68, -73.95], tags: { place: "city", name: "Port Ember" } },
      { id: 3, at: [40.691, -73.971], tags: { amenity: "restaurant", name: "Miss Orla", "addr:housenumber": "184", "addr:street": "Lantern Avenue", "addr:postcode": "11200", website: "www.orla.example; https://old.example", phone: "+1-555-0100", opening_hours: "Mo-Su 17:00-22:00" } },
      { id: 4, at: [40.692, -73.972], tags: { shop: "books", name: "Dusk Books", website: "https://dusk.example" } },
      { id: 5, at: [40.6925, -73.9725], tags: { shop: "hairdresser", name: "Wren's Barber Shop" } },
      { id: 10, at: [40.6921, -73.9721], tags: { shop: "books", name: "Books" } },
      { id: 11, at: [40.6922, -73.9722], tags: { shop: "wine", name: "Wine Library", website: "https://wine.example" } },
      { id: 12, at: [40.6923, -73.9723], tags: { amenity: "library", name: "Gloam Hill Library" } },
      { id: 8, at: [40.693, -73.973], tags: { amenity: "bar", name: "Bar Solène", website: "https://solene.example" } },
      { id: 9, at: [40.6931, -73.9731], tags: { amenity: "bar", name: "Nightjar Jazz Club", website: "https://nightjar.example" } },
      { id: 6, at: [40.6931, -73.9732] },
      { id: 7, at: [40.6941, -73.9742] },
    ],
    [
      { id: 50, node: 6, tags: { tourism: "museum", name: "Gloam Museum", website: "https://museum.example" } },
      { id: 51, node: 7, tags: { building: "yes" } },
    ],
    [{ id: 90, way: 51, tags: { tourism: "hotel", name: "The Ember Hotel", website: "https://ember.example" } }],
  ));
  const db = openForBuild(join(dir, "places.db"));
  assert.equal(addState(db, map, "new-york"), 10, "the places, not the neighbourhood or the building");
  db.close();
  return dir;
}

test("places: read from a map file, wherever it keeps their position, with the area they're in", () => {
  const p = new Places(join(placesFile(), "places.db"));
  assert.deepEqual(p.search("Miss Orla Gloam Hill hours"), [{ name: "Miss Orla", kind: "restaurant", address: "184 Lantern Avenue, Port Ember, NY 11200", area: "Gloam Hill, Port Ember, NY", phone: "+1-555-0100", website: "https://www.orla.example/", hours: "Mo-Su 17:00-22:00", lat: 40.691, lon: -73.971 }]);
  const [way] = p.search("Gloam Museum");
  assert.deepEqual([way!.name, way!.lat, way!.lon], ["Gloam Museum", 40.6931, -73.9732], "a building is where its first corner is");
  assert.equal(p.search("ember hotel port ember")[0]!.lat, 40.6941, "and a group of buildings where its first one is");
});

test("places: only a place the query plainly names, or a kind of place in an area it names", () => {
  const p = new Places(join(placesFile(), "places.db"));
  const names = (q: string) => p.search(q).map((x) => x.name);
  assert.deepEqual(names("bookstores Gloam Hill").sort(), ["Books", "Dusk Books"]);
  assert.deepEqual(names("bookstores Port Ember New York")[0], "Dusk Books", "the state spelled out, and one with a site first");
  assert.equal(names("Gloam Hill library")[0], "Gloam Hill Library", "not a shop with library in its name, though that has a site");
  assert.deepEqual(names("Solene Gloam Hill calendar December 11 2026"), ["Bar Solène"]);
  assert.deepEqual(names("Nightjar jazz club dinner December 2026 schedule"), ["Nightjar Jazz Club"], "the only one there is needs no area");
  assert.deepEqual(names("Miss Orla Port Ember dinner jazz trio December"), ["Miss Orla"], "words about the visit don't hide the place");
  for (const q of ["Miss Orla Tucson", "Orlando restaurants", "used car prices", "Gloam Hill", "Port Ember news", "Gloam Hill restaurant live comedy", "Miss Orla reservations", "Lantern Avenue Miss Orla", '" OR name:*', "hours"]) assert.deepEqual(names(q), [], q);
  assert.deepEqual(new Places(join(tmp(), "none.db")).search("Miss Orla"), [], "no data yet");
});

// ── Wikipedia ───────────────────────────────────────────────────────────────

const dumpLine = (title: string, o: object = {}) => JSON.stringify({ title, namespace: 0, page_type: "primary", opening_text: `${title} is a utility. ${"x".repeat(400)}`, source_text: "", redirect: [], popularity_score: 1e-6, incoming_links: 10, ...o });

test("reference: what a thing is and its official site, only when that's all that's asked", () => {
  const f = join(tmp(), "reference.db");
  const r = openReference(f);
  for (const l of [
    JSON.stringify({ index: { _id: 1 } }),
    dumpLine("Lumen Edison", { redirect: [{ title: "Lum Ed" }], source_text: "{{Infobox company\n| name = Lumen Edison\n| founded = 1901<ref>{{cite web\n| title = Lumen at 100\n| url = https://news.example/lumen\n}}</ref>\n| website = {{URL|www.lumen.example|Lumen}}\n}}\n{{cite news\n| website = https://other.example\n}}" }),
    dumpLine("Lum Ed", { popularity_score: 0, source_text: "{{Official website|https://film.example/}}" }),
    dumpLine("Old name", { page_type: "redirect" }),
    dumpLine("Plain Thing", { source_text: "{{Infobox thing\n| website = [https://en.wikipedia.org/x here]\n}}\n{{cite web\n| url = https://news.example/plain\n}}" }),
  ]) {
    const a = article(l);
    if (a) r.add(a);
  }
  assert.equal(r.finish(), 3);
  const ref = new Reference(f);
  const lumen = ref.find("Lumen Edison customer service phone number");
  assert.deepEqual([lumen?.website, lumen?.article], ["https://www.lumen.example/", "https://en.wikipedia.org/wiki/Lumen_Edison"]);
  assert.equal(ref.find("lum ed website")?.title, "Lum Ed", "an article's own name beats another's nickname");
  assert.equal(ref.find("Plain Thing official site")?.website, undefined);
  for (const q of ["Lumen Edison outage lawsuit", "phone number", "Old name website"]) assert.equal(ref.find(q), undefined, q);
});

test("wikipedia: the whole article by its title or another name, a search by its words, and always the live link", async () => {
  const f = join(tmp(), "reference.db");
  const r = openReference(f);
  const long = `Glow. ${"The lamp was lit at dusk. ".repeat(2000)}The end.`;
  for (const l of [
    dumpLine("Gloam (film)", { text: long, timestamp: "2026-12-11T09:14:55Z", opening_text: "Gloam is a 1931 film about lamplighters.", redirect: [{ title: "The Gloaming" }] }),
    dumpLine("GLOAM", { text: "A radio telescope.", opening_text: "GLOAM is a radio telescope." }),
    dumpLine("Gloam", { text: "Gloam is a town.", opening_text: "Gloam is a town." }),
  ]) r.add(article(l)!);
  r.finish();
  const ref = new Reference(f);
  assert.equal(ref.read("GLOAM")?.text, "A radio telescope.", "capitals can be all that tells two articles apart");
  assert.equal(ref.read("Gloam")?.text, "Gloam is a town.");
  assert.deepEqual(ref.search("lamplighter films 1931").map((x) => [x.title, x.article, x.edited]), [["Gloam (film)", "https://en.wikipedia.org/wiki/Gloam_%28film%29", "2026-12-11"]]);
  assert.deepEqual([ref.search('" OR title:*'), ref.search("the of")], [[], []]);
  assert.equal(articleUrl('AC/DC "live": Zürich?'), "https://en.wikipedia.org/wiki/AC/DC_%22live%22:_Z%C3%BCrich%3F");

  const t = toolByName.get("wikipedia")!;
  const run = async (i: object) => JSON.stringify(await t.run(t.input.parse(i), { wikipedia: ref } as unknown as ToolCtx));
  const first = await run({ query: "the gloaming" });
  const next = Number(/next_from\W+(\d+)/.exec(first)?.[1]);
  assert.ok(next > 0 && !first.includes("The end."));
  assert.match(await run({ query: "Gloam (film)", from: next }), /The end\./);
});

// ── Which source answers ────────────────────────────────────────────────────

function searcher(get: typeof fetch = (async () => Response.json({}, { status: 500 })) as unknown as typeof fetch) {
  const dir = placesFile();
  const asked: WebQuery[] = [];
  let now = Date.UTC(2026, 11, 31);
  const google = { configured: true, search: async (q: WebQuery) => (asked.push(q), { results: [{ title: "G", url: "https://g.example" }] }) };
  const s = new OwnSearch(openDb(tmp()), google, dir, () => now, get);
  return { s, dir, asked, later: (ms: number) => (now += ms) };
}

test("search: our own data answers what it plainly has, and Google the rest", async () => {
  const { s, dir, asked } = searcher();
  const own = (await s.search({ query: "Miss Orla Gloam Hill" })) as OwnResults;
  assert.deepEqual([own.places?.map((p) => p.name), asked.length], [["Miss Orla"], 0]);
  assert.match(own.from, /OpenStreetMap contributors/, "the licence asks for the credit");
  await s.search({ query: "Miss Orla Gloam Hill", where: "google" });
  await s.search({ query: "Miss Orla Gloam Hill", within: "week" });
  await s.search({ query: "best restaurants Gloam Hill" });
  await s.search({ query: "Wren's Barber Shop Gloam Hill" }); // known, but with no site to confirm on
  assert.equal(asked.length, 4);
  writeFileSync(join(dir, "places.db"), "not a database");
  await s.search({ query: "Miss Orla Port Ember" });
  assert.equal(asked.length, 5, "damaged data doesn't stop a search");
});

test("search: the same search again is answered from memory until it's old", async () => {
  const { s, asked, later } = searcher();
  await s.search({ query: "used car prices" });
  assert.deepEqual(await s.search({ query: " Used  car prices" }), { results: [{ title: "G", url: "https://g.example" }] });
  assert.equal(asked.length, 1);
  await s.search({ query: "used car prices", within: "day" });
  assert.equal(asked.length, 2, "a different time range is a different search");
  later(13 * 3600_000);
  await s.search({ query: "used car prices" });
  assert.equal(asked.length, 3);
});

test("search: GitHub is asked directly, and Google when it has nothing or doesn't answer", async () => {
  const urls: string[] = [];
  const { s, asked } = searcher((async (u: string) => {
    urls.push(u);
    if (u.includes("/releases/latest")) return Response.json({ tag_name: "v2.0" });
    const q = new URL(u).searchParams.get("q")!;
    if (q.startsWith("broken")) return Response.json({}, { status: 503 });
    return Response.json({ items: q === "lampwick" ? [{ full_name: "dusk/lampwick", html_url: "https://github.com/dusk/lampwick", stargazers_count: 5 }] : q === "nothing here" ? [] : [] });
  }) as unknown as typeof fetch);
  const r = (await s.search({ query: "lampwick speech recognition github" })) as OwnResults;
  assert.deepEqual(r.code, [{ name: "dusk/lampwick", url: "https://github.com/dusk/lampwick", stars: 5, version: "v2.0" }], "found once the words it doesn't use are dropped");
  assert.equal(asked.length, 0);
  await s.search({ query: "nothing here github" });
  await s.search({ query: "broken thing github" });
  await s.search({ query: "github actions pricing" });
  assert.equal(asked.length, 3);
});

// ── The data worker ─────────────────────────────────────────────────────────

test("data worker: rebuilds what's due, and keeps the old data when a rebuild fails or shrinks", async () => {
  const dir = tmp();
  let now = 100 * 86400_000;
  let rows: number | Error = 1000;
  const built: string[] = [];
  const make = (name: string) => async (file: string) => {
    built.push(name);
    writeFileSync(file, `${name} ${String(rows)}`);
    if (rows instanceof Error) throw rows;
    return rows;
  };
  const go = () => refresh(dir, { places: make("places"), reference: make("reference") }, undefined, () => now);
  assert.equal(await go(), true);
  await go();
  assert.deepEqual(built, ["places", "reference"], "not again the same day");
  now += 7 * 86400_000;
  for (const bad of [new Error("cut off"), 100]) {
    rows = bad;
    assert.equal(await go(), false);
    const m = readManifest(dir);
    assert.deepEqual([readFileSync(join(dir, "places.db"), "utf8"), m.places?.at, m.places?.rows], ["places 1000", 100 * 86400_000, 1000]);
    assert.ok(m.places?.error);
  }
  rows = 1100;
  assert.equal(await go(), true);
  assert.deepEqual([readManifest(dir).places?.rows, readManifest(dir).places?.error, built.filter((b) => b === "reference").length], [1100, undefined, 1]);
  assert.ok(!existsSync(join(dir, "work")));
});

// ── Water ───────────────────────────────────────────────────────────────────

test("water: the nearest instruments that measure it, never an old reading, and what didn't answer is named", async () => {
  const now = Date.UTC(2026, 11, 31, 20);
  const line = (id: string, lat: string, lon: string, wave: string, water: string) => `${id} ${lat} ${lon} 2026 12 31 19 50 120 5.0 MM ${wave} 8 5.1 90 1016.2 MM 20.0 ${water} MM MM MM`;
  const gauge = (id: string, time: string) => ({ properties: { monitoring_location_id: id, time, value: "5.6" }, geometry: { coordinates: [-81.3, 29.8] } });
  const get = (async (u: string) => {
    if (u.includes("latest_obs")) return new Response(["#STN LAT LON", line("NEAR1", "29.90", "-81.30", "MM", "17.7"), line("WAVE1", "30.00", "-81.10", "1.3", "MM"), line("FAR01", "35.00", "-75.00", "2.0", "10.0")].join("\n"));
    if (u.includes("latest-continuous")) return Response.json({ features: [gauge("USGS-1", "2026-12-31T19:30:00+00:00"), gauge("USGS-2", "2019-01-01T00:00:00+00:00")] });
    if (u.includes("monitoring-locations")) return Response.json({ properties: { monitoring_location_name: "LAKE GLOAM" } });
    return new Response("gateway", { status: 504 });
  }) as unknown as typeof fetch;
  const w = await waterNear(29.85, -81.27, now, get);
  assert.deepEqual(w.readings.map((r) => [r.station, r.name, r.water_f, r.waves_ft]), [["NEAR1", undefined, 63.9, undefined], ["WAVE1", undefined, undefined, 4.3], ["USGS-1", "LAKE GLOAM", 42.1, undefined]]);
  assert.deepEqual([w.tides, w.unavailable], [undefined, ["NOAA tides"]]);
});
