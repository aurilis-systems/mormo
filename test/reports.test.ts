import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { openDb } from "../src/db.js";
import { Pages } from "../src/pages.js";
import { toolByName } from "../src/tools/index.js";
import { BRIEF_CSP } from "../src/briefs.js";
import { chartSvg, checkReport, renderReport, safeUrl, type FlightOption, type Report } from "../src/report-template.js";
import { UI_CSS } from "../src/ui/index.js";
import { getReport, homeLink, reportLink, reportsArchiveLink, reportsRoute, saveReport } from "../src/reports.js";
import { zonedToUtc } from "../src/time.js";
import type { Config } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";

const TZ = "America/New_York";
const NOW = zonedToUtc(2026, 11, 26, 7, 5, TZ);

function setup() {
  process.env.ANTHROPIC_API_KEY ??= "test-key";
  const home = mkdtempSync(join(tmpdir(), "mormo-reports-"));
  const db = openDb(home);
  const cfg = { home, timezone: TZ, pages: { base_url: "https://mormo.example" } } as unknown as Config;
  const pages = new Pages(cfg, () => ({}), undefined, new Map());
  const sent: unknown[] = [];
  const ctx = { cfg, db, pages, mail: new Map(), calendars: new Map(), priceSymbols: ["ETH"], sendToOwner: async (...a: unknown[]) => void sent.push(a), now: () => NOW } as unknown as ToolCtx;
  const route = reportsRoute(db, pages, TZ, () => NOW);
  const get = async (url: string) => {
    const res = { status: 0, body: "", headers: {} as Record<string, string>, writeHead(s: number, h: Record<string, string>) { this.status = s; this.headers = h; return this; }, end(b: string) { this.body = b; return this; } };
    await route({} as IncomingMessage, res as unknown as ServerResponse, new URL(url), { "Content-Security-Policy": "default" });
    return res;
  };
  return { db, pages, ctx, get, sent };
}

const opts = { when: "Thursday, November 26, 2026 · 07:05", home: "https://mormo.example/home?k=x", footer:[{ label: "← home", url: "https://mormo.example/home?k=x" }] };

const flight = (o: Partial<FlightOption> = {}): FlightOption => ({
  title: "Delta DL 1234 → DL 88",
  depart: { airport: "BTV", time: "07:05", date: "Fri Dec 4" },
  arrive: { airport: "SFO", time: "13:42" },
  duration: "9h 37m",
  connections: [{ airport: "ATL", time: "1h 05m" }],
  fares: [
    { name: "Main", price: "$412", url: "https://www.delta.com/flight-search/book?x=1" },
    { name: "Comfort+", price: "$598", url: "https://www.delta.com/flight-search/book?x=2" },
  ],
  ...o,
});

const WX: Report = {
  kind: "wx",
  title: "Burlington weather, Thu",
  headline: "Snow tonight, 3 to 5 inches by morning.",
  sections: [
    { title: "Detail", text: "Roads icy before 9." },
    {
      title: "Burlington, VT",
      wx: {
        place: "Burlington, VT",
        alerts: [{ title: "Winter Weather Advisory", until: "Fri 10:00", detail: "Snow 3-5 in." }],
        periods: [
          { name: "Today", temp: "34°", summary: "Cloudy" },
          { name: "Tonight", temp: "24°", summary: "Snow", precip: "90%" },
          { name: "Fri", temp: "30°", summary: "Flurries", wind: "NW 15" },
          { name: "Fri night", temp: "18°", summary: "Clear" },
        ],
      },
    },
  ],
};

// The page as a whole must never act on its own: no scripts, no handlers, nothing loaded.
// Checked on the tags themselves: escaped text may still read "onerror=", harmlessly.
/** A served report without the Export PDF button and its script (test/pdf-export.test.ts): the report itself. */
const reportOnly = (html: string) => html.replace(/<script type="module" nonce="[^"]+">[\s\S]*?<\/script>/, "").replace(/<p id="pdf-export".*?<\/p>/, "");

function assertInert(html: string) {
  const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
  assert.ok(!/@import|url\(/i.test(css), "the stylesheet loads nothing");
  const tags = html.match(/<[a-z][^>]*>/gi) ?? [];
  assert.ok(tags.length > 10);
  for (const t of tags) {
    assert.ok(!/^<(script|iframe|object|embed|img|link|image|use|foreignobject|form|base)\b/i.test(t), `no loading or active tags: ${t}`);
    assert.ok(!/^<meta[^>]+http-equiv/i.test(t), t);
    assert.ok(!/\son[a-z]+\s*=/i.test(t), `no event handlers: ${t}`);
    assert.ok(!/\s(src|srcset|xlink:href|background|style)\s*=/i.test(t), `no src or inline style: ${t}`);
    for (const m of t.matchAll(/\shref="([^"]*)"/g)) assert.match(m[1]!, /^https?:\/\//, `links are http(s) only: ${t}`);
  }
}

// The look the owner picked for every private page (self-edit #70): nothing of the old report
// theme may come back. Checked on the whole page, the shared stylesheet included.
function assertPlain(html: string) {
  const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
  assert.ok(css.startsWith(UI_CSS), "the shared stylesheet, not a report theme");
  assert.doesNotMatch(css.slice(UI_CSS.length), /#[0-9a-f]{3,6}\b|border-radius|box-shadow|gradient|background|text-transform|letter-spacing|var\(--(link|bad)\)/i, "the page's own CSS adds no color or decoration");
  assert.doesNotMatch(html, /class="(card|pick|badge|btn|tile|tiles|alert|headline|n|top|times|links|items|note)\b/, "no old classes");
  assert.doesNotMatch(html, /\s(fill|stroke)="(?!none|currentColor)/, "the plot is in the text color only");
  assert.doesNotMatch(html, /…/, "nothing cut short");
}

test("template: the shared plain page, title, plain headline, numbered h2s, footer home", () => {
  const html = renderReport(WX, opts);
  assertInert(html);
  assertPlain(html);
  assert.match(html, /<p class="meta"><a href="https:\/\/mormo\.example\/home\?k=x">mormo<\/a> · wx · Thursday, November 26, 2026 · 07:05<\/p>\n<h1>Burlington weather, Thu<\/h1>\n<p>Snow tonight, 3 to 5 inches by morning\.<\/p>/);
  assert.match(html, /<h2>1\. Burlington, VT<\/h2>/);
  assert.match(html, /<h2>2\. Detail<\/h2><p>Roads icy before 9\.<\/p>/);
  assert.match(html, /<hr><footer class="meta"><a href="https:\/\/mormo\.example\/home\?k=x" rel="noreferrer">← home<\/a> · private page on your tailnet<\/footer>/);
});

test("template: hostile text is escaped and bad links are dropped", () => {
  const evil: Report = {
    kind: "news",
    title: `<script>alert(1)</script>`,
    headline: `"><img src=x onerror=alert(1)>`,
    sections: [
      {
        title: "</section><style>body{display:none}</style>",
        items: [
          { text: "story", url: "javascript:alert(1)", meta: "<b>06:40</b>" },
          { text: "ok", url: "https://example.org/a?b=1&c=<2>" },
        ],
        links: [{ label: "data", url: "data:text/html,<script>x</script>" }],
        rows: [{ label: "<i>", value: "<svg onload=alert(1)>" }],
      },
    ],
  };
  const html = renderReport(evil, opts);
  assertInert(html);
  assert.ok(!html.includes("<script>alert") && html.includes("&#60;script&#62;alert(1)"));
  assert.equal(html.match(/<style>/g)?.length, 1, "only the shared style");
  assert.ok(html.includes(`<li><span class="mono">&#60;b&#62;06:40&#60;/b&#62;</span> story</li>`), "a bad link is just text");
  assert.ok(html.includes("<li>data</li>"), "a data: link is just its label");
  assert.ok(html.includes(`href="https://example.org/a?b=1&#38;c=%3C2%3E"`));
  assert.equal(safeUrl("javascript:alert(1)"), undefined);
  assert.equal(safeUrl("ftp://x"), undefined);
});

test("wx: alerts first, then the 4 periods as a plain table; the wx section leads the page", () => {
  const html = renderReport(WX, opts);
  const alert = html.indexOf("Winter Weather Advisory");
  const periods = html.indexOf("<table>");
  assert.ok(alert > 0 && periods > alert && html.indexOf("Roads icy") > periods, "alerts, periods, then detail");
  assert.match(html, /<ul><li><b>Winter Weather Advisory<\/b>, until Fri 10:00<br><span class="meta">Snow 3-5 in\.<\/span><\/li><\/ul>/);
  assert.match(html, /<thead><tr><th>Period<\/th><th class="r">Temp<\/th><th>Forecast<\/th><th>Precip<\/th><th>Wind<\/th><\/tr><\/thead>/);
  assert.equal(html.match(/<tbody>[\s\S]*?<\/tbody>/)![0].match(/<tr>/g)?.length, 4);
  assert.match(html, /<tr><td>Tonight<\/td><td class="r">24°<\/td><td>Snow<\/td><td>90%<\/td><td><\/td><\/tr>/);
  assert.match(html, /<td>NW 15<\/td>/);
  const calm = renderReport({ ...WX, sections: [{ title: "Here", wx: { place: "Here, VT", alerts: [], periods: WX.sections[1]!.wx!.periods.map((p) => ({ name: p.name, temp: p.temp, summary: p.summary })) } }] }, opts);
  assert.match(calm, /<p>No active alerts for Here, VT\.<\/p>/);
  assert.match(calm, /<th>Forecast<\/th><\/tr>/, "no empty precip or wind columns");
  assertPlain(calm);
  assert.throws(() => checkReport({ ...WX, sections: [{ title: "x", wx: { alerts: [], periods: WX.sections[1]!.wx!.periods.slice(0, 3) } }] }), /exactly 4/);
  assert.throws(() => checkReport({ ...WX, sections: [{ title: "x", text: "no wx" }] }), /exactly one section with wx/);
  checkReport(WX);
});

test("flights: departure and arrival times, connections, fare links, one pick", () => {
  const r: Report = {
    kind: "flights",
    title: "BTV → SFO, Fri Dec 4",
    headline: "Delta via ATL at $412 Main is the pick.",
    sections: [{ title: "Outbound", flights: [flight({ pick: true }), flight({ title: "United UA 500", connections: [], fares: [{ name: "Economy", price: "$455", url: "https://united.com/x" }] })] }],
  };
  checkReport(r);
  const html = renderReport(r, opts);
  assertInert(html);
  assertPlain(html);
  assert.match(html, /<h3>Delta DL 1234 → DL 88 \(pick\)<\/h3><ul><li>Departs: <span class="mono">07:05<\/span> BTV, Fri Dec 4<\/li><li>Arrives: <span class="mono">13:42<\/span> SFO<\/li><li>Duration: 9h 37m<\/li>/);
  assert.match(html, /<li>Connections: ATL \(<span class="mono">1h 05m<\/span>\)<\/li>/);
  assert.match(html, /<li>Connections: Nonstop, no connections<\/li>/);
  assert.match(html, /<li>Fares: <ul><li><a href="https:\/\/www\.delta\.com\/flight-search\/book\?x=1" rel="noreferrer">Main · \$412<\/a><\/li><li><a href="https:\/\/www\.delta\.com\/flight-search\/book\?x=2" rel="noreferrer">Comfort\+ · \$598<\/a><\/li><\/ul><\/li>/);
  assert.equal(html.match(/\(pick\)/g)?.length, 1);
  assert.match(html, /<h3>United UA 500<\/h3>/);

  assert.throws(() => checkReport({ ...r, sections: [{ title: "x", flights: [flight(), flight()] }] }), /exactly one/);
  assert.throws(() => checkReport({ ...r, sections: [{ title: "x", flights: [flight({ pick: true }), flight({ pick: true })] }] }), /exactly one/);
  assert.throws(() => checkReport({ ...r, sections: [{ title: "x", flights: [flight({ pick: true, arrive: { airport: "SFO", time: " " } })] }] }), /arrival/);
  assert.throws(() => checkReport({ ...r, sections: [{ title: "x", text: "none" }] }), /at least one/);
  assert.throws(() => checkReport({ kind: "news", title: "t", headline: "h", sections: [{ title: "x", flights: [flight({ pick: true })] }] }), /belong/);
});

test("news, chart and other kinds render in the same template", () => {
  const news = renderReport(
    { kind: "news", title: "Morning wire", headline: "Three things.", sections: [{ title: "World", items: [{ meta: "06:40 · Reuters", text: "A story", url: "https://reuters.com/a", note: "Confirmed by two officials." }] }] },
    opts,
  );
  assert.match(news, /<h2>1\. World<\/h2><ul><li><span class="mono">06:40 · Reuters<\/span> <a href="https:\/\/reuters\.com\/a" rel="noreferrer">A story<\/a><br><span class="meta">Confirmed by two officials\.<\/span><\/li><\/ul>/);
  assert.match(news, /mormo<\/a> · news ·/);
  assertPlain(news);

  const chart: Report = { kind: "chart", title: "ETH 1W", headline: "Up.", sections: [{ title: "ETH", chart: { label: "ETH", unit: "USD", points: [{ x: "Nov 19", y: 3000 }, { x: "Nov 22", y: 3150 }, { x: "Nov 26", y: 3100 }] } }] };
  checkReport(chart);
  const html = renderReport(chart, opts);
  assertInert(html);
  assertPlain(html);
  assert.match(html, /<svg class="plot" viewBox="0 0 360 210"/);
  assert.match(html, /svg\.plot\{display:block;width:100%;max-width:560px;height:auto/, "full width on a phone, capped on a desktop");
  assert.equal(html.match(/<polyline /g)?.length, 1, "one line");
  assert.match(html, /<polyline points="[\d., ]+" fill="none" stroke="currentColor" stroke-width="1\.5"/, "dark: the text color, no fill");
  assert.ok((html.match(/<line [^>]*stroke="currentColor" stroke-opacity="0\.2" stroke-width="0\.75"/g)?.length ?? 0) >= 2, "thin grey gridlines");
  assert.match(html, />3,000<\/text>/, "labelled y ticks");
  assert.match(html, /text-anchor="end"[^>]*>USD<\/text>/, "the unit");
  assert.match(html, />Nov 19<\/text>.*>Nov 22<\/text>.*>Nov 26<\/text>/, "first, middle and last x labels");
  assert.doesNotMatch(html, /<(circle|rect|path|polygon)\b/, "nothing but the line, the grid and labels");
  assert.throws(() => checkReport({ ...chart, sections: [{ title: "x", text: "no plot" }] }), /chart/);
  // Long x labels: the middle one is dropped rather than overlap its neighbours.
  const wide = chartSvg({ points: [{ x: "Thu Nov 19 07:05 EST", y: 1 }, { x: "Sun Nov 22 07:05 EST", y: 2 }, { x: "Thu Nov 26 07:05 EST", y: 3 }] });
  assert.ok(wide.includes(">Thu Nov 19 07:05 EST<") && wide.includes(">Thu Nov 26 07:05 EST<") && !wide.includes("Sun Nov 22"));
  assert.match(chartSvg({ points: [{ x: "a", y: 1 }] }), /Not enough points/);

  const other = renderReport(
    {
      kind: "other",
      title: "Misc",
      headline: "h",
      sections: [
        { title: "A", rows: [{ label: "Total", value: "$12" }] },
        { title: "B", links: [{ label: "Go", url: "https://x.example" }, { label: "Also", url: "https://y.example" }] },
        { title: "C", rows: [{ label: "Vol", value: "41.2%", note: "30d realized" }, { label: "Spot", value: "$3,410" }] },
      ],
    },
    opts,
  );
  assertPlain(other);
  assert.match(other, /<h2>1\. A<\/h2>.*<h2>2\. B<\/h2>.*<h2>3\. C<\/h2>/s);
  assert.match(other, /<h2>1\. A<\/h2><div class="tw"><table><tbody><tr><td>Total<\/td><td><span class="mono">\$12<\/span><\/td><\/tr><\/tbody><\/table><\/div>/, "two columns, no header row");
  assert.match(other, /<tr><td>Vol<\/td><td><span class="mono">41\.2%<\/span><\/td><td>30d realized<\/td><\/tr><tr><td>Spot<\/td><td><span class="mono">\$3,410<\/span><\/td><td><\/td><\/tr>/, "a note column when a row has a note");
  assert.match(other, /<ul><li><a href="https:\/\/x\.example\/" rel="noreferrer">Go<\/a><\/li><li><a href="https:\/\/y\.example\/" rel="noreferrer">Also<\/a><\/li><\/ul>/, "links one per line");
});

test("report #7's shape (wstETH vol: two charts, rows, text) renders in the plain look in full", () => {
  const long = "wstETH 30-day realized volatility versus ETH, and what it means for the leverage loop on Aave";
  const days = Array.from({ length: 30 }, (_, i) => `Nov ${i + 1}`);
  const r: Report = {
    kind: "chart",
    title: long,
    headline: "wstETH vol tracks ETH closely; the peg spread stayed under 10 bps all month.",
    sections: [
      { title: "30d realized vol", chart: { label: "wstETH vol", unit: "%", points: days.map((x, i) => ({ x, y: 40 + Math.sin(i / 4) * 6 })) } },
      { title: "wstETH/ETH spread", chart: { label: "spread", unit: "bps", points: days.map((x, i) => ({ x, y: 3 + Math.cos(i / 3) * 4 })) } },
      { title: "Numbers", rows: [{ label: "Vol now", value: "41.8%", note: "Dec 1" }, { label: "Max spread", value: "9.6 bps" }] },
      { title: "Read", text: "Nothing unusual.\n\nThe loop's health factor stays above 1.6 at these levels." },
    ],
  };
  checkReport(r);
  const html = renderReport(r, opts);
  assertInert(html);
  assertPlain(html);
  assert.ok(html.includes(`<title>${long}</title>`) && html.includes(`<h1>${long}</h1>`), "the full title");
  assert.equal(html.match(/<svg class="plot"/g)?.length, 2);
  assert.match(html, />%<\/text>/);
  assert.match(html, />bps<\/text>/);
  assert.match(html, /<h2>4\. Read<\/h2><p>Nothing unusual\.<\/p>\n<p>The loop&#39;s health factor/);
});

test("report_publish: validates, saves, returns signed links; each opens only with its own key", async () => {
  const { db, pages, ctx, get } = setup();
  const tool = toolByName.get("report_publish")!;
  assert.ok(!tool.confirm, "no approval: tailnet-only, signed, inert page");
  const out = (await tool.run(tool.input.parse(WX), ctx)) as { id: number; url: string; archive: string; home: string };
  assert.equal(out.url, reportLink(pages, out.id));
  assert.equal(out.archive, reportsArchiveLink(pages));
  assert.equal(out.home, homeLink(pages));
  assert.equal(getReport(db, out.id)!.kind, "wx");
  await assert.rejects(Promise.resolve().then(() => tool.run(tool.input.parse({ ...WX, sections: [{ title: "x", text: "y" }] }), ctx)), /wx/);
  assert.throws(() => tool.input.parse({ ...WX, kind: "sports" }));

  const page = await get(out.url);
  assert.equal(page.status, 200);
  assert.ok(page.headers["Content-Security-Policy"]!.startsWith(`${BRIEF_CSP}; script-src 'nonce-`));
  page.body = reportOnly(page.body);
  assert.match(page.body, /Winter Weather Advisory/);
  assert.ok(page.body.includes(`href="${homeLink(pages).replace(/&/g, "&#38;")}"`), "links home");
  assert.ok(page.body.includes(reportsArchiveLink(pages)), "links to the archive");
  assertInert(page.body);

  assertPlain(page.body);

  // A report stored before the plain look (the same JSON spec, written straight to the table)
  // opens in the new look: nothing to migrate.
  const old = Number(db.prepare("INSERT INTO reports(kind, title, created_at, spec) VALUES('news', 'Old wire', ?, ?)").run(NOW - 30 * 86400_000, JSON.stringify({ kind: "news", title: "Old wire", headline: "From before.", sections: [{ title: "World", items: [{ meta: "06:40", text: "A story", url: "https://reuters.com/a" }], links: [{ label: "More", url: "https://reuters.com" }] }] })).lastInsertRowid);
  const oldPage = await get(reportLink(pages, old));
  assert.equal(oldPage.status, 200);
  oldPage.body = reportOnly(oldPage.body);
  assertInert(oldPage.body);
  assertPlain(oldPage.body);
  assert.match(oldPage.body, /<h1>Old wire<\/h1>\n<p>From before\.<\/p>\n<h2>1\. World<\/h2>/);

  const other = saveReport(db, { ...WX, title: "Other" }, NOW);
  const k = new URL(out.url).searchParams.get("k");
  assert.equal((await get(`https://mormo.example/reports/${other}?k=${k}`)).status, 404, "a report's key opens only that report");
  assert.equal((await get(`https://mormo.example/reports?k=${k}`)).status, 404);
  assert.equal((await get(`https://mormo.example/reports/${out.id}`)).status, 404);
  assert.equal((await get(`https://mormo.example/home?k=${k}`)).status, 404);
});

test("archive and home: every report listed, filters by kind, links back home", async () => {
  const { db, pages, get } = setup();
  const a = saveReport(db, { ...WX, title: "Wx <one>" }, NOW - 86400_000);
  const b = saveReport(db, { kind: "news", title: "Wire", headline: "h", sections: [{ title: "s", text: "t" }] }, NOW);

  const all = await get(reportsArchiveLink(pages));
  assert.equal(all.status, 200);
  assertInert(all.body);
  assertPlain(all.body);
  assert.match(all.body, /mormo<\/a> · reports · /);
  assert.match(all.body, /<h1>Reports<\/h1>\n<p>2 reports, newest first\.<\/p>/);
  assert.ok(all.body.indexOf("Wire") < all.body.indexOf("Wx &#60;one&#62;"), "newest first, titles escaped");
  assert.ok(all.body.includes(reportLink(pages, a)) && all.body.includes(reportLink(pages, b)));
  assert.match(all.body, /<h2>Wednesday, November 25, 2026<\/h2><ul><li><span class="mono">[^<]+ · wx<\/span> <a href="[^"]+" rel="noreferrer">Wx &#60;one&#62;<\/a><\/li><\/ul>/, "a plain h2 per day, no numbers");
  assert.match(all.body, /<p><b aria-current="page">All<\/b> · <a href="[^"]+kind=wx">Wx<\/a> · /, "filters as one line of text links");

  const wx = await get(`${reportsArchiveLink(pages)}&kind=wx`);
  assert.match(wx.body, /1 report \(wx\)/);
  assert.ok(!wx.body.includes(reportLink(pages, b)));
  assert.match(wx.body, /<b aria-current="page">Wx<\/b>/);
  assert.match((await get(`${reportsArchiveLink(pages)}&kind=flights`)).body, /<p class="meta">No flights reports yet\.<\/p>/);

  assert.ok(all.body.includes('href="https://mormo.example/"'), "links to the app's home");
  const old = await get(pages.signedLink("/home"));
  assert.equal(old.status, 303, "an old link to the second home page goes to the app's");
  assert.equal(old.headers.Location, "https://mormo.example/");
});

// The greenbar image needs rsvg-convert, which the host has (src/render.ts) and a dev Mac may not.
const noRsvg = !existsSync("/usr/bin/rsvg-convert") && "rsvg-convert not installed here";

test("price_chart: publishes a chart report by default, the greenbar image only on request", { skip: noRsvg }, async () => {
  const { db, ctx, get, sent } = setup();
  const ins = db.prepare("INSERT INTO price_samples(asset, at, usd) VALUES('ETH', ?, ?)");
  const from = NOW - 86400_000;
  for (let i = 0; i <= 288; i++) ins.run(from + i * 300_000, 3000 + Math.sin(i / 20) * 50);
  const tool = toolByName.get("price_chart")!;
  const out = (await tool.run(tool.input.parse({ symbol: "ETH", range: "24H" }), ctx)) as { url: string; change_pct: number };
  assert.equal(sent.length, 0, "nothing sent: the link goes in the reply");
  const page = await get(out.url);
  assert.equal(page.status, 200);
  page.body = reportOnly(page.body);
  assert.match(page.body, /mormo<\/a> · chart · /);
  assert.match(page.body, /<svg class="plot"/);
  assertPlain(page.body);
  assert.match(page.body, /<h2>3\. Source<\/h2>/);
  assert.match(page.body, /ETH is (up|down) [\d.]+% over 24H/);
  assertInert(page.body);

  const img = (await tool.run(tool.input.parse({ symbol: "ETH", range: "24H", format: "printout" }), ctx)) as { sent: boolean; url?: string };
  assert.equal(img.sent, true);
  assert.equal(img.url, undefined);
  assert.equal(sent.length, 1);
});
