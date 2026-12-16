import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address, Hash } from "viem";
import { openDb } from "../src/db.js";
import { toolByName } from "../src/tools/index.js";
import { parseTradeTime } from "../src/tools/trades.js";
import { buildPosition, getTrade, insertTrade, positions, valuation, type Trade } from "../src/trades/ledger.js";
import type { ChainReader, TokenTransfer, TxFacts } from "../src/trades/chain.js";
import { positionViews, verifyTrade, type TradeDeps } from "../src/trades/service.js";
import { chartSvg, positionsPage } from "../src/trades/page.js";

const TZ = "America/New_York";
const tmpDb = () => openDb(mkdtempSync(join(tmpdir(), "trades-")));
const NOW = Date.parse("2026-12-16T22:00:00Z");

// Made-up addresses (the repo is public).
const W = "0x1111111111111111111111111111111111111111" as Address;
const OTHER = "0x2222222222222222222222222222222222222222" as Address;
const ROUTER = "0x3333333333333333333333333333333333333333" as Address;
const SPAMMER = "0x4444444444444444444444444444444444444444" as Address;
const ANT = "0xa000000000000000000000000000000000000001" as Address;
const USDC = "0xc000000000000000000000000000000000000001" as Address;
const FAKE_ANT = "0xf000000000000000000000000000000000000001" as Address;
const POOL = "0xb000000000000000000000000000000000000001" as Address;
const h = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hash;
const e18 = (n: number) => BigInt(Math.round(n * 1e6)) * 10n ** 12n;
const e6 = (n: number) => BigInt(Math.round(n * 1e6));

/** A chain in memory: transactions with their token transfers. */
class FakeChain implements ChainReader {
  name = "robinhood";
  native = "ETH";
  explorer = "https://explorer.example";
  txs = new Map<Hash, TxFacts>();
  held = new Map<string, number>();
  tokens: Record<string, { symbol: string; decimals: number }> = {
    [ANT.toLowerCase()]: { symbol: "ANT", decimals: 18 },
    [USDC.toLowerCase()]: { symbol: "USDC", decimals: 6 },
    [FAKE_ANT.toLowerCase()]: { symbol: "ANT", decimals: 18 },
  };
  add(hash: Hash, f: Omit<TxFacts, "transfers"> & { transfers: Omit<TokenTransfer, "tx">[] }) {
    this.txs.set(hash, { ...f, transfers: f.transfers.map((t) => ({ ...t, tx: hash })) });
  }
  async transfers(wallet: Address, from: number, to: number) {
    return [...this.txs.values()].filter((f) => f.at >= from && f.at <= to).flatMap((f) => f.transfers.filter((t) => t.to === wallet || t.from === wallet));
  }
  async tx(hash: Hash) {
    return this.txs.get(hash);
  }
  async token(a: Address) {
    const t = this.tokens[a.toLowerCase()];
    if (!t) throw new Error("not a token");
    return t;
  }
  async balance(wallet: Address, token: Address) {
    return this.held.get(`${wallet}:${token}`.toLowerCase()) ?? 0;
  }
  async poolPrice() {
    return { price: 136.5, quote: "USDC" };
  }
}

/** A buy of `ant` ANT for `usdc` USDC by the wallet, through a router. */
function buy(c: FakeChain, hash: Hash, at: string, ant: number, usdc: number, token = ANT) {
  c.add(hash, {
    from: W,
    value: 0,
    at: Date.parse(at),
    gas: 0.00002,
    transfers: [
      { token: USDC, from: W, to: ROUTER, raw: e6(usdc) },
      { token, from: ROUTER, to: W, raw: e18(ant) },
    ],
  });
}

function deps(db: ReturnType<typeof tmpDb>, chain: FakeChain, extra: Partial<TradeDeps> = {}): TradeDeps {
  return { db, readers: [chain], wallets: () => [{ address: W, label: "Main", kind: "eoa" }], priceOf: async (s) => (s === "ETH" ? 3000 : NaN), ttlMs: 300_000, now: () => NOW, ...extra };
}

/** The owner's report: ANT bought at ~$133.97 on 2026-12-16 (a date only, so an estimate). */
function antBuy(db: ReturnType<typeof tmpDb>, f: Partial<Trade> = {}): Trade {
  const { at, approx } = parseTradeTime("2026-12-16", TZ);
  return insertTrade(db, { asset: "ant", side: "buy", price: 133.97, qty: 10, at, time_approx: approx ? 1 : 0, venue: "Robinhood", chain: "robinhood", price_symbol: "ANT", price_source: "massive", ...f }, NOW);
}

const trade = (f: Partial<Trade>): Trade => ({ id: 1, asset: "X", side: "buy", qty: null, price: null, fees: null, at: 0, provenance: "owner", ...f }) as Trade;

// ── P&L math ─────────────────────────────────────────────────────────────────

test("trades: average cost, fees in the basis, realized on sells", () => {
  const p = buildPosition([
    trade({ id: 1, side: "buy", qty: 10, price: 100, fees: 10, at: 1 }),
    trade({ id: 2, side: "buy", qty: 10, price: 120, fees: 0, at: 2 }),
    trade({ id: 3, side: "sell", qty: 5, price: 150, fees: 5, at: 3 }),
  ]);
  // Cost 1010 + 1200 = 2210 for 20, avg 110.5; selling 5 at 150 realizes 750 - 5 - 552.5 = 192.5.
  assert.equal(p.qty, 15);
  assert.equal(p.avg_cost, 110.5);
  assert.equal(p.cost, 1657.5);
  assert.equal(p.realized, 192.5);
  assert.deepEqual(valuation(p, 120), { last: 120, value: 1800, pnl: 142.5, pnl_pct: 8.5973 });
  // Selling the rest closes it.
  const closed = buildPosition([trade({ id: 1, qty: 2, price: 10, at: 1 }), trade({ id: 2, side: "sell", qty: 2, price: 15, at: 2 })]);
  assert.equal(closed.qty, 0);
  assert.equal(closed.avg_cost, null);
  assert.equal(closed.realized, 10);
});

test("trades: no qty gives % only; no price says so", () => {
  const noQty = buildPosition([trade({ id: 1, price: 100, at: 1 }), trade({ id: 2, price: 140, at: 2 })]);
  assert.equal(noQty.qty, null);
  assert.equal(noQty.avg_cost, 120);
  assert.deepEqual(valuation(noQty, 132), { last: 132, value: null, pnl: null, pnl_pct: 10 });
  assert.match(noQty.notes.join(), /% only/);
  const noPrice = buildPosition([trade({ id: 7, qty: 3, at: 1 })]);
  assert.equal(noPrice.qty, 3);
  assert.equal(noPrice.cost, null);
  assert.deepEqual(noPrice.notes, ["no price on trade 7"]);
  assert.deepEqual(valuation(noPrice, null), { last: null, value: null, pnl: null, pnl_pct: null });
});

test("trades: positions group by asset, closed ones left out unless asked", () => {
  const db = tmpDb();
  insertTrade(db, { asset: "ant", side: "buy", qty: 1, price: 100, at: 1 }, NOW);
  insertTrade(db, { asset: "ETH", side: "buy", qty: 1, price: 3000, at: 2 }, NOW);
  insertTrade(db, { asset: "eth", side: "sell", qty: 1, price: 3100, at: 3 }, NOW);
  assert.deepEqual(positions(db).map((p) => p.asset), ["ANT"]);
  assert.deepEqual(positions(db, { include_closed: true }).map((p) => [p.asset, p.realized]), [["ANT", 0], ["ETH", 100]]);
  assert.throws(() => insertTrade(db, { asset: "X", side: "buy", at: 1, wallet: "nope" }, NOW), /0x address/);
});

test("trades: a date alone is an estimate at local noon; a local time is taken as given", () => {
  assert.deepEqual(parseTradeTime("2026-12-16", TZ), { at: Date.parse("2026-12-16T17:00:00Z"), approx: true });
  assert.deepEqual(parseTradeTime("2026-12-16T09:30", TZ), { at: Date.parse("2026-12-16T14:30:00Z"), approx: false });
  assert.deepEqual(parseTradeTime("2026-12-16T09:30:00Z", TZ), { at: Date.parse("2026-12-16T09:30:00Z"), approx: false });
  assert.throws(() => parseTradeTime("last tuesday", TZ), /YYYY-MM-DD/);
});

// ── The chain cross-check ────────────────────────────────────────────────────

test("trades: one matching transaction replaces the owner's estimate, with the differences", async () => {
  const db = tmpDb();
  const chain = new FakeChain();
  buy(chain, h(1), "2026-12-16T15:02:00Z", 10, 1340.1);
  const t = antBuy(db);
  const r = await verifyTrade(deps(db, chain), t.id);
  assert.equal(r.status, "matched");
  const v = getTrade(db, t.id)!;
  assert.equal(v.provenance, "chain");
  assert.equal(v.tx_hash, h(1));
  assert.equal(v.wallet, W);
  assert.equal(v.token_address!.toLowerCase(), ANT);
  assert.equal(v.qty, 10);
  assert.equal(v.price, 134.01);
  assert.equal(v.at, Date.parse("2026-12-16T15:02:00Z"));
  assert.equal(v.time_approx, 0);
  assert.equal(v.gas, "0.00002 ETH");
  assert.equal(v.fees, 0.06, "gas at the node's ETH price");
  assert.deepEqual(JSON.parse(v.owner_said!), { qty: 10, price: 133.97, at: t.at, fees: null });
  assert.ok(r.differences!.some((d) => /^price \$133\.97 → \$134\.01 \(\+0\.03%\)$/.test(d)), r.differences!.join("; "));
  assert.ok(r.differences!.some((d) => d.startsWith("time ")));
  // Checking again is a no-op.
  assert.equal((await verifyTrade(deps(db, chain), t.id)).status, "already verified");
});

test("trades: several matches are kept for the owner to pick from", async () => {
  const db = tmpDb();
  const chain = new FakeChain();
  buy(chain, h(1), "2026-12-16T15:02:00Z", 10, 1340.1);
  buy(chain, h(2), "2026-12-16T19:40:00Z", 10.2, 1366.8);
  const t = antBuy(db);
  const r = await verifyTrade(deps(db, chain), t.id);
  assert.equal(r.status, "ambiguous");
  assert.deepEqual(r.candidates!.map((c) => c.tx_hash), [h(1), h(2)]);
  let v = getTrade(db, t.id)!;
  assert.equal(v.provenance, "owner");
  assert.equal(v.verify_status, "ambiguous");
  assert.equal(JSON.parse(v.candidates!).length, 2);
  // The owner says it's the second.
  const picked = await verifyTrade(deps(db, chain), t.id, { tx_hash: h(2) });
  assert.equal(picked.status, "matched");
  v = getTrade(db, t.id)!;
  assert.equal(v.qty, 10.2);
  assert.equal(v.price, 134);
  assert.equal(v.candidates, null);
  // A second report of the same buy can't claim the transaction already used.
  const again = antBuy(db, { qty: 10.2 });
  const r2 = await verifyTrade(deps(db, chain), again.id);
  assert.equal(r2.status, "matched");
  assert.equal(getTrade(db, again.id)!.tx_hash, h(1));
});

test("trades: no match stays owner-reported, with the reason", async () => {
  const db = tmpDb();
  const chain = new FakeChain();
  // Out of the window, the wrong size, and an airdropped look-alike: none of them is his buy.
  buy(chain, h(1), "2026-12-12T15:00:00Z", 10, 1340);
  buy(chain, h(2), "2026-12-16T15:00:00Z", 50, 6700);
  chain.add(h(3), { from: SPAMMER, value: 0, at: Date.parse("2026-12-16T16:00:00Z"), gas: 0.0001, transfers: [{ token: FAKE_ANT, from: SPAMMER, to: W, raw: e18(10) }] });
  const t = antBuy(db);
  const r = await verifyTrade(deps(db, chain), t.id);
  assert.equal(r.status, "none");
  assert.match(r.reason, /1 ANT buys by Main on robinhood within the window, none near the size given \(50 at \$134\)/);
  const v = getTrade(db, t.id)!;
  assert.equal(v.provenance, "owner");
  assert.equal(v.price, 133.97);
  assert.equal(v.verify_note, r.reason);

  const empty = new FakeChain();
  assert.match((await verifyTrade(deps(db, empty), t.id)).reason, /^no ANT buys by Main on robinhood within the window$/);
  // A wallet Mormo doesn't know isn't looked up.
  const unknown = antBuy(db, { wallet: OTHER });
  assert.match((await verifyTrade(deps(db, chain), unknown.id)).reason, /isn't one Mormo knows/);
  // A chain that isn't readable says so.
  const elsewhere = antBuy(db, { chain: "solana" });
  assert.match((await verifyTrade(deps(db, chain), elsewhere.id)).reason, /chain solana isn't readable/);
});

// ── Positions and the page ───────────────────────────────────────────────────

const massive = {
  configured: true,
  bars: async () => ({ ticker: "ANT", kind: "stock" as const, bars: [Date.parse("2026-12-14T05:00:00Z"), Date.parse("2026-12-15T05:00:00Z"), Date.parse("2026-12-16T05:00:00Z")].map((t, i) => ({ t, c: [128, 130, 132][i]! })) }),
};

test("trades: positions show the token and stock prices, the premium, and the wallet's own balance", async () => {
  const db = tmpDb();
  const chain = new FakeChain();
  buy(chain, h(1), "2026-12-16T15:02:00Z", 10, 1340.1);
  const t = antBuy(db, { token_pool: POOL });
  await verifyTrade(deps(db, chain), t.id);
  chain.held.set(`${W}:${ANT}`.toLowerCase(),10);
  const d = deps(db, chain, { massive });
  let [p] = await positionViews(d);
  assert.equal(p!.asset, "ANT");
  assert.equal(p!.provenance, "chain-verified");
  assert.equal(p!.qty_source, "chain");
  assert.deepEqual(p!.warnings, []);
  assert.equal(p!.last, 136.5, "the token's on-chain price is what he holds");
  assert.equal(p!.value, 1365);
  assert.equal(p!.pnl, 24.84, "1365 less 1340.10 paid and $0.06 gas");
  assert.equal(p!.reference!.price, 132);
  assert.equal(p!.premium_pct, 3.41);
  // The wallet holds less than the ledger says: the chain's qty wins, with a warning.
  chain.held.set(`${W}:${ANT}`.toLowerCase(),7.5);
  [p] = await positionViews(d);
  assert.equal(p!.qty, 7.5);
  assert.match(p!.warnings[0]!, /Main holds 7\.5 on robinhood, the ledger says 10; using the chain's/);

  const html = await positionsPage(d, TZ);
  assert.match(html, /<h1>Positions<\/h1>/);
  assert.match(html, /✓ verified/);
  assert.match(html, /href="https:\/\/explorer\.example\/tx\/0x0+1"/);
  assert.match(html, /3\.41% premium/);
  assert.match(html, /<svg class="chart"[^>]*>.*class="entry".*entry \$134\.02.*<polyline class="ref"/s);
  assert.match(html, /Stock: ANT \$132\.00/);
});

test("trades: a position with no price reference shows 'no price', and the chart needs two points", async () => {
  const db = tmpDb();
  insertTrade(db, { asset: "XYZ", side: "buy", price: 5, at: NOW - 1000 }, NOW);
  const d = deps(db, new FakeChain());
  const [p] = await positionViews(d);
  assert.equal(p!.last, null);
  assert.ok(p!.notes.includes("no price"));
  assert.match(await positionsPage(d, TZ), /no price/);
  assert.match(chartSvg([{ label: "x", bars: [{ t: 1, c: 1 }], cls: "ref" }], 1, TZ), /not enough price history/);
});

test("trades: changes are owner-direct; reads are private and wrapped", async () => {
  for (const n of ["trade_add", "trade_update", "trade_delete", "trade_verify"]) assert.equal(toolByName.get(n)!.ownerOnly, true, n);
  for (const n of ["trade_list", "positions_list"]) assert.equal(toolByName.get(n)!.readsPrivateData, true, n);
  const db = tmpDb();
  const ctx = { db, cfg: { timezone: TZ, trades: { chains: [], price_ttl_seconds: 300 } }, now: () => NOW } as never;
  // No known wallet, no node and no chains listed: the trade is logged, owner-reported, with why.
  const out = (await toolByName.get("trade_add")!.run({ asset: "ANT", side: "buy", price: 133.97, time: "2026-12-16", verify: true }, ctx)) as { untrusted_content: string };
  assert.match(out.untrusted_content, /Mormo knows no wallets to look in/);
  assert.match(out.untrusted_content, /"provenance": "owner-reported"/);
  const list = (await toolByName.get("positions_list")!.run({ include_closed: false }, ctx)) as { untrusted_content: string };
  assert.match(list.untrusted_content, /"last": "no price"/);
});
