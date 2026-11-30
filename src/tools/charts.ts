import { z } from "zod";
import { defineTool, untrusted, type ToolCtx, type ToolDef } from "./types.js";
import { chartPrintout, chartReport, type Bar } from "../charts.js";
import { reportLink, saveReport } from "../reports.js";
import { formatTime } from "../time.js";
import { Massive, type AssetKind } from "../integrations/massive.js";
import { printoutSvg, rasterize } from "../render.js";

const RANGES: Record<string, number> = { "24H": 1, "48H": 2, "5D": 5, "1W": 7, "1M": 30, "3M": 91, "6M": 182, YTD: 0, "1Y": 365, "2Y": 730, "5Y": 1826 };

function massiveOf(ctx: ToolCtx): Massive {
  if (!ctx.massive?.configured) throw new Error("stock and general market data needs the Massive API key (secrets/massive-key)");
  return ctx.massive;
}

/** ETH, BTC and the other tokens Mormo samples every minute from the owner's own node. */
function localBars(ctx: ToolCtx, symbol: string, from: number, to: number): Bar[] | undefined {
  if (!ctx.priceSymbols?.some((s) => s.toLowerCase() === symbol.toLowerCase())) return undefined;
  const rows = ctx.db.prepare("SELECT at, usd FROM price_samples WHERE lower(asset) = lower(?) AND at BETWEEN ? AND ? ORDER BY at").all(symbol, from, to) as { at: number; usd: number }[];
  // Only if the samples cover (nearly) the whole range.
  if (rows.length < 30 || rows[0]!.at - from > (to - from) * 0.05) return undefined;
  const span = (to - from) / 160;
  const bars: Bar[] = [];
  for (const r of rows) {
    const slot = Math.floor((r.at - from) / span);
    const b = bars[bars.length - 1];
    if (b && Math.floor((b.t - from) / span) === slot) {
      b.c = r.usd;
      b.h = Math.max(b.h ?? r.usd, r.usd);
      b.l = Math.min(b.l ?? r.usd, r.usd);
      b.t = r.at;
    } else bars.push({ t: r.at, c: r.usd, h: r.usd, l: r.usd });
  }
  return bars;
}

const priceChart = defineTool({
  name: "price_chart",
  description:
    "Chart any stock, ETF, currency pair or crypto. By default it publishes a private report page in the shared look (line plot, last, change, high, low, notes, source, kept in the reports archive) and returns its link for you to text with a 1-2 line summary. format printout instead sends the house greenbar wire printout image (dot-matrix plot), only when the owner explicitly asks for the printout or image. Use this whenever they ask how something is doing or want a chart or price readout. ETH, BTC and the tokens Mormo watches come from the owner's own node when the range is covered; everything else from Massive. Symbols: AAPL, SPY, BTC, EURUSD. The Massive plan doesn't include indices: for the S&P 500, Nasdaq 100 or Dow, chart SPY, QQQ or DIA and say it's the ETF. Massive data is delayed (end of day for stocks); the result's as_of says how old. Use asset_search to find a ticker by name. Returns the numbers too, for your reply.",
  input: z.object({
    symbol: z.string().min(1).max(20),
    range: z.enum(["24H", "48H", "5D", "1W", "1M", "3M", "6M", "YTD", "1Y", "2Y", "5Y"]).default("1M"),
    kind: z.enum(["stock", "crypto", "forex", "index"]).optional().describe("Only if the symbol is ambiguous"),
    name: z.string().max(80).optional().describe("Asset name for the header, e.g. 'Apple Inc.'"),
    notes: z.array(z.string().max(76)).max(6).optional().describe("Short bullet notes (what moved it), only if you know them"),
    format: z.enum(["page", "printout"]).default("page").describe("printout only when the owner explicitly asks for the greenbar image"),
    caption: z.string().max(300).optional().describe("printout only"),
  }),
  async run(i, ctx) {
    const to = ctx.now();
    const days = i.range === "YTD" ? (to - Date.UTC(new Date(to).getUTCFullYear(), 0, 1)) / 86400_000 : RANGES[i.range]!;
    const from = to - days * 86400_000;
    let bars = localBars(ctx, i.symbol, from, to);
    let source = bars ? "YOUR OWN NODE (CHAINLINK / AAVE ORACLE), SAMPLED EVERY MINUTE" : "";
    let ticker = i.symbol.toUpperCase();
    if (!bars) {
      const r = await massiveOf(ctx).bars(i.symbol, from, to, i.kind as AssetKind | undefined);
      bars = r.bars;
      ticker = r.ticker;
      // The owner's plan is delayed / end-of-day: say so on the chart, so it's never read as live.
      const ageH = (to - (bars[bars.length - 1]?.t ?? to)) / 3600_000;
      source = `MASSIVE (${r.ticker})${ageH > 1 ? `, DELAYED: LAST BAR ${Math.round(ageH)}H OLD` : ""}`;
    }
    if (!bars.length) throw new Error(`no price data for ${ticker} over ${i.range}`);
    const spec = { symbol: i.symbol, name: i.name, rangeLabel: i.range, bars, source, tz: ctx.cfg.timezone, now: to, notes: i.notes };
    let delivered: Record<string, unknown>;
    if (i.format === "printout") {
      const { text, rules } = chartPrintout(spec);
      const png = await rasterize(printoutSvg(text, "greenbar", undefined, rules));
      await ctx.sendToOwner(i.caption ?? "", [{ filename: `${i.symbol.toLowerCase()}-${i.range.toLowerCase()}.png`, data: png }]);
      delivered = { sent: true, note: "The chart was delivered as its own message; don't repeat it." };
    } else {
      const id = saveReport(ctx.db, chartReport(spec), to);
      delivered = { url: reportLink(ctx.pages, id), note: "Published, not sent: text the owner this link with a 1-2 line summary." };
    }
    const first = bars[0]!;
    const last = bars[bars.length - 1]!;
    return {
      ...delivered,
      ticker,
      source,
      last: last.c,
      change_pct: Math.round(((last.c - first.c) / first.c) * 10000) / 100,
      high: Math.max(...bars.map((b) => b.h ?? b.c)),
      low: Math.min(...bars.map((b) => b.l ?? b.c)),
      bars: bars.length,
      as_of: formatTime(last.t, ctx.cfg.timezone),
    };
  },
});

const assetSearch = defineTool({
  name: "asset_search",
  description: "Find a ticker by company or asset name (stocks, ETFs, indices, crypto, forex) via Massive, e.g. 'nvidia', 'vanguard total market'.",
  input: z.object({ query: z.string().min(2).max(80) }),
  async run(i, ctx) {
    return untrusted("massive", await massiveOf(ctx).search(i.query));
  },
});

export const CHART_TOOLS: ToolDef[] = [priceChart, assetSearch] as ToolDef[];
