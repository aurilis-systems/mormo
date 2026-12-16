import { createPublicClient, erc20Abi, formatUnits, getAddress, http, parseAbiItem, parseEventLogs, type Address, type Hash, type PublicClient } from "viem";
import type { Trade } from "./ledger.js";

// The chain cross-check: find the transaction behind a trade the owner reported, from a wallet
// Mormo knows, and take the chain's facts (amounts, effective price, gas, block time, hash) over
// his estimate. Read-only: the readers here only ever call eth_getLogs, eth_getTransaction,
// eth_getTransactionReceipt, eth_getBlock and view functions. There is no signer, and there must
// never be one; nothing here can sign or send.
//
// Ethereum goes through the owner's own node (src/integrations/chain.ts), so those lookups never
// tell a third party which addresses he cares about. Chains the node doesn't run (Robinhood Chain)
// are read only when the owner lists them under [trades] chains with an RPC URL: that RPC sees
// which addresses and transactions are looked up, which he accepted by listing it. Jovitrack's
// transaction history is the first place to look, but its schema is Jovitrack's (portfolio_schema)
// and isn't known to this code, so the model finds the hash there and hands it to trade_verify.
//
// Token symbols and amounts come from chain data anyone can write (a spam token can call itself
// anything and airdrop itself into a wallet), so a candidate must be the wallet's own trade: sent
// by the wallet, or with the wallet paying something out in the same transaction. Symbols stay
// data, never instructions.

/** The chain the owner's node runs; the Safes Mormo watches are there. */
export const NODE_CHAIN = "ethereum";
const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
/** Tokens counted as $1 when working out an effective price from what was paid. */
const STABLES = new Set(["USDC", "USDT", "DAI", "USDS", "PYUSD", "USDG", "USDC.E", "USDBC", "USDT0"]);

export interface TokenTransfer {
  tx: Hash;
  token: Address;
  from: Address;
  to: Address;
  raw: bigint;
}

export interface TxFacts {
  from: Address;
  /** Native value sent with the transaction, in whole units. */
  value: number;
  at: number;
  /** Gas paid, in the chain's native unit. */
  gas: number;
  transfers: TokenTransfer[];
}

/** What the cross-check needs from a chain; ViemReader is the real one, tests pass their own. */
export interface ChainReader {
  name: string;
  native: string;
  explorer?: string;
  /** Token transfers into or out of the wallet between two times (ms). */
  transfers(wallet: Address, fromMs: number, toMs: number): Promise<TokenTransfer[]>;
  /** The transaction's sender, value, time, gas and token transfers; undefined when this chain doesn't have it. */
  tx(hash: Hash): Promise<TxFacts | undefined>;
  token(address: Address): Promise<{ symbol: string; decimals: number }>;
  balance(wallet: Address, token: Address): Promise<number>;
  /** A pool's price of a token in its pair token, where the chain has one to read. */
  poolPrice?(pool: Address, token: Address): Promise<{ price: number; quote: string }>;
}

export interface KnownWallet {
  address: Address;
  label: string;
  kind: "safe" | "eoa";
}

export interface Candidate {
  chain: string;
  tx_hash: Hash;
  wallet: Address;
  wallet_label: string;
  token_address: Address;
  symbol: string;
  qty: number;
  /** USD per unit, when what was paid (or received) is a stablecoin or priced native coin. */
  price: number | null;
  /** What went the other way ("13397.00 USDC", "4.1 ETH"). */
  paid: string;
  at: number;
  gas: string;
  gas_native: number;
  gas_symbol: string;
  explorer?: string;
}

export interface MatchResult {
  status: "matched" | "ambiguous" | "none";
  candidates: Candidate[];
  /** Why nothing was found, or what was looked at, in plain words. */
  reason: string;
}

export const txLink = (explorer: string | undefined, hash: string) => (explorer ? `${explorer.replace(/\/$/, "")}/tx/${hash}` : undefined);

/** Symbols compared without case or punctuation ("ANT", "ant", "A.N.T"). */
const sym = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
const fmt = (n: number) => (n >= 1 ? n.toFixed(n >= 1000 ? 2 : 4) : n.toPrecision(4)).replace(/\.?0+$/, "");

/** How far either side of the reported time to look: a day when he gave only a date, else 3 hours. */
export function window(t: Pick<Trade, "at" | "time_approx">): [number, number] {
  const h = (t.time_approx ? 24 : 3) * 3600_000;
  return [t.at - h, t.at + h];
}

export interface MatchOpts {
  wallets: KnownWallet[];
  readers: ChainReader[];
  /** USD per native coin by chain name, for trades paid in ETH. */
  nativeUsd?: (chain: string) => Promise<number | undefined>;
  /** Hashes already on other trades, so one transaction isn't matched to two of them. */
  taken?: Set<string>;
}

/**
 * The candidates for a trade. With a hash, that transaction on whichever readable chain has it;
 * without, every transfer of the asset into (buy) or out of (sell) a known wallet within the
 * time window, then narrowed by size when the owner gave one. A wallet he named that Mormo
 * doesn't know isn't looked up: it can't be told apart from someone else's.
 */
export async function findMatches(trade: Trade, o: MatchOpts): Promise<MatchResult> {
  const byAddr = new Map(o.wallets.map((w) => [w.address.toLowerCase(), w]));
  if (trade.wallet && !byAddr.has(trade.wallet.toLowerCase())) return none(`wallet ${trade.wallet} isn't one Mormo knows (watched wallets, Safes, the bot wallet)`);
  const wallets = trade.wallet ? [byAddr.get(trade.wallet.toLowerCase())!] : o.wallets;
  if (!wallets.length) return none("Mormo knows no wallets to look in");
  const chainName = trade.chain?.toLowerCase();
  const readers = chainName ? o.readers.filter((r) => r.name === chainName) : o.readers;
  if (!readers.length) return none(chainName ? `chain ${chainName} isn't readable: it isn't on the node and isn't listed under [trades] chains` : "no chain is readable: no node and no [trades] chains");

  const found: Candidate[] = [];
  const looked: string[] = [];
  const errors: string[] = [];
  if (trade.tx_hash) {
    for (const r of readers) {
      const facts = await r.tx(trade.tx_hash as Hash).catch((e) => void errors.push(`${r.name}: ${String(e).slice(0, 120)}`));
      if (!facts) continue;
      for (const w of wallets) {
        const c = await candidate(trade, r, w, trade.tx_hash as Hash, facts, o);
        if (c) found.push(c);
      }
      if (!found.length) return none(`${trade.tx_hash} on ${r.name} isn't a ${trade.side} of ${trade.asset} by a wallet Mormo knows`);
      break;
    }
    if (!found.length) return none(`${trade.tx_hash} wasn't found on ${readers.map((r) => r.name).join(" or ")}${errors.length ? ` (${errors.join("; ")})` : ""}`);
  } else {
    const [from, to] = window(trade);
    for (const r of readers) {
      // A Safe lives at its address on the chain it was made on; an EOA is the same key on every
      // EVM chain, so one that bridged over is found on the other side too.
      for (const w of wallets.filter((x) => x.kind === "eoa" || r.name === NODE_CHAIN)) {
        looked.push(`${w.label} on ${r.name}`);
        let transfers: TokenTransfer[];
        try {
          transfers = await r.transfers(w.address, from, to);
        } catch (e) {
          errors.push(`${r.name}: ${String(e).slice(0, 120)}`);
          continue;
        }
        const target = await targetLegs(trade, r, w.address, transfers);
        for (const hash of new Set(target.map((x) => x.tx))) {
          if (o.taken?.has(hash.toLowerCase())) continue;
          const facts = await r.tx(hash).catch(() => undefined);
          const c = facts && (await candidate(trade, r, w, hash, facts, o));
          if (c) found.push(c);
        }
      }
    }
  }

  const sized = found.filter((c) => nearSize(trade, c));
  const where = `${trade.asset} ${trade.side}s by ${looked.length ? looked.join(", ") : "known wallets"} within the window`;
  if (sized.length === 1) return { status: "matched", candidates: sized, reason: trade.tx_hash ? `matched ${trade.tx_hash}` : `one ${trade.asset} ${trade.side} in the window` };
  if (sized.length > 1) return { status: "ambiguous", candidates: sized, reason: `${sized.length} ${where}; which one is it?` };
  if (found.length) return { status: "none", candidates: found, reason: `${found.length} ${where}, none near the size given (${found.map((c) => `${fmt(c.qty)} at ${c.price != null ? `$${fmt(c.price)}` : "?"}`).join("; ")}); pick one with trade_verify tx_hash if it's right` };
  return none(`no ${where}${errors.length ? `; couldn't read ${errors.join("; ")}` : ""}`);
}

const none = (reason: string): MatchResult => ({ status: "none", candidates: [], reason });

/** Within 5% of the qty and 15% of the price the owner gave (his are estimates), when he gave them. */
function nearSize(t: Trade, c: Candidate): boolean {
  if (t.tx_hash) return true;
  if (t.qty != null && Math.abs(c.qty - t.qty) > t.qty * 0.05) return false;
  if (t.price != null && c.price != null && Math.abs(c.price - t.price) > t.price * 0.15) return false;
  return true;
}

/** The transfers of the traded asset in the trade's direction: into the wallet for a buy, out for a sell. */
async function targetLegs(trade: Trade, r: ChainReader, wallet: Address, transfers: TokenTransfer[]): Promise<TokenTransfer[]> {
  const out: TokenTransfer[] = [];
  for (const x of transfers) {
    const dirOk = trade.side === "buy" ? same(x.to, wallet) : same(x.from, wallet);
    if (dirOk && (await isAsset(trade, r, x.token))) out.push(x);
  }
  return out;
}

async function isAsset(trade: Trade, r: ChainReader, token: Address): Promise<boolean> {
  if (trade.token_address) return same(token, trade.token_address);
  const t = await r.token(token).catch(() => undefined);
  return !!t && sym(t.symbol) === sym(trade.asset);
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

async function candidate(trade: Trade, r: ChainReader, w: KnownWallet, hash: Hash, f: TxFacts, o: MatchOpts): Promise<Candidate | undefined> {
  const mine = await targetLegs(trade, r, w.address, f.transfers);
  if (!mine.length) return undefined;
  const token = mine[0]!.token;
  const meta = await r.token(token);
  const qty = Number(formatUnits(mine.reduce((s, x) => s + x.raw, 0n), meta.decimals));
  if (!(qty > 0)) return undefined;
  // The other side: tokens going the opposite way, or the native coin the wallet sent with it.
  const other = f.transfers.filter((x) => !same(x.token, token) && (trade.side === "buy" ? same(x.from, w.address) : same(x.to, w.address)));
  const sentByWallet = same(f.from, w.address);
  if (!other.length && !sentByWallet) return undefined;
  const legs: { symbol: string; amount: number }[] = [];
  for (const x of other) {
    const m = await r.token(x.token).catch(() => undefined);
    if (m) legs.push({ symbol: m.symbol, amount: Number(formatUnits(x.raw, m.decimals)) });
  }
  const bySym = new Map<string, number>();
  for (const l of legs) bySym.set(l.symbol, (bySym.get(l.symbol) ?? 0) + l.amount);
  let price: number | null = null;
  let paid = [...bySym].map(([s, a]) => `${fmt(a)} ${s}`).join(" + ");
  if (legs.length && legs.every((l) => STABLES.has(l.symbol.toUpperCase()))) price = legs.reduce((s, l) => s + l.amount, 0) / qty;
  else if (!legs.length && f.value > 0 && trade.side === "buy") {
    paid = `${fmt(f.value)} ${r.native}`;
    const usd = await o.nativeUsd?.(r.name).catch(() => undefined);
    if (usd) price = (f.value * usd) / qty;
  }
  return {
    chain: r.name,
    tx_hash: hash,
    wallet: getAddress(w.address),
    wallet_label: w.label,
    token_address: getAddress(token),
    symbol: meta.symbol,
    qty,
    price: price == null ? null : Math.round(price * 1e6) / 1e6,
    paid: paid || "nothing visible in token transfers",
    at: f.at,
    gas: `${fmt(f.gas)} ${r.native}`,
    gas_native: f.gas,
    gas_symbol: r.native,
    explorer: txLink(r.explorer, hash),
  };
}

/** What the chain says that differs from what the owner said ("qty 100 → 99.5"). */
export function differences(said: Pick<Trade, "qty" | "price" | "at" | "fees">, c: Candidate, fees: number | null): string[] {
  const out: string[] = [];
  const pct = (a: number, b: number) => `${b >= a ? "+" : ""}${(((b - a) / a) * 100).toFixed(2)}%`;
  if (said.qty != null && Math.abs(said.qty - c.qty) > 1e-9) out.push(`qty ${fmt(said.qty)} → ${fmt(c.qty)} (${pct(said.qty, c.qty)})`);
  if (said.qty == null) out.push(`qty (not given) → ${fmt(c.qty)}`);
  if (c.price != null && said.price != null && Math.abs(said.price - c.price) > 1e-6) out.push(`price $${fmt(said.price)} → $${fmt(c.price)} (${pct(said.price, c.price)})`);
  if (c.price != null && said.price == null) out.push(`price (not given) → $${fmt(c.price)}`);
  const off = Math.round(Math.abs(c.at - said.at) / 60_000);
  if (off > 1) out.push(`time ${off >= 60 ? `${Math.floor(off / 60)}h ${String(off % 60).padStart(2, "0")}m` : `${off}m`} ${c.at > said.at ? "later" : "earlier"} than said`);
  if (fees != null && (said.fees ?? 0) !== fees) out.push(`fees $${fmt(said.fees ?? 0)} → $${fmt(fees)} (gas ${c.gas})`);
  return out;
}

// ── The real reader ──────────────────────────────────────────────────────────

export interface ChainSpec {
  name: string;
  native?: string;
  explorer?: string;
  /** Blocks per eth_getLogs call; public RPCs cap the range. */
  log_range?: number;
}

export class ViemReader implements ChainReader {
  readonly name: string;
  readonly native: string;
  readonly explorer?: string;
  private range: bigint;
  private tokens = new Map<string, Promise<{ symbol: string; decimals: number }>>();

  constructor(private client: PublicClient, spec: ChainSpec) {
    this.name = spec.name.toLowerCase();
    this.native = spec.native ?? "ETH";
    this.explorer = spec.explorer;
    this.range = BigInt(spec.log_range ?? 10_000);
  }

  /** A reader for a chain the node doesn't run, over its RPC (https only). */
  static rpc(url: string, spec: ChainSpec): ViemReader {
    if (new URL(url).protocol !== "https:") throw new Error(`[trades] chains: ${spec.name}'s rpc_url must be https`);
    return new ViemReader(createPublicClient({ transport: http(url, { timeout: 20_000, retryCount: 1 }) }) as PublicClient, spec);
  }

  /** The first block at or after a time, by binary search on block timestamps. */
  private async blockAt(ms: number): Promise<bigint> {
    const head = await this.client.getBlock();
    if (ms >= Number(head.timestamp) * 1000) return head.number;
    let lo = 0n;
    let hi = head.number;
    while (lo < hi) {
      const mid = (lo + hi) / 2n;
      const b = await this.client.getBlock({ blockNumber: mid });
      if (Number(b.timestamp) * 1000 < ms) lo = mid + 1n;
      else hi = mid;
    }
    return lo;
  }

  async transfers(wallet: Address, fromMs: number, toMs: number): Promise<TokenTransfer[]> {
    const [from, to] = await Promise.all([this.blockAt(fromMs), this.blockAt(toMs)]);
    const out: TokenTransfer[] = [];
    for (let a = from; a <= to; a += this.range) {
      const b = a + this.range - 1n < to ? a + this.range - 1n : to;
      for (const args of [{ to: wallet }, { from: wallet }]) {
        const logs = await this.client.getLogs({ event: TRANSFER, args, fromBlock: a, toBlock: b });
        for (const l of logs) if (l.transactionHash && l.args.from && l.args.to && l.args.value != null) out.push({ tx: l.transactionHash, token: l.address, from: l.args.from, to: l.args.to, raw: l.args.value });
      }
    }
    return out;
  }

  async tx(hash: Hash): Promise<TxFacts | undefined> {
    const tx = await this.client.getTransaction({ hash }).catch(() => null);
    if (!tx || tx.blockNumber == null) return undefined;
    const [receipt, block] = await Promise.all([this.client.getTransactionReceipt({ hash }), this.client.getBlock({ blockNumber: tx.blockNumber })]);
    if (receipt.status !== "success") return undefined;
    const transfers = parseEventLogs({ abi: [TRANSFER], logs: receipt.logs, strict: false })
      .filter((l) => l.args.from && l.args.to && l.args.value != null)
      .map((l) => ({ tx: hash, token: l.address, from: l.args.from!, to: l.args.to!, raw: l.args.value! }));
    return {
      from: tx.from,
      value: Number(formatUnits(tx.value, 18)),
      at: Number(block.timestamp) * 1000,
      gas: Number(formatUnits(receipt.gasUsed * receipt.effectiveGasPrice, 18)),
      transfers,
    };
  }

  token(address: Address): Promise<{ symbol: string; decimals: number }> {
    const k = address.toLowerCase();
    let p = this.tokens.get(k);
    if (!p) {
      p = Promise.all([
        this.client.readContract({ address, abi: erc20Abi, functionName: "symbol" }),
        this.client.readContract({ address, abi: erc20Abi, functionName: "decimals" }),
      ]).then(([symbol, decimals]) => ({ symbol: String(symbol).slice(0, 20), decimals: Number(decimals) }));
      p.catch(() => this.tokens.delete(k));
      this.tokens.set(k, p);
    }
    return p;
  }

  async balance(wallet: Address, token: Address): Promise<number> {
    const [raw, meta] = await Promise.all([this.client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }), this.token(token)]);
    return Number(formatUnits(raw, meta.decimals));
  }

  /** A Uniswap v3-style pool's price of `token` in the other token, and that token's symbol. */
  async poolPrice(pool: Address, token: Address): Promise<{ price: number; quote: string }> {
    const abi = [
      parseAbiItem("function token0() view returns (address)"),
      parseAbiItem("function token1() view returns (address)"),
      parseAbiItem("function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)"),
    ] as const;
    const [t0, t1, slot0] = await Promise.all([
      this.client.readContract({ address: pool, abi, functionName: "token0" }),
      this.client.readContract({ address: pool, abi, functionName: "token1" }),
      this.client.readContract({ address: pool, abi, functionName: "slot0" }),
    ]);
    const [m0, m1] = await Promise.all([this.token(t0), this.token(t1)]);
    const sqrt = Number(slot0[0]) / 2 ** 96;
    // token1 per token0, in whole units.
    const p01 = sqrt * sqrt * 10 ** (m0.decimals - m1.decimals);
    if (same(token, t0)) return { price: p01, quote: m1.symbol };
    if (same(token, t1)) return { price: 1 / p01, quote: m0.symbol };
    throw new Error("the pool doesn't hold this token");
  }
}

export const isStable = (symbol: string) => STABLES.has(symbol.toUpperCase());
