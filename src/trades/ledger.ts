import type { DB } from "../db.js";

// The owner's trades, entered by chat whenever he likes (no texts, no schedule), and the
// positions derived from them. One row per trade. A trade starts as what the owner said
// (provenance 'owner'); when its transaction is found on chain from a wallet Mormo knows, the
// chain's facts replace his estimate (provenance 'chain') and what he said is kept in owner_said,
// so the difference can be shown. Positions are never stored: they're computed from the trades
// on every read, so editing or deleting a trade can't leave a stale position behind.

export const TRADE_SCHEMA = `
CREATE TABLE IF NOT EXISTS trades (
  id INTEGER PRIMARY KEY,
  asset TEXT NOT NULL,
  venue TEXT,
  chain TEXT,
  wallet TEXT,
  token_address TEXT,
  token_pool TEXT,
  tx_hash TEXT,
  side TEXT NOT NULL CHECK (side IN ('buy','sell')),
  qty REAL,
  price REAL,
  fees REAL,
  gas TEXT,
  at INTEGER NOT NULL,
  time_approx INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  price_symbol TEXT,
  price_source TEXT NOT NULL DEFAULT 'none' CHECK (price_source IN ('massive','node','none')),
  provenance TEXT NOT NULL DEFAULT 'owner' CHECK (provenance IN ('owner','chain')),
  verify_status TEXT,
  verify_note TEXT,
  candidates TEXT,
  owner_said TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS trades_asset ON trades(asset, at);
-- Prices Mormo fetched (reference closes, on-chain token prices), kept for the as-of time, the
-- day change and the charts, so a page load doesn't refetch what it read a minute ago.
CREATE TABLE IF NOT EXISTS price_cache (
  key TEXT NOT NULL,
  at INTEGER NOT NULL,
  price REAL NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (key, at)
);
`;

export type Side = "buy" | "sell";
export type PriceSource = "massive" | "node" | "none";
export type Provenance = "owner" | "chain";
/** Where the chain cross-check got to: matched, several candidates (the owner picks), or none found. */
export type VerifyStatus = "matched" | "ambiguous" | "none";

export interface Trade {
  id: number;
  asset: string;
  venue: string | null;
  chain: string | null;
  wallet: string | null;
  token_address: string | null;
  token_pool: string | null;
  tx_hash: string | null;
  side: Side;
  qty: number | null;
  price: number | null;
  fees: number | null;
  gas: string | null;
  at: number;
  time_approx: number;
  notes: string | null;
  price_symbol: string | null;
  price_source: PriceSource;
  provenance: Provenance;
  verify_status: VerifyStatus | null;
  verify_note: string | null;
  candidates: string | null;
  owner_said: string | null;
  created_at: number;
  updated_at: number;
}

export type TradeFields = Partial<Omit<Trade, "id" | "created_at" | "updated_at">>;

const COLUMNS = [
  "asset", "venue", "chain", "wallet", "token_address", "token_pool", "tx_hash", "side", "qty", "price", "fees", "gas", "at", "time_approx",
  "notes", "price_symbol", "price_source", "provenance", "verify_status", "verify_note", "candidates", "owner_said",
] as const;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;

/** Tidy what goes in: tickers upper-case, chains lower-case, addresses and hashes checked for shape. */
function normalize(f: TradeFields): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of COLUMNS) if (f[k] !== undefined) out[k] = f[k];
  if (typeof out.asset === "string") out.asset = out.asset.trim().toUpperCase();
  if (typeof out.chain === "string") out.chain = out.chain.trim().toLowerCase() || null;
  if (typeof out.price_symbol === "string") out.price_symbol = out.price_symbol.trim().toUpperCase() || null;
  for (const k of ["wallet", "token_address", "token_pool"] as const) {
    if (typeof out[k] === "string" && !ADDRESS.test(out[k] as string)) throw new Error(`${k} must be a 0x address`);
  }
  if (typeof out.tx_hash === "string" && !HASH.test(out.tx_hash)) throw new Error("tx_hash must be a 0x transaction hash");
  for (const k of ["qty", "price", "fees"] as const) if (typeof out[k] === "number" && !(out[k] as number >= 0)) throw new Error(`${k} can't be negative`);
  if (out.qty === 0) throw new Error("qty must be more than 0 (leave it out if unknown)");
  return out;
}

export function insertTrade(db: DB, f: TradeFields & { asset: string; side: Side; at: number }, now: number): Trade {
  const row = normalize(f);
  const keys = Object.keys(row);
  const r = db
    .prepare(`INSERT INTO trades(${keys.join(", ")}, created_at, updated_at) VALUES(${keys.map(() => "?").join(", ")}, ?, ?)`)
    .run(...(keys.map((k) => row[k]) as (string | number | null)[]), now, now);
  return getTrade(db, Number(r.lastInsertRowid))!;
}

export function getTrade(db: DB, id: number): Trade | undefined {
  return db.prepare("SELECT * FROM trades WHERE id = ?").get(id) as unknown as Trade | undefined;
}

export function updateTrade(db: DB, id: number, f: TradeFields, now: number): Trade {
  if (!getTrade(db, id)) throw new Error(`no trade with id ${id}`);
  const row = normalize(f);
  const keys = Object.keys(row);
  if (keys.length) db.prepare(`UPDATE trades SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(...(keys.map((k) => row[k]) as (string | number | null)[]), now, id);
  return getTrade(db, id)!;
}

export function deleteTrade(db: DB, id: number): boolean {
  return db.prepare("DELETE FROM trades WHERE id = ?").run(id).changes > 0;
}

/** Trades, oldest first (the order positions are built in), optionally for one asset. */
export function listTrades(db: DB, opts: { asset?: string } = {}): Trade[] {
  const rows = opts.asset
    ? db.prepare("SELECT * FROM trades WHERE asset = ? ORDER BY at, id").all(opts.asset.trim().toUpperCase())
    : db.prepare("SELECT * FROM trades ORDER BY at, id").all();
  return rows as unknown as Trade[];
}

// ── Positions ────────────────────────────────────────────────────────────────

export interface Position {
  asset: string;
  trades: number;
  /** Open quantity; null when a trade has no qty, so only percentages can be given. */
  qty: number | null;
  /** Average cost per unit of what's still open, fees included. */
  avg_cost: number | null;
  /** What's still open cost, fees included. */
  cost: number | null;
  realized: number | null;
  first_at: number;
  /** Every trade in it is chain-verified. */
  verified: boolean;
  /** Why something can't be computed ("no price on trade 4"). */
  notes: string[];
}

const round = (n: number, dp = 8) => Math.round(n * 10 ** dp) / 10 ** dp;

/**
 * A position from its trades (oldest first), by average cost: a buy adds its qty and its cost
 * (qty × price + fees); a sell takes qty out at the average cost so far, and what it got over
 * that, less its fees, is realized. When some trade has no qty there's no quantity to weigh by,
 * so the average is the plain mean of the buy prices and P&L can only be a percentage.
 */
export function buildPosition(trades: Trade[]): Position {
  const t0 = trades[0]!;
  const notes: string[] = [];
  const pos: Position = { asset: t0.asset, trades: trades.length, qty: 0, avg_cost: null, cost: 0, realized: 0, first_at: t0.at, verified: trades.every((t) => t.provenance === "chain"), notes };
  const priced = trades.filter((t) => t.price != null);
  for (const t of trades.filter((x) => x.price == null)) notes.push(`no price on trade ${t.id}`);
  if (trades.some((t) => t.qty == null)) {
    const buys = priced.filter((t) => t.side === "buy");
    pos.qty = pos.cost = pos.realized = null;
    pos.avg_cost = buys.length ? round(buys.reduce((s, t) => s + t.price!, 0) / buys.length) : null;
    notes.push("a trade has no qty, so P&L is % only");
    if (trades.some((t) => t.side === "sell")) notes.push("sells without quantities aren't netted out");
    return pos;
  }
  if (priced.length < trades.length) {
    // Without every price the cost basis is unknown; the quantity still is.
    pos.qty = round(trades.reduce((s, t) => s + (t.side === "buy" ? t.qty! : -t.qty!), 0));
    pos.cost = pos.realized = null;
    return pos;
  }
  let qty = 0;
  let cost = 0;
  let realized = 0;
  for (const t of trades) {
    const q = t.qty!;
    const fee = t.fees ?? 0;
    if (t.side === "buy") {
      qty += q;
      cost += q * t.price! + fee;
    } else {
      const avg = qty > 0 ? cost / qty : 0;
      const sold = Math.min(q, qty);
      if (q > qty + 1e-12) notes.push(`trade ${t.id} sells more than was open`);
      realized += sold * t.price! - fee - sold * avg;
      cost -= sold * avg;
      qty -= sold;
    }
  }
  pos.qty = round(qty);
  pos.cost = round(qty > 1e-12 ? cost : 0, 6);
  pos.avg_cost = qty > 1e-12 ? round(cost / qty) : null;
  pos.realized = round(realized, 6);
  return pos;
}

/** Positions per asset, open ones first. */
export function positions(db: DB, opts: { asset?: string; include_closed?: boolean } = {}): Position[] {
  const by = new Map<string, Trade[]>();
  for (const t of listTrades(db, opts)) by.set(t.asset, [...(by.get(t.asset) ?? []), t]);
  const out = [...by.values()].map(buildPosition);
  const open = (p: Position) => p.qty == null || p.qty > 1e-12;
  return out.filter((p) => opts.include_closed || open(p)).sort((a, b) => Number(open(b)) - Number(open(a)) || a.first_at - b.first_at);
}

export interface Valuation {
  last: number | null;
  value: number | null;
  pnl: number | null;
  pnl_pct: number | null;
}

/** Value and unrealized P&L at a last price. Without a qty only the % is known; without a price, nothing. */
export function valuation(p: Pick<Position, "qty" | "avg_cost" | "cost">, last: number | null): Valuation {
  if (last == null) return { last: null, value: null, pnl: null, pnl_pct: null };
  const pct = p.avg_cost ? round((last / p.avg_cost - 1) * 100, 4) : null;
  if (p.qty == null) return { last, value: null, pnl: null, pnl_pct: pct };
  const value = round(p.qty * last, 6);
  return { last, value, pnl: p.cost != null ? round(value - p.cost, 6) : null, pnl_pct: pct };
}
