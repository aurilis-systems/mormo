import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress, parseTransaction, recoverTransactionAddress, verifyTypedData, type Address, type Hex, type TransactionSerializableEIP1559 } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { openDb, kvGet, kvSet, type DB } from "../src/db.js";
import { seedWallets } from "../src/alerts/wallets.js";
import {
  APP_DATA_HASH,
  COW_DOMAIN,
  COW_ORDER_TYPES,
  COW_VAULT_RELAYER,
  Signer,
  USDC,
  WETH,
  approveData,
  decryptKey,
  encryptKey,
  transferData,
  unwrapData,
  wrapData,
  type CowOrder,
  type SignerEnv,
} from "../src/bot/signer.js";
import { Bot, DEFAULT_LIMITS, reportText, type Balances, type BotIO, type OrderState, type Quote } from "../src/bot/bot.js";
import { Passkeys } from "../src/bot/passkey.js";
import { ema, emaRsi, rsi, type Candle, type Strategy } from "../src/bot/strategy.js";
import { qrMatrix } from "../src/bot/qr.js";
import { parseCandles } from "../src/bot/live.js";
import { BotRuntime, forbiddenAddresses } from "../src/bot/runtime.js";
import { purposeFor, runPurpose, type BotWeb } from "../src/bot/web.js";
import { BOT_TOOLS } from "../src/tools/bot.js";
import { SECRET_TOOLS } from "../src/tools/secrets.js";
import type { ToolCtx } from "../src/tools/types.js";

const MASTER = randomBytes(32).toString("hex");
const WITHDRAW: Address = getAddress("0x1111111111111111111111111111111111111111");
const MYSAFE: Address = getAddress("0x2222222222222222222222222222222222222222");
const STRANGER: Address = getAddress("0x3333333333333333333333333333333333333333");
const GWEI = 1_000_000_000n;

function freshDb(): DB {
  return openDb(mkdtempSync(join(tmpdir(), "bot-")));
}

function makeSigner(db: DB, over: Partial<SignerEnv> = {}) {
  const balances: Record<string, bigint> = { [WETH]: 10n ** 18n, [USDC]: 5000n * 10n ** 6n };
  const env: SignerEnv = {
    db,
    masterKey: () => MASTER,
    balanceOf: async (token) => balances[getAddress(token)] ?? 0n,
    ethUsd: async () => 2000,
    forbidden: () => [MYSAFE],
    maxGasGwei: () => 30,
    ...over,
  };
  const signer = new Signer(env);
  signer.create(WITHDRAW);
  return { signer, balances };
}

const tx = (over: Partial<TransactionSerializableEIP1559>): TransactionSerializableEIP1559 => ({
  chainId: 1,
  nonce: 0,
  gas: 100_000n,
  maxFeePerGas: 20n * GWEI,
  maxPriorityFeePerGas: GWEI,
  value: 0n,
  ...over,
});

// ── Key encryption ──────────────────────────────────────────────────────────

test("key at rest: AES-GCM under the master key, bound to the address, never stored in clear", () => {
  const db = freshDb();
  const { signer } = makeSigner(db);
  const address = signer.address!;
  const blob = Buffer.from(kvGet(db, "bot.key")!, "base64");
  assert.equal(blob.length, 12 + 16 + 32);
  // The stored record never contains the key: decrypt it the way the signer does and look for it.
  const pk = decryptKey(Buffer.from(MASTER, "hex"), address, blob);
  assert.equal(privateKeyToAccount(pk).address, address);
  const dump = JSON.stringify(db.prepare("SELECT * FROM kv").all());
  assert.ok(!dump.toLowerCase().includes(pk.slice(2).toLowerCase()));
  // Wrong master key, or the blob moved to another address: refused, with no key material in the error.
  assert.throws(() => decryptKey(randomBytes(32), address, blob), (e: Error) => /couldn't be decrypted/.test(e.message) && !e.message.includes(pk.slice(2)));
  assert.throws(() => decryptKey(Buffer.from(MASTER, "hex"), STRANGER, blob), /couldn't be decrypted/);
  // Round trip with an explicit key.
  const k2 = generatePrivateKey();
  const a2 = privateKeyToAccount(k2).address;
  assert.equal(decryptKey(Buffer.from(MASTER, "hex"), a2, encryptKey(Buffer.from(MASTER, "hex"), a2, k2)), k2);
});

test("signer needs the master key, and the wallet is made only once", async () => {
  const db = freshDb();
  const { signer } = makeSigner(db);
  assert.throws(() => signer.create(WITHDRAW), /already exists/);
  const noKey = new Signer({ db, masterKey: () => undefined, balanceOf: async () => 0n, ethUsd: async () => 2000, forbidden: () => [], maxGasGwei: () => 30 });
  await assert.rejects(noKey.signTx(tx({ to: WETH, data: wrapData(), value: 1n })), /bot-master-key/);
});

test("key export: passkey-gated caller gets it exactly once", () => {
  const db = freshDb();
  const { signer } = makeSigner(db);
  assert.equal(signer.exported, false);
  const pk = signer.exportOnce();
  assert.equal(privateKeyToAccount(pk).address, signer.address);
  assert.equal(signer.exported, true);
  assert.throws(() => signer.exportOnce(), /already exported/);
});

// ── Signer allowlist ────────────────────────────────────────────────────────

test("signer allowlist: wraps, capped approvals to CoW, and withdrawals to the fixed address only", async () => {
  const db = freshDb();
  const { signer } = makeSigner(db);
  assert.equal(await signer.checkTx(tx({ to: WETH, data: wrapData(), value: 10n ** 17n })), "wrap");
  assert.equal(await signer.checkTx(tx({ to: WETH, data: unwrapData(10n ** 17n) })), "unwrap");
  assert.equal(await signer.checkTx(tx({ to: USDC, data: approveData(1000n * 10n ** 6n) })), "approve");
  assert.equal(await signer.checkTx(tx({ to: WITHDRAW, value: 10n ** 16n })), "withdraw_eth");
  assert.equal(await signer.checkTx(tx({ to: USDC, data: transferData(WITHDRAW, 5n) })), "withdraw_token");

  // The signed bytes are the checked transaction, from the bot's address.
  const { raw } = await signer.signTx(tx({ to: WETH, data: wrapData(), value: 10n ** 17n }));
  const parsed = parseTransaction(raw);
  assert.equal(getAddress(parsed.to!), WETH);
  assert.equal(await recoverTransactionAddress({ serializedTransaction: raw as never }), signer.address);
});

test("signer allowlist: everything else is refused", async () => {
  const db = freshDb();
  const { signer } = makeSigner(db);
  const refused = async (t: TransactionSerializableEIP1559, why: RegExp) => {
    await assert.rejects(signer.signTx(t), (e: Error) => /signer refused/.test(e.message) && why.test(e.message));
  };
  await refused(tx({ to: STRANGER, value: 1n }), /only to the withdrawal address/);
  await refused(tx({ to: MYSAFE, value: 1n }), /only to the withdrawal address/);
  await refused(tx({ to: USDC, data: transferData(STRANGER, 1n) }), /withdrawal address/);
  await refused(tx({ to: WETH, data: transferData(MYSAFE, 1n) }), /withdrawal address/);
  await refused(tx({ to: USDC, data: approveData(10n ** 30n) }), /above the wallet's balance/);
  await refused(tx({ to: USDC, data: approveData(1n).replace(COW_VAULT_RELAYER.slice(2).toLowerCase(), STRANGER.slice(2).toLowerCase()) as Hex }), /vault relayer/);
  await refused(tx({ to: STRANGER, data: approveData(1n) }), /aren't allowed/);
  await refused(tx({ to: USDC, data: "0xdeadbeef" }), /unrecognised/);
  // transferFrom isn't on the list, even to the withdrawal address.
  await refused(tx({ to: USDC, data: ("0x23b872dd" + "0".repeat(192)) as Hex }), /isn't allowed|unrecognised/);
  await refused(tx({ to: USDC, value: 1n, data: approveData(1n) }), /carry no ETH/);
  await refused(tx({ to: WETH, data: wrapData(), value: 1n, chainId: 5 }), /mainnet/);
  await refused(tx({ to: WETH, data: wrapData(), value: 1n, maxFeePerGas: 31n * GWEI }), /gwei cap/);
  await refused(tx({ to: undefined, data: "0x6000" }), /contract creation/);
});

test("signer allowlist: a watched wallet can never become the withdrawal target", async () => {
  const db = freshDb();
  const { signer } = makeSigner(db);
  assert.throws(() => signer.setWithdrawAddress(MYSAFE), /watched wallets/);
  assert.throws(() => signer.setWithdrawAddress(WETH), /token or CoW/);
  assert.throws(() => signer.setWithdrawAddress(signer.address!), /bot itself/);
  // Even if one were stored somehow, the signer re-checks at signing time.
  kvSet(db, "bot.withdraw_address", MYSAFE);
  await assert.rejects(signer.signTx(tx({ to: MYSAFE, value: 1n })), /watched wallet/);
});

function order(self: Address, over: Partial<CowOrder> = {}): CowOrder {
  return {
    sellToken: WETH,
    buyToken: USDC,
    receiver: self,
    sellAmount: 10n ** 17n,
    buyAmount: 199n * 10n ** 6n, // 0.1 ETH at $1990 vs oracle $2000
    validTo: Math.floor(Date.now() / 1000) + 600,
    appData: APP_DATA_HASH,
    feeAmount: 0n,
    kind: "sell",
    partiallyFillable: false,
    sellTokenBalance: "erc20",
    buyTokenBalance: "erc20",
    ...over,
  };
}

test("signer allowlist: CoW orders only WETH<->USDC, to itself, near the oracle price", async () => {
  const db = freshDb();
  const { signer } = makeSigner(db);
  const self = signer.address!;
  const good = order(self); // built once: its expiry comes from the clock
  const sig = await signer.signOrder(good);
  assert.ok(await verifyTypedData({ address: self, domain: COW_DOMAIN, types: COW_ORDER_TYPES, primaryType: "Order", message: good, signature: sig }));
  // Buying WETH with USDC: 2000 USDC for 0.995 ETH is fine.
  await signer.signOrder(order(self, { sellToken: USDC, buyToken: WETH, sellAmount: 2000n * 10n ** 6n, buyAmount: 995n * 10n ** 15n }));

  const bad: [Partial<CowOrder>, RegExp][] = [
    [{ receiver: STRANGER }, /pay only this wallet/],
    [{ receiver: MYSAFE }, /pay only this wallet/],
    [{ buyToken: STRANGER }, /WETH against USDC/],
    [{ buyToken: WETH }, /WETH against USDC/],
    [{ buyAmount: 150n * 10n ** 6n }, /below the oracle/],
    [{ validTo: Math.floor(Date.now() / 1000) + 3 * 3600 }, /too long/],
    [{ kind: "buy" }, /only sell orders/],
    [{ partiallyFillable: true }, /partially/],
    [{ feeAmount: 1n }, /fees/],
    [{ sellAmount: 10n ** 19n, buyAmount: 20_000n * 10n ** 6n }, /more than the balance/],
  ];
  for (const [over, why] of bad) await assert.rejects(signer.signOrder(order(self, over)), why, JSON.stringify(over, (_k, v) => (typeof v === "bigint" ? String(v) : v)));
});

test("signer: cancels only its own orders", async () => {
  const db = freshDb();
  const { signer } = makeSigner(db);
  const own = `0x${"ab".repeat(32)}${signer.address!.slice(2)}${"00".repeat(4)}` as Hex;
  const other = `0x${"ab".repeat(32)}${STRANGER.slice(2)}${"00".repeat(4)}` as Hex;
  assert.match(await signer.signCancellation([own]), /^0x[0-9a-f]{130}$/);
  await assert.rejects(signer.signCancellation([own, other]), /not one of this wallet's orders/);
});

// ── Engine: limits, kill switch, report ─────────────────────────────────────

class FakeIO implements BotIO {
  b: Balances = { eth: 10n ** 16n, weth: 0n, usdc: 1000n * 10n ** 6n };
  price = 2000;
  gwei = 10;
  candlesOut: Candle[] = [{ t: 0, open: 2000, high: 2000, low: 2000, close: 2000 }];
  orders = new Map<string, OrderState>();
  placed: Quote[] = [];
  cancelled: string[] = [];
  approvals: string[] = [];
  fail?: Error;
  allow = { weth: 0n, usdc: 0n };
  address = () => "0xbot";
  balances = async () => ({ ...this.b });
  ethUsd = async () => this.price;
  gasGwei = async () => this.gwei;
  candles = async () => {
    if (this.fail) throw this.fail;
    return this.candlesOut;
  };
  quote = async (side: "buy" | "sell", sellAmount: bigint): Promise<Quote> => ({
    side,
    sellAmount,
    buyAmount: side === "buy" ? (sellAmount * 10n ** 12n) / 2000n : (sellAmount * 2000n) / 10n ** 12n,
    minBuy: 1n,
    feeSell: side === "buy" ? 10n ** 6n : 5n * 10n ** 14n,
  });
  place = async (q: Quote) => {
    const id = `o${this.placed.length + 1}`;
    this.placed.push(q);
    this.orders.set(id, { status: "open", sold: 0n, bought: 0n });
    return id;
  };
  order = async (id: string) => this.orders.get(id)!;
  cancel = async (ids: string[]) => void this.cancelled.push(...ids);
  allowance = async (t: "weth" | "usdc") => this.allow[t];
  wrap = async (amount: bigint) => {
    this.b = { ...this.b, eth: this.b.eth - amount, weth: this.b.weth + amount };
    return { hash: "0xwrap", gasWei: 10n ** 14n };
  };
  approve = async (t: "weth" | "usdc", amount: bigint) => {
    this.approvals.push(t);
    this.allow[t] = amount;
    return { hash: `0xapprove${this.approvals.length}`, gasWei: 10n ** 14n };
  };
  transfer = async (asset: "eth" | "weth" | "usdc", amount: bigint) => {
    this.b = { ...this.b, [asset]: this.b[asset] - amount };
    return { hash: `0xw${asset}`, gasWei: 10n ** 14n };
  };
  transferGasWei = async () => 10n ** 14n;
  /** Fill an open order at the quoted amounts and move the balances. */
  fill(id: string, sold: bigint, bought: bigint, side: "buy" | "sell") {
    this.orders.set(id, { status: "filled", sold, bought, txHash: "0xfill" });
    this.b = side === "buy" ? { ...this.b, usdc: this.b.usdc - sold, weth: this.b.weth + bought } : { ...this.b, weth: this.b.weth - sold, usdc: this.b.usdc + bought };
  }
}

/** A strategy that says whatever the test tells it to. */
function scripted(): Strategy & { next: "buy" | "sell" | "hold" } {
  return { name: "test", warmup: 0, stopLoss: 0.02, takeProfit: 0.04, next: "hold", signal() { return this.next; } };
}

function makeBot(io: FakeIO, strat: Strategy, at = { t: Date.UTC(2026, 10, 24, 10) }) {
  const db = freshDb();
  const texts: string[] = [];
  const bot = new Bot(db, io, strat, { ...DEFAULT_LIMITS }, (t) => texts.push(t), "UTC", () => at.t);
  return { bot, texts, db, at };
}

async function startAndBuy(io: FakeIO, s: ReturnType<typeof scripted>, bot: Bot) {
  await bot.start(24);
  s.next = "buy";
  io.candlesOut = [{ t: 1, open: 2000, high: 2000, low: 2000, close: 2000 }];
  await bot.tick();
  assert.equal(io.placed.length, 1);
  assert.equal(io.placed[0]!.side, "buy");
  // 90% of the tradable balance (USDC; the ETH is the gas reserve).
  assert.equal(io.placed[0]!.sellAmount, 900n * 10n ** 6n);
  io.fill("o1", 900n * 10n ** 6n, 45n * 10n ** 16n, "buy");
  s.next = "hold";
  await bot.tick();
  assert.equal(bot.state.position?.entry_price, 2000);
}

test("engine: ships idle; nothing happens until set up and started", async () => {
  const io = new FakeIO();
  io.address = () => undefined as never;
  const { bot } = makeBot(io, scripted());
  assert.equal(bot.state.status, "setup");
  await bot.tick();
  assert.equal(io.placed.length, 0);
  await assert.rejects(bot.start(), /isn't set up/);
});

test("engine: start needs the gas reserve and announces itself", async () => {
  const io = new FakeIO();
  io.b.eth = 10n ** 15n;
  const { bot, texts } = makeBot(io, scripted());
  await assert.rejects(bot.start(), /at least 0.01 ETH/);
  io.b.eth = 10n ** 16n + 10n ** 17n; // 0.1 ETH above the reserve gets wrapped and sold so the run starts flat
  await bot.start();
  assert.equal(bot.state.status, "running");
  assert.equal(io.b.weth, 10n ** 17n);
  assert.equal(io.placed[0]?.side, "sell");
  assert.match(texts[0]!, /Trading bot started: 24h run/);
});

test("engine: the daily loss limit goes flat and pauses until tomorrow", async () => {
  const io = new FakeIO();
  const s = scripted();
  const { bot, texts, at } = makeBot(io, s);
  await startAndBuy(io, s, bot);
  // Start equity 1020; 0.45 ETH falls to $1700: 0.46*1700 + 100 = 882 < 918.
  io.price = 1700;
  io.allow.weth = 0n;
  await bot.tick();
  const st = bot.state;
  assert.equal(st.status, "paused");
  assert.equal(st.reason, "daily loss limit");
  assert.equal(st.flatten, true);
  assert.equal(io.placed.at(-1)!.side, "sell");
  assert.equal(io.placed.at(-1)!.sellAmount, 45n * 10n ** 16n);
  assert.ok(io.approvals.includes("weth"));
  assert.ok(texts.some((t) => /10\.00% daily loss limit/.test(t)));
  io.fill("o2", 45n * 10n ** 16n, 765n * 10n ** 6n, "sell");
  await bot.tick();
  assert.equal(bot.state.flatten, false);
  assert.equal(bot.state.position, undefined);
  await assert.rejects(bot.start(), /daily loss limit tripped today/);
  // No new entries while paused, whatever the strategy says.
  s.next = "buy";
  io.candlesOut = [{ t: 2, open: 1700, high: 1700, low: 1700, close: 1700 }];
  await bot.tick();
  assert.equal(io.placed.length, 2);
  // The next day it may start again.
  at.t += 24 * 3600_000;
  await bot.start(1);
  assert.equal(bot.state.status, "running");
});

test("engine: stop-loss and take-profit exit even while paused", async () => {
  const io = new FakeIO();
  const s = scripted();
  const { bot } = makeBot(io, s);
  await startAndBuy(io, s, bot);
  await bot.pause();
  io.price = 1955; // -2.25%, above the loss limit
  await bot.tick();
  assert.equal(io.placed.at(-1)!.side, "sell");
  assert.equal(io.placed.length, 2);
});

test("engine: the kill switch cancels an open buy and sells everything to USDC", async () => {
  const io = new FakeIO();
  const s = scripted();
  const { bot, texts } = makeBot(io, s);
  await bot.start();
  s.next = "buy";
  io.candlesOut = [{ t: 1, open: 2000, high: 2000, low: 2000, close: 2000 }];
  await bot.tick();
  assert.equal(bot.state.open_order?.side, "buy");
  // Some WETH already there (say a partial earlier fill).
  io.b.weth = 10n ** 17n;
  io.allow.weth = 10n ** 17n;
  await bot.kill();
  assert.deepEqual(io.cancelled, ["o1"]);
  assert.equal(bot.state.status, "killed");
  assert.equal(io.placed.at(-1)!.side, "sell");
  assert.equal(io.placed.at(-1)!.sellAmount, 10n ** 17n);
  io.fill("o2", 10n ** 17n, 200n * 10n ** 6n, "sell");
  await bot.tick();
  assert.equal(bot.state.flatten, false);
  // A kill ends the run with the report.
  assert.match(texts.at(-1)!, /run #1 ended .*kill switch.*flat in USDC/s);
  // And it stays down: nothing trades until Start.
  s.next = "buy";
  io.candlesOut = [{ t: 9, open: 2000, high: 2000, low: 2000, close: 2000 }];
  await bot.tick();
  assert.equal(io.placed.length, 2);
});

test("engine: an unexpected error while running fails safe to USDC", async () => {
  const io = new FakeIO();
  const s = scripted();
  const { bot, texts } = makeBot(io, s);
  await startAndBuy(io, s, bot);
  io.fail = new Error("coinbase exploded");
  io.allow.weth = 10n ** 18n;
  await bot.tick();
  assert.equal(bot.state.status, "killed");
  assert.equal(bot.state.reason, "unexpected error");
  assert.ok(texts.some((t) => /hit an error and is going to USDC/.test(t)));
  io.fail = undefined;
  await bot.tick();
  assert.equal(io.placed.at(-1)!.side, "sell");
});

test("engine: skips entries when fees and gas are over 0.5%, gas is over the cap, or at 20 trades a day", async () => {
  const io = new FakeIO();
  const s = scripted();
  const { bot, db } = makeBot(io, s);
  await bot.start();
  s.next = "buy";
  io.gwei = 25; // two approvals at 25 gwei is ~$6 on $900, plus $1 fee: 0.78%
  io.candlesOut = [{ t: 1, open: 2000, high: 2000, low: 2000, close: 2000 }];
  await bot.tick();
  assert.equal(io.placed.length, 0);
  assert.match(bot.state.last_skip!, /fees .* over 0\.50%/);
  io.gwei = 40;
  io.candlesOut = [{ t: 2, open: 2000, high: 2000, low: 2000, close: 2000 }];
  await bot.tick();
  assert.match(bot.state.last_skip!, /above the cap/);
  io.gwei = 5;
  const ins = db.prepare("INSERT INTO bot_trades(run_id, side, reason, sell_amount, min_buy, status, placed_at) VALUES(1, 'buy', 'x', '1', '1', 'expired', ?)");
  for (let i = 0; i < 20; i++) ins.run(Date.UTC(2026, 10, 24, 1));
  io.candlesOut = [{ t: 3, open: 2000, high: 2000, low: 2000, close: 2000 }];
  await bot.tick();
  assert.equal(io.placed.length, 0);
  assert.match(bot.state.last_skip!, /20 trades\/day/);
});

test("engine: the run stops on time, goes flat and reports P&L vs holding ETH", async () => {
  const io = new FakeIO();
  const s = scripted();
  const { bot, texts, at } = makeBot(io, s);
  await startAndBuy(io, s, bot);
  io.price = 2100;
  at.t += 25 * 3600_000;
  io.allow.weth = 10n ** 18n;
  await bot.tick();
  assert.equal(bot.state.status, "stopped");
  io.fill("o2", 45n * 10n ** 16n, 945n * 10n ** 6n, "sell");
  await bot.tick(); // records the fill
  await bot.tick(); // flat: report
  const report = texts.at(-1)!;
  assert.match(report, /run #1 ended after 25h \(run finished\)/);
  assert.match(report, /P&L \+\$46\.00/);
  assert.match(report, /win rate 100%/);
  assert.match(report, /Holding ETH would be \$1071\.00/);
  assert.match(reportText({ run_id: 2, started_at: 0, hours: 1, start_equity_usd: 100, equity_usd: 90, pnl_usd: -10, pnl_pct: -10, hold_equity_usd: 95, vs_hold_usd: -5, trades: 0, round_trips: 0, win_rate_pct: null, max_drawdown_pct: 10, fees_usd: 0, gas_usd: 0 }, "x"), /-\$10\.00.*win rate n\/a/s);
});

test("engine: fill texts are batched, at most one per 15 minutes", async () => {
  const io = new FakeIO();
  const s = scripted();
  const { bot, texts, at } = makeBot(io, s);
  await startAndBuy(io, s, bot);
  const fills = texts.filter((t) => /Bot fills/.test(t));
  assert.equal(fills.length, 1);
  // A sell fill five minutes later waits for the window.
  s.next = "sell";
  io.candlesOut = [{ t: 2, open: 2000, high: 2000, low: 2000, close: 2000 }];
  io.allow.weth = 10n ** 18n;
  at.t += 5 * 60_000;
  await bot.tick();
  io.fill("o2", 45n * 10n ** 16n, 900n * 10n ** 6n, "sell");
  s.next = "hold";
  await bot.tick();
  assert.equal(texts.filter((t) => /Bot fills/.test(t)).length, 1);
  at.t += 11 * 60_000;
  await bot.tick();
  assert.equal(texts.filter((t) => /Bot fills/.test(t)).length, 2);
});

test("engine: withdraw only while stopped, everything to the fixed address", async () => {
  const io = new FakeIO();
  const { bot } = makeBot(io, scripted());
  await bot.start();
  await assert.rejects(bot.withdraw(), /pause or kill/);
  await bot.kill();
  const msg = await bot.withdraw();
  assert.match(msg, /1000\.00 USDC/);
  assert.equal(io.b.usdc, 0n);
  assert.equal(io.b.eth, 10n ** 14n);
});

// ── Withdrawal-address lock ─────────────────────────────────────────────────

test("withdraw-address lock: a change needs a passkey challenge and then the owner's approval", async () => {
  const db = freshDb();
  seedWallets(db, [{ address: MYSAFE, label: "mysafe.eth", kind: "safe" }]);
  const signer = new Signer({ db, masterKey: () => MASTER, balanceOf: async () => 0n, ethUsd: async () => 2000, forbidden: () => forbiddenAddresses(db, signer.address), maxGasGwei: () => 30 });
  const sent: string[] = [];
  const secrets = { has: () => true, set: () => ({}) } as never;
  const passkeys = new Passkeys(db, "https://mormo.example");
  const rt = new BotRuntime({ db, bot: {} as never, signer, passkeys, pages: {} as never, baseUrl: "https://mormo.example", secrets, neverLink: ["mywallet.eth"], resolve: async () => STRANGER, text: async (m) => void sent.push(m) });
  // Setup refuses a watched wallet or a never-link name as the withdrawal address.
  await assert.rejects(rt.setup(MYSAFE), /watched wallets/);
  db.prepare("DELETE FROM kv WHERE key = 'bot.never_link'").run();
  const r2 = new BotRuntime({ db, bot: {} as never, signer, passkeys, pages: {} as never, baseUrl: "https://mormo.example", secrets, neverLink: ["mywallet.eth"], resolve: async () => STRANGER, text: async (m) => void sent.push(m) });
  await assert.rejects(r2.setup(STRANGER), /watched wallets/);
  const { address, withdraw_address } = await r2.setup(WITHDRAW);
  assert.equal(withdraw_address, WITHDRAW);
  assert.match(sent[0]!, /https:\/\/mormo\.example\/bot\/enroll\/[A-Za-z0-9_-]{43}/);
  // The bot is now watched, but isn't itself forbidden as a sender.
  assert.ok(forbiddenAddresses(db, address).every((a) => a !== address));

  const NEW = getAddress("0x4444444444444444444444444444444444444444");
  // No passkey-confirmed change: the approval path alone can't move it.
  assert.throws(() => r2.confirmWithdrawChange("abcdefabcdef"), /no passkey-confirmed change/);
  // The dashboard's purpose fixes the address when the challenge is issued.
  assert.equal(purposeFor("set_withdraw", NEW, signer), `set_withdraw:${NEW}`);
  assert.throws(() => purposeFor("set_withdraw", MYSAFE, signer), /watched wallets/);
  let asked: { id: string; address: string } | undefined;
  let now = 1_000_000;
  const web: BotWeb = { db, bot: {} as never, signer, passkeys, pages: {} as never, record: () => {}, requestWithdrawChange: (id, a) => (asked = { id, address: a }), now: () => now };
  const out = await runPurpose(web, `set_withdraw:${NEW}`);
  assert.match(out.message, /approval code/);
  assert.equal(signer.withdrawAddress, WITHDRAW, "not changed until approved");
  assert.equal(asked?.address, NEW);
  // Approval applies it once.
  const rt3 = new BotRuntime({ db, bot: {} as never, signer, passkeys, pages: {} as never, baseUrl: "", secrets, neverLink: [], resolve: async () => STRANGER, text: async () => {}, now: () => now });
  assert.equal(rt3.confirmWithdrawChange(asked!.id), NEW);
  assert.equal(signer.withdrawAddress, NEW);
  assert.throws(() => rt3.confirmWithdrawChange(asked!.id), /no passkey-confirmed change/);
  // And a confirmed change expires after 30 minutes.
  await runPurpose(web, `set_withdraw:${WITHDRAW}`);
  now += 31 * 60_000;
  assert.throws(() => rt3.confirmWithdrawChange(asked!.id), /expire/);
});

test("tools: bot_status reads, bot_control needs approval for all but pause and kill", async () => {
  const status = BOT_TOOLS.find((t) => t.name === "bot_status")!;
  const control = BOT_TOOLS.find((t) => t.name === "bot_control")!;
  assert.equal(status.confirm, undefined);
  for (const action of ["setup", "start", "withdraw", "passkey_link", "confirm_withdraw_address"]) assert.equal(await control.needsApproval!({ action } as never, {} as ToolCtx), true, action);
  for (const action of ["pause", "kill"]) assert.equal(await control.needsApproval!({ action } as never, {} as ToolCtx), false, action);
  assert.match(control.confirm!({ action: "start", hours: 24 } as never, {} as ToolCtx), /real money/);
  await assert.rejects(status.run({}, {} as ToolCtx), /the trading bot is off/);
});

test("secret tools: the bot's master key can't be revealed, replaced or deleted through them", async () => {
  const ctx = { secrets: { has: () => true }, sendToOwner: async () => {} } as unknown as ToolCtx;
  for (const name of ["secret_reveal", "secret_delete"]) {
    const t = SECRET_TOOLS.find((x) => x.name === name)!;
    assert.throws(() => t.confirm!({ label: "bot-master-key" } as never, ctx), /belongs to the trading bot/);
    await assert.rejects(t.run({ label: "Bot-Master-Key" } as never, ctx), /belongs to the trading bot/);
  }
  const req = SECRET_TOOLS.find((x) => x.name === "secret_request_link")!;
  await assert.rejects(req.run({ label: "bot-master-key" } as never, ctx), /belongs to the trading bot/);
});

// ── Passkeys ────────────────────────────────────────────────────────────────

test("passkeys: enroll by one-time link, then every action needs a fresh signed challenge for that action", () => {
  const db = freshDb();
  const origin = "https://mormo.example";
  const pk = new Passkeys(db, origin);
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const credId = randomBytes(16);
  const rpHash = createHash("sha256").update("mormo.example").digest();
  const cd = (type: string, challenge: string, o = origin) => Buffer.from(JSON.stringify({ type, challenge, origin: o })).toString("base64url");

  const link = pk.enrollToken();
  const reg = pk.registrationChallenge(link)!;
  assert.ok(reg);
  assert.equal(pk.registrationChallenge(link), undefined, "the link works once");
  const regAuth = Buffer.concat([rpHash, Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, 16]), credId]);
  pk.register(reg, {
    id: credId.toString("base64url"),
    clientDataJSON: cd("webauthn.create", reg),
    authenticatorData: regAuth.toString("base64url"),
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    alg: -7,
  });
  assert.equal(pk.enrolled, 1);

  let counter = 0;
  const assertion = (challenge: string, o = origin, flags = 0x05) => {
    const ad = Buffer.concat([rpHash, Buffer.from([flags]), Buffer.from([0, 0, 0, ++counter])]);
    const clientDataJSON = cd("webauthn.get", challenge, o);
    const sig = sign("sha256", Buffer.concat([ad, createHash("sha256").update(Buffer.from(clientDataJSON, "base64url")).digest()]), privateKey);
    return { id: credId.toString("base64url"), clientDataJSON, authenticatorData: ad.toString("base64url"), signature: sig.toString("base64url") };
  };
  const c = pk.challenge("withdraw");
  assert.equal(pk.verify(c, assertion(c)), "withdraw");
  assert.throws(() => pk.verify(c, assertion(c)), /expired or used/);
  const c2 = pk.challenge("kill");
  assert.throws(() => pk.verify(c2, assertion(c2, "https://evil.example")), /wrong origin/);
  const c3 = pk.challenge("kill");
  assert.throws(() => pk.verify(c3, assertion(c3, origin, 0x01)), /user verification/);
  const c4 = pk.challenge("kill");
  const other = pk.challenge("export");
  assert.throws(() => pk.verify(c4, assertion(other)), /challenge mismatch/);
  const c5 = pk.challenge("start");
  const forged = { ...assertion(c5), signature: Buffer.from("3006020101020101", "hex").toString("base64url") };
  assert.throws(() => pk.verify(c5, forged), /bad passkey signature/);
  assert.throws(() => pk.challenge("enroll"), /reserved/);
});

// ── Strategy, data, QR ──────────────────────────────────────────────────────

test("strategy: EMA 9/21 cross with RSI filter", () => {
  assert.deepEqual(ema([1, 1, 1], 9), [1, 1, 1]);
  const up = Array.from({ length: 20 }, (_, i) => 100 + i);
  assert.equal(rsi(up, 14).at(-1), 100);
  // A long decline then a steady turn up: the fast EMA crosses above the slow one while RSI is still moderate.
  const closes = [...Array.from({ length: 60 }, (_, i) => 2000 - i * 2), ...Array.from({ length: 20 }, (_, i) => 1882 + i * 2)];
  const candles = closes.map((close, i) => ({ t: i * 900_000, open: close, high: close, low: close, close }));
  let fired: string | undefined;
  for (let n = emaRsi.warmup; n <= candles.length; n++) {
    const sig = emaRsi.signal(candles.slice(0, n), false);
    if (sig !== "hold") fired = sig;
  }
  assert.equal(fired, "buy");
  assert.equal(emaRsi.signal(candles.slice(0, 10), false), "hold");
  // A sharp spike crosses too, but RSI is overbought, so no entry.
  const spike = [...Array.from({ length: 60 }, (_, i) => 2000 - i * 2), 1890, 1910, 1940, 1980, 2030].map((close, i) => ({ t: i, open: close, high: close, low: close, close }));
  for (let n = emaRsi.warmup; n <= spike.length; n++) assert.equal(emaRsi.signal(spike.slice(0, n), false), "hold");
});

test("candles: Coinbase's newest-first rows, still-forming candle dropped", () => {
  const now = 1_800_000_000_000;
  const t = Math.floor(now / 1000 / 900) * 900;
  const c = parseCandles([[t, 1, 2, 1, 1.5, 9], [t - 900, 1, 2, 1, 1.4, 9], [t - 1800, 1, 2, 1, 1.3, 9]], now);
  assert.deepEqual(c.map((x) => x.close), [1.3, 1.4]);
});

test("QR: matches qrencode's data modules (when qrencode is installed)", (t) => {
  const text = "ethereum:0x52908400098527886E0F7030069857D2E4169EE7";
  const m = qrMatrix(text);
  assert.equal(m.length, 33);
  // Finder pattern corners.
  assert.ok(m[0]![0] && m[0]![6] && m[6]![0] && !m[1]![1] && m[3]![3]);
  let ascii: string;
  try {
    ascii = execFileSync("qrencode", ["-v", "4", "-l", "L", "-8", "-m", "0", "-t", "ASCII", text], { encoding: "utf8" });
  } catch {
    return t.skip("qrencode not installed");
  }
  const ref = ascii.split("\n").filter(Boolean).map((l) => [...l].filter((_, i) => i % 2 === 0).map((ch) => ch === "#"));
  assert.equal(ref.length, 33);
  // qrencode picks its own mask; compare after removing each one's mask.
  const fb: boolean[] = [];
  for (let i = 0; i <= 5; i++) fb[i] = ref[i]![8]!;
  [fb[6], fb[7], fb[8]] = [ref[7]![8]!, ref[8]![8]!, ref[8]![7]!];
  for (let i = 9; i < 15; i++) fb[i] = ref[8]![14 - i]!;
  const fmt = fb.reduce((a, b, i) => a | ((b ? 1 : 0) << i), 0) ^ 0x5412;
  assert.equal(fmt >> 13, 1, "ECC level L");
  const masks = [
    (x: number, y: number) => (x + y) % 2 === 0,
    (_x: number, y: number) => y % 2 === 0,
    (x: number) => x % 3 === 0,
    (x: number, y: number) => (x + y) % 3 === 0,
    (x: number, y: number) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x: number, y: number) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x: number, y: number) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x: number, y: number) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ];
  const mask = masks[(fmt >> 10) & 7]!;
  let diff = 0;
  for (let y = 0; y < 33; y++)
    for (let x = 0; x < 33; x++) {
      const fmtArea = (x === 8 && (y < 9 || y >= 25)) || (y === 8 && (x < 9 || x >= 25));
      const fn = x === 6 || y === 6 || (x < 9 && y < 9) || (x >= 25 && y < 9) || (x < 9 && y >= 25) || (x >= 24 && x <= 28 && y >= 24 && y <= 28);
      if (fmtArea) continue;
      if (fn) diff += ref[y]![x] === m[y]![x] ? 0 : 1;
      else diff += (ref[y]![x] !== mask(x, y)) === (m[y]![x] !== masks[0]!(x, y)) ? 0 : 1;
    }
  assert.equal(diff, 0);
});
