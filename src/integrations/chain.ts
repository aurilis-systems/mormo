import {
  createPublicClient,
  http,
  erc20Abi,
  formatEther,
  formatUnits,
  formatGwei,
  isAddress,
  getAddress,
  parseAbi,
  type Address,
  type Hash,
  type PublicClient,
} from "viem";
import { mainnet } from "viem/chains";
import { normalize } from "viem/ens";

// Read-only Ethereum access through the host's own Erigon node, so lookups never
// leak which addresses the owner cares about to a third-party RPC. There is no
// signer anywhere in this module, and there must never be one: wallet actions
// belong in a separate, approval-gated proposer (see docs/DESIGN.md).

const AAVE_V3_POOL: Address = "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2";
const aavePoolAbi = parseAbi([
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
]);
const MAX_UINT = 2n ** 256n - 1n;

/** Tailscale's CGNAT range, 100.64.0.0/10. */
export function isTailnetIp(host: string): boolean {
  const m = /^100\.(\d+)\.\d+\.\d+$/.exec(host);
  return !!m && Number(m[1]) >= 64 && Number(m[1]) <= 127;
}

export class Chain {
  readonly client: PublicClient;

  constructor(rpcUrl: string) {
    const u = new URL(rpcUrl);
    if (!["127.0.0.1", "localhost"].includes(u.hostname) && !isTailnetIp(u.hostname))
      throw new Error("chain.rpc_url must be the local node or a tailnet address");
    // ccipRead off: offchain ENS resolution (EIP-3668) would make this server fetch
    // gateway URLs chosen by whoever controls a name, which an injected name could aim
    // at loopback or tailnet services.
    this.client = createPublicClient({ chain: mainnet, transport: http(rpcUrl, { timeout: 20_000, retryCount: 1 }), ccipRead: false });
  }

  /** Accept a 0x address or an ENS name. */
  async resolve(who: string): Promise<{ address: Address; ens?: string }> {
    const s = who.trim();
    if (isAddress(s)) return { address: getAddress(s) };
    if (/\.[a-z]+$/i.test(s)) {
      const address = await this.client.getEnsAddress({ name: normalize(s) });
      if (!address) throw new Error(`ENS name ${s} doesn't resolve`);
      return { address, ens: s };
    }
    throw new Error(`not an address or ENS name: ${who}`);
  }

  async account(who: string) {
    const { address, ens } = await this.resolve(who);
    const [wei, nonce, code, name] = await Promise.all([
      this.client.getBalance({ address }),
      this.client.getTransactionCount({ address }),
      this.client.getCode({ address }),
      ens ? Promise.resolve(ens) : this.client.getEnsName({ address }).catch(() => null),
    ]);
    return { address, ens: name ?? null, eth: formatEther(wei), nonce, is_contract: !!code && code !== "0x" };
  }

  async tokenBalance(who: string, token: string) {
    const { address } = await this.resolve(who);
    const t = (await this.resolve(token)).address;
    const [raw, decimals, symbol] = await Promise.all([
      this.client.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [address] }),
      this.client.readContract({ address: t, abi: erc20Abi, functionName: "decimals" }),
      this.client.readContract({ address: t, abi: erc20Abi, functionName: "symbol" }).catch(() => "?"),
    ]);
    return { address, token: t, symbol, balance: formatUnits(raw, decimals), raw: raw.toString(), decimals };
  }

  async tx(hash: string) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("not a transaction hash");
    const h = hash as Hash;
    const tx = await this.client.getTransaction({ hash: h }).catch(() => null);
    if (!tx) return { hash, found: false, note: "Not found on this node: not broadcast, dropped, or not yet propagated." };
    if (tx.blockNumber === null) return { hash, found: true, status: "pending", from: tx.from, to: tx.to, eth: formatEther(tx.value), nonce: tx.nonce };
    const [receipt, head] = await Promise.all([this.client.getTransactionReceipt({ hash: h }), this.client.getBlockNumber()]);
    const block = await this.client.getBlock({ blockNumber: receipt.blockNumber });
    return {
      hash,
      found: true,
      status: receipt.status,
      block: Number(receipt.blockNumber),
      confirmations: Number(head - receipt.blockNumber) + 1,
      time: new Date(Number(block.timestamp) * 1000).toISOString(),
      from: tx.from,
      to: tx.to,
      eth: formatEther(tx.value),
      gas_used: receipt.gasUsed.toString(),
      fee_eth: formatEther(receipt.gasUsed * receipt.effectiveGasPrice),
      logs: receipt.logs.length,
    };
  }

  async gas() {
    const [block, fees] = await Promise.all([this.client.getBlock(), this.client.estimateFeesPerGas()]);
    return {
      block: Number(block.number),
      block_time: new Date(Number(block.timestamp) * 1000).toISOString(),
      base_fee_gwei: block.baseFeePerGas !== null ? formatGwei(block.baseFeePerGas) : null,
      suggested_max_fee_gwei: formatGwei(fees.maxFeePerGas),
      suggested_priority_fee_gwei: formatGwei(fees.maxPriorityFeePerGas),
    };
  }

  async aaveHealth(who: string) {
    const { address } = await this.resolve(who);
    const [collateral, debt, , , , hf] = await this.client.readContract({
      address: AAVE_V3_POOL,
      abi: aavePoolAbi,
      functionName: "getUserAccountData",
      args: [address],
    });
    return {
      address,
      collateral_usd: formatUnits(collateral, 8),
      debt_usd: formatUnits(debt, 8),
      health_factor: hf === MAX_UINT ? null : formatUnits(hf, 18),
      note: hf === MAX_UINT ? "no active borrow" : undefined,
    };
  }
}
