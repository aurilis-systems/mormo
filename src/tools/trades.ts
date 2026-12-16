import { z } from "zod";
import { defineTool, untrusted, type ToolCtx, type ToolDef } from "./types.js";
import { deleteTrade, getTrade, insertTrade, listTrades, updateTrade, type Trade, type TradeFields } from "../trades/ledger.js";
import { positionViews, tradeDeps, tradeLink, verifyTrade, type VerifyOutcome } from "../trades/service.js";
import type { Candidate } from "../trades/chain.js";
import { formatTime, zonedToUtc } from "../time.js";
import { ago } from "../ui/index.js";

// The owner's trades ledger and positions (src/trades). Owner-direct only for changes: an email
// or web page can't add, change or confirm a trade. Results are wrapped as untrusted because token
// symbols and amounts in them come from chain data anyone can write.

const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "0x address");
const Hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "0x transaction hash");

/**
 * A trade time: a date alone is an estimate (noon where the owner is, matched within a day); a
 * date and time without an offset is his local time; one with Z or an offset is taken as given.
 */
export function parseTradeTime(s: string, tz: string): { at: number; approx: boolean } {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (d) return { at: zonedToUtc(+d[1]!, +d[2]!, +d[3]!, 12, 0, tz), approx: true };
  const l = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(s.trim());
  if (l) return { at: zonedToUtc(+l[1]!, +l[2]!, +l[3]!, +l[4]!, +l[5]!, tz), approx: false };
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) throw new Error(`can't read the time "${s}"; use YYYY-MM-DD or YYYY-MM-DDTHH:MM`);
  return { at: ms, approx: false };
}

const brief = (c: Candidate) => ({ chain: c.chain, tx_hash: c.tx_hash, wallet: c.wallet_label, symbol: c.symbol, qty: c.qty, price: c.price, paid: c.paid, time: new Date(c.at).toISOString(), gas: c.gas, explorer: c.explorer });

function view(t: Trade, ctx: ToolCtx) {
  return {
    id: t.id,
    asset: t.asset,
    side: t.side,
    qty: t.qty,
    price: t.price,
    fees: t.fees,
    gas: t.gas,
    time: formatTime(t.at, ctx.cfg.timezone),
    time_is_estimate: !!t.time_approx,
    venue: t.venue,
    chain: t.chain,
    wallet: t.wallet,
    token_address: t.token_address,
    token_pool: t.token_pool,
    tx_hash: t.tx_hash,
    explorer: tradeLink(tradeDeps(ctx), t),
    price_reference: t.price_symbol ? `${t.price_symbol} (${t.price_source})` : null,
    provenance: t.provenance === "chain" ? "chain-verified" : "owner-reported",
    check: t.verify_status ? { status: t.verify_status, note: t.verify_note } : undefined,
    owner_said: t.owner_said ? JSON.parse(t.owner_said) : undefined,
    candidates: t.candidates ? (JSON.parse(t.candidates) as Candidate[]).map(brief) : undefined,
    notes: t.notes,
  };
}

function outcome(o: VerifyOutcome, ctx: ToolCtx) {
  return untrusted("trades", {
    check: o.status,
    reason: o.reason,
    differences: o.differences,
    candidates: o.status === "ambiguous" || (o.status === "none" && o.candidates?.length) ? o.candidates!.map(brief) : undefined,
    next: o.status === "ambiguous" ? "Ask the owner which transaction it is, then trade_verify with that tx_hash." : undefined,
    trade: view(o.trade, ctx),
  });
}

const Fields = {
  venue: z.string().max(60).nullable().optional().describe("Where: Robinhood, Coinbase, Uniswap…"),
  chain: z.string().max(30).nullable().optional().describe("For on-chain trades: ethereum, or a chain under [trades] chains (e.g. robinhood)"),
  wallet: Address.nullable().optional(),
  tx_hash: Hash.nullable().optional(),
  qty: z.number().positive().nullable().optional().describe("Units; leave out if unknown (P&L is then % only)"),
  price: z.number().min(0).nullable().optional().describe("USD per unit"),
  fees: z.number().min(0).nullable().optional().describe("Fees and gas in USD"),
  notes: z.string().max(500).nullable().optional(),
  price_symbol: z.string().max(20).nullable().optional().describe("Reference ticker for pricing (the stock for a tokenized stock)"),
  price_source: z.enum(["massive", "node", "none"]).optional().describe("massive for stocks, node for tokens the node prices"),
  token_address: Address.nullable().optional().describe("The token contract, when its symbol isn't the asset"),
  token_pool: Address.nullable().optional().describe("A Uniswap v3-style pool on the trade's chain to read the token's on-chain price from"),
};

const trade_add = defineTool({
  name: "trade_add",
  description:
    "Log one of the owner's trades in Mormo's ledger, then cross-check it on chain: if it came from a wallet Mormo knows (watched wallets, Safes, the bot wallet), the matching transaction's amounts, effective price, gas, time and hash replace his estimate. Report the result: verified with any differences from what he said, several candidates (ask him which), or owner-reported with the reason. If portfolio_query's transaction history (Jovitrack) shows the trade, pass its tx_hash.",
  input: z.object({
    asset: z.string().min(1).max(20).describe("Ticker or token symbol, e.g. ANT"),
    side: z.enum(["buy", "sell"]),
    time: z.string().optional().describe("YYYY-MM-DD (an estimate) or YYYY-MM-DDTHH:MM local; default now"),
    verify: z.boolean().default(true).describe("Cross-check on chain now"),
    ...Fields,
  }),
  ownerOnly: true,
  readsPrivateData: true,
  async run(i, ctx) {
    const { at, approx } = i.time ? parseTradeTime(i.time, ctx.cfg.timezone) : { at: ctx.now(), approx: false };
    const { time: _t, verify, ...f } = i;
    const t = insertTrade(ctx.db, { ...(f as TradeFields), asset: i.asset, side: i.side, at, time_approx: approx ? 1 : 0 }, ctx.now());
    if (!verify) return untrusted("trades", { trade: view(t, ctx), check: "not run" });
    return outcome(await verifyTrade(tradeDeps(ctx), t.id), ctx);
  },
});

const trade_list = defineTool({
  name: "trade_list",
  description: "The owner's logged trades, newest first, with provenance (chain-verified or owner-reported), the cross-check's note and explorer links.",
  input: z.object({ asset: z.string().max(20).optional(), limit: z.number().int().min(1).max(200).default(50) }),
  readsPrivateData: true,
  async run(i, ctx) {
    const rows = listTrades(ctx.db, { asset: i.asset }).reverse().slice(0, i.limit);
    return untrusted("trades", { trades: rows.map((t) => view(t, ctx)) });
  },
});

const trade_update = defineTool({
  name: "trade_update",
  description: "Change a logged trade by id. Changing a chain-verified trade's figures makes it owner-reported again (run trade_verify to re-check).",
  input: z.object({ id: z.number().int(), asset: z.string().min(1).max(20).optional(), side: z.enum(["buy", "sell"]).optional(), time: z.string().optional(), ...Fields }),
  ownerOnly: true,
  readsPrivateData: true,
  async run(i, ctx) {
    const t = getTrade(ctx.db, i.id);
    if (!t) throw new Error(`no trade with id ${i.id}`);
    const { id, time, ...f } = i;
    const fields: TradeFields = { ...(f as TradeFields) };
    if (time) {
      const p = parseTradeTime(time, ctx.cfg.timezone);
      fields.at = p.at;
      fields.time_approx = p.approx ? 1 : 0;
    }
    // The chain's facts stand only as long as nobody edits them.
    const facts = ["qty", "price", "at", "side", "asset", "tx_hash", "wallet", "chain", "token_address"] as const;
    if (t.provenance === "chain" && facts.some((k) => fields[k] !== undefined && fields[k] !== t[k])) Object.assign(fields, { provenance: "owner", verify_status: null, verify_note: "edited after the chain match", owner_said: null });
    return untrusted("trades", { trade: view(updateTrade(ctx.db, id, fields, ctx.now()), ctx) });
  },
});

const trade_delete = defineTool({
  name: "trade_delete",
  description: "Delete a logged trade by id (positions are recomputed from what's left).",
  input: z.object({ id: z.number().int() }),
  ownerOnly: true,
  async run(i, ctx) {
    if (!deleteTrade(ctx.db, i.id)) throw new Error(`no trade with id ${i.id}`);
    return { deleted: i.id };
  },
});

const trade_verify = defineTool({
  name: "trade_verify",
  description:
    "Cross-check a logged trade on chain again, or pick the transaction for it (tx_hash) when there were several candidates or the owner names one. Read-only: nothing is signed or sent.",
  input: z.object({ id: z.number().int(), tx_hash: Hash.optional() }),
  ownerOnly: true,
  readsPrivateData: true,
  async run(i, ctx) {
    return outcome(await verifyTrade(tradeDeps(ctx), i.id, { tx_hash: i.tx_hash }), ctx);
  },
});

const positions_list = defineTool({
  name: "positions_list",
  description:
    "The owner's positions, derived from his logged trades: open qty, average cost, last price, value, P&L in $ and %, day change, realized P&L, as-of time and provenance. For a tokenized stock, the token's on-chain price and the stock's, with the premium or discount. A known wallet's on-chain balance overrides the ledger's qty (warnings say when they differ). The private page is on money → positions.",
  input: z.object({ asset: z.string().max(20).optional(), include_closed: z.boolean().default(false) }),
  readsPrivateData: true,
  async run(i, ctx) {
    const now = ctx.now();
    const views = await positionViews(tradeDeps(ctx), i);
    return untrusted("positions", {
      positions: views.map((p) => ({
        asset: p.asset,
        qty: p.qty,
        qty_source: p.qty_source,
        avg_cost: p.avg_cost,
        cost: p.cost,
        last: p.last ?? "no price",
        value: p.value,
        pnl_usd: p.pnl,
        pnl_pct: p.pnl_pct,
        day_pct: p.day_pct,
        realized_usd: p.realized,
        as_of: p.as_of ? `${formatTime(p.as_of, ctx.cfg.timezone)} (${ago(p.as_of, now)})` : null,
        price_source: p.price_source,
        token: p.token,
        reference: p.reference,
        premium_pct: p.premium_pct,
        provenance: p.provenance,
        warnings: p.warnings.length ? p.warnings : undefined,
        notes: p.notes.length ? p.notes : undefined,
      })),
    });
  },
});

export const TRADE_TOOLS: ToolDef[] = [trade_add, trade_list, trade_update, trade_delete, trade_verify, positions_list] as ToolDef[];
