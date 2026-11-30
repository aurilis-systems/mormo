import { kvGet, kvSet, type DB } from "../db.js";
import { log } from "../log.js";
import { dayStart } from "../usage.js";
import { formatTime } from "../time.js";
import type { Candle, Strategy } from "./strategy.js";

// The trading bot's engine: long/flat ETH against USDC from one hot wallet, for a fixed run.
//
// The hard limits live here, in code, not in the strategy or the model: a 10% loss on the day
// goes flat and pauses until the next day; at most 20 orders a day (exits are never blocked);
// no on-chain transaction above the gas cap (the signer refuses those too); an entry is skipped
// when fees and gas would cost more than 0.5% of it. The kill switch, and any unexpected error
// while running, cancels open buys and sells everything back to USDC. After the run length the
// bot goes flat, stops and texts a report.
//
// It ships idle: nothing trades until the wallet is set up and the owner presses Start.
// The engine talks to the chain and the venue only through BotIO, so tests can drive it.

export const BOT_SCHEMA = `
CREATE TABLE IF NOT EXISTS bot_runs (
  id INTEGER PRIMARY KEY,
  started_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  ended_at INTEGER,
  start_equity_usd REAL NOT NULL,
  start_price REAL NOT NULL,
  report TEXT
);
CREATE TABLE IF NOT EXISTS bot_trades (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('buy','sell')),
  reason TEXT NOT NULL,
  sell_amount TEXT NOT NULL,
  min_buy TEXT NOT NULL,
  sold TEXT,
  bought TEXT,
  price REAL,
  fee_usd REAL NOT NULL DEFAULT 0,
  order_uid TEXT,
  tx_hash TEXT,
  status TEXT NOT NULL CHECK (status IN ('open','filled','expired','cancelled')),
  pnl_usd REAL,
  placed_at INTEGER NOT NULL,
  filled_at INTEGER
);
CREATE INDEX IF NOT EXISTS bot_trades_run ON bot_trades(run_id, id);
CREATE TABLE IF NOT EXISTS bot_txs (
  hash TEXT PRIMARY KEY,
  run_id INTEGER,
  kind TEXT NOT NULL,
  gas_usd REAL NOT NULL,
  at INTEGER NOT NULL
);
`;

export interface Balances {
  eth: bigint;
  weth: bigint;
  usdc: bigint;
}

export interface Quote {
  side: "buy" | "sell";
  sellAmount: bigint;
  /** What the venue expects to deliver. */
  buyAmount: bigint;
  /** What the order will accept at worst (slippage applied). */
  minBuy: bigint;
  /** The venue's fee, in the sell token's units, already taken out of buyAmount. */
  feeSell: bigint;
}

export interface OrderState {
  status: "open" | "filled" | "cancelled" | "expired";
  sold: bigint;
  bought: bigint;
  txHash?: string;
}

export interface BotIO {
  address(): string | undefined;
  balances(): Promise<Balances>;
  /** ETH/USD from Chainlink on the owner's node. */
  ethUsd(): Promise<number>;
  gasGwei(): Promise<number>;
  /** Closed 15-minute candles, oldest first. */
  candles(): Promise<Candle[]>;
  quote(side: "buy" | "sell", sellAmount: bigint): Promise<Quote>;
  /** Place a signed order; returns its id. */
  place(q: Quote): Promise<string>;
  order(id: string): Promise<OrderState>;
  cancel(ids: string[]): Promise<void>;
  allowance(token: "weth" | "usdc"): Promise<bigint>;
  /** On-chain steps, each through the signer and the node; resolves once mined, with the gas paid in wei. */
  wrap(amount: bigint): Promise<{ hash: string; gasWei: bigint }>;
  approve(token: "weth" | "usdc", amount: bigint): Promise<{ hash: string; gasWei: bigint }>;
  transfer(asset: "eth" | "weth" | "usdc", amount: bigint): Promise<{ hash: string; gasWei: bigint }>;
  /** Gas a plain ETH transfer costs now, in wei (kept back when withdrawing ETH). */
  transferGasWei(): Promise<bigint>;
}

export interface Limits {
  dailyLoss: number;
  maxTradesPerDay: number;
  maxGasGwei: number;
  maxFeeRatio: number;
  positionFraction: number;
  gasReserveEth: number;
  runHours: number;
  fillTextEveryMin: number;
}

export const DEFAULT_LIMITS: Limits = {
  dailyLoss: 0.1,
  maxTradesPerDay: 20,
  maxGasGwei: 30,
  maxFeeRatio: 0.005,
  positionFraction: 0.9,
  gasReserveEth: 0.01,
  runHours: 24,
  fillTextEveryMin: 15,
};

/** Gas an ERC-20 approve takes, for the fee check before an entry. */
export const APPROVE_GAS = 60_000n;
/** Below this the bot treats a WETH balance as nothing (dust left by rounding). */
const DUST_USD = 1;
/** The candle close and Chainlink must agree this closely before the strategy acts. */
const FEED_AGREEMENT = 0.02;

export type Status = "setup" | "ready" | "running" | "paused" | "stopped" | "killed";

export interface BotState {
  status: Status;
  run_id?: number;
  ends_at?: number;
  peak_equity?: number;
  max_drawdown: number;
  day_start?: number;
  day_equity?: number;
  /** The day (its start) the loss limit tripped; Start is refused until the next one. */
  loss_day?: number;
  position?: { entry_price: number; trade_id: number };
  open_order?: { id: string; trade_id: number; side: "buy" | "sell"; placed_at: number };
  /** Selling everything back to USDC: after a kill, the loss limit, the end of a run, or at Start. */
  flatten: boolean;
  last_candle?: number;
  fills: string[];
  last_fill_text: number;
  reason?: string;
  last_error?: string;
  last_skip?: string;
}

const ORDER_STALE_MS = 32 * 60_000;
const usd = (n: number) => `$${n.toFixed(2)}`;
const pct = (n: number) => `${(n * 100).toFixed(2)}%`;
const eth = (wei: bigint) => Number(wei) / 1e18;
const usdcOf = (raw: bigint) => Number(raw) / 1e6;

export class Bot {
  private busy = false;

  constructor(
    private db: DB,
    private io: BotIO,
    private strategy: Strategy,
    private limits: Limits,
    private notify: (text: string) => void,
    private tz: string,
    private now: () => number = Date.now,
  ) {
    db.exec(BOT_SCHEMA);
  }

  get state(): BotState {
    const raw = kvGet(this.db, "bot.state");
    const s: BotState = raw ? JSON.parse(raw) : { status: "setup", max_drawdown: 0, flatten: false, fills: [], last_fill_text: 0 };
    if (s.status === "setup" && this.io.address()) s.status = "ready";
    return s;
  }

  private save(s: BotState): void {
    kvSet(this.db, "bot.state", JSON.stringify(s));
  }

  private update(fn: (s: BotState) => void): BotState {
    const s = this.state;
    fn(s);
    this.save(s);
    return s;
  }

  get limitsInUse(): Limits {
    return this.limits;
  }

  private tradesToday(): number {
    const since = dayStart(this.now(), this.tz);
    return (this.db.prepare("SELECT COUNT(*) AS n FROM bot_trades WHERE placed_at >= ?").get(since) as { n: number }).n;
  }

  async equity(b?: Balances, p?: number): Promise<{ b: Balances; price: number; usd: number }> {
    const bal = b ?? (await this.io.balances());
    const price = p ?? (await this.io.ethUsd());
    return { b: bal, price, usd: (eth(bal.eth) + eth(bal.weth)) * price + usdcOf(bal.usdc) };
  }

  /** Start a run (from the dashboard after a passkey, or bot_control after the owner's approval). */
  async start(hours = this.limits.runHours): Promise<string> {
    const s = this.state;
    if (s.status === "setup") throw new Error("the bot wallet isn't set up yet");
    if (s.status === "running") throw new Error("already running");
    if (s.open_order || s.flatten) throw new Error("still closing out the last run; try again in a few minutes");
    if (s.loss_day !== undefined && s.loss_day === dayStart(this.now(), this.tz)) throw new Error("the daily loss limit tripped today; the bot stays paused until tomorrow");
    if (!(hours > 0 && hours <= 72)) throw new Error("a run is 1-72 hours");
    const { b, price, usd: equity } = await this.equity();
    const reserve = BigInt(Math.round(this.limits.gasReserveEth * 1e18));
    if (b.eth < reserve) throw new Error(`fund the wallet with at least ${this.limits.gasReserveEth} ETH for gas first`);
    const tradable = equity - eth(b.eth) * price;
    const excess = b.eth - reserve;
    if (tradable + eth(excess) * price < 20) throw new Error("there's less than $20 to trade beyond the gas reserve");
    // ETH above the reserve becomes WETH and is sold to USDC, so every run starts flat.
    if (eth(excess) * price > DUST_USD) {
      if ((await this.io.gasGwei()) > this.limits.maxGasGwei) throw new Error(`gas is above the ${this.limits.maxGasGwei} gwei cap; try later`);
      const r = await this.io.wrap(excess);
      this.recordTx(undefined, "wrap", r, price);
    }
    const now = this.now();
    const endsAt = now + hours * 3600_000;
    const run = this.db
      .prepare("INSERT INTO bot_runs(started_at, ends_at, start_equity_usd, start_price) VALUES(?, ?, ?, ?)")
      .run(now, endsAt, equity, price);
    const runId = Number(run.lastInsertRowid);
    this.db.prepare("UPDATE bot_txs SET run_id = ? WHERE run_id IS NULL").run(runId);
    this.save({
      status: "running",
      run_id: runId,
      ends_at: endsAt,
      peak_equity: equity,
      max_drawdown: 0,
      day_start: dayStart(now, this.tz),
      day_equity: equity,
      flatten: true,
      fills: [],
      last_fill_text: 0,
      loss_day: s.loss_day,
    });
    const msg = `🤖 Trading bot started: ${hours}h run with ${usd(equity)} (ETH ${usd(price)}). Strategy ${this.strategy.name}, stop -${pct(this.strategy.stopLoss)}, take +${pct(this.strategy.takeProfit)}, daily loss limit ${pct(this.limits.dailyLoss)}.`;
    this.notify(msg);
    await this.tick();
    return msg;
  }

  /** Stop trading. A position stays, still guarded by its stop-loss and take-profit. */
  async pause(reason = "paused by the owner"): Promise<string> {
    const s = this.state;
    if (s.status !== "running") throw new Error(`not running (${s.status})`);
    await this.cancelOpenBuy();
    this.update((x) => {
      x.status = "paused";
      x.reason = reason;
    });
    return "Paused. Any open position keeps its stop-loss and take-profit; Start resumes.";
  }

  /** The kill switch: cancel open buys and sell everything back to USDC. */
  async kill(reason = "kill switch"): Promise<string> {
    const s = this.state;
    if (s.status === "setup") throw new Error("nothing to kill");
    await this.cancelOpenBuy().catch((e) => log.warn("bot: cancel during kill failed", { error: String(e) }));
    this.update((x) => {
      x.status = "killed";
      x.flatten = true;
      x.reason = reason;
    });
    await this.tick();
    return `Killed (${reason}). Selling any WETH back to USDC; no new trades until Start.`;
  }

  private async cancelOpenBuy(): Promise<void> {
    const o = this.state.open_order;
    if (!o || o.side !== "buy") return;
    await this.io.cancel([o.id]);
    this.db.prepare("UPDATE bot_trades SET status = 'cancelled' WHERE id = ? AND status = 'open'").run(o.trade_id);
    this.update((x) => {
      x.open_order = undefined;
    });
  }

  /** Send everything to the fixed withdrawal address. Only while stopped, with nothing in flight. */
  async withdraw(): Promise<string> {
    const s = this.state;
    if (s.status === "setup") throw new Error("no wallet yet");
    if (s.status === "running") throw new Error("pause or kill the bot first");
    if (s.open_order || s.flatten) throw new Error("an order is still settling; try again in a few minutes");
    if ((await this.io.gasGwei()) > this.limits.maxGasGwei) throw new Error(`gas is above the ${this.limits.maxGasGwei} gwei cap; try later`);
    const price = await this.io.ethUsd();
    let b = await this.io.balances();
    const sent: string[] = [];
    if (b.usdc > 0n) {
      this.recordTx(s.run_id, "withdraw", await this.io.transfer("usdc", b.usdc), price);
      sent.push(`${usdcOf(b.usdc).toFixed(2)} USDC`);
    }
    if (b.weth > 0n) {
      this.recordTx(s.run_id, "withdraw", await this.io.transfer("weth", b.weth), price);
      sent.push(`${eth(b.weth).toFixed(6)} WETH`);
    }
    b = await this.io.balances();
    const keep = await this.io.transferGasWei();
    if (b.eth > keep) {
      this.recordTx(s.run_id, "withdraw", await this.io.transfer("eth", b.eth - keep), price);
      sent.push(`${eth(b.eth - keep).toFixed(6)} ETH`);
    }
    return sent.length ? `Withdrew ${sent.join(", ")} to the withdrawal address.` : "Nothing to withdraw.";
  }

  private recordTx(runId: number | undefined, kind: string, r: { hash: string; gasWei: bigint }, price: number): void {
    this.db.prepare("INSERT OR IGNORE INTO bot_txs(hash, run_id, kind, gas_usd, at) VALUES(?, ?, ?, ?, ?)").run(r.hash, runId ?? null, kind, eth(r.gasWei) * price, this.now());
  }

  /** One pass; the scheduler calls this every minute. Never runs twice at once. */
  async tick(): Promise<void> {
    if (this.busy) return;
    const s0 = this.state;
    if (s0.status !== "running" && !s0.flatten && !s0.open_order && !s0.position && !s0.fills.length) return;
    this.busy = true;
    try {
      await this.step();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error("bot: step failed", { error: msg });
      const s = this.update((x) => {
        x.last_error = msg.slice(0, 300);
      });
      if (s.status === "running") {
        // Unexpected errors fail safe: out to USDC, and the owner hears about it.
        this.update((x) => {
          x.status = "killed";
          x.flatten = true;
          x.reason = "unexpected error";
        });
        this.notify(`⚠️ Trading bot hit an error and is going to USDC: ${msg.slice(0, 200)}`);
        await this.cancelOpenBuy().catch(() => {});
      }
    } finally {
      this.busy = false;
    }
  }

  private async step(): Promise<void> {
    let s = this.state;
    const now = this.now();
    if (s.open_order) {
      await this.pollOrder(s.open_order);
      s = this.state;
      if (s.open_order) return this.flushFills();
    }
    const price = await this.io.ethUsd();
    const { b, usd: equity } = await this.equity(undefined, price);
    s = this.update((x) => {
      x.peak_equity = Math.max(x.peak_equity ?? equity, equity);
      x.max_drawdown = Math.max(x.max_drawdown, 1 - equity / x.peak_equity);
      const day = dayStart(now, this.tz);
      if (x.day_start !== day) {
        x.day_start = day;
        x.day_equity = equity;
      }
    });

    // A paused run ends on time too, so the report still comes.
    if ((s.status === "running" || s.status === "paused") && s.ends_at !== undefined && now >= s.ends_at) {
      s = this.update((x) => {
        x.status = "stopped";
        x.flatten = true;
        x.reason = "run finished";
      });
    }
    if (s.status === "running" && s.day_equity && equity <= s.day_equity * (1 - this.limits.dailyLoss)) {
      s = this.update((x) => {
        x.status = "paused";
        x.flatten = true;
        x.loss_day = x.day_start;
        x.reason = "daily loss limit";
      });
      this.notify(`🛑 Trading bot hit the ${pct(this.limits.dailyLoss)} daily loss limit (${usd(equity)} from ${usd(s.day_equity!)} at the day's start). Going to USDC and pausing until tomorrow.`);
    }

    const wethUsd = eth(b.weth) * price;
    if (s.flatten) {
      if (wethUsd > DUST_USD) return this.sell(b.weth, price, "flatten", true);
      s = this.update((x) => {
        x.flatten = false;
        x.position = undefined;
      });
      // A kill ends the run as well; either way the owner gets the report once it's flat.
      if (s.status === "stopped" || s.status === "killed") return this.finish(equity, price);
      if (s.status !== "running") return this.flushFills();
    }

    if (s.position && wethUsd > DUST_USD) {
      const move = price / s.position.entry_price - 1;
      if (move <= -this.strategy.stopLoss) return this.sell(b.weth, price, "stop-loss", true);
      if (move >= this.strategy.takeProfit) return this.sell(b.weth, price, "take-profit", true);
    } else if (s.position) {
      this.update((x) => {
        x.position = undefined;
      });
      s = this.state;
    }
    if (s.status !== "running") return this.flushFills();

    const candles = await this.io.candles();
    const last = candles[candles.length - 1];
    if (last && last.t !== s.last_candle) {
      this.update((x) => {
        x.last_candle = last.t;
      });
      if (Math.abs(last.close / price - 1) > FEED_AGREEMENT) {
        this.skip(`Coinbase close ${usd(last.close)} and Chainlink ${usd(price)} disagree; no signal this candle`);
      } else {
        const sig = this.strategy.signal(candles, !!s.position);
        if (sig === "sell" && s.position) return this.sell(b.weth, price, "signal", false);
        if (sig === "buy" && !s.position) {
          const size = Math.min(usdcOf(b.usdc), this.limits.positionFraction * (usdcOf(b.usdc) + wethUsd));
          await this.buy(BigInt(Math.floor(size * 1e6)), price, s);
        }
      }
    }
    return this.flushFills();
  }

  private skip(why: string): void {
    log.info("bot: skipped", { why });
    this.update((x) => {
      // UTC only: the bot's state shows on portal users' pages too.
      x.last_skip = `${formatTime(this.now(), "UTC")} ${why}`;
    });
  }

  private async buy(amount: bigint, price: number, s: BotState): Promise<void> {
    if (this.tradesToday() >= this.limits.maxTradesPerDay) return this.skip(`at the ${this.limits.maxTradesPerDay} trades/day limit`);
    if (usdcOf(amount) < 10) return this.skip("too little USDC to enter");
    const gwei = await this.io.gasGwei();
    if (gwei > this.limits.maxGasGwei) return this.skip(`gas ${gwei.toFixed(1)} gwei is above the cap`);
    const q = await this.io.quote("buy", amount);
    const needApprove = (await this.io.allowance("usdc")) < amount;
    // An entry pays its own approval now and the WETH approval after the fill.
    const gasUsd = eth(APPROVE_GAS * BigInt(Math.round(gwei * 1e9))) * price * (needApprove ? 2 : 1);
    const feeUsd = usdcOf(q.feeSell);
    if ((feeUsd + gasUsd) / usdcOf(amount) > this.limits.maxFeeRatio)
      return this.skip(`fees ${usd(feeUsd)} + gas ${usd(gasUsd)} are over ${pct(this.limits.maxFeeRatio)} of ${usd(usdcOf(amount))}`);
    if (needApprove) this.recordTx(s.run_id, "approve", await this.io.approve("usdc", amount), price);
    await this.placeOrder(q, "signal", feeUsd);
  }

  private async sell(amount: bigint, price: number, reason: string, exit: boolean): Promise<void> {
    const s = this.state;
    if (!exit && this.tradesToday() >= this.limits.maxTradesPerDay) return this.skip(`at the ${this.limits.maxTradesPerDay} trades/day limit`);
    if ((await this.io.allowance("weth")) < amount) {
      const gwei = await this.io.gasGwei();
      if (gwei > this.limits.maxGasGwei) return this.skip(`gas ${gwei.toFixed(1)} gwei is above the cap; the sell waits`);
      this.recordTx(s.run_id, "approve", await this.io.approve("weth", amount), price);
    }
    const q = await this.io.quote("sell", amount);
    await this.placeOrder(q, reason, eth(q.feeSell) * price);
  }

  private async placeOrder(q: Quote, reason: string, feeUsd: number): Promise<void> {
    const s = this.state;
    const id = await this.io.place(q);
    const r = this.db
      .prepare("INSERT INTO bot_trades(run_id, side, reason, sell_amount, min_buy, fee_usd, order_uid, status, placed_at) VALUES(?, ?, ?, ?, ?, ?, ?, 'open', ?)")
      .run(s.run_id ?? 0, q.side, reason, q.sellAmount.toString(), q.minBuy.toString(), feeUsd, id, this.now());
    this.update((x) => {
      x.open_order = { id, trade_id: Number(r.lastInsertRowid), side: q.side, placed_at: this.now() };
    });
  }

  private async pollOrder(o: NonNullable<BotState["open_order"]>): Promise<void> {
    let st = await this.io.order(o.id);
    if (st.status === "open" && this.now() - o.placed_at > ORDER_STALE_MS) st = { ...st, status: "expired" };
    if (st.status === "open") return;
    if (st.status !== "filled") {
      this.db.prepare("UPDATE bot_trades SET status = ? WHERE id = ?").run(st.status, o.trade_id);
      this.update((x) => {
        x.open_order = undefined;
      });
      return;
    }
    const isBuy = o.side === "buy";
    const ethAmt = eth(isBuy ? st.bought : st.sold);
    const usdcAmt = usdcOf(isBuy ? st.sold : st.bought);
    const price = usdcAmt / ethAmt;
    let pnl: number | null = null;
    const s = this.state;
    if (!isBuy && s.position) {
      const entry = this.db.prepare("SELECT sold FROM bot_trades WHERE id = ?").get(s.position.trade_id) as { sold: string } | undefined;
      if (entry) pnl = usdcAmt - usdcOf(BigInt(entry.sold));
    }
    this.db
      .prepare("UPDATE bot_trades SET status = 'filled', sold = ?, bought = ?, price = ?, tx_hash = ?, pnl_usd = ?, filled_at = ? WHERE id = ?")
      .run(st.sold.toString(), st.bought.toString(), price, st.txHash ?? null, pnl, this.now(), o.trade_id);
    const reason = (this.db.prepare("SELECT reason FROM bot_trades WHERE id = ?").get(o.trade_id) as { reason: string }).reason;
    this.update((x) => {
      x.open_order = undefined;
      x.position = isBuy ? { entry_price: price, trade_id: o.trade_id } : undefined;
      x.fills.push(
        isBuy
          ? `bought ${ethAmt.toFixed(4)} ETH at ${usd(price)}`
          : `sold ${ethAmt.toFixed(4)} ETH at ${usd(price)} (${reason}${pnl !== null ? `, ${pnl >= 0 ? "+" : ""}${usd(pnl)}` : ""})`,
      );
    });
    // Approve the WETH just bought, so a stop-loss never waits on an approval. Capped to the balance.
    if (isBuy && (await this.io.gasGwei()) <= this.limits.maxGasGwei) {
      try {
        const b = await this.io.balances();
        this.recordTx(s.run_id, "approve", await this.io.approve("weth", b.weth), price);
      } catch (e) {
        log.warn("bot: weth approval after buy failed; retried at the sell", { error: String(e) });
      }
    }
  }

  /** Fills go out batched: at most one text per fillTextEveryMin. */
  private flushFills(): void {
    const s = this.state;
    if (!s.fills.length || this.now() - s.last_fill_text < this.limits.fillTextEveryMin * 60_000) return;
    this.notify(`🤖 Bot fills: ${s.fills.join("; ")}.`);
    this.update((x) => {
      x.fills = [];
      x.last_fill_text = this.now();
    });
  }

  private finish(equity: number, price: number): void {
    const s = this.state;
    if (s.run_id === undefined) return;
    const run = this.db.prepare("SELECT * FROM bot_runs WHERE id = ?").get(s.run_id) as { started_at: number; ended_at: number | null; start_equity_usd: number; start_price: number };
    if (run.ended_at) return;
    const r = this.report(s.run_id, equity, price);
    this.db.prepare("UPDATE bot_runs SET ended_at = ?, report = ? WHERE id = ?").run(this.now(), JSON.stringify(r), s.run_id);
    const fills = s.fills.length ? `\nLast fills: ${s.fills.join("; ")}.` : "";
    this.update((x) => {
      x.fills = [];
      x.last_fill_text = this.now();
    });
    this.notify(reportText(r, s.reason ?? "run finished") + fills);
  }

  report(runId: number, equity: number, price: number): Report {
    const run = this.db.prepare("SELECT * FROM bot_runs WHERE id = ?").get(runId) as { started_at: number; start_equity_usd: number; start_price: number };
    const trades = this.db.prepare("SELECT side, pnl_usd, fee_usd, status FROM bot_trades WHERE run_id = ? AND status = 'filled'").all(runId) as {
      side: string;
      pnl_usd: number | null;
      fee_usd: number;
    }[];
    const closed = trades.filter((t) => t.side === "sell" && t.pnl_usd !== null);
    const gas = (this.db.prepare("SELECT COALESCE(SUM(gas_usd), 0) AS g FROM bot_txs WHERE run_id = ?").get(runId) as { g: number }).g;
    const hold = (run.start_equity_usd / run.start_price) * price;
    return {
      run_id: runId,
      started_at: run.started_at,
      hours: Math.round(((this.now() - run.started_at) / 3600_000) * 10) / 10,
      start_equity_usd: round2(run.start_equity_usd),
      equity_usd: round2(equity),
      pnl_usd: round2(equity - run.start_equity_usd),
      pnl_pct: round2(((equity - run.start_equity_usd) / run.start_equity_usd) * 100),
      hold_equity_usd: round2(hold),
      vs_hold_usd: round2(equity - hold),
      trades: trades.length,
      round_trips: closed.length,
      win_rate_pct: closed.length ? Math.round((closed.filter((t) => t.pnl_usd! > 0).length / closed.length) * 100) : null,
      max_drawdown_pct: round2((this.state.max_drawdown ?? 0) * 100),
      fees_usd: round2(trades.reduce((a, t) => a + t.fee_usd, 0)),
      gas_usd: round2(gas),
    };
  }

  /** Live numbers for the dashboard and bot_status. */
  async snapshot(): Promise<Record<string, unknown>> {
    const s = this.state;
    const out: Record<string, unknown> = {
      status: s.status,
      reason: s.reason ?? null,
      ends_at: s.ends_at ?? null,
      strategy: this.strategy.name,
      position: s.position ?? null,
      open_order: s.open_order ?? null,
      closing_out: s.flatten,
      last_skip: s.last_skip ?? null,
      last_error: s.last_error ?? null,
      limits: this.limits,
    };
    if (s.status === "setup") return out;
    try {
      const { b, price, usd: equity } = await this.equity();
      out.balances = { eth: eth(b.eth), weth: eth(b.weth), usdc: usdcOf(b.usdc), eth_usd: price, equity_usd: round2(equity) };
      if (s.run_id !== undefined) out.run = this.report(s.run_id, equity, price);
    } catch (e) {
      out.balances_error = e instanceof Error ? e.message.slice(0, 200) : String(e);
    }
    return out;
  }

  trades(limit = 50): Record<string, unknown>[] {
    return this.db.prepare("SELECT id, run_id, side, reason, price, sold, bought, fee_usd, pnl_usd, status, order_uid, tx_hash, placed_at, filled_at FROM bot_trades ORDER BY id DESC LIMIT ?").all(limit) as never;
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface Report {
  run_id: number;
  started_at: number;
  hours: number;
  start_equity_usd: number;
  equity_usd: number;
  pnl_usd: number;
  pnl_pct: number;
  hold_equity_usd: number;
  vs_hold_usd: number;
  trades: number;
  round_trips: number;
  win_rate_pct: number | null;
  max_drawdown_pct: number;
  fees_usd: number;
  gas_usd: number;
}

export function reportText(r: Report, why: string): string {
  const sign = (n: number) => (n >= 0 ? "+" : "-") + usd(Math.abs(n));
  return [
    `📊 Trading bot run #${r.run_id} ended after ${r.hours}h (${why}), flat in USDC.`,
    `P&L ${sign(r.pnl_usd)} (${r.pnl_pct}%): ${usd(r.start_equity_usd)} → ${usd(r.equity_usd)}. Holding ETH would be ${usd(r.hold_equity_usd)} (${sign(r.vs_hold_usd)} vs hold).`,
    `${r.trades} trades, ${r.round_trips} round trips, win rate ${r.win_rate_pct === null ? "n/a" : `${r.win_rate_pct}%`}, max drawdown ${r.max_drawdown_pct}%.`,
    `Fees ${usd(r.fees_usd)}, gas ${usd(r.gas_usd)}.`,
  ].join("\n");
}
