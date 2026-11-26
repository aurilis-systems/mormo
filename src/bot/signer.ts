import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  isAddress,
  keccak256,
  parseAbi,
  toBytes,
  type Address,
  type Hex,
  type TransactionSerializableEIP1559,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { kvGet, kvSet, tx, type DB } from "../db.js";

// The trading bot's hot wallet. This is the only module that ever sees the private key, and
// it only sees it inside sign() and the one-time export: decrypted, used, dropped. Nothing here
// logs, and no error message carries key material.
//
// The key is a fresh EOA generated here, encrypted at rest with AES-256-GCM under the master key
// from Mormo's secret store ("bot-master-key"), with the address bound in as associated data so
// a ciphertext can't be swapped for another wallet's.
//
// What it will sign is a closed list, checked against the decoded bytes about to be signed (not
// against what the caller says it is doing):
//   - CoW Protocol orders selling WETH for USDC or USDC for WETH, paying this wallet, at a price
//     within MAX_PRICE_DEVIATION of the node's Chainlink price, and cancellations of its orders;
//   - WETH deposit/withdraw (ETH <-> WETH, the wrapping CoW needs);
//   - approve() of WETH or USDC to CoW's vault relayer, capped to the wallet's balance;
//   - transfers of ETH, WETH or USDC to the one withdrawal address fixed at setup.
// Everything else is refused, as is any transaction off mainnet or above the gas price cap.

export const WETH: Address = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
export const USDC: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
export const COW_SETTLEMENT: Address = "0x9008D19f58AAbD9eD0D60971565AA8510560ab41";
export const COW_VAULT_RELAYER: Address = "0xC92E8bdf79f0507f65a392b0ab4667716BFE0110";
/** A signed order's price may be at most this far below the oracle's (fees and slippage included). */
export const MAX_PRICE_DEVIATION = 0.02;
/** Orders live at most this long, so a stale signed order can't fill hours later. */
export const MAX_ORDER_TTL_S = 30 * 60;
export const MASTER_LABEL = "bot-master-key";

const wethAbi = parseAbi(["function deposit() payable", "function withdraw(uint256 wad)"]);

export const COW_DOMAIN = { name: "Gnosis Protocol", version: "v2", chainId: 1, verifyingContract: COW_SETTLEMENT } as const;
export const COW_ORDER_TYPES = {
  Order: [
    { name: "sellToken", type: "address" },
    { name: "buyToken", type: "address" },
    { name: "receiver", type: "address" },
    { name: "sellAmount", type: "uint256" },
    { name: "buyAmount", type: "uint256" },
    { name: "validTo", type: "uint32" },
    { name: "appData", type: "bytes32" },
    { name: "feeAmount", type: "uint256" },
    { name: "kind", type: "string" },
    { name: "partiallyFillable", type: "bool" },
    { name: "sellTokenBalance", type: "string" },
    { name: "buyTokenBalance", type: "string" },
  ],
} as const;
const COW_CANCEL_TYPES = { OrderCancellations: [{ name: "orderUids", type: "bytes[]" }] } as const;

export interface CowOrder {
  sellToken: Address;
  buyToken: Address;
  receiver: Address;
  sellAmount: bigint;
  buyAmount: bigint;
  validTo: number;
  appData: Hex;
  feeAmount: bigint;
  kind: "sell" | "buy";
  partiallyFillable: boolean;
  sellTokenBalance: "erc20";
  buyTokenBalance: "erc20";
}

/** What the signer needs from outside, all read fresh per signature. */
export interface SignerEnv {
  db: DB;
  /** The master key (64 hex chars) from the secret store. */
  masterKey: () => string | undefined;
  /** Token balance of this wallet, from the owner's node. */
  balanceOf: (token: Address, owner: Address) => Promise<bigint>;
  /** ETH/USD from Chainlink on the owner's node. */
  ethUsd: () => Promise<number>;
  /** Addresses this wallet must never send to (the owner's watched wallets). */
  forbidden: () => Address[];
  maxGasGwei: () => number;
  now?: () => number;
}

export class Refused extends Error {
  constructor(why: string) {
    super(`signer refused: ${why}`);
  }
}

function masterBytes(env: SignerEnv): Buffer {
  const hex = env.masterKey();
  if (!hex) throw new Error(`the master key (${MASTER_LABEL}) isn't in the secret store`);
  const k = Buffer.from(hex.trim(), "hex");
  if (k.length !== 32) throw new Error(`${MASTER_LABEL} must be 32 bytes, hex`);
  return k;
}

const aad = (address: Address) => Buffer.from(`mormo-bot-key:v1:${address.toLowerCase()}`);

export function encryptKey(master: Buffer, address: Address, pk: Hex): Buffer {
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", master, nonce);
  c.setAAD(aad(address));
  const ct = Buffer.concat([c.update(Buffer.from(pk.slice(2), "hex")), c.final()]);
  return Buffer.concat([nonce, c.getAuthTag(), ct]);
}

export function decryptKey(master: Buffer, address: Address, blob: Buffer): Hex {
  const d = createDecipheriv("aes-256-gcm", master, blob.subarray(0, 12));
  d.setAAD(aad(address));
  d.setAuthTag(blob.subarray(12, 28));
  let raw: Buffer;
  try {
    raw = Buffer.concat([d.update(blob.subarray(28)), d.final()]);
  } catch {
    throw new Error("the bot key couldn't be decrypted (wrong master key or damaged record)");
  }
  const pk = `0x${raw.toString("hex")}` as Hex;
  raw.fill(0);
  // The AAD check already ties it to the address; this catches a key stored under the wrong one by a bug.
  if (privateKeyToAccount(pk).address !== address) throw new Error("the bot key doesn't match its address");
  return pk;
}

export type TxKind = "wrap" | "unwrap" | "approve" | "withdraw_eth" | "withdraw_token";

export class Signer {
  constructor(private env: SignerEnv) {}

  get address(): Address | undefined {
    const a = kvGet(this.env.db, "bot.address");
    return a ? getAddress(a) : undefined;
  }

  get withdrawAddress(): Address | undefined {
    const a = kvGet(this.env.db, "bot.withdraw_address");
    return a ? getAddress(a) : undefined;
  }

  /**
   * Make the wallet once. Returns only the address. The withdrawal address is fixed here and
   * can afterwards only change through setWithdrawAddress (passkey plus owner approval, enforced
   * by the callers that reach it).
   */
  create(withdrawTo: string): Address {
    const w = this.checkWithdrawTarget(withdrawTo);
    const master = masterBytes(this.env);
    return tx(this.env.db, () => {
      if (this.address) throw new Error(`the bot wallet already exists (${this.address})`);
      let pk: Hex | undefined = generatePrivateKey();
      const address = privateKeyToAccount(pk).address;
      kvSet(this.env.db, "bot.key", encryptKey(master, address, pk).toString("base64"));
      pk = undefined;
      kvSet(this.env.db, "bot.address", address);
      kvSet(this.env.db, "bot.withdraw_address", w);
      return address;
    });
  }

  /** The one way the withdrawal address changes. Callers must have checked a passkey and the owner's approval. */
  setWithdrawAddress(to: string): Address {
    const w = this.checkWithdrawTarget(to);
    kvSet(this.env.db, "bot.withdraw_address", w);
    return w;
  }

  checkWithdrawTarget(to: string): Address {
    if (!isAddress(to)) throw new Error("the withdrawal address must be a 0x address");
    const a = getAddress(to);
    const bad = new Set([WETH, USDC, COW_SETTLEMENT, COW_VAULT_RELAYER, "0x0000000000000000000000000000000000000000"].map((x) => x.toLowerCase()));
    if (bad.has(a.toLowerCase())) throw new Error("the withdrawal address can't be a token or CoW contract");
    if (this.address && a === this.address) throw new Error("the withdrawal address can't be the bot itself");
    // A withdrawal there would tie the bot to the owner's watched wallets on chain.
    if (this.env.forbidden().some((f) => f.toLowerCase() === a.toLowerCase())) throw new Error("the withdrawal address can't be one of the owner's watched wallets");
    return a;
  }

  private withKey<T>(fn: (pk: Hex) => T): T {
    const address = this.address;
    const blob = kvGet(this.env.db, "bot.key");
    if (!address || !blob) throw new Error("the bot wallet isn't set up");
    return fn(decryptKey(masterBytes(this.env), address, Buffer.from(blob, "base64")));
  }

  /** Check a transaction against the allowlist; returns what it is, or throws Refused. */
  async checkTx(t: TransactionSerializableEIP1559): Promise<TxKind> {
    const self = this.address;
    const withdraw = this.withdrawAddress;
    if (!self) throw new Refused("no wallet");
    if (t.chainId !== 1) throw new Refused("not Ethereum mainnet");
    if (!t.to) throw new Refused("contract creation");
    if (t.maxFeePerGas === undefined || t.maxFeePerGas > BigInt(Math.round(this.env.maxGasGwei() * 1e9)))
      throw new Refused(`max fee above the ${this.env.maxGasGwei()} gwei cap`);
    if ((t.accessList?.length ?? 0) > 0) throw new Refused("access lists aren't used");
    const to = getAddress(t.to);
    const value = t.value ?? 0n;
    const data = t.data ?? "0x";
    const forbidden = new Set(this.env.forbidden().map((f) => f.toLowerCase()));

    if (data === "0x") {
      if (!withdraw || to !== withdraw) throw new Refused("plain ETH transfers go only to the withdrawal address");
      if (forbidden.has(to.toLowerCase())) throw new Refused("the withdrawal address is a watched wallet");
      if (value <= 0n) throw new Refused("empty transfer");
      return "withdraw_eth";
    }
    if (to === WETH) {
      try {
        const call = decodeFunctionData({ abi: wethAbi, data });
        if (call.functionName === "deposit" && value > 0n) return "wrap";
        if (call.functionName === "withdraw" && value === 0n) return "unwrap";
      } catch {
        // Not a wrap call; may still be an ERC-20 call on WETH, checked below.
      }
    }
    if (to !== WETH && to !== USDC) throw new Refused(`calls to ${to} aren't allowed`);
    if (value !== 0n) throw new Refused("token calls carry no ETH");
    let call;
    try {
      call = decodeFunctionData({ abi: erc20Abi, data });
    } catch {
      throw new Refused("unrecognised call data");
    }
    if (call.functionName === "approve") {
      const [spender, amount] = call.args;
      if (getAddress(spender) !== COW_VAULT_RELAYER) throw new Refused("approvals go only to CoW's vault relayer");
      const bal = await this.env.balanceOf(to, self);
      if (amount > bal) throw new Refused("approval above the wallet's balance");
      return "approve";
    }
    if (call.functionName === "transfer") {
      const [dest] = call.args;
      if (!withdraw || getAddress(dest) !== withdraw) throw new Refused("token transfers go only to the withdrawal address");
      if (forbidden.has(withdraw.toLowerCase())) throw new Refused("the withdrawal address is a watched wallet");
      return "withdraw_token";
    }
    throw new Refused(`${call.functionName} isn't allowed`);
  }

  /** Sign an allowed transaction; returns the raw signed bytes for broadcast through the node. */
  async signTx(t: TransactionSerializableEIP1559): Promise<{ kind: TxKind; raw: Hex }> {
    const kind = await this.checkTx(t);
    const raw = await this.withKey((pk) => privateKeyToAccount(pk).signTransaction({ ...t, type: "eip1559" }));
    return { kind, raw };
  }

  async checkOrder(o: CowOrder): Promise<void> {
    const self = this.address;
    if (!self) throw new Refused("no wallet");
    const sell = getAddress(o.sellToken);
    const buy = getAddress(o.buyToken);
    const pair = (sell === WETH && buy === USDC) || (sell === USDC && buy === WETH);
    if (!pair) throw new Refused("orders trade only WETH against USDC");
    if (getAddress(o.receiver) !== self) throw new Refused("orders pay only this wallet");
    if (o.kind !== "sell") throw new Refused("only sell orders");
    if (o.partiallyFillable) throw new Refused("no partially fillable orders");
    if (o.feeAmount !== 0n) throw new Refused("fees are taken from the price, not signed separately");
    if (o.sellTokenBalance !== "erc20" || o.buyTokenBalance !== "erc20") throw new Refused("plain ERC-20 balances only");
    if (o.sellAmount <= 0n || o.buyAmount <= 0n) throw new Refused("empty order");
    const nowS = Math.floor((this.env.now?.() ?? Date.now()) / 1000);
    if (o.validTo > nowS + MAX_ORDER_TTL_S) throw new Refused("order valid for too long");
    if (o.sellAmount > (await this.env.balanceOf(sell, self))) throw new Refused("order sells more than the balance");
    // The floor: what the oracle says the sell side is worth, less the allowed deviation.
    const p = await this.env.ethUsd();
    if (!(p > 0)) throw new Refused("no oracle price");
    const sellUsd = sell === WETH ? (Number(o.sellAmount) / 1e18) * p : Number(o.sellAmount) / 1e6;
    const buyUsd = buy === WETH ? (Number(o.buyAmount) / 1e18) * p : Number(o.buyAmount) / 1e6;
    if (buyUsd < sellUsd * (1 - MAX_PRICE_DEVIATION)) throw new Refused(`order price is more than ${MAX_PRICE_DEVIATION * 100}% below the oracle`);
  }

  async signOrder(o: CowOrder): Promise<Hex> {
    await this.checkOrder(o);
    return this.withKey((pk) =>
      privateKeyToAccount(pk).signTypedData({ domain: COW_DOMAIN, types: COW_ORDER_TYPES, primaryType: "Order", message: o }),
    );
  }

  /** Cancelling this wallet's own orders moves nothing, but each uid must be one of its own. */
  async signCancellation(orderUids: Hex[]): Promise<Hex> {
    const self = this.address;
    if (!self) throw new Refused("no wallet");
    // A CoW order uid is digest (32 bytes) + owner (20) + validTo (4).
    for (const u of orderUids) {
      if (!/^0x[0-9a-fA-F]{112}$/.test(u) || getAddress(`0x${u.slice(66, 106)}`) !== self) throw new Refused("not one of this wallet's orders");
    }
    return this.withKey((pk) =>
      privateKeyToAccount(pk).signTypedData({ domain: COW_DOMAIN, types: COW_CANCEL_TYPES, primaryType: "OrderCancellations", message: { orderUids } }),
    );
  }

  get exported(): boolean {
    return !!kvGet(this.env.db, "bot.key_exported");
  }

  /**
   * The private key, once ever, for the owner's offline backup. Only the passkey-checked export
   * page calls this; the flag is set before the key is read, so a crash can't make it twice.
   */
  exportOnce(): Hex {
    const claimed = tx(this.env.db, () => {
      if (kvGet(this.env.db, "bot.key_exported")) return false;
      kvSet(this.env.db, "bot.key_exported", String(this.env.now?.() ?? Date.now()));
      return true;
    });
    if (!claimed) throw new Error("the key was already exported once");
    return this.withKey((pk) => pk);
  }
}

// Builders for the transactions the bot sends; the signer still checks each one.
export const wrapData = () => encodeFunctionData({ abi: wethAbi, functionName: "deposit" });
export const unwrapData = (amount: bigint) => encodeFunctionData({ abi: wethAbi, functionName: "withdraw", args: [amount] });
export const approveData = (amount: bigint) => encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [COW_VAULT_RELAYER, amount] });
export const transferData = (to: Address, amount: bigint) => encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] });
export const APP_DATA = "{}";
export const APP_DATA_HASH = keccak256(toBytes(APP_DATA));
