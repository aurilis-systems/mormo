import {
  decodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  getAddress,
  parseAbi,
  parseAbiItem,
  parseEventLogs,
  type Address,
  type Hex,
  type Log,
} from "viem";
import { createHash } from "node:crypto";
import type { Chain } from "../integrations/chain.js";
import { kvGet, kvSet, type DB } from "../db.js";
import type { AlertInput, Alerts, Severity } from "./alerts.js";
import { log } from "../log.js";

// Watches the owner's wallets on their own Erigon node: every Safe event on the
// Safes, token approvals and transfers touching any tracked wallet, outgoing
// transactions from EOAs, a periodic re-read of each Safe's owners/threshold/
// modules (so a missed log can't hide a takeover), and Safe's transaction-service
// queue for proposals that haven't hit the chain yet.

export interface WalletConfig {
  address: string;
  label: string;
  kind: "safe" | "eoa";
}

export const WALLET_SCHEMA = `
CREATE TABLE IF NOT EXISTS wallets (
  address TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('safe','eoa')),
  added_at INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
`;

/** Seed from config (idempotent; config never re-activates a wallet the owner removed). */
export function seedWallets(db: DB, wallets: WalletConfig[]): void {
  const ins = db.prepare("INSERT OR IGNORE INTO wallets(address, label, kind, added_at) VALUES(?, ?, ?, ?)");
  for (const w of wallets) ins.run(getAddress(w.address), w.label, w.kind, Date.now());
}

export function listWallets(db: DB): (WalletConfig & { address: Address })[] {
  return (db.prepare("SELECT address, label, kind FROM wallets WHERE active = 1 ORDER BY added_at").all() as unknown as WalletConfig[]).map((w) => ({
    ...w,
    address: getAddress(w.address),
  }));
}

const SAFE_ABI = parseAbi([
  "event AddedOwner(address indexed owner)",
  "event RemovedOwner(address indexed owner)",
  "event ChangedThreshold(uint256 threshold)",
  "event EnabledModule(address indexed module)",
  "event DisabledModule(address indexed module)",
  "event ChangedGuard(address indexed guard)",
  "event ChangedModuleGuard(address indexed moduleGuard)",
  "event ChangedFallbackHandler(address indexed handler)",
  "event ChangedMasterCopy(address singleton)",
  "event ExecutionSuccess(bytes32 indexed txHash, uint256 payment)",
  "event ExecutionFailure(bytes32 indexed txHash, uint256 payment)",
  "event ExecutionFromModuleSuccess(address indexed module)",
  "event ExecutionFromModuleFailure(address indexed module)",
  "event SafeReceived(address indexed sender, uint256 value)",
  "event ApproveHash(bytes32 indexed approvedHash, address indexed owner)",
  "event SignMsg(bytes32 indexed msgHash)",
  "event SafeModuleTransaction(address module, address to, uint256 value, bytes data, uint8 operation)",
]);

const SAFE_VIEW = parseAbi([
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function nonce() view returns (uint256)",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
]);

// The guard and fallback handler aren't exposed by view functions; read their storage slots.
const GUARD_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8" as Hex;
const FALLBACK_SLOT = "0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5" as Hex;

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const APPROVAL = parseAbiItem("event Approval(address indexed owner, address indexed spender, uint256 value)");
const APPROVAL_FOR_ALL = parseAbiItem("event ApprovalForAll(address indexed owner, address indexed operator, bool approved)");

// Safe's own batching contracts. A delegatecall anywhere else from a Safe is how drains happen.
const KNOWN_DELEGATE_TARGETS = new Set(
  [
    "0x9641d764fc13c8B624c04430C7356C1C7C8102e2", // MultiSendCallOnly 1.4.1
    "0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526", // MultiSend 1.4.1
    "0x40A2aCCbd92BCA938b02010E17A5b8929b49130D", // MultiSendCallOnly 1.3.0
    "0xA238CBeb142c10Ef7Ad8442C6D1f9E89e07e7761", // MultiSend 1.3.0
    "0x998739BFdAAdde7C933B942a68053933098f9EDa", // MultiSend 1.3.0 (eip155)
    "0xA1dabEF33b3B82c7814B6D82A79e50F4AC44102B", // MultiSendCallOnly 1.3.0 (eip155)
  ].map((a) => a.toLowerCase()),
);

// Tokens whose incoming transfers are worth a ping; anything else inbound is probably airdrop spam.
const KNOWN_TOKENS = new Set(
  [
    "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", // WETH
    "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", // USDC
    "0xdAC17F958D2ee523a2206206994597C13D831ec7", // USDT
    "0x6B175474E89094C44Da98b954EedeAC495271d0F", // DAI
    "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0", // wstETH
    "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84", // stETH
    "0xBe9895146f7AF43049ca1c1AE358B0541Ea49704", // cbETH
    "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", // cbBTC
    "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", // WBTC
  ].map((a) => a.toLowerCase()),
);

const MAX_UINT = 2n ** 256n - 1n;
const CHUNK = 500n;
const MAX_CATCHUP = 7200n; // ~1 day of blocks
/** How long the node's logs may trail its head before that is an error. */
const MAX_LOG_LAG_MS = 5 * 60_000;

export interface WatcherOptions {
  largeEth: number;
  safeQueue: boolean;
  safeApi: string;
  /** Safe API key, if any. Without one the service allows ~5,000 requests a month, so the queue is checked less often. */
  apiKey?: () => string | undefined;
}

export class WalletWatcher {
  private tokenMeta = new Map<string, { symbol: string; decimals: number }>();
  private lastSnapshot = 0;
  private lastQueue = 0;
  private running = false;
  constructor(
    private chain: Chain,
    private alerts: Alerts,
    private db: DB,
    private opts: WatcherOptions,
  ) {}

  /** Read fresh each poll, so wallets added by text are watched from the next block. */
  private get wallets() {
    return listWallets(this.db);
  }

  private label(addr: string): string {
    const w = this.wallets.find((x) => x.address.toLowerCase() === addr.toLowerCase());
    return w ? w.label : `${addr.slice(0, 6)}…${addr.slice(-4)}`;
  }

  private walletOf(addr: string) {
    return this.wallets.find((x) => x.address.toLowerCase() === addr.toLowerCase());
  }

  /** The owner said a transaction from this wallet is coming, so executions are expected, not alarming. */
  private expected(addr: string): boolean {
    const until = Number(kvGet(this.db, `wallets.expect.${addr.toLowerCase()}`) ?? 0);
    return until > Date.now();
  }

  private async token(addr: Address): Promise<{ symbol: string; decimals: number }> {
    const k = addr.toLowerCase();
    const cached = this.tokenMeta.get(k);
    if (cached) return cached;
    const c = this.chain.client;
    const [symbol, decimals] = await Promise.all([
      c.readContract({ address: addr, abi: erc20Abi, functionName: "symbol" }).catch(() => "token"),
      c.readContract({ address: addr, abi: erc20Abi, functionName: "decimals" }).catch(() => 0),
    ]);
    const meta = { symbol: String(symbol).slice(0, 16).replace(/[^\w.$-]/g, "?"), decimals: Number(decimals) };
    if (this.tokenMeta.size > 2000) this.tokenMeta.clear();
    this.tokenMeta.set(k, meta);
    return meta;
  }

  private txFrom = new Map<string, { from: string; to: string | null }>();

  /**
   * Did this wallet actually originate the transaction? Anyone can deploy a token that emits
   * Transfer/Approval events naming any address (address-poisoning spam). An EOA's real
   * actions are sent from it; a Safe's go through a call to the Safe itself.
   */
  private async initiatedBy(txHash: string | null, wallet: string): Promise<boolean> {
    if (!txHash) return false;
    let t = this.txFrom.get(txHash);
    if (!t) {
      const tx = await this.chain.client.getTransaction({ hash: txHash as Hex }).catch(() => null);
      if (!tx) return true; // can't check: err on the side of alerting
      t = { from: tx.from.toLowerCase(), to: tx.to?.toLowerCase() ?? null };
      if (this.txFrom.size > 500) this.txFrom.clear();
      this.txFrom.set(txHash, t);
    }
    const w = wallet.toLowerCase();
    return t.from === w || t.to === w;
  }

  private raise(a: Omit<AlertInput, "source">) {
    return this.alerts.raise({ source: "wallets", ...a });
  }

  /** Called by the scheduler; never overlaps itself. */
  async poll(): Promise<void> {
    if (this.running || !this.wallets.length) return;
    this.running = true;
    try {
      await this.scanBlocks();
      if (Date.now() - this.lastSnapshot > 5 * 60_000) await this.snapshots();
      const queueEvery = this.opts.apiKey?.() ? 2 * 60_000 : 10 * 60_000;
      if (this.opts.safeQueue && Date.now() - this.lastQueue > queueEvery) await this.queue();
    } finally {
      this.running = false;
    }
  }

  private behindSince: number | undefined;

  /**
   * The node announces a block a moment before its logs can be queried. A scan that asks in that
   * moment is refused before anything is read, and the same blocks are scanned next poll, so it's
   * only a problem when it lasts.
   */
  private async scanBlocks(): Promise<void> {
    try {
      await this.scanToHead();
      this.behindSince = undefined;
    } catch (e) {
      if (!/beyond current head/i.test(String(e))) throw e;
      this.behindSince ??= Date.now();
      if (Date.now() - this.behindSince > MAX_LOG_LAG_MS) throw e;
    }
  }

  private async scanToHead(): Promise<void> {
    const head = await this.chain.client.getBlockNumber();
    const stored = kvGet(this.db, "wallets.last_block");
    let from = stored ? BigInt(stored) + 1n : head; // first run starts at the head; no backfill
    if (from > head) return;
    if (head - from > MAX_CATCHUP) {
      await this.raise({
        key: `gap:${from}`,
        severity: "notify",
        title: "Wallet watcher was offline",
        detail: `It missed blocks ${from}–${head - MAX_CATCHUP} (over a day). The owner/threshold check still covers Safe configuration. Review recent activity on Etherscan.`, action: `Review recent activity on Etherscan.`,
      });
      from = head - MAX_CATCHUP;
    }
    while (from <= head) {
      const to = from + CHUNK - 1n > head ? head : from + CHUNK - 1n;
      await this.scanRange(from, to);
      kvSet(this.db, "wallets.last_block", String(to));
      from = to + 1n;
    }
  }

  async scanRange(fromBlock: bigint, toBlock: bigint): Promise<void> {
    const c = this.chain.client;
    const all = this.wallets.map((w) => w.address);
    const safes = this.wallets.filter((w) => w.kind === "safe").map((w) => w.address);
    const [safeLogs, approvals, opApprovals, outgoing, incoming] = await Promise.all([
      safes.length ? c.getLogs({ address: safes, fromBlock, toBlock }) : Promise.resolve([] as Log[]),
      c.getLogs({ event: APPROVAL, args: { owner: all }, fromBlock, toBlock, strict: false }),
      c.getLogs({ event: APPROVAL_FOR_ALL, args: { owner: all }, fromBlock, toBlock, strict: false }),
      c.getLogs({ event: TRANSFER, args: { from: all }, fromBlock, toBlock, strict: false }),
      c.getLogs({ event: TRANSFER, args: { to: all }, fromBlock, toBlock, strict: false }),
    ]);
    for (const ev of parseEventLogs({ abi: SAFE_ABI, logs: safeLogs, strict: false })) await this.onSafeEvent(ev);
    for (const l of approvals) await this.onApproval(l);
    for (const l of opApprovals) await this.onApprovalForAll(l);
    for (const l of outgoing) await this.onTransfer(l, "out");
    for (const l of incoming) await this.onTransfer(l, "in");
    await this.checkNonces(toBlock);
  }

  private txLink(hash?: string | null) {
    return hash ? `https://etherscan.io/tx/${hash}` : undefined;
  }

  private async onSafeEvent(ev: { eventName?: string; address: Address; transactionHash: Hex | null; logIndex: number | null; args?: unknown }): Promise<void> {
    const safe = this.label(ev.address);
    const link = this.txLink(ev.transactionHash);
    const key = `safe:${ev.transactionHash}:${ev.logIndex}`;
    const args = (ev.args ?? {}) as Record<string, unknown>;
    const crit = (title: string, detail: string) => this.raise({ key, severity: "critical", title: `${safe}: ${title}`, detail, link });
    switch (ev.eventName) {
      case "AddedOwner":
        return void (await crit("owner added", `New owner ${args.owner}. If you didn't do this, the Safe may be compromised.`));
      case "RemovedOwner":
        return void (await crit("owner removed", `Removed owner ${args.owner}.`));
      case "ChangedThreshold":
        return void (await crit("signing threshold changed", `Threshold is now ${args.threshold}.`));
      case "EnabledModule":
        return void (await crit("module enabled", `Module ${args.module} can now move funds without owner signatures.`));
      case "DisabledModule":
        return void (await crit("module disabled", `Module ${args.module}.`));
      case "ChangedGuard":
      case "ChangedModuleGuard":
        return void (await crit("transaction guard changed", `Guard is now ${args.guard ?? args.moduleGuard}.`));
      case "ChangedFallbackHandler":
        return void (await crit("fallback handler changed", `Handler is now ${args.handler}.`));
      case "ChangedMasterCopy":
        return void (await crit("Safe implementation changed (upgrade)", `Singleton is now ${args.singleton}.`));
      case "ExecutionFromModuleSuccess":
      case "ExecutionFromModuleFailure":
        return void (await crit(`module executed a transaction${ev.eventName.endsWith("Failure") ? " (failed)" : ""}`, `Module ${args.module} acted without owner signatures.`));
      case "ExecutionSuccess":
      case "ExecutionFailure": {
        const failed = ev.eventName === "ExecutionFailure";
        const { summary, risky } = await this.describeExecution(ev.transactionHash);
        const safeTxHash = String((args as { txHash?: string }).txHash ?? "").toLowerCase();
        const ours = !!safeTxHash && !!kvGet(this.db, `wallets.own_proposal.${safeTxHash}`);
        const severity: Severity = risky ? "critical" : failed ? "urgent" : ours || this.expected(ev.address) ? "notify" : "urgent";
        await this.raise({
          key,
          severity,
          title: `${safe} ${failed ? "transaction FAILED" : ours ? "executed the transfer Mormo prepared" : "executed a transaction"}`,
          detail: summary + (severity === "urgent" && !failed ? `\nIf you didn't expect this, check it now.` : ""), action: severity === "urgent" && !failed ? "If you didn't expect this, check it now." : undefined,
          link,
        });
        return;
      }
      case "SafeReceived": {
        const eth = Number(formatEther(args.value as bigint));
        await this.raise({
          key,
          severity: eth >= this.opts.largeEth ? "notify" : "info",
          title: `${safe} received ${eth.toFixed(4)} ETH`,
          detail: `From ${this.label(String(args.sender))}.`,
          link,
        });
        return;
      }
      case "ApproveHash":
        await this.raise({ key, severity: "notify", title: `${safe}: an owner approved a transaction on-chain`, detail: `Owner ${this.label(String(args.owner))} approved hash ${String(args.approvedHash).slice(0, 18)}…`, link });
        return;
    }
  }

  /** What an execTransaction did: target, value, decoded token call, and whether it's a risky delegatecall. */
  private async describeExecution(txHash: Hex | null): Promise<{ summary: string; risky: boolean }> {
    if (!txHash) return { summary: "Details unavailable.", risky: false };
    try {
      const tx = await this.chain.client.getTransaction({ hash: txHash });
      const { args, functionName } = decodeFunctionData({ abi: SAFE_VIEW, data: tx.input });
      if (functionName !== "execTransaction") throw new Error(`top-level call was ${functionName}`);
      const [to, value, data, operation] = args as unknown as [Address, bigint, Hex, number];
      const parts = [`To ${this.label(to)}`];
      if (value > 0n) parts.push(`value ${formatEther(value)} ETH`);
      const risky = operation === 1 && !KNOWN_DELEGATE_TARGETS.has(to.toLowerCase());
      if (operation === 1) parts.push(risky ? "DELEGATECALL to an unknown contract (this can rewrite the Safe)" : "batched (MultiSend)");
      if (data && data !== "0x") {
        try {
          const call = decodeFunctionData({ abi: erc20Abi, data });
          const t = await this.token(to);
          if (call.functionName === "transfer") {
            const [dst, amt] = call.args as [Address, bigint];
            parts.push(`transfers ${formatUnits(amt, t.decimals)} ${t.symbol} to ${this.label(dst)}`);
          } else if (call.functionName === "approve") {
            const [sp, amt] = call.args as [Address, bigint];
            parts.push(`approves ${this.label(sp)} for ${amt === MAX_UINT ? "UNLIMITED" : formatUnits(amt, t.decimals)} ${t.symbol}`);
          } else parts.push(`calls ${call.functionName}`);
        } catch {
          parts.push(`calls ${data.slice(0, 10)}`);
        }
      }
      parts.push(`submitted by ${this.label(tx.from)}`);
      return { summary: parts.join(", ") + ".", risky };
    } catch (e) {
      // Not a direct execTransaction (relayer, multicall, wrapper): Mormo can't see what it did,
      // so it can't call it safe. Treat it as critical until a human has looked.
      return { summary: `Couldn't decode it: it wasn't a direct execTransaction call (${String(e).slice(0, 60)}). Check it on Etherscan.`, risky: true };
    }
  }

  private async onApproval(l: Log & { args?: Record<string, unknown> }): Promise<void> {
    const a = l.args ?? {};
    if (!a.owner || !a.spender) return;
    // ERC-721 Approval has the same signature with the token id in topic 3; skip those zero-value-shaped ones as NFTs.
    const isNft = l.topics.length === 4;
    const t = isNft ? { symbol: "NFT", decimals: 0 } : await this.token(l.address);
    const value = (a.value as bigint | undefined) ?? 0n;
    const wallet = this.label(String(a.owner));
    const revoke = !isNft && value === 0n;
    if (!revoke && !(await this.initiatedBy(l.transactionHash, String(a.owner)))) {
      await this.raise({ key: `spoof:${l.transactionHash}:${l.logIndex}`, severity: "info", title: `Spoofed approval event naming ${this.label(String(a.owner))} (ignored)`, detail: `A contract (${l.address}) emitted an Approval in a transaction your wallet didn't send.`, link: this.txLink(l.transactionHash) });
      return;
    }
    const amount = isNft ? "an NFT" : value === MAX_UINT ? `UNLIMITED ${t.symbol}` : `${formatUnits(value, t.decimals)} ${t.symbol}`;
    await this.raise({
      key: `approval:${l.transactionHash}:${l.logIndex}`,
      severity: revoke ? "info" : this.expected(String(a.owner)) ? "notify" : "urgent",
      title: revoke ? `${wallet} revoked a ${t.symbol} approval` : `${wallet} approved ${this.label(String(a.spender))} to spend ${amount}`,
      detail: revoke ? `Spender ${a.spender}.` : `Spender ${a.spender} can now move these tokens at any time. If you didn't intend this, revoke it.`, action: revoke ? undefined : "If you didn't intend this, revoke it.",
      link: this.txLink(l.transactionHash),
    });
  }

  private async onApprovalForAll(l: Log & { args?: Record<string, unknown> }): Promise<void> {
    const a = l.args ?? {};
    if (!a.owner || !a.operator) return;
    const on = a.approved === true;
    if (on && !(await this.initiatedBy(l.transactionHash, String(a.owner)))) return;
    await this.raise({
      key: `approvalForAll:${l.transactionHash}:${l.logIndex}`,
      severity: on ? (this.expected(String(a.owner)) ? "notify" : "urgent") : "info",
      title: `${this.label(String(a.owner))} ${on ? "gave" : "revoked"} ${this.label(String(a.operator))} control of ALL NFTs in a collection`,
      detail: `Collection ${l.address}.`,
      link: this.txLink(l.transactionHash),
    });
  }

  private async onTransfer(l: Log & { args?: Record<string, unknown> }, dir: "in" | "out"): Promise<void> {
    const a = l.args ?? {};
    if (l.topics.length === 4) return; // ERC-721 transfers: covered by Safe/EOA activity alerts
    const value = (a.value as bigint | undefined) ?? 0n;
    if (value === 0n) return;
    const t = await this.token(l.address);
    const known = KNOWN_TOKENS.has(l.address.toLowerCase());
    const amount = `${formatUnits(value, t.decimals)} ${t.symbol}`;
    const key = `transfer:${l.transactionHash}:${l.logIndex}`;
    if (dir === "in") {
      await this.raise({ key, severity: known ? "notify" : "info", title: `${this.label(String(a.to))} received ${amount}`, detail: `From ${this.label(String(a.from))}.`, link: this.txLink(l.transactionHash) });
      return;
    }
    const w = this.walletOf(String(a.from));
    // A Safe's outgoing transfers are already reported with its ExecutionSuccess; EOAs get them here.
    if (w?.kind === "safe") return;
    if (!known && !(await this.initiatedBy(l.transactionHash, String(a.from)))) {
      await this.raise({ key: `spoof:${l.transactionHash}:${l.logIndex}`, severity: "info", title: `Spoofed transfer event from ${this.label(String(a.from))} (ignored)`, detail: `Token ${l.address} emitted a Transfer in a transaction your wallet didn't send (address-poisoning spam).`, link: this.txLink(l.transactionHash) });
      return;
    }
    await this.raise({
      key,
      severity: this.expected(String(a.from)) ? "notify" : "urgent",
      title: `${this.label(String(a.from))} sent ${amount}`,
      detail: `To ${this.label(String(a.to))}.${known ? "" : " (unrecognised token)"}`,
      link: this.txLink(l.transactionHash),
    });
  }

  /** EOAs: a nonce increase means a transaction was sent from it. */
  private async checkNonces(block: bigint): Promise<void> {
    for (const w of this.wallets.filter((x) => x.kind === "eoa")) {
      const n = await this.chain.client.getTransactionCount({ address: w.address, blockNumber: block });
      const key = `wallets.nonce.${w.address.toLowerCase()}`;
      const prev = kvGet(this.db, key);
      kvSet(this.db, key, String(n));
      if (prev === undefined || n <= Number(prev)) continue;
      const sent = n - Number(prev);
      await this.raise({
        key: `nonce:${w.address}:${n}`,
        severity: this.expected(w.address) ? "notify" : "urgent",
        title: `${w.label} sent ${sent} transaction${sent === 1 ? "" : "s"}`,
        detail: `Nonce is now ${n}. If you didn't send this, the key may be compromised.`, action: `If you didn't send this, the key may be compromised.`,
        link: `https://etherscan.io/address/${w.address}`,
      });
    }
  }

  /** Re-read each Safe's configuration; any change is critical even if no event was seen. */
  async snapshots(): Promise<void> {
    this.lastSnapshot = Date.now();
    const c = this.chain.client;
    for (const w of this.wallets.filter((x) => x.kind === "safe")) {
      const r = (fn: "getOwners" | "getThreshold" | "nonce") => c.readContract({ address: w.address, abi: SAFE_VIEW, functionName: fn });
      const [owners, threshold, modules, guard, fallback] = await Promise.all([
        r("getOwners") as Promise<readonly Address[]>,
        r("getThreshold") as Promise<bigint>,
        c.readContract({ address: w.address, abi: SAFE_VIEW, functionName: "getModulesPaginated", args: ["0x0000000000000000000000000000000000000001", 50n] }),
        c.getStorageAt({ address: w.address, slot: GUARD_SLOT }),
        c.getStorageAt({ address: w.address, slot: FALLBACK_SLOT }),
      ]);
      const state = {
        owners: [...owners].map((o) => o.toLowerCase()).sort(),
        threshold: String(threshold),
        modules: [...(modules as readonly [readonly Address[], Address])[0]].map((m) => m.toLowerCase()).sort(),
        guard: guard ?? "0x",
        fallback: fallback ?? "0x",
      };
      const key = `wallets.safe_state.${w.address.toLowerCase()}`;
      const prev = kvGet(this.db, key);
      kvSet(this.db, key, JSON.stringify(state));
      if (!prev || prev === JSON.stringify(state)) continue;
      const p = JSON.parse(prev) as typeof state;
      const diffs: string[] = [];
      if (p.threshold !== state.threshold) diffs.push(`threshold ${p.threshold} → ${state.threshold}`);
      const added = state.owners.filter((o) => !p.owners.includes(o));
      const removed = p.owners.filter((o) => !state.owners.includes(o));
      if (added.length) diffs.push(`owners added: ${added.join(", ")}`);
      if (removed.length) diffs.push(`owners removed: ${removed.join(", ")}`);
      if (JSON.stringify(p.modules) !== JSON.stringify(state.modules)) diffs.push(`modules now: ${state.modules.join(", ") || "none"}`);
      if (p.guard !== state.guard) diffs.push("transaction guard changed");
      if (p.fallback !== state.fallback) diffs.push("fallback handler changed");
      await this.raise({
        key: `safestate:${w.address}:${createHash("sha256").update(JSON.stringify(state)).digest("hex").slice(0, 16)}`,
        severity: "critical",
        title: `${w.label}: Safe configuration changed`,
        detail: diffs.join("; ") + ".",
        link: `https://app.safe.global/settings/setup?safe=eth:${w.address}`,
      });
    }
  }

  /** Proposals waiting in Safe's transaction service (they don't exist on-chain until executed). */
  async queue(): Promise<void> {
    this.lastQueue = Date.now();
    for (const w of this.wallets.filter((x) => x.kind === "safe")) {
      try {
        const nonce = await this.chain.client.readContract({ address: w.address, abi: SAFE_VIEW, functionName: "nonce" });
        const url = `${this.opts.safeApi}/api/v1/safes/${w.address}/multisig-transactions/?executed=false&nonce__gte=${nonce}&ordering=nonce&limit=20`;
        const key = this.opts.apiKey?.();
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000), headers: { Accept: "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as {
          results: {
            safeTxHash: string;
            nonce: number | string;
            to: string;
            value: string;
            operation: number;
            proposer?: string | null;
            confirmations?: unknown[];
            confirmationsRequired?: number;
            dataDecoded?: { method?: string } | null;
          }[];
        };
        for (const t of body.results ?? []) {
          const seenKey = `wallets.queue_seen.${t.safeTxHash}`;
          const confs = t.confirmations?.length ?? 0;
          const req = t.confirmationsRequired ?? 0;
          const what = `To ${this.label(t.to)}${t.value !== "0" ? `, ${formatEther(BigInt(t.value))} ETH` : ""}${t.dataDecoded?.method ? `, calls ${t.dataDecoded.method}` : ""}${t.operation === 1 ? ", DELEGATECALL" : ""}. Nonce ${t.nonce}, ${confs}/${req} signatures${t.proposer ? `, proposed by ${this.label(t.proposer)}` : ""}.`;
          const link = `https://app.safe.global/transactions/tx?safe=eth:${w.address}&id=multisig_${w.address}_${t.safeTxHash}`;
          const seen = kvGet(this.db, seenKey);
          const ours = kvGet(this.db, `wallets.own_proposal.${t.safeTxHash.toLowerCase()}`);
          if (!seen && ours) {
            kvSet(this.db, seenKey, String(confs));
            await this.raise({ key: `proposal:${t.safeTxHash}`, severity: "notify", title: `Mormo's proposal is in ${w.label}'s queue`, detail: `${what} Sign it in the Safe app when you're ready.`, action: `Sign it in the Safe app when you're ready.`, link });
          } else if (!seen) {
            kvSet(this.db, seenKey, String(confs));
            await this.raise({
              key: `proposal:${t.safeTxHash}`,
              severity: t.operation === 1 && !KNOWN_DELEGATE_TARGETS.has(t.to.toLowerCase()) ? "critical" : "urgent",
              title: `New transaction proposed to ${w.label}`,
              detail: what + " If you don't recognise it, don't sign.", action: "If you don't recognise it, don't sign.",
              link,
            });
          } else if (Number(seen) < req && confs >= req) {
            kvSet(this.db, seenKey, String(confs));
            await this.raise({ key: `ready:${t.safeTxHash}`, severity: "notify", title: `${w.label}: proposal has enough signatures to execute`, detail: what, link });
          }
        }
      } catch (e) {
        log.warn("wallets: safe queue check failed", { wallet: w.label, error: String(e).slice(0, 160) });
      }
    }
  }
}
