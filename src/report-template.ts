import * as ui from "./ui/index.js";
import { esc as e } from "./ui/index.js";
import { fmtPrice, niceStep } from "./charts.js";

// Every report kind (wx, flights, news, charts, other) in the shared plain look of the private
// pages (src/ui, docs/design-system.md): a plain document the way rendered markdown looks. A
// top line 'mormo · <kind> · <date and time>', the title, the headline as a plain paragraph,
// numbered h2 sections, then a footer with the way home. Tables and lists, never cards; no
// colors of its own. Reports are stored as structured fields and rendered when opened, so old
// reports get this look too.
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
  current?: boolean; // the view being shown: plain bold, not a link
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

/** A plain underlined link, or just the text when the URL isn't http(s). inner is HTML. */
export const a = (url: string, inner: string) => {
  const href = safeUrl(url);
  return href ? `<a href="${e(href)}" rel="noreferrer">${inner}</a>` : inner;
};

const list = (lis: string[]) => (lis.length ? `<ul>${lis.map((l) => `<li>${l}</li>`).join("")}</ul>` : "");
const note = (n: string | undefined) => (n ? `<br><span class="meta">${e(n)}</span>` : "");

// The plot's only CSS: full column width up to a cap, so the 11px labels read at about 11px on
// a phone and don't blow up on a desktop. Its strokes and text are currentColor (the page's ink,
// light or dark), the gridlines and labels thinned with opacity: one color, no fills.
export const PLOT_CSS = `svg.plot{display:block;width:100%;max-width:560px;height:auto;margin:8px 0}`;

/**
 * An inline SVG line plot, monochrome: one line in the text color, thin grey gridlines at round
 * numbers labelled on the left, the unit above them, and the first, middle and last x labels
 * (the middle one dropped when the labels wouldn't fit side by side).
 */
export function chartSvg(c: Chart): string {
  const pts = c.points.filter((p) => Number.isFinite(p.y));
  if (pts.length < 2) return ui.empty("Not enough points to plot.");
  const W = 360, H = 210, L = 50, R = 8, T = 20, B = 22;
  let lo = Math.min(...pts.map((p) => p.y));
  let hi = Math.max(...pts.map((p) => p.y));
  if (hi === lo) (hi += Math.abs(hi) * 0.01 || 1), (lo -= Math.abs(lo) * 0.01 || 1);
  const step = niceStep(hi - lo);
  const x = (i: number) => L + ((W - L - R) * i) / (pts.length - 1);
  const y = (v: number) => T + ((hi - v) / (hi - lo)) * (H - T - B);
  const f = (n: number) => n.toFixed(1);
  const text = (tx: number, ty: number, anchor: string, s: string) => `<text x="${f(tx)}" y="${f(ty)}" text-anchor="${anchor}" font-size="11" fill="currentColor" fill-opacity="0.7">${e(s)}</text>`;
  const grid: string[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) {
    grid.push(`<line x1="${L}" x2="${W - R}" y1="${f(y(v))}" y2="${f(y(v))}" stroke="currentColor" stroke-opacity="0.2" stroke-width="0.75"/>`);
    grid.push(text(L - 4, y(v) + 4, "end", fmtPrice(v)));
  }
  if (c.unit) grid.push(text(L - 4, 11, "end", c.unit));
  const labels = [0, Math.floor((pts.length - 1) / 2), pts.length - 1].map((i) => pts[i]!.x.slice(0, 24));
  // About 6 units per character at 11px: three labels side by side need room for all three.
  const three = labels.reduce((n, s) => n + s.length * 6 + 12, 0) <= W - L - R;
  const xs = [text(L, H - 6, "start", labels[0]!), ...(three ? [text(x(Math.floor((pts.length - 1) / 2)), H - 6, "middle", labels[1]!)] : []), text(W - R, H - 6, "end", labels[2]!)];
  const line = pts.map((p, i) => `${f(x(i))},${f(y(p.y))}`).join(" ");
  const last = pts[pts.length - 1]!;
  const label = `${c.label ?? "Chart"}: ${pts[0]!.x} to ${last.x}, last ${fmtPrice(last.y)}${c.unit ? ` ${c.unit}` : ""}`;
  return `<svg class="plot" viewBox="0 0 ${W} ${H}" role="img" aria-label="${e(label)}" xmlns="http://www.w3.org/2000/svg">${grid.join("")}${xs.join("")}<polyline points="${line}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}

/** One flight option: an h3 (the pick said in words), then its fields one per line, every fare a link. */
function flightHtml(o: FlightOption): string {
  const end = (p: FlightEnd) => `<span class="mono">${e(p.time)}</span> ${e(p.airport)}${p.date ? `, ${e(p.date)}` : ""}`;
  const conn = o.connections.length ? o.connections.map((c) => `${e(c.airport)} (<span class="mono">${e(c.time)}</span>${c.note ? `, ${e(c.note)}` : ""})`).join("; ") : "Nonstop, no connections";
  const fares = list(o.fares.map((f) => `${a(f.url, `${e(f.name)} · ${e(f.price)}`)}${f.note ? ` <span class="meta">— ${e(f.note)}</span>` : ""}`));
  return `<h3>${e(o.title)}${o.pick ? " (pick)" : ""}</h3>${ui.kv([
    ["Departs", end(o.depart)],
    ["Arrives", end(o.arrive)],
    ["Duration", o.duration ? e(o.duration) : ""],
    ["Connections", conn],
    ["Fares", fares],
  ])}${o.note ? `<p>${e(o.note)}</p>` : ""}`;
}

/** Alerts first, as a plain list (or a line saying there are none), then the four periods as a table. */
function wxHtml(w: Wx): string {
  const alerts = w.alerts.length
    ? list(w.alerts.map((x) => `<b>${e(x.title)}</b>${x.until ? `, until ${e(x.until)}` : ""}${note(x.detail)}`))
    : `<p>No active alerts${w.place ? ` for ${e(w.place)}` : ""}.</p>`;
  const precip = w.periods.some((p) => p.precip);
  const wind = w.periods.some((p) => p.wind);
  const head = ["Period", "Temp", "Forecast", ...(precip ? ["Precip"] : []), ...(wind ? ["Wind"] : [])];
  const cells = w.periods.map((p) => [e(p.name), e(p.temp), e(p.summary), ...(precip ? [e(p.precip ?? "")] : []), ...(wind ? [e(p.wind ?? "")] : [])]);
  return `${alerts}${ui.table(head, cells, { right: [1] })}`;
}

/** label, value in mono, and a note column only when a row has one. */
function rowsHtml(rows: Row[]): string {
  const notes = rows.some((r) => r.note);
  return ui.table(
    notes ? ["", "", ""] : ["", ""],
    rows.map((r) => [e(r.label), `<span class="mono">${e(r.value)}</span>`, ...(notes ? [e(r.note ?? "")] : [])]),
  );
}

/** Items: a plain list, the meta as a mono prefix, the text linked when it has a URL, a note below. */
export function itemsHtml(items: Item[]): string {
  return list(items.map((i) => `${i.meta ? `<span class="mono">${e(i.meta)}</span> ` : ""}${i.url ? a(i.url, e(i.text)) : e(i.text)}${note(i.note)}`));
}

function sectionHtml(s: Section, n: number): string {
  const parts: string[] = [];
  // Alerts before everything else in a wx section, then the periods.
  if (s.wx) parts.push(wxHtml(s.wx));
  if (s.text) parts.push(...s.text.split(/\n{2,}/).map((p) => `<p>${e(p)}</p>`));
  if (s.chart) parts.push(chartSvg(s.chart));
  if (s.flights) parts.push(s.flights.map(flightHtml).join(""));
  if (s.rows?.length) parts.push(rowsHtml(s.rows));
  if (s.items?.length) parts.push(itemsHtml(s.items));
  // One link per line, the current one (if any) in plain bold.
  if (s.links?.length) parts.push(list(s.links.map((l) => (l.current ? `<b aria-current="page">${e(l.label)}</b>` : a(l.url, e(l.label))))));
  return `${ui.heading(`${n}. ${s.title}`)}${parts.join("\n")}`;
}

export interface PageOpts {
  when: string; // already formatted by formatTime (time.ts)
  home: string; // where 'mormo' on the top line goes: the signed home link
  footer: Link[]; // home, archive: signed links, made by the caller
}

/** The footer every report page, the archive and home share: the links, then where the page lives. */
export function footerHtml(links: Link[]): string {
  return ui.footer([...links.map((l) => a(l.url, e(l.label))), "private page on your tailnet"]);
}

/** A report: wx sections are moved to the top, so alerts are the first thing on the page. */
export function renderReport(r: Report, o: PageOpts): string {
  const sections = r.kind === "wx" ? [...r.sections.filter((s) => s.wx), ...r.sections.filter((s) => !s.wx)] : r.sections;
  const body = `${r.headline ? `<p>${e(r.headline)}</p>` : ""}\n${sections.map((s, i) => sectionHtml(s, i + 1)).join("\n")}`;
  return ui.page({ title: r.title, kicker: `${r.kind} · ${o.when}`, home: o.home, body, footer: footerHtml(o.footer), css: PLOT_CSS });
}
