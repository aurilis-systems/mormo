import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { openDb } from "../src/db.js";
import { Pages } from "../src/pages.js";
import { toolByName } from "../src/tools/index.js";
import { BRIEF_CSP, saveBrief } from "../src/briefs.js";
import { checkReport, REPORT_CSS, renderReport, safeUrl, type FlightOption, type Report } from "../src/report-template.js";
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

const opts = { when: "Thursday, November 26, 2026 · 07:05", footer: [{ label: "← home", url: "https://mormo.example/home?k=x" }] };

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

test("template: explicit colors in light and dark, every var() with a fallback", () => {
  const html = renderReport(WX, opts);
  assert.ok(html.includes(REPORT_CSS));
  assert.match(REPORT_CSS, /html,body\{background-color:#f7f3ec;color:#2b2722\}/, "light: written out");
  const dark = REPORT_CSS.slice(REPORT_CSS.indexOf("@media(prefers-color-scheme:dark)"));
  assert.ok(dark.length > 40 && REPORT_CSS.trimEnd().endsWith(dark.trimEnd()), "dark block comes last, so it wins");
  assert.match(dark, /html,body\{background-color:#1b1916;color:#ebe5da\}/, "dark: written out");
  assert.ok(!/var\(--[a-z]+\)/.test(REPORT_CSS), "no var() without a fallback");
  for (const v of REPORT_CSS.match(/var\(--[a-z]+,#[0-9a-f]{6}\)/g) ?? []) assert.ok(v, v);
  assert.match(REPORT_CSS, /max-width:680px/);
  assert.match(html, /<meta name="color-scheme" content="light dark">/);
  assert.match(html, /<span>mormo · wx<\/span><time>Thursday, November 26, 2026 · 07:05<\/time>/);
  assert.match(html, /<footer><a href="https:\/\/mormo\.example\/home\?k=x"[^>]*>← home<\/a>/);
  assertInert(html);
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
  assert.equal(html.match(/<style>/g)?.length, 1, "only the template's own style");
  assert.ok(html.includes(`href="https://example.org/a?b=1&#38;c=%3C2%3E"`));
  assert.equal(safeUrl("javascript:alert(1)"), undefined);
  assert.equal(safeUrl("ftp://x"), undefined);
});

test("wx: alerts first, then exactly 4 tiles; the wx section leads the page", () => {
  const html = renderReport(WX, opts);
  const alert = html.indexOf("Winter Weather Advisory");
  const tiles = html.indexOf(`class="tiles"`);
  assert.ok(alert > 0 && tiles > alert && html.indexOf("Roads icy") > tiles, "alerts, tiles, then detail");
  assert.equal(html.match(/class="tile"/g)?.length, 4);
  assert.match(html, /<span class="n">01<\/span>Burlington, VT/);
  assert.match(html, /<span class="n">02<\/span>Detail/);
  const calm = renderReport({ ...WX, sections: [{ title: "Here", wx: { alerts: [], periods: WX.sections[1]!.wx!.periods } }] }, opts);
  assert.match(calm, /No active alerts/);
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
  assert.match(html, /<b class="t">07:05<\/b><span>BTV · Fri Dec 4<\/span>/);
  assert.match(html, /<b class="t">13:42<\/b><span>SFO<\/span>/);
  assert.match(html, /Connect <b>ATL<\/b> · <span class="mono">1h 05m<\/span>/);
  assert.match(html, /Nonstop, no connections/);
  assert.match(html, /<a class="btn" href="https:\/\/www\.delta\.com\/flight-search\/book\?x=1" rel="noreferrer">Main · \$412<\/a>/);
  assert.equal(html.match(/class="card pick"/g)?.length, 1);
  assert.match(html, /<span class="badge">pick<\/span>Delta DL 1234/);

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
  assert.match(news, /<span class="meta">06:40 · Reuters<\/span><a href="https:\/\/reuters\.com\/a" rel="noreferrer">A story<\/a>/);
  assert.match(news, /mormo · news/);

  const chart: Report = { kind: "chart", title: "ETH 1W", headline: "Up.", sections: [{ title: "ETH", chart: { label: "ETH", points: [{ x: "Nov 19", y: 3000 }, { x: "Nov 22", y: 3150 }, { x: "Nov 26", y: 3100 }] } }] };
  checkReport(chart);
  const html = renderReport(chart, opts);
  assertInert(html);
  assert.match(html, /<svg class="plot" viewBox="0 0 640 260"/);
  assert.match(html, /<polyline class="ln" points="[\d., ]+" fill="none" stroke="#a0522d"/, "line has an explicit color too");
  assert.match(html, />Nov 19<\/text>.*>Nov 26<\/text>/);
  assert.throws(() => checkReport({ ...chart, sections: [{ title: "x", text: "no plot" }] }), /chart/);

  const other = renderReport({ kind: "other", title: "Misc", headline: "h", sections: [{ title: "A", rows: [{ label: "Total", value: "$12" }] }, { title: "B", links: [{ label: "Go", url: "https://x.example" }] }] }, opts);
  assert.match(other, /<span class="n">01<\/span>A.*<span class="n">02<\/span>B/s);
  assert.match(other, /<dt>Total<\/dt><dd>\$12<\/dd>/);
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
  assert.equal(page.headers["Content-Security-Policy"], BRIEF_CSP);
  assert.match(page.body, /Winter Weather Advisory/);
  assert.ok(page.body.includes(`href="${homeLink(pages).replace(/&/g, "&#38;")}"`), "links home");
  assert.ok(page.body.includes(reportsArchiveLink(pages)), "links to the archive");
  assertInert(page.body);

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
  saveBrief(db, { kind: "morning", title: "Thursday brief", html: "<p>x</p>" }, NOW);

  const all = await get(reportsArchiveLink(pages));
  assert.equal(all.status, 200);
  assertInert(all.body);
  assert.match(all.body, /mormo · reports/);
  assert.match(all.body, /2 reports, newest first/);
  assert.ok(all.body.indexOf("Wire") < all.body.indexOf("Wx &#60;one&#62;"), "newest first, titles escaped");
  assert.ok(all.body.includes(reportLink(pages, a)) && all.body.includes(reportLink(pages, b)));
  assert.match(all.body, /Wednesday, November 25, 2026/);
  assert.match(all.body, /<a class="btn" aria-current="page" href="[^"]+" rel="noreferrer">All<\/a>/);

  const wx = await get(`${reportsArchiveLink(pages)}&kind=wx`);
  assert.match(wx.body, /1 report \(wx\)/);
  assert.ok(!wx.body.includes(reportLink(pages, b)));
  assert.match(wx.body, /aria-current="page" href="[^"]+kind=wx"/);

  const home = await get(homeLink(pages));
  assert.equal(home.status, 200);
  assertInert(home.body);
  assert.match(home.body, /mormo · home/);
  assert.ok(home.body.includes(reportLink(pages, b)), "latest reports");
  assert.match(home.body, /Thursday brief/);
  assert.ok(home.body.includes(pages.signedLink("/briefs")), "briefs archive");
  assert.ok(home.body.includes(pages.signedLink("/activity")), "activity log");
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
  assert.match(page.body, /mormo · chart/);
  assert.match(page.body, /<svg class="plot"/);
  assert.match(page.body, /ETH is (up|down) [\d.]+% over 24H/);
  assertInert(page.body);

  const img = (await tool.run(tool.input.parse({ symbol: "ETH", range: "24H", format: "printout" }), ctx)) as { sent: boolean; url?: string };
  assert.equal(img.sent, true);
  assert.equal(img.url, undefined);
  assert.equal(sent.length, 1);
});
