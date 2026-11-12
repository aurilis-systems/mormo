import { encodeFunctionData, erc20Abi, getAddress, parseAbi, type Address, type Hex } from "viem";
import type { Chain } from "./chain.js";

// Safe transactions, prepared for Callisto (the owner's own wallet, which keeps Safe
// proposals local and shares them as "envelopes" rather than using Safe's service).
// Mormo builds the envelope; the owner imports it in Callisto, which recomputes the
// safeTxHash from the fields, simulates it, and collects owner signatures. Mormo holds
// no key and signs nothing.
//
// Hard limits, in code: CALL only (never DELEGATECALL), and never a call to the Safe
// itself with calldata, so Mormo can't prepare an owner, threshold, module or guard change
// (a plain ETH self-send, with no calldata, is fine).

const SAFE_ABI = parseAbi([
  "function nonce() view returns (uint256)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)",
]);
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const ENVELOPE_PREFIX = "callisto-safe-proposal-v1:";

export interface Proposal {
  safe: Address;
  to: Address;
  value: bigint;
  data: Hex;
}

/** Callisto's portable proposal (internal/safe/envelope.go, version 1). */
export interface CallistoEnvelope {
  version: 1;
  safe: string;
  chain_id: number;
  to: string;
  value: string;
  data: string;
  operation: 0;
  safe_nonce: number;
  kind: "transfer";
  description: string;
  safe_tx_hash: string;
  signatures: [];
}

export function ethTransfer(safe: Address, to: Address, wei: bigint): Proposal {
  return { safe, to, value: wei, data: "0x" };
}

export function tokenTransfer(safe: Address, token: Address, to: Address, amount: bigint): Proposal {
  return { safe, to: token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] }) };
}

/**
 * Refuses anything outside the hard limits. A call to the Safe itself is allowed only with
 * empty calldata: that's a plain ETH self-send (the owner's usual test transaction), which
 * just hits receive(). Every settings change (owners, threshold, modules, guard, fallback
 * handler, upgrade) needs calldata, so all of those stay blocked.
 */
export function checkProposal(p: Proposal): void {
  if (getAddress(p.to) === getAddress(p.safe) && p.data !== "0x")
    throw new Error("Mormo can't prepare calls to the Safe's own functions (owner, threshold, module or guard changes)");
  if (getAddress(p.to) === ZERO) throw new Error("refusing to send to the zero address");
}

export async function buildEnvelope(chain: Chain, p: Proposal, description: string, nonce?: bigint): Promise<{ envelope: CallistoEnvelope; text: string }> {
  checkProposal(p);
  const n = nonce ?? (await chain.client.readContract({ address: p.safe, abi: SAFE_ABI, functionName: "nonce" }));
  // Informational in the envelope (Callisto recomputes it), but used here to recognise the execution later.
  const hash = await chain.client.readContract({
    address: p.safe,
    abi: SAFE_ABI,
    functionName: "getTransactionHash",
    args: [p.to, p.value, p.data, 0, 0n, 0n, 0n, ZERO, ZERO, n],
  });
  const envelope: CallistoEnvelope = {
    version: 1,
    safe: getAddress(p.safe),
    chain_id: 1,
    to: getAddress(p.to),
    value: p.value.toString(),
    data: p.data,
    operation: 0,
    safe_nonce: Number(n),
    kind: "transfer",
    description: description.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200),
    safe_tx_hash: hash,
    signatures: [],
  };
  return { envelope, text: ENVELOPE_PREFIX + Buffer.from(JSON.stringify(envelope)).toString("base64") };
}
