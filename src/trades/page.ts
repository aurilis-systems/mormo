import type { IncomingMessage, ServerResponse } from "node:http";
import * as ui from "../ui/index.js";
import { esc } from "../ui/index.js";
import type { Bar } from "../charts.js";
import type { Pages } from "../pages.js";
import { formatTime } from "../time.js";
import { listTrades, type Trade } from "./ledger.js";
import { history, positionViews, tradeLink, type PositionView, type TradeDeps } from "./service.js";

// money → positions: the owner's positions and trades on one plain private page (signed link,
// like the activity page), with a chart per position since entry. Opening it refreshes prices
// older than the cache TTL; everything shown carries its as-of time. No texts or notifications
// come from here: he looks when he likes.

export const POSITIONS_PATH = "/positions";
export const positionsLink = (pages: Pick<Pages, "signedLink">) => pages.signedLink(POSITIONS_PATH);

const usd = (n: number | null | undefined) => (n == null ? "" : `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: Math.abs(n) < 1 ? 4 : 2 })}`);
const pct = (n: number | null | undefined) => (n == null ? "" : `${n > 0 ? "+" : ""}${n.toFixed(2)}%`);
const num = (n: number | null | undefined) => (n == null ? "" : n.toLocaleString("en-US", { maximumFractionDigits: 6 }));

/** Older than this, a price is marked stale: a day and a bit for daily closes, half an hour for live ones. */
export function isStale(p: Pick<PositionView, "as_of" | "price_source">, now: number): boolean {
  if (p.as_of == null) return false;
  return now - p.as_of > (p.price_source === "Massive" ? 26 : 0.5) * 3600_000;
}

function asOf(at: number | null | undefined, stale: boolean, tz: string, now: number): string {
  if (!at) return "";
  return `<span title="${esc(formatTime(at, tz))}">${esc(ui.ago(at, now))}</span>${stale ? " (stale)" : ""}`;
}

/**
 * A plain line chart: the reference price, the token's on-chain price (where there is one) and a
 * dashed line at the entry (average cost). Inline SVG in the page's own colors, no script.
 */
export function chartSvg(series: { label: string; bars: Bar[]; cls: string }[], entry: number | null, tz: string): string {
  const shown = series.filter((s) => s.bars.length >= 2);
  if (!shown.length) return ui.empty("not enough price history for a chart yet");
  const W = 720;
  const H = 220;
  const L = 64;
  const R = 8;
  const T = 8;
  const B = 24;
  const all = shown.flatMap((s) => s.bars);
  const t0 = Math.min(...all.map((b) => b.t));
  const t1 = Math.max(...all.map((b) => b.t));
  const vals = all.map((b) => b.c).concat(entry != null ? [entry] : []);
  let lo = Math.min(...vals);
  let hi = Math.max(...vals);
  if (hi === lo) (hi += hi * 0.01 || 1), (lo -= lo * 0.01 || 1);
  const pad = (hi - lo) * 0.05;
  lo -= pad;
  hi += pad;
  const x = (t: number) => L + ((t - t0) / Math.max(1, t1 - t0)) * (W - L - R);
  const y = (v: number) => T + ((hi - v) / (hi - lo)) * (H - T - B);
  const f = (n: number) => n.toFixed(1);
  const lines = shown.map((s) => `<polyline class="${s.cls}" fill="none" stroke-width="1.5" points="${s.bars.map((b) => `${f(x(b.t))},${f(y(b.c))}`).join(" ")}"/>`);
  const entryLine = entry != null ? `<line class="entry" x1="${L}" x2="${W - R}" y1="${f(y(entry))}" y2="${f(y(entry))}" stroke-dasharray="4 4"/><text x="${W - R}" y="${f(y(entry) - 4)}" text-anchor="end">entry ${esc(usd(entry))}</text>` : "";
  const axis = `<line class="axis" x1="${L}" x2="${L}" y1="${T}" y2="${H - B}"/><line class="axis" x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}"/>`;
  const labels = [
    `<text x="${L - 4}" y="${f(y(hi - pad) + 4)}" text-anchor="end">${esc(usd(hi - pad))}</text>`,
    `<text x="${L - 4}" y="${f(y(lo + pad) + 4)}" text-anchor="end">${esc(usd(lo + pad))}</text>`,
    `<text x="${L}" y="${H - 6}">${esc(formatTime(t0, tz).slice(0, 16))}</text>`,
    `<text x="${W - R}" y="${H - 6}" text-anchor="end">${esc(formatTime(t1, tz).slice(0, 16))}</text>`,
  ];
  const legend = shown.map((s) => `<span class="${s.cls}-key">━</span> ${esc(s.label)}`).join(" · ") + (entry != null ? ` · <span class="meta">┅ entry</span>` : "");
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="price since entry">${axis}${entryLine}${lines.join("")}${labels.join("")}</svg><p class="meta">${legend}</p>`;
}

// Colors only as tokens: the reference in ink, the token in the link blue, the rest grey.
const CSS = `svg.chart{width:100%;height:auto;display:block}svg.chart text{font:12px var(--sans);fill:var(--mute)}svg.chart .axis,svg.chart .entry{stroke:var(--mute)}svg.chart .ref{stroke:var(--ink)}svg.chart .tok{stroke:var(--link)}.ref-key{color:var(--ink)}.tok-key{color:var(--link)}`;

function positionsTable(views: PositionView[], tz: string, now: number): string {
  const cells = views.map((p) => [
    esc(p.asset),
    p.qty == null ? "—" : `${esc(num(p.qty))}${p.qty_source === "chain" ? " ⛓" : ""}`,
    esc(usd(p.avg_cost)),
    p.last == null ? "no price" : esc(usd(p.last)),
    esc(usd(p.value)),
    esc(usd(p.pnl)),
    esc(pct(p.pnl_pct)),
    esc(pct(p.day_pct)),
    asOf(p.as_of, isStale(p, now), tz, now),
    p.provenance === "chain-verified" ? "✓ verified" : esc(p.provenance),
  ]);
  const valued = views.filter((p) => p.value != null);
  if (valued.length) {
    const value = valued.reduce((s, p) => s + p.value!, 0);
    const costed = valued.filter((p) => p.cost != null && p.pnl != null);
    const cost = costed.reduce((s, p) => s + p.cost!, 0);
    const pnl = costed.reduce((s, p) => s + p.pnl!, 0);
    const realized = views.reduce((s, p) => s + (p.realized ?? 0), 0);
    cells.push(["<b>Total</b>", "", "", "", `<b>${esc(usd(value))}</b>`, `<b>${esc(usd(pnl))}</b>`, `<b>${esc(cost ? pct((pnl / cost) * 100) : "")}</b>`, "", "", realized ? `realized ${esc(usd(realized))}` : ""]);
  }
  return ui.table(["Asset", "Qty", "Avg cost", "Last", "Value", "P&L", "P&L %", "Day", "As of", "Source"], cells, { right: [1, 2, 3, 4, 5, 6, 7] }, "no open positions; log a trade by telling Mormo");
}

function positionSection(d: TradeDeps, p: PositionView, tz: string, now: number): string {
  const facts = ui.kv([
    ["Token on chain", p.token && `${esc(usd(p.token.price))} <span class="meta">— ${esc(p.token.source)}, ${asOf(p.token.as_of, now - p.token.as_of > 1800_000, tz, now)}</span>`],
    ["Stock", p.reference && `${esc(p.reference.symbol)} ${esc(usd(p.reference.price))} <span class="meta">— ${esc(p.reference.source)}, ${asOf(p.reference.as_of, now - p.reference.as_of > 26 * 3600_000, tz, now)}</span>`],
    ["Token vs stock", p.premium_pct != null && `${esc(pct(p.premium_pct))} ${p.premium_pct >= 0 ? "premium" : "discount"}`],
    ["Entry", p.avg_cost != null && `${esc(usd(p.avg_cost))} avg cost since ${esc(formatTime(p.first_at, tz))}`],
    ["Realized", p.realized ? esc(usd(p.realized)) : null],
  ]);
  // Since entry; when that's too recent for two points, the last two weeks with the entry line.
  const since = (key: string) => {
    const s = history(d.db, key, p.first_at);
    return s.length >= 2 ? s : history(d.db, key, Math.min(p.first_at, now - 14 * 86400_000));
  };
  const series = [
    p.keys.reference && { label: `${p.reference?.symbol ?? "reference"} (${p.reference?.source ?? ""})`, bars: since(p.keys.reference), cls: "ref" },
    p.keys.token && { label: "token on chain", bars: since(p.keys.token), cls: "tok" },
  ].filter((s): s is { label: string; bars: Bar[]; cls: string } => !!s);
  const notes = [...p.warnings.map((w) => `<p class="err">${esc(w)}</p>`), ...p.notes.map((n) => `<p class="meta">${esc(n)}</p>`)].join("");
  return `${ui.heading(p.asset)}${facts}${notes}${series.length ? chartSvg(series, p.avg_cost, tz) : ui.empty("no price reference set for a chart")}`;
}

function tradesTable(d: TradeDeps, trades: Trade[], tz: string): string {
  const cells = trades.map((t) => {
    const link = tradeLink(d, t);
    return [
      `<span title="${esc(formatTime(t.at, tz))}">${esc(formatTime(t.at, tz).slice(0, t.time_approx ? 10 : 16))}</span>${t.time_approx ? " ~" : ""}`,
      esc(t.asset),
      esc(t.side),
      t.qty == null ? "—" : esc(num(t.qty)),
      t.price == null ? "no price" : esc(usd(t.price)),
      esc(usd(t.fees)) + (t.gas ? ` <span class="meta">${esc(t.gas)}</span>` : ""),
      esc([t.venue, t.chain].filter(Boolean).join(" · ")),
      t.provenance === "chain" ? `<b>✓ verified</b>` : `owner-reported${t.verify_note ? `<br><span class="meta">${esc(t.verify_note)}</span>` : ""}`,
      link ? `<a href="${esc(link)}" rel="noreferrer">${esc(t.tx_hash!.slice(0, 10))}…</a>` : "",
    ];
  });
  return ui.table(["Time", "Asset", "Side", "Qty", "Price", "Fees", "Where", "Check", "Tx"], cells, { right: [3, 4, 5] }, "no trades yet");
}

export async function positionsPage(d: TradeDeps, tz: string): Promise<string> {
  const now = d.now();
  const views = await positionViews(d);
  const trades = listTrades(d.db).reverse();
  const body = [
    positionsTable(views, tz, now),
    ...views.map((p) => positionSection(d, p, tz, now)),
    ui.heading("Trades", `${trades.length} logged; ✓ verified means the transaction was found on chain from a wallet Mormo knows`),
    tradesTable(d, trades, tz),
  ].join("\n");
  return ui.page({ title: "Positions", kicker: "money", lede: `prices cached up to ${Math.round(d.ttlMs / 60_000)} min; ⛓ qty read from the wallet on chain`, body, css: CSS, footer: ui.footer([`loaded ${esc(formatTime(now, tz))}`]) });
}

export function positionsRoute(deps: () => TradeDeps, pages: Pick<Pages, "checkSigned">, tz: string) {
  return async (_req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> => {
    if (/^\/positions\/?$/.test(url.pathname) && pages.checkSigned(POSITIONS_PATH, url.searchParams.get("k"))) {
      const html = await positionsPage(deps(), tz).catch((e) => ui.page({ title: "Positions", kicker: "money", body: `<p class="err">${esc(String(e))}</p>` }));
      res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" }).end(html);
    } else res.writeHead(404, headers).end("not found\n");
    return true;
  };
}
