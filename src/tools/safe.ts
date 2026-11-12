import { z } from "zod";
import { formatUnits, getAddress, isAddress, parseEther, parseUnits, erc20Abi, type Address } from "viem";
import { defineTool, type ToolCtx, type ToolDef } from "./types.js";
import { SafeProposer, type Proposal } from "../integrations/safe.js";
import { listWallets } from "../alerts/wallets.js";
import { kvSet } from "../db.js";

function proposerOf(ctx: ToolCtx) {
  if (!ctx.safeProposer) throw new Error("the Safe proposer isn't set up");
  if (!ctx.safeProposer.ready) throw new Error("the proposer key or its password isn't on the server yet");
  return ctx.safeProposer;
}

function safeOf(ctx: ToolCtx, who: string): { address: Address; label: string } {
  const w = listWallets(ctx.db).find((x) => x.kind === "safe" && (x.label.toLowerCase() === who.toLowerCase() || x.address.toLowerCase() === who.toLowerCase()));
  if (!w) throw new Error(`${who} isn't a watched Safe`);
  return { address: w.address, label: w.label };
}

async function resolve(ctx: ToolCtx, who: string): Promise<Address> {
  if (isAddress(who)) return getAddress(who);
  if (!ctx.chain) throw new Error("no Ethereum node");
  return (await ctx.chain.resolve(who)).address;
}

const Input = z.object({
  safe: z.string().describe("Watched Safe label or address, e.g. mysafe.eth"),
  kind: z.enum(["eth", "token"]),
  to: z.string().describe("Recipient address or ENS name (resolved once, when proposing)"),
  amount: z.string().regex(/^\d+(\.\d+)?$/).describe("Human amount, e.g. '0.5' ETH or '1200' USDC"),
  token: z.string().optional().describe("For kind token: the token contract address (or ENS)"),
  note: z.string().max(200).optional(),
});

async function build(ctx: ToolCtx, i: z.infer<typeof Input>): Promise<{ p: Proposal; summary: string }> {
  const safe = safeOf(ctx, i.safe);
  const to = await resolve(ctx, i.to);
  let p: Proposal, what: string;
  if (i.kind === "eth") {
    p = SafeProposer.ethTransfer(safe.address, to, parseEther(i.amount));
    what = `${i.amount} ETH`;
  } else {
    if (!i.token || !ctx.chain) throw new Error("kind token needs token");
    const token = await resolve(ctx, i.token);
    const [decimals, symbol] = await Promise.all([
      ctx.chain.client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
      ctx.chain.client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }).catch(() => "token"),
    ]);
    const amount = parseUnits(i.amount, Number(decimals));
    p = SafeProposer.tokenTransfer(safe.address, token, to, amount);
    what = `${formatUnits(amount, Number(decimals))} ${symbol} (${token})`;
  }
  SafeProposer.check(p);
  const toLabel = i.to === to ? to : `${i.to} (${to})`;
  return {
    p,
    summary: `PROPOSE to ${safe.label}'s queue: send ${what} to ${toLabel}${i.note ? `\nNote: ${i.note}` : ""}\nThis only adds it to the queue. It moves nothing until enough owners sign it in the Safe app.`,
  };
}

const safePropose = defineTool({
  name: "safe_propose",
  description:
    "Propose a transfer from one of the owner's Safes (ETH or an ERC-20) into the Safe's transaction queue, using Mormo's proposer key. Proposing moves nothing: owners still review and sign in the Safe app, and the Safe's threshold applies. Always needs the owner's approval first. Only plain transfers: no contract calls, no calls to the Safe itself.",
  input: Input,
  confirm: () => "",
  // The real summary needs on-chain lookups (ENS, token decimals), so it's built in needsApproval.
  needsApproval: async (i, ctx) => {
    const { summary } = await build(ctx, i);
    (i as { __summary?: string }).__summary = summary;
    return true;
  },
  async run(i, ctx) {
    const { p } = await build(ctx, i);
    const r = await proposerOf(ctx).propose(p, `Mormo${i.note ? `: ${i.note}` : ""}`.slice(0, 200));
    // So the queue watcher reports this as ours instead of an unknown proposal.
    kvSet(ctx.db, `wallets.own_proposal.${r.safeTxHash.toLowerCase()}`, String(ctx.now()));
    return {
      proposed: true,
      nonce: r.nonce.toString(),
      safe_tx_hash: r.safeTxHash,
      sign_in_safe_app: `https://app.safe.global/transactions/tx?safe=eth:${p.safe}&id=multisig_${p.safe}_${r.safeTxHash}`,
    };
  },
});

const safeProposerStatus = defineTool({
  name: "safe_proposer_status",
  description: "Whether Mormo's Safe proposer key is set up and registered as a proposer (delegate) on a Safe.",
  input: z.object({ safe: z.string().default("mysafe.eth") }),
  async run(i, ctx) {
    if (!ctx.safeProposer) return { configured: false };
    if (!ctx.safeProposer.ready) return { configured: true, key_on_server: false };
    const safe = safeOf(ctx, i.safe);
    const addr = ctx.safeProposer.address();
    return { configured: true, key_on_server: true, proposer: addr, safe: safe.label, registered: await ctx.safeProposer.isDelegate(safe.address, addr) };
  },
});

export const SAFE_TOOLS: ToolDef[] = [safePropose, safeProposerStatus] as ToolDef[];
