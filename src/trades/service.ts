import type { Address, PublicClient } from "viem";
import type { Config } from "../config.js";
import type { DB } from "../db.js";
import type { Chain } from "../integrations/chain.js";
import type { Massive } from "../integrations/massive.js";
import type { Bar } from "../charts.js";
import { listWallets } from "../alerts/wallets.js";
import { log } from "../log.js";
import { getTrade, listTrades, positions, updateTrade, valuation, type Position, type Trade } from "./ledger.js";
import { differences, findMatches, isStable, NODE_CHAIN, ViemReader, txLink, type Candidate, type ChainReader, type KnownWallet, type MatchResult } from "./chain.js";

// The glue between the ledger, the chain cross-check and prices: what the tools and the
// positions page call. Prices are cached in price_cache and refetched only when older than
// [trades] price_ttl_seconds, so opening the page twice doesn't hit Massive or the RPC twice.

export interface TradeDeps {
  db: DB;
  readers: ChainReader[];
  /** The wallets Mormo knows: the watched wallets and Safes, which include the bot's wallet once it's set up. */
  wallets: () => KnownWallet[];
  massive?: Pick<Massive, "bars" | "configured">;
  /** USD from the node's price feeds (Chainlink / Aave oracle). */
  priceOf?: (symbol: string) => Promise<number>;
  ttlMs: number;
  now: () => number;
}

const readerCache = new WeakMap<object, ChainReader[]>();

/** The readable chains: the owner's node first, then the chains listed under [trades] chains. */
export function chainReaders(cfg: Config, chain?: Pick<Chain, "client">): ChainReader[] {
  const key = chain ?? cfg;
  const hit = readerCache.get(key);
  if (hit) return hit;
  const out: ChainReader[] = [];
  if (chain) out.push(new ViemReader(chain.client as PublicClient, { name: NODE_CHAIN, explorer: "https://etherscan.io", log_range: 50_000 }));
  for (const c of cfg.trades.chains) {
    try {
      if (c.name.toLowerCase() !== NODE_CHAIN) out.push(ViemReader.rpc(c.rpc_url, c));
    } catch (e) {
      log.warn("trades: chain unavailable", { chain: c.name, error: String(e) });
    }
  }
  readerCache.set(key, out);
  return out;
}

export function tradeDeps(ctx: { cfg: Config; db: DB; chain?: Pick<Chain, "client">; massive?: Massive; priceOf?: (s: string) => Promise<number>; now: () => number }): TradeDeps {
  return {
    db: ctx.db,
    readers: chainReaders(ctx.cfg, ctx.chain),
    wallets: () => listWallets(ctx.db),
    massive: ctx.massive?.configured ? ctx.massive : undefined,
    priceOf: ctx.priceOf,
    ttlMs: ctx.cfg.trades.price_ttl_seconds * 1000,
    now: ctx.now,
  };
}

// ── Verification ─────────────────────────────────────────────────────────────

export interface VerifyOutcome {
  status: MatchResult["status"] | "already verified";
  trade: Trade;
  /** What the chain changed from what the owner said. */
  differences?: string[];
  candidates?: Candidate[];
  reason: string;
}

/** USD per native coin; every chain read here pays gas in ETH. */
const nativeUsd = (d: TradeDeps) => async (_chain: string) => (d.priceOf ? d.priceOf("ETH") : undefined);

/**
 * Cross-check a trade against the chain and record the outcome. A match replaces the owner's
 * figures with the chain's and keeps his in owner_said; several matches are kept for him to pick
 * from (trade_verify with the hash); none leaves it owner-reported, with the reason.
 */
export async function verifyTrade(d: TradeDeps, id: number, opts: { tx_hash?: string } = {}): Promise<VerifyOutcome> {
  let t = getTrade(d.db, id);
  if (!t) throw new Error(`no trade with id ${id}`);
  if (t.provenance === "chain" && !opts.tx_hash) return { status: "already verified", trade: t, reason: `matched ${t.tx_hash} on ${t.chain}` };
  if (opts.tx_hash) t = updateTrade(d.db, id, { tx_hash: opts.tx_hash }, d.now());
  // The owner's own figures, also when this is a re-check after an earlier match.
  const said = t.owner_said ? (JSON.parse(t.owner_said) as Pick<Trade, "qty" | "price" | "at" | "fees">) : { qty: t.qty, price: t.price, at: t.at, fees: t.fees };
  const probe = { ...t, ...said, tx_hash: t.tx_hash };
  const taken = new Set(listTrades(d.db).filter((x) => x.id !== id && x.tx_hash).map((x) => x.tx_hash!.toLowerCase()));
  const res = await findMatches(probe, { wallets: d.wallets(), readers: d.readers, nativeUsd: nativeUsd(d), taken });
  const now = d.now();
  if (res.status === "matched") {
    const c = res.candidates[0]!;
    const usd = await nativeUsd(d)(c.chain).catch(() => undefined);
    const fees = usd ? Math.round(c.gas_native * usd * 100) / 100 : said.fees;
    const diffs = differences(said, c, fees);
    const trade = updateTrade(
      d.db,
      id,
      {
        qty: c.qty,
        price: c.price ?? said.price,
        fees,
        gas: c.gas,
        at: c.at,
        time_approx: 0,
        tx_hash: c.tx_hash,
        wallet: c.wallet,
        chain: c.chain,
        token_address: c.token_address,
        provenance: "chain",
        verify_status: "matched",
        verify_note: diffs.length ? diffs.join("; ") : "the chain agrees with what you said",
        candidates: null,
        owner_said: JSON.stringify(said),
      },
      now,
    );
    return { status: "matched", trade, differences: diffs, candidates: [c], reason: res.reason };
  }
  // No single match: back to what the owner said, with the reason (and any candidates to pick from).
  const trade = updateTrade(
    d.db,
    id,
    { ...said, provenance: "owner", verify_status: res.status, verify_note: res.reason, candidates: res.candidates.length ? JSON.stringify(res.candidates) : null },
    now,
  );
  return { status: res.status, trade, candidates: res.candidates, reason: res.reason };
}

// ── Prices ───────────────────────────────────────────────────────────────────

export interface Quote {
  price: number;
  /** When the price is from (a bar's time for daily closes). */
  at: number;
  /** The close before, for the day change. */
  prev?: number;
  source: string;
}

function latest(db: DB, key: string): { price: number; at: number; fetched_at: number } | undefined {
  return db.prepare("SELECT price, at, fetched_at FROM price_cache WHERE key = ? ORDER BY at DESC LIMIT 1").get(key) as { price: number; at: number; fetched_at: number } | undefined;
}

function fetchedRecently(db: DB, key: string, now: number, ttl: number): boolean {
  const r = db.prepare("SELECT MAX(fetched_at) AS f FROM price_cache WHERE key = ?").get(key) as { f: number | null };
  return r.f != null && now - r.f < ttl;
}

function store(db: DB, key: string, samples: { at: number; price: number }[], now: number): void {
  const ins = db.prepare("INSERT OR REPLACE INTO price_cache(key, at, price, fetched_at) VALUES(?, ?, ?, ?)");
  for (const s of samples) if (Number.isFinite(s.price) && s.price > 0) ins.run(key, s.at, s.price, now);
}

/** Cached samples for a price key since a time, oldest first (for charts). */
export function history(db: DB, key: string, since: number): Bar[] {
  return (db.prepare("SELECT at AS t, price AS c FROM price_cache WHERE key = ? AND at >= ? ORDER BY at").all(key, since) as unknown as Bar[]).map((b) => ({ t: b.t, c: b.c }));
}

/** The cached quote: the latest sample, and the one about a day before it for the day change. */
function cachedQuote(db: DB, key: string, source: string): Quote | undefined {
  const l = latest(db, key);
  if (!l) return undefined;
  const prev = db.prepare("SELECT price FROM price_cache WHERE key = ? AND at <= ? ORDER BY at DESC LIMIT 1").get(key, l.at - 20 * 3600_000) as { price: number } | undefined;
  return { price: l.price, at: l.at, prev: prev?.price, source };
}

export const refKey = (symbol: string, source: string) => `${source}:${symbol.toUpperCase()}`;
export const poolKey = (chain: string, pool: string) => `pool:${chain}:${pool.toLowerCase()}`;

/** The reference price: Massive's daily closes for a stock, the node's feeds for a token. */
export async function refQuote(d: TradeDeps, symbol: string, source: "massive" | "node", since: number): Promise<Quote | undefined> {
  const key = refKey(symbol, source);
  const now = d.now();
  if (!fetchedRecently(d.db, key, now, d.ttlMs)) {
    try {
      if (source === "massive" && d.massive) {
        // At least 11 days, so Massive gives daily bars (intraday needs a plan that may not include it).
        const r = await d.massive.bars(symbol, Math.min(since, now - 11 * 86400_000), now);
        store(d.db, key, r.bars.map((b) => ({ at: b.t, price: b.c })), now);
      } else if (source === "node" && d.priceOf) {
        store(d.db, key, [{ at: now, price: await d.priceOf(symbol) }], now);
      }
    } catch (e) {
      log.warn("trades: price unavailable", { key, error: String(e) });
    }
  }
  return cachedQuote(d.db, key, source === "massive" ? "Massive" : "node");
}

/** The token's own price on its chain, from the pool the owner named, in USD when the pair is a stablecoin or ETH. */
export async function tokenQuote(d: TradeDeps, chain: string, pool: string, token: string): Promise<Quote | undefined> {
  const key = poolKey(chain, pool);
  const now = d.now();
  const r = d.readers.find((x) => x.name === chain);
  if (r?.poolPrice && !fetchedRecently(d.db, key, now, d.ttlMs)) {
    try {
      const p = await r.poolPrice(pool as Address, token as Address);
      const usd = isStable(p.quote) ? p.price : /^W?ETH$/i.test(p.quote) && d.priceOf ? p.price * (await d.priceOf("ETH")) : undefined;
      if (usd != null) store(d.db, key, [{ at: now, price: usd }], now);
    } catch (e) {
      log.warn("trades: pool price unavailable", { chain, pool, error: String(e) });
    }
  }
  return cachedQuote(d.db, key, `on-chain pool on ${chain}`);
}

// ── Positions with prices ────────────────────────────────────────────────────

export interface PositionView extends Position {
  qty_source: "ledger" | "chain";
  last: number | null;
  value: number | null;
  pnl: number | null;
  pnl_pct: number | null;
  day_pct: number | null;
  as_of: number | null;
  price_source: string | null;
  provenance: "chain-verified" | "owner-reported" | "mixed";
  /** The reference (the stock for a tokenized stock) and the token's on-chain price, when both exist. */
  reference?: { symbol: string; price: number; as_of: number; source: string };
  token?: { price: number; as_of: number; source: string };
  /** Token over stock, in %: the tokenized stock's premium (or discount when negative). */
  premium_pct?: number;
  warnings: string[];
  /** The price series keys for the chart. */
  keys: { reference?: string; token?: string };
}

/** The latest value a field has on the asset's trades (where its price comes from can change). */
const lastSet = <K extends keyof Trade>(trades: Trade[], k: K): Trade[K] | null => [...trades].reverse().find((t) => t[k] != null)?.[k] ?? null;

const pct = (a: number, b: number) => Math.round((a / b - 1) * 10000) / 100;

/**
 * Positions valued at the latest prices. The token's on-chain price is the last price when there
 * is one (it's what he holds), else the reference. A known wallet's on-chain balance overrides
 * the ledger's qty, with a warning when they differ.
 */
export async function positionViews(d: TradeDeps, opts: { asset?: string; include_closed?: boolean } = {}): Promise<PositionView[]> {
  const all = listTrades(d.db, opts);
  const out: PositionView[] = [];
  for (const base of positions(d.db, opts)) {
    const trades = all.filter((t) => t.asset === base.asset);
    let p: Position = base;
    const warnings: string[] = [];
    let qtySource: PositionView["qty_source"] = "ledger";
    const live = await liveBalance(d, trades);
    if (live && base.qty != null && Math.abs(live.qty - base.qty) > Math.max(1e-9, base.qty * 1e-6)) {
      warnings.push(`${live.label} holds ${live.qty} on ${live.chain}, the ledger says ${base.qty}; using the chain's`);
      // Same cost basis per unit, on what's actually held.
      p = { ...base, qty: live.qty, cost: base.avg_cost != null ? Math.round(base.avg_cost * live.qty * 1e6) / 1e6 : base.cost };
      qtySource = "chain";
    } else if (live) qtySource = "chain";

    const symbol = lastSet(trades, "price_symbol");
    const source = lastSet(trades, "price_source");
    const pool = lastSet(trades, "token_pool");
    const chain = lastSet(trades, "chain");
    const token = lastSet(trades, "token_address");
    const keys: PositionView["keys"] = {};
    let ref: Quote | undefined;
    if (symbol && (source === "massive" || source === "node")) {
      ref = await refQuote(d, symbol, source, base.first_at);
      keys.reference = refKey(symbol, source);
    }
    let tok: Quote | undefined;
    if (pool && chain && token) {
      tok = await tokenQuote(d, chain, pool, token);
      keys.token = poolKey(chain, pool);
    }
    const q = tok ?? ref;
    const v = valuation(p, q?.price ?? null);
    if (q == null) p.notes.push("no price");
    const verified = trades.filter((t) => t.provenance === "chain").length;
    out.push({
      ...p,
      qty_source: qtySource,
      ...v,
      day_pct: q?.prev ? pct(q.price, q.prev) : null,
      as_of: q?.at ?? null,
      price_source: q?.source ?? null,
      provenance: verified === trades.length ? "chain-verified" : verified ? "mixed" : "owner-reported",
      reference: ref && symbol ? { symbol, price: ref.price, as_of: ref.at, source: ref.source } : undefined,
      token: tok ? { price: tok.price, as_of: tok.at, source: tok.source } : undefined,
      premium_pct: tok && ref ? pct(tok.price, ref.price) : undefined,
      warnings,
      keys,
    });
  }
  return out;
}

/** The on-chain balance when every trade of the asset is from one known wallet, on one chain, in one token. */
async function liveBalance(d: TradeDeps, trades: Trade[]): Promise<{ qty: number; chain: string; label: string } | undefined> {
  const t0 = trades[0]!;
  if (!t0.wallet || !t0.chain || !t0.token_address) return undefined;
  if (!trades.every((t) => t.wallet === t0.wallet && t.chain === t0.chain && t.token_address === t0.token_address)) return undefined;
  const w = d.wallets().find((x) => x.address.toLowerCase() === t0.wallet!.toLowerCase());
  const r = d.readers.find((x) => x.name === t0.chain);
  if (!w || !r) return undefined;
  try {
    return { qty: await r.balance(w.address, t0.token_address as Address), chain: r.name, label: w.label };
  } catch (e) {
    log.warn("trades: balance unavailable", { chain: r.name, error: String(e) });
    return undefined;
  }
}

/** The explorer link for a trade's transaction, when its chain has one. */
export function tradeLink(d: Pick<TradeDeps, "readers">, t: Pick<Trade, "chain" | "tx_hash">): string | undefined {
  if (!t.tx_hash || !t.chain) return undefined;
  return txLink(d.readers.find((r) => r.name === t.chain)?.explorer, t.tx_hash);
}

