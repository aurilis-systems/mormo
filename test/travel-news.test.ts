import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { parseFeed, decodeText } from "../src/integrations/news.js";
import { bookingLinks } from "../src/integrations/flightlinks.js";
import { LiteApi, cancelSummary } from "../src/integrations/liteapi.js";
import { HOTEL_TOOLS } from "../src/tools/hotels.js";

test("feeds: RSS and Atom, CDATA and entities", () => {
  const rss = `<rss><channel><item><title><![CDATA[Huang resigns &amp; board explains]]></title><link>https://nyt.com/a</link><pubDate>Thu, 12 Nov 2026 15:00:00 GMT</pubDate><description>&lt;p&gt;The board said&#8230;&lt;/p&gt;</description></item><item><title>No link</title></item></channel></rss>`;
  const items = parseFeed(rss, "NYT", "top");
  assert.equal(items.length, 1);
  assert.equal(items[0]!.title, "Huang resigns & board explains");
  assert.equal(items[0]!.summary, "The board said…");
  assert.equal(items[0]!.published, Date.parse("2026-11-12T15:00:00Z"));
  const atom = `<feed><entry><title>Launch</title><link rel="alternate" href="https://spacenews.com/x"/><updated>2026-11-12T10:00:00Z</updated><summary>Ok</summary></entry></feed>`;
  assert.equal(parseFeed(atom, "SpaceNews", "space")[0]!.link, "https://spacenews.com/x");
  assert.equal(decodeText("a&nbsp;b &#x27;c&#x27;"), "a b 'c'");
});

test("flight links: airline app links for single-airline trips, Google's own URL when given", () => {
  const q = { from: "JFK", to: "ATL", departDate: "2026-12-10", adults: 1 };
  const dl = bookingLinks(q, ["DL"], [], "https://www.google.com/travel/flights?tfs=abc");
  assert.equal(dl.google_flights, "https://www.google.com/travel/flights?tfs=abc");
  assert.equal(dl.delta_app, "https://www.delta.com/flight-search/book-a-flight");
  assert.equal(dl.united_app, undefined);
  assert.deepEqual(Object.keys(dl), ["google_flights", "delta_app"], "Google Flights first");
  const ua = bookingLinks({ ...q, returnDate: "2026-12-14" }, ["UA"], []);
  assert.equal(ua.united_app, "https://www.united.com/en/us/flights");
  assert.match(ua.united_web_prefilled!, /f=JFK&t=ATL&d=2026-12-10&tt=0.*&r=2026-12-14/);
  assert.equal(Object.keys(bookingLinks(q, ["DL", "B6"], [])).join(), "");
});

test("cancellation terms", () => {
  assert.deepEqual(cancelSummary({ refundableTag: "NRFN" }), { refundable: false, terms: "Non-refundable." });
  const r = cancelSummary({ refundableTag: "RFN", cancelPolicyInfos: [{ cancelTime: "2026-11-14 18:00:00", amount: 210, currency: "USD", type: "amount", timezone: "GMT" }] });
  assert.equal(r.refundable, true);
  assert.equal(r.freeUntil, "2026-11-14 18:00:00");
  assert.match(r.terms, /Free cancellation until 2026-11-14 18:00:00 \(GMT\); after that, 210 USD/);
});

test("hotel booking: approval shows the stored quote; cap and staleness enforced in code", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "hotel-")));
  const calls: { url: string; body?: unknown }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const u = String(url);
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (u.includes("/rates/prebook")) return json({ data: { prebookId: "pb1", hotelId: "lp1", checkin: "2026-11-14", checkout: "2026-11-16", currency: "USD", price: 412.5, priceDifferencePercent: 0, roomTypes: [{ rates: [{ rateId: "r", name: "King Room", boardName: "Room Only", retailRate: { total: [{ amount: 412.5, currency: "USD" }], taxesAndFees: [{ included: false, description: "Resort fee", amount: 40, currency: "USD" }] }, cancellationPolicies: { refundableTag: "RFN", cancelPolicyInfos: [{ cancelTime: "2026-11-13 12:00:00", amount: 206, currency: "USD", type: "amount" }] } }] }] } });
    if (u.includes("/data/hotel")) return json({ data: { name: "Hotel Example", address: "1 Main St", city: "Boston" } });
    if (u.includes("/rates/book")) return json({ data: { bookingId: "BK9", status: "CONFIRMED", price: 412.5, currency: "USD", hotel: { name: "Hotel Example" }, lastFreeCancellationDate: "2026-11-13 12:00:00" }, sandbox: true });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  try {
    const api = new LiteApi(db, () => "sand_testkey");
    const q = await api.prebook("offer-xyz", 1);
    assert.equal(q.hotel_name, "Hotel Example");
    const cfg = { hotels: { max_booking_usd: 1500 } } as never;
    const book = HOTEL_TOOLS.find((t) => t.name === "hotel_book")!;
    const ctx = { cfg, db, hotels: api } as never;
    const summary = book.confirm!({ prebook_id: "pb1" }, ctx);
    assert.match(summary, /\[SANDBOX/);
    assert.match(summary, /Hotel Example, 1 Main St, Boston/);
    assert.match(summary, /2026-11-14 → 2026-11-16 \(2 nights\)/);
    assert.match(summary, /Charge now: 412\.50 USD/);
    assert.match(summary, /Paid at the hotel: Resort fee 40 USD/);
    assert.match(summary, /Free cancellation until 2026-11-13 12:00:00/);

    const capped = { cfg: { hotels: { max_booking_usd: 300 } }, db, hotels: api } as never;
    assert.match(book.confirm!({ prebook_id: "pb1" }, capped), /Over your 300 USD per-booking limit/);
    await assert.rejects(book.run({ prebook_id: "pb1" }, capped), /over the 300 USD per-booking limit/);
    db.prepare("UPDATE hotel_quotes SET created_at = ?").run(Date.now() - 3 * 3600_000);
    await assert.rejects(book.run({ prebook_id: "pb1" }, ctx), /over 2 hours old/);

    db.prepare("UPDATE hotel_quotes SET created_at = ?").run(Date.now());
    const r = await api.book("pb1", { firstName: "H", lastName: "R", email: "h@example.com", phone: "+15555550100" });
    assert.equal(r.booking_id, "BK9");
    const bookCall = calls.find((c) => c.url.includes("/rates/book"))!;
    assert.deepEqual((bookCall.body as { payment: unknown }).payment, { method: "ACC_CREDIT_CARD" });
    assert.match((bookCall.body as { clientReference: string }).clientReference, /^mormo-pb1-/);
    assert.equal(api.booking("BK9")!.status, "CONFIRMED");
  } finally {
    globalThis.fetch = realFetch;
  }
});

import { tidyLink } from "../src/integrations/serpapi.js";
import { RESERVE, WebSearch } from "../src/integrations/websearch.js";
test("booking links are fully percent-encoded so chat apps keep them tappable", () => {
  const raw = "https://www.delta.com/flight-search/search?cabin=EB1&itinSegment%5B0%5D=0:L:BTV:LGA:DL:5357:NOV:13:2026:01P&vendorID=Google";
  const t = tidyLink(raw);
  assert.equal(t, "https://www.delta.com/flight-search/search?cabin=EB1&itinSegment%5B0%5D=0%3AL%3ABTV%3ALGA%3ADL%3A5357%3ANOV%3A13%3A2026%3A01P&vendorID=Google");
  assert.equal(new URL(t).searchParams.get("itinSegment[0]"), "0:L:BTV:LGA:DL:5357:NOV:13:2026:01P", "same values after decoding");
});

// ── Web search (src/integrations/websearch.ts) ──────────────────────────────

test("web search: keeps the hours and places, and stops before it uses up the searches flights need", async () => {
  let left = RESERVE + 1;
  let searches = 0;
  let body: object = {
    knowledge_graph: { title: "Gloam Museum", address: "1 Main St", hours: { monday: { opens: "Closed" }, wednesday: { opens: "11 AM", closes: "6 PM" } } },
    local_results: { places: [{ title: "Gloam Books", address: "2 Main St", hours: "Open · Closes 7 PM", links: { website: "https://books.example/" } }] },
    organic_results: [{ title: "Visit", link: "https://museum.example/visit", snippet: "Hours" }, { title: "no link" }],
  };
  const get = (async (url: string) => {
    if (url.includes("/account.json")) return Response.json({ total_searches_left: left });
    searches++;
    return Response.json(body);
  }) as unknown as typeof fetch;
  let now = 0;
  const w = new WebSearch(() => "key", get, () => now);
  const r = await w.search({ query: "gloam museum hours" });
  assert.equal(r.about?.hours, "mon Closed; wed 11 AM–6 PM");
  assert.deepEqual(r.places, [{ name: "Gloam Books", address: "2 Main St", hours: "Open · Closes 7 PM", url: "https://books.example/" }]);
  assert.deepEqual(r.results, [{ title: "Visit", url: "https://museum.example/visit", snippet: "Hours" }]);
  await assert.rejects(() => w.search({ query: "again" }), /kept for flights/);
  assert.equal(searches, 1);
  [now, left] = [3600_000, 200];
  body = { error: "Google hasn't returned any results for this query." };
  assert.deepEqual(await w.search({ query: "zxqv" }), { results: [] }, "nothing found isn't a failure");
  body = { error: "Invalid API key." };
  await assert.rejects(() => w.search({ query: "x" }), /Invalid API key/);
});
