import type { Bar } from "../charts.js";

// Market data from Massive (formerly Polygon.io): stocks, ETFs, indices, forex and crypto.
// Same API at api.massive.com as at api.polygon.io; tickers are plain for stocks (AAPL),
// X: for crypto (X:BTCUSD), C: for forex (C:EURUSD), I: for indices (I:SPX).

const BASE = "https://api.massive.com";
const CRYPTO = new Set(["BTC", "ETH", "SOL", "XRP", "DOGE", "ADA", "AVAX", "LINK", "DOT", "LTC", "BCH", "UNI", "AAVE", "MATIC", "POL", "ATOM", "NEAR", "ARB", "OP", "SUI", "TON", "TRX", "XLM", "SHIB", "PEPE", "MKR", "LDO", "CRV", "SNX", "COMP", "USDC", "USDT", "DAI"]);
const FX = new Set(["USD", "EUR", "GBP", "JPY", "CHF", "CAD", "AUD", "NZD", "CNY", "HKD", "SEK", "NOK", "MXN", "SGD", "INR", "KRW", "BRL", "ZAR"]);
const INDEX = new Set(["SPX", "NDX", "DJI", "RUT", "VIX", "COMP", "NYA"]);

export type AssetKind = "stock" | "crypto" | "forex" | "index";

/** BTC → X:BTCUSD, EURUSD → C:EURUSD, SPX → I:SPX, AAPL → AAPL. */
export function massiveTicker(symbol: string, kind?: AssetKind): { ticker: string; kind: AssetKind } {
  const s = symbol.trim().toUpperCase().replace(/^\^/, "");
  if (/^[XCI]:/.test(s)) return { ticker: s, kind: s[0] === "X" ? "crypto" : s[0] === "C" ? "forex" : "index" };
  const k = kind ?? (CRYPTO.has(s.replace(/USD$/, "")) ? "crypto" : s.length === 6 && FX.has(s.slice(0, 3)) && FX.has(s.slice(3)) ? "forex" : INDEX.has(s) ? "index" : "stock");
  if (k === "crypto") return { ticker: `X:${s.replace(/USD$/, "")}USD`, kind: k };
  if (k === "forex") return { ticker: `C:${s}`, kind: k };
  if (k === "index") return { ticker: `I:${s}`, kind: k };
  return { ticker: s, kind: k };
}

/** Bar size for a range: aim for 60–250 bars, so the plot has a close per column. */
export function barSpec(rangeMs: number): { multiplier: number; timespan: "minute" | "hour" | "day" | "week" } {
  const day = 86400_000;
  if (rangeMs <= 1.1 * day) return { multiplier: 5, timespan: "minute" };
  if (rangeMs <= 3 * day) return { multiplier: 30, timespan: "minute" };
  if (rangeMs <= 10 * day) return { multiplier: 2, timespan: "hour" };
  if (rangeMs <= 400 * day) return { multiplier: 1, timespan: "day" };
  return { multiplier: 1, timespan: "week" };
}

export class Massive {
  constructor(private key: () => string | undefined) {}

  get configured(): boolean {
    return !!this.key();
  }

  private async get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
    const key = this.key();
    if (!key) throw new Error("Massive isn't set up (secrets/massive-key)");
    const u = new URL(path, BASE);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    u.searchParams.set("apiKey", key);
    const res = await fetch(u, { signal: AbortSignal.timeout(30_000) });
    const body = (await res.json().catch(() => ({}))) as T & { status?: string; error?: string; message?: string };
    if (!res.ok || body.status === "ERROR" || body.status === "NOT_AUTHORIZED") {
      throw new Error(`Massive: ${body.message ?? body.error ?? `HTTP ${res.status}`}${res.status === 403 ? " (your plan may not include this data, e.g. intraday or real-time)" : ""}`);
    }
    return body;
  }

  async bars(symbol: string, from: number, to: number, kind?: AssetKind): Promise<{ ticker: string; kind: AssetKind; bars: Bar[] }> {
    const t = massiveTicker(symbol, kind);
    const spec = barSpec(to - from);
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const r = await this.get<{ results?: { t: number; c: number; h: number; l: number }[] }>(
      `/v2/aggs/ticker/${encodeURIComponent(t.ticker)}/range/${spec.multiplier}/${spec.timespan}/${day(from)}/${day(to)}`,
      { adjusted: "true", sort: "asc", limit: "50000" },
    );
    const bars = (r.results ?? []).filter((b) => b.t >= from - 86400_000).map((b) => ({ t: b.t, c: b.c, h: b.h, l: b.l }));
    return { ...t, bars };
  }

  /** Find tickers by company or asset name ("apple", "s&p 500 etf"). */
  async search(query: string): Promise<{ ticker: string; name: string; market: string; type?: string }[]> {
    const r = await this.get<{ results?: { ticker: string; name: string; market: string; type?: string }[] }>("/v3/reference/tickers", { search: query, active: "true", limit: "8" });
    // Stocks and ETFs first: a name search otherwise leads with obscure derived indices.
    const rank = (m: string) => ({ stocks: 0, crypto: 1, fx: 2, indices: 3 })[m] ?? 4;
    return (r.results ?? []).map((x) => ({ ticker: x.ticker, name: x.name, market: x.market, type: x.type })).sort((a, b) => rank(a.market) - rank(b.market));
  }
}
