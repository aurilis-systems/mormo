import { escapeHtml } from "./pages.js";
import { fmtPrice, niceStep } from "./charts.js";

// The one look every report shares (wx, flights, news, charts, and the reports archive and home
// page), after the brief design (vault notes/brief-design.md): warm paper, dark when the device
// is, sans body, mono labels and numbers, 680px wide at most, phone first. A top line
// 'mormo · <kind>' with the date and time, the title and a headline sentence, numbered
// sections, a footer with the way home.
//
// Everything here is built from structured fields, and every field is escaped: the text is
// model-written, often from third-party pages and feeds, so nothing in it can become markup.
// No scripts, no external loads (no fonts, images or stylesheets); charts are inline SVG.
// Links go only to http(s) URLs, and only on a click.

export type ReportKind = "wx" | "flights" | "news" | "chart" | "other";
export const REPORT_KINDS: readonly ReportKind[] = ["wx", "flights", "news", "chart", "other"];

export interface Link {
  label: string;
  url: string;
  current?: boolean; // the view being shown (an archive filter)
}
export interface Row {
  label: string;
  value: string;
  note?: string;
}
export interface Item {
  text: string;
  url?: string;
  meta?: string; // short mono prefix: a time, an outlet, a kind
  note?: string;
}
export interface Chart {
  label?: string;
  unit?: string;
  points: { x: string; y: number }[];
}
export interface WxAlert {
  title: string;
  detail?: string;
  until?: string;
}
export interface WxPeriod {
  name: string;
  temp: string;
  summary: string;
  precip?: string;
  wind?: string;
}
export interface Wx {
  place?: string;
  alerts: WxAlert[];
  periods: WxPeriod[];
}
export interface FlightEnd {
  airport: string;
  time: string; // local to the airport
  date?: string;
}
export interface FlightOption {
  title: string;
  depart: FlightEnd;
  arrive: FlightEnd;
  duration?: string;
  connections: { airport: string; time: string; note?: string }[];
  fares: { name: string; price: string; url: string; note?: string }[];
  pick?: boolean;
  note?: string;
}
export interface Section {
  title: string;
  text?: string;
  rows?: Row[];
  items?: Item[];
  links?: Link[];
  chart?: Chart;
  wx?: Wx;
  flights?: FlightOption[];
}
export interface Report {
  kind: ReportKind;
  title: string;
  headline: string;
  sections: Section[];
}

/**
 * What each kind must hold, so a report always shows what the owner asked for: a wx report
 * one wx block with exactly four periods; a flights report departure and arrival times,
 * connections and fares with links for every option, and exactly one pick; a chart report a
 * plot. Throws with what's missing, for the model to fix.
 */
export function checkReport(r: Report): void {
  const all = <T>(f: (s: Section) => T[] | undefined) => r.sections.flatMap((s) => f(s) ?? []);
  if (r.kind === "wx") {
    const wx = r.sections.filter((s) => s.wx);
    if (wx.length !== 1) throw new Error("a wx report needs exactly one section with wx (alerts, then 4 periods)");
    if (wx[0]!.wx!.periods.length !== 4) throw new Error("wx needs exactly 4 periods (e.g. Today, Tonight, Tomorrow, Tomorrow night)");
  }
  if (r.kind === "flights") {
    const opts = all((s) => s.flights);
    if (!opts.length) throw new Error("a flights report needs at least one section with flights");
    for (const o of opts) {
      if (!o.depart.time.trim() || !o.arrive.time.trim()) throw new Error(`${o.title}: departure and arrival local times are both required`);
      if (!o.fares.length) throw new Error(`${o.title}: give at least one fare with its booking link`);
    }
    if (opts.filter((o) => o.pick).length !== 1) throw new Error("mark exactly one flight option as the pick (pick: true)");
  }
  if (r.kind === "chart" && !all((s) => (s.chart ? [s.chart] : undefined)).length) throw new Error("a chart report needs a section with a chart");
  for (const s of r.sections) {
    if (s.flights && r.kind !== "flights") throw new Error("flights sections belong in a flights report");
    if (s.wx && r.kind !== "wx") throw new Error("wx sections belong in a wx report");
  }
}

/** Only http(s) links are kept; anything else (javascript:, data:, a bare word) isn't a link. */
export function safeUrl(u: string): string | undefined {
  try {
    const p = new URL(u);
    return p.protocol === "https:" || p.protocol === "http:" ? p.href : undefined;
  } catch {
    return undefined;
  }
}

const e = escapeHtml;
const a = (url: string, inner: string, cls = "", current = false) => {
  const href = safeUrl(url);
  const c = cls ? ` class="${cls}"` : "";
  return href ? `<a${c}${current ? ' aria-current="page"' : ""} href="${e(href)}" rel="noreferrer">${inner}</a>` : `<span${c}>${inner}</span>`;
};

// Every color is written out: as a var() with its light value as the fallback, and once more
// as plain values for html and body in each scheme, so a missing variable can't leave text
// the color of the paper. The dark block comes last, so it wins when the device is dark.
export const REPORT_CSS = `:root{--paper:#f7f3ec;--ink:#2b2722;--muted:#8a8073;--rule:#e3dbcf;--card:#fffdf8;--accent:#a0522d;--warn:#9b2c1f;--warnbg:#fbe9e4;--pick:#2f6b3a;--pickbg:#eaf3e6}
*{box-sizing:border-box}
html,body{background-color:#f7f3ec;color:#2b2722}
body{font:16px/1.55 -apple-system,system-ui,"Helvetica Neue",Arial,sans-serif;max-width:680px;margin:0 auto;padding:1.25rem 1rem 2.5rem;background-color:var(--paper,#f7f3ec);color:var(--ink,#2b2722);overflow-wrap:anywhere;-webkit-text-size-adjust:100%}
a{color:var(--accent,#a0522d)}
.mono,.top,.n,dt,dd,.meta,.t,.badge,.btn,footer,.tile .temp,.axis{font-family:"Berkeley Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.top{display:flex;justify-content:space-between;gap:.5rem;flex-wrap:wrap;font-size:.75rem;letter-spacing:.04em;color:var(--muted,#8a8073);border-bottom:1px solid var(--rule,#e3dbcf);padding-bottom:.5rem}
h1{font-size:1.35rem;line-height:1.25;font-weight:650;margin:1rem 0 .3rem;letter-spacing:-.01em}
.headline{font-size:1.05rem;margin:0 0 1rem}
section{margin:1.5rem 0}
h2{font-size:.8rem;font-weight:600;text-transform:uppercase;letter-spacing:.06em;margin:0 0 .6rem;padding-bottom:.3rem;border-bottom:1px solid var(--rule,#e3dbcf);color:var(--ink,#2b2722)}
.n{color:var(--accent,#a0522d);margin-right:.5rem}
p{margin:.4rem 0}
dl{margin:0}dl div{display:flex;justify-content:space-between;gap:1rem;padding:.35rem 0;border-bottom:1px solid var(--rule,#e3dbcf)}
dt{font-size:.75rem;text-transform:uppercase;letter-spacing:.04em;color:var(--muted,#8a8073);padding-top:.15rem}
dd{margin:0;text-align:right;font-size:.95rem}
.note{display:block;font-family:-apple-system,system-ui,sans-serif;font-size:.8rem;color:var(--muted,#8a8073)}
ul.items{list-style:none;margin:0;padding:0}ul.items li{padding:.45rem 0;border-bottom:1px solid var(--rule,#e3dbcf)}
.meta{font-size:.72rem;letter-spacing:.03em;color:var(--muted,#8a8073);margin-right:.5rem}
.links{display:flex;flex-wrap:wrap;gap:.5rem;margin:.6rem 0}
.btn{display:inline-block;font-size:.8rem;padding:.4rem .75rem;border:1px solid var(--accent,#a0522d);border-radius:1rem;text-decoration:none;color:var(--accent,#a0522d);background-color:var(--card,#fffdf8)}
.btn[aria-current]{background-color:var(--ink,#2b2722);border-color:var(--ink,#2b2722);color:var(--paper,#f7f3ec)}
.card{background-color:var(--card,#fffdf8);color:var(--ink,#2b2722);border:1px solid var(--rule,#e3dbcf);border-radius:.6rem;padding:.75rem .85rem;margin:.6rem 0}
.card.pick{border:2px solid var(--pick,#2f6b3a);background-color:var(--pickbg,#eaf3e6)}
.badge{display:inline-block;font-size:.68rem;letter-spacing:.06em;text-transform:uppercase;padding:.05rem .45rem;border-radius:.6rem;background-color:var(--pick,#2f6b3a);color:var(--paper,#f7f3ec);margin-right:.4rem;vertical-align:.1rem}
.ft{font-weight:600}
.times{display:flex;align-items:center;gap:.6rem;margin:.5rem 0}
.times .end{display:flex;flex-direction:column}.times .t{font-size:1.25rem;font-weight:600}.times .end span{font-size:.75rem;color:var(--muted,#8a8073)}
.times .via{flex:1;text-align:center;font-size:.75rem;color:var(--muted,#8a8073);border-bottom:1px dashed var(--rule,#e3dbcf);padding-bottom:.2rem}
.conn{font-size:.85rem;margin:.3rem 0}
.alert{background-color:var(--warnbg,#fbe9e4);color:var(--warn,#9b2c1f);border-left:3px solid var(--warn,#9b2c1f);padding:.5rem .7rem;margin:.4rem 0;border-radius:.3rem}
.alert b{display:block}.alert span{display:block;font-size:.85rem;color:var(--ink,#2b2722)}
.tiles{display:grid;grid-template-columns:1fr 1fr;gap:.5rem;margin-top:.6rem}
.tile{background-color:var(--card,#fffdf8);color:var(--ink,#2b2722);border:1px solid var(--rule,#e3dbcf);border-radius:.6rem;padding:.6rem .7rem}
.tile .name{font-size:.72rem;text-transform:uppercase;letter-spacing:.05em;color:var(--muted,#8a8073)}.tile .temp{font-size:1.35rem;font-weight:600}.tile .sum{font-size:.85rem}
svg.plot{display:block;width:100%;height:auto;margin:.4rem 0}
.plot .ln{stroke:var(--accent,#a0522d)}.plot .gl{stroke:var(--rule,#e3dbcf)}.plot .axis{fill:var(--muted,#8a8073)}.plot .dot{fill:var(--accent,#a0522d)}
footer{margin-top:2.5rem;padding-top:.6rem;border-top:1px solid var(--rule,#e3dbcf);font-size:.72rem;letter-spacing:.03em;color:var(--muted,#8a8073);display:flex;flex-wrap:wrap;gap:.4rem 1rem}
footer a{color:var(--muted,#8a8073)}
@media(min-width:560px){.tiles{grid-template-columns:repeat(4,1fr)}body{padding-top:2rem}}
@media(prefers-color-scheme:dark){:root{--paper:#1b1916;--ink:#ebe5da;--muted:#9a9183;--rule:#3a352e;--card:#24211d;--accent:#e0a07a;--warn:#f0a090;--warnbg:#3a201b;--pick:#9fd0a6;--pickbg:#1f2e21}
html,body{background-color:#1b1916;color:#ebe5da}}`;

/** An inline SVG line plot: round-number gridlines labelled on the left, first/middle/last x labels. */
export function chartSvg(c: Chart): string {
  const pts = c.points.filter((p) => Number.isFinite(p.y));
  if (pts.length < 2) return `<p class="note">Not enough points to plot.</p>`;
  const W = 640, H = 260, L = 64, R = 12, T = 12, B = 30;
  let lo = Math.min(...pts.map((p) => p.y));
  let hi = Math.max(...pts.map((p) => p.y));
  if (hi === lo) (hi += Math.abs(hi) * 0.01 || 1), (lo -= Math.abs(lo) * 0.01 || 1);
  const step = niceStep(hi - lo);
  const x = (i: number) => L + ((W - L - R) * i) / (pts.length - 1);
  const y = (v: number) => T + ((hi - v) / (hi - lo)) * (H - T - B);
  const f = (n: number) => n.toFixed(1);
  const grid: string[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) {
    grid.push(`<line class="gl" x1="${L}" x2="${W - R}" y1="${f(y(v))}" y2="${f(y(v))}" stroke="#e3dbcf" stroke-width="1"/>`);
    grid.push(`<text class="axis" x="${L - 6}" y="${f(y(v) + 4)}" text-anchor="end" font-size="11" fill="#8a8073">${e(fmtPrice(v))}</text>`);
  }
  const xs = [0, Math.floor((pts.length - 1) / 2), pts.length - 1].map((i, k) => {
    const anchor = ["start", "middle", "end"][k];
    return `<text class="axis" x="${f(x(i))}" y="${H - 8}" text-anchor="${anchor}" font-size="11" fill="#8a8073">${e(pts[i]!.x.slice(0, 24))}</text>`;
  });
  const line = pts.map((p, i) => `${f(x(i))},${f(y(p.y))}`).join(" ");
  const last = pts[pts.length - 1]!;
  const label = `${c.label ?? "Chart"}: ${pts[0]!.x} to ${last.x}, last ${fmtPrice(last.y)}${c.unit ? ` ${c.unit}` : ""}`;
  return `<svg class="plot" viewBox="0 0 ${W} ${H}" role="img" aria-label="${e(label)}" xmlns="http://www.w3.org/2000/svg">${grid.join("")}${xs.join("")}<polyline class="ln" points="${line}" fill="none" stroke="#a0522d" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/><circle class="dot" cx="${f(x(pts.length - 1))}" cy="${f(y(last.y))}" r="3.5" fill="#a0522d"/></svg>`;
}

function flightHtml(o: FlightOption): string {
  const end = (p: FlightEnd) => `<div class="end"><b class="t">${e(p.time)}</b><span>${e(p.airport)}${p.date ? ` · ${e(p.date)}` : ""}</span></div>`;
  const via = o.connections.length ? `${o.connections.length} stop${o.connections.length > 1 ? "s" : ""}` : "nonstop";
  const conn = o.connections.length
    ? o.connections.map((c) => `<div class="conn">Connect <b>${e(c.airport)}</b> · <span class="mono">${e(c.time)}</span>${c.note ? ` · ${e(c.note)}` : ""}</div>`).join("")
    : `<div class="conn">Nonstop, no connections</div>`;
  const fares = o.fares.map((f) => a(f.url, `${e(f.name)} · ${e(f.price)}${f.note ? ` · ${e(f.note)}` : ""}`, "btn")).join("");
  return `<div class="card${o.pick ? " pick" : ""}"><div class="ft">${o.pick ? `<span class="badge">pick</span>` : ""}${e(o.title)}</div>
<div class="times">${end(o.depart)}<div class="via">${o.duration ? `${e(o.duration)} · ` : ""}${via}</div>${end(o.arrive)}</div>${conn}<div class="links">${fares}</div>${o.note ? `<p class="note">${e(o.note)}</p>` : ""}</div>`;
}

function wxHtml(w: Wx): string {
  const alerts = w.alerts.length
    ? w.alerts.map((x) => `<div class="alert"><b>${e(x.title)}${x.until ? ` · until ${e(x.until)}` : ""}</b>${x.detail ? `<span>${e(x.detail)}</span>` : ""}</div>`).join("")
    : `<p class="note">No active alerts${w.place ? ` for ${e(w.place)}` : ""}.</p>`;
  const tiles = w.periods
    .map((p) => `<div class="tile"><div class="name">${e(p.name)}</div><div class="temp">${e(p.temp)}</div><div class="sum">${e(p.summary)}</div>${p.precip ? `<div class="note">Precip ${e(p.precip)}</div>` : ""}${p.wind ? `<div class="note">Wind ${e(p.wind)}</div>` : ""}</div>`)
    .join("");
  return `${alerts}<div class="tiles">${tiles}</div>`;
}

function sectionHtml(s: Section, n: number | undefined): string {
  const parts: string[] = [];
  // Alerts before everything else in a wx section, then the tiles.
  if (s.wx) parts.push(wxHtml(s.wx));
  if (s.text) parts.push(...s.text.split(/\n{2,}/).map((p) => `<p>${e(p)}</p>`));
  if (s.chart) parts.push(chartSvg(s.chart));
  if (s.flights) parts.push(s.flights.map(flightHtml).join(""));
  if (s.rows?.length)
    parts.push(`<dl>${s.rows.map((r) => `<div><dt>${e(r.label)}</dt><dd>${e(r.value)}${r.note ? `<span class="note">${e(r.note)}</span>` : ""}</dd></div>`).join("")}</dl>`);
  if (s.items?.length)
    parts.push(
      `<ul class="items">${s.items.map((i) => `<li>${i.meta ? `<span class="meta">${e(i.meta)}</span>` : ""}${i.url ? a(i.url, e(i.text)) : e(i.text)}${i.note ? `<span class="note">${e(i.note)}</span>` : ""}</li>`).join("")}</ul>`,
    );
  if (s.links?.length) parts.push(`<div class="links">${s.links.map((l) => a(l.url, e(l.label), "btn", l.current)).join("")}</div>`);
  const num = n === undefined ? "" : `<span class="n">${String(n).padStart(2, "0")}</span>`;
  return `<section><h2>${num}${e(s.title)}</h2>${parts.join("\n")}</section>`;
}

export interface PageOpts {
  label: string; // after 'mormo · ': the kind, or 'reports' / 'home'
  when: string; // already formatted by formatTime (time.ts)
  numbered?: boolean; // default true
  footer: Link[]; // home, archive: signed links, made by the caller
}

/** The page every report, the archive and the home page share. */
export function renderTemplate(p: { title: string; headline: string; sections: Section[] }, o: PageOpts): string {
  let n = 0;
  const sections = p.sections.map((s) => sectionHtml(s, o.numbered === false ? undefined : ++n)).join("\n");
  const footer = o.footer.map((l) => a(l.url, e(l.label))).join("");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow"><title>${e(p.title)}</title><style>${REPORT_CSS}</style></head><body>
<header class="top"><span>mormo · ${e(o.label)}</span><time>${e(o.when)}</time></header>
<h1>${e(p.title)}</h1>${p.headline ? `<p class="headline">${e(p.headline)}</p>` : ""}
${sections}
<footer>${footer}<span>Private page on your tailnet</span></footer></body></html>`;
}

/** A report: wx sections are moved to the top, so alerts are the first thing on the page. */
export function renderReport(r: Report, o: Omit<PageOpts, "label">): string {
  const sections = r.kind === "wx" ? [...r.sections.filter((s) => s.wx), ...r.sections.filter((s) => !s.wx)] : r.sections;
  return renderTemplate({ ...r, sections }, { ...o, label: r.kind });
}
