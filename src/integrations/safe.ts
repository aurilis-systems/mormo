import { existsSync } from "node:fs";
import { encodeFunctionData, erc20Abi, getAddress, parseAbi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type Config, readSecret, secretPath } from "../config.js";
import type { Chain } from "./chain.js";
import { decryptKeystore } from "./keystore.js";

// Propose-only access to the owner's Safe. Mormo holds a delegate ("proposer") key:
// the Safe Transaction Service accepts its proposals into the queue, but its signature
// is never a confirmation (the service only records confirmations from owners), so the
// Safe's own threshold of owner signatures still decides everything.
//
// Hard limits, in code: CALL only (never DELEGATECALL), and never a call to the Safe
// itself, so Mormo can't even propose an owner, threshold, module or guard change.
// The keystore is decrypted only for the instant of signing.

const SAFE_ABI = parseAbi([
  "function nonce() view returns (uint256)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)",
  "function isOwner(address owner) view returns (bool)",
]);
const ZERO = "0x0000000000000000000000000000000000000000" as Address;

export interface SafeProposerConfig {
  keystore_file: string;
  password_file: string;
  api: string;
  api_key_file?: string;
}

export interface Proposal {
  safe: Address;
  to: Address;
  value: bigint;
  data: Hex;
}

export class SafeProposer {
  constructor(
    private cfg: Config,
    private c: SafeProposerConfig,
    private chain: Chain,
  ) {}

  get ready(): boolean {
    return existsSync(secretPath(this.cfg, this.c.keystore_file)) && existsSync(secretPath(this.cfg, this.c.password_file));
  }

  /** The proposer's address, without decrypting (keystores may omit it, so fall back to decrypting once). */
  address(): Address {
    const ks = JSON.parse(readSecret(this.cfg, this.c.keystore_file)) as { address?: string };
    if (ks.address) return getAddress(`0x${ks.address.replace(/^0x/, "")}`);
    return privateKeyToAccount(decryptKeystore(readSecret(this.cfg, this.c.keystore_file), readSecret(this.cfg, this.c.password_file))).address;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { Accept: "application/json", "Content-Type": "application/json" };
    if (this.c.api_key_file && existsSync(secretPath(this.cfg, this.c.api_key_file))) h.Authorization = `Bearer ${readSecret(this.cfg, this.c.api_key_file)}`;
    return h;
  }

  private async api<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(this.c.api + path, { ...init, headers: this.headers(), signal: AbortSignal.timeout(20_000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`Safe service ${res.status}: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  async isDelegate(safe: Address, delegate: Address): Promise<boolean> {
    const r = await this.api<{ count: number }>(`/api/v2/delegates/?safe=${safe}&delegate=${delegate}`);
    return r.count > 0;
  }

  /** One past the highest queued nonce, or the Safe's own nonce if nothing is queued (as Safe's SDK does). */
  async nextNonce(safe: Address): Promise<bigint> {
    const onchain = await this.chain.client.readContract({ address: safe, abi: SAFE_ABI, functionName: "nonce" });
    const r = await this.api<{ results: { nonce: number | string }[] }>(`/api/v2/safes/${safe}/multisig-transactions/?executed=false&nonce__gte=${onchain}&ordering=-nonce&limit=1`);
    const top = r.results[0];
    return top ? BigInt(top.nonce) + 1n : onchain;
  }

  static ethTransfer(safe: Address, to: Address, wei: bigint): Proposal {
    return { safe, to, value: wei, data: "0x" };
  }

  static tokenTransfer(safe: Address, token: Address, to: Address, amount: bigint): Proposal {
    return { safe, to: token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] }) };
  }

  /** Refuses anything outside the hard limits. */
  static check(p: Proposal): void {
    if (getAddress(p.to) === getAddress(p.safe)) throw new Error("Mormo can't propose calls to the Safe itself (owner, threshold, module or guard changes)");
    if (getAddress(p.to) === ZERO) throw new Error("refusing to send to the zero address");
  }

  async propose(p: Proposal, origin: string): Promise<{ safeTxHash: Hex; nonce: bigint; proposer: Address }> {
    SafeProposer.check(p);
    const nonce = await this.nextNonce(p.safe);
    // The Safe contract computes the hash itself, so there's no room for an EIP-712 mismatch.
    const safeTxHash = await this.chain.client.readContract({
      address: p.safe,
      abi: SAFE_ABI,
      functionName: "getTransactionHash",
      args: [p.to, p.value, p.data, 0, 0n, 0n, 0n, ZERO, ZERO, nonce],
    });
    let key: Hex | undefined = decryptKeystore(readSecret(this.cfg, this.c.keystore_file), readSecret(this.cfg, this.c.password_file));
    const account = privateKeyToAccount(key);
    key = undefined;
    if (await this.chain.client.readContract({ address: p.safe, abi: SAFE_ABI, functionName: "isOwner", args: [account.address] }))
      throw new Error("the proposer key is a Safe owner; it must be a separate delegate key");
    if (!(await this.isDelegate(p.safe, account.address))) throw new Error(`${account.address} isn't registered as a proposer for this Safe yet`);
    const signature = await account.sign({ hash: safeTxHash });
    await this.api(`/api/v2/safes/${p.safe}/multisig-transactions/`, {
      method: "POST",
      body: JSON.stringify({
        to: getAddress(p.to),
        value: p.value.toString(),
        data: p.data === "0x" ? null : p.data,
        operation: 0,
        safeTxGas: "0",
        baseGas: "0",
        gasPrice: "0",
        gasToken: ZERO,
        refundReceiver: ZERO,
        nonce: nonce.toString(),
        contractTransactionHash: safeTxHash,
        sender: account.address,
        signature,
        origin,
      }),
    });
    return { safeTxHash, nonce, proposer: account.address };
  }
}
