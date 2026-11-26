import { erc20Abi, getAddress, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import type { BotIO, OrderState, Quote } from "./bot.js";
import type { Candle } from "./strategy.js";
import { APP_DATA, APP_DATA_HASH, COW_VAULT_RELAYER, MAX_ORDER_TTL_S, USDC, WETH, approveData, transferData, wrapData, type CowOrder, type Signer } from "./signer.js";

// The bot's real I/O. Chain reads, gas, Chainlink and every broadcast go through the owner's
// own node (the Chain client). Two things can't: CoW orders are off-chain by design, so quotes,
// orders and cancellations go to CoW's API (it sees the bot's address, which is public anyway);
// and candles come from Coinbase's public market data (no key, nothing about the owner sent).

const COW_API = "https://api.cow.fi/mainnet/api/v1";
const CANDLES = "https://api.exchange.coinbase.com/products/ETH-USD/candles?granularity=900";
const ETH_USD_FEED: Address = "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419";
const FEED = parseAbi(["function latestRoundData() view returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80)"]);
/** Worst price accepted below CoW's quote. */
export const SLIPPAGE = 0.003;

async function getJson(url: string, init?: RequestInit): Promise<unknown> {
  const r = await fetch(url, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) }, signal: AbortSignal.timeout(20_000) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${new URL(url).hostname} ${r.status}: ${text.slice(0, 160)}`);
  return text ? JSON.parse(text) : null;
}

/** Coinbase candles come newest first as [time, low, high, open, close, volume]; the newest is still forming. */
export function parseCandles(rows: number[][], now: number): Candle[] {
  return rows
    .map(([t, low, high, open, close]) => ({ t: t! * 1000, low: low!, high: high!, open: open!, close: close! }))
    .filter((c) => c.t + 900_000 <= now)
    .sort((a, b) => a.t - b.t);
}

export class LiveIO implements BotIO {
  constructor(
    private client: PublicClient,
    private signer: Signer,
    private maxGasGwei: () => number,
    private now: () => number = Date.now,
  ) {}

  address(): string | undefined {
    return this.signer.address;
  }

  private self(): Address {
    const a = this.signer.address;
    if (!a) throw new Error("the bot wallet isn't set up");
    return a;
  }

  async balances() {
    const a = this.self();
    const [eth, weth, usdc] = await Promise.all([
      this.client.getBalance({ address: a }),
      this.client.readContract({ address: WETH, abi: erc20Abi, functionName: "balanceOf", args: [a] }),
      this.client.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] }),
    ]);
    return { eth, weth, usdc };
  }

  async ethUsd(): Promise<number> {
    const [, answer, , updatedAt] = await this.client.readContract({ address: ETH_USD_FEED, abi: FEED, functionName: "latestRoundData" });
    // The feed updates at least hourly; older means something's wrong with it or the node.
    if (this.now() / 1000 - Number(updatedAt) > 2 * 3600) throw new Error("the Chainlink ETH/USD price is stale");
    return Number(answer) / 1e8;
  }

  async gasGwei(): Promise<number> {
    const b = await this.client.getBlock();
    return Number(b.baseFeePerGas ?? 0n) / 1e9;
  }

  async candles(): Promise<Candle[]> {
    return parseCandles((await getJson(CANDLES)) as number[][], this.now());
  }

  async quote(side: "buy" | "sell", sellAmount: bigint): Promise<Quote> {
    const [sellToken, buyToken] = side === "buy" ? [USDC, WETH] : [WETH, USDC];
    const r = (await getJson(`${COW_API}/quote`, {
      method: "POST",
      body: JSON.stringify({
        sellToken,
        buyToken,
        from: this.self(),
        receiver: this.self(),
        kind: "sell",
        sellAmountBeforeFee: sellAmount.toString(),
        appData: APP_DATA,
        appDataHash: APP_DATA_HASH,
        signingScheme: "eip712",
        priceQuality: "optimal",
      }),
    })) as { quote: { sellAmount: string; buyAmount: string; feeAmount: string } };
    // CoW quotes the network fee separately; the signed order folds it into the price (fee 0).
    const fee = BigInt(r.quote.feeAmount);
    const buy = BigInt(r.quote.buyAmount);
    const minBuy = (buy * BigInt(Math.round((1 - SLIPPAGE) * 1e6))) / 1_000_000n;
    return { side, sellAmount: BigInt(r.quote.sellAmount) + fee, buyAmount: buy, minBuy, feeSell: fee };
  }

  async place(q: Quote): Promise<string> {
    const [sellToken, buyToken] = q.side === "buy" ? [USDC, WETH] : [WETH, USDC];
    const order: CowOrder = {
      sellToken,
      buyToken,
      receiver: this.self(),
      sellAmount: q.sellAmount,
      buyAmount: q.minBuy,
      validTo: Math.floor(this.now() / 1000) + MAX_ORDER_TTL_S - 60,
      appData: APP_DATA_HASH,
      feeAmount: 0n,
      kind: "sell",
      partiallyFillable: false,
      sellTokenBalance: "erc20",
      buyTokenBalance: "erc20",
    };
    const signature = await this.signer.signOrder(order);
    const uid = await getJson(`${COW_API}/orders`, {
      method: "POST",
      body: JSON.stringify({
        ...order,
        sellAmount: order.sellAmount.toString(),
        buyAmount: order.buyAmount.toString(),
        feeAmount: "0",
        appData: APP_DATA,
        appDataHash: APP_DATA_HASH,
        signingScheme: "eip712",
        signature,
        from: this.self(),
      }),
    });
    if (typeof uid !== "string" || !/^0x[0-9a-fA-F]{112}$/.test(uid)) throw new Error("CoW returned an unexpected order id");
    return uid;
  }

  async order(id: string): Promise<OrderState> {
    const o = (await getJson(`${COW_API}/orders/${id}`)) as { status: string; executedSellAmount: string; executedBuyAmount: string };
    const status = o.status === "fulfilled" ? "filled" : o.status === "cancelled" ? "cancelled" : o.status === "expired" ? "expired" : "open";
    let txHash: string | undefined;
    if (status === "filled") {
      const trades = (await getJson(`${COW_API}/trades?orderUid=${id}`).catch(() => [])) as { txHash?: string }[];
      txHash = trades[0]?.txHash ?? undefined;
    }
    return { status, sold: BigInt(o.executedSellAmount ?? "0"), bought: BigInt(o.executedBuyAmount ?? "0"), txHash };
  }

  async cancel(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const signature = await this.signer.signCancellation(ids as Hex[]);
    await getJson(`${COW_API}/orders`, { method: "DELETE", body: JSON.stringify({ orderUids: ids, signature, signingScheme: "eip712" }) });
  }

  async allowance(token: "weth" | "usdc"): Promise<bigint> {
    return this.client.readContract({ address: token === "weth" ? WETH : USDC, abi: erc20Abi, functionName: "allowance", args: [this.self(), COW_VAULT_RELAYER] });
  }

  private async send(to: Address, data: Hex, value: bigint): Promise<{ hash: string; gasWei: bigint }> {
    const from = this.self();
    const [nonce, block, gas] = await Promise.all([
      this.client.getTransactionCount({ address: from, blockTag: "pending" }),
      this.client.getBlock(),
      this.client.estimateGas({ account: from, to, data, value }),
    ]);
    const tip = 1_000_000_000n;
    const cap = BigInt(Math.round(this.maxGasGwei() * 1e9));
    const want = (block.baseFeePerGas ?? 0n) * 2n + tip;
    const maxFeePerGas = want < cap ? want : cap;
    const { raw } = await this.signer.signTx({ chainId: 1, to, data, value, nonce, gas: (gas * 12n) / 10n, maxFeePerGas, maxPriorityFeePerGas: tip < maxFeePerGas ? tip : maxFeePerGas });
    const hash = await this.client.sendRawTransaction({ serializedTransaction: raw });
    const r = await this.client.waitForTransactionReceipt({ hash, timeout: 10 * 60_000 });
    if (r.status !== "success") throw new Error(`transaction ${hash} reverted`);
    return { hash, gasWei: r.gasUsed * r.effectiveGasPrice };
  }

  wrap(amount: bigint) {
    return this.send(WETH, wrapData(), amount);
  }

  approve(token: "weth" | "usdc", amount: bigint) {
    return this.send(token === "weth" ? WETH : USDC, approveData(amount), 0n);
  }

  transfer(asset: "eth" | "weth" | "usdc", amount: bigint) {
    const to = this.signer.withdrawAddress;
    if (!to) throw new Error("no withdrawal address");
    if (asset === "eth") return this.send(getAddress(to), "0x", amount);
    return this.send(asset === "weth" ? WETH : USDC, transferData(to, amount), 0n);
  }

  async transferGasWei(): Promise<bigint> {
    const b = await this.client.getBlock();
    return 21_000n * ((b.baseFeePerGas ?? 0n) * 2n + 1_000_000_000n);
  }
}
