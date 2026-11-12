import { z } from "zod";
import { erc20Abi, formatUnits, getAddress, isAddress, parseEther, parseUnits, type Address } from "viem";
import { defineTool, type ToolCtx, type ToolDef } from "./types.js";
import { buildEnvelope, checkProposal, ethTransfer, tokenTransfer, type Proposal } from "../integrations/safe.js";
import { listWallets } from "../alerts/wallets.js";
import { kvSet } from "../db.js";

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
  to: z.string().describe("Recipient address, ENS name, or 'coinbase' for the owner's Coinbase deposit address for that asset (resolved now and shown in the approval)"),
  amount: z.string().regex(/^\d+(\.\d+)?$/).describe("Human amount, e.g. '0.5' ETH or '1200' USDC"),
  token: z.string().optional().describe("For kind token: the token contract address (or ENS)"),
  note: z.string().max(160).optional().describe("Short reason, shown as the proposal's description in Callisto"),
  nonce: z.number().int().min(0).optional().describe("Only if the owner says to queue behind other proposals; default is the Safe's current nonce"),
  /** Set internally when 'to' was Coinbase: which asset's deposit address to pin after approval. */
  __coinbase_asset: z.string().optional(),
});

/** Token symbols come from arbitrary contracts: keep them short and plain so they can't spoof the approval text. */
const cleanSymbol = (s: unknown) => String(s).replace(/[^A-Za-z0-9.$_-]/g, "").slice(0, 12) || "token";

async function build(ctx: ToolCtx, i: z.infer<typeof Input>): Promise<{ p: Proposal; what: string; safeLabel: string; toLabel: string; coinbase?: { asset: string; firstUse: boolean } }> {
  const safe = safeOf(ctx, i.safe);
  let token: Address | undefined, decimals = 18, symbol = "ETH";
  if (i.kind === "token") {
    if (!i.token || !ctx.chain) throw new Error("kind token needs token");
    token = await resolve(ctx, i.token);
    [decimals, symbol] = await Promise.all([
      ctx.chain.client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }).then(Number),
      ctx.chain.client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }).then(cleanSymbol).catch(() => "token"),
    ]);
  }
  let to: Address;
  let coinbase: { asset: string; firstUse: boolean } | undefined;
  if (i.to.trim().toLowerCase() === "coinbase") {
    if (!ctx.coinbase?.configured) throw new Error("Coinbase isn't connected");
    const d = await ctx.coinbase.depositAddress(symbol);
    to = d.address;
    coinbase = { asset: symbol, firstUse: d.firstUse };
  } else to = await resolve(ctx, i.to);
  let p: Proposal, what: string;
  if (i.kind === "eth") {
    p = ethTransfer(safe.address, to, parseEther(i.amount));
    what = `${i.amount} ETH`;
  } else {
    const amount = parseUnits(i.amount, decimals);
    p = tokenTransfer(safe.address, token!, to, amount);
    what = `${formatUnits(amount, decimals)} ${symbol} (token ${token})`;
  }
  checkProposal(p);
  const toLabel = coinbase
    ? `your Coinbase ${coinbase.asset} deposit address ${to} (from Coinbase's API${coinbase.firstUse ? "; first use, so Mormo will remember it and refuse if it ever changes. Check it matches Receive → " + coinbase.asset + " → Ethereum in the Coinbase app" : ", same as the one used before"})`
    : i.to === to
      ? to
      : `${i.to} = ${to}`;
  return { p, what, safeLabel: safe.label, toLabel, coinbase };
}

/** For token transfers the recipient is in the calldata, not p.to: take it from what build resolved. */
async function buildRecipient(ctx: ToolCtx, i: z.infer<typeof Input>, b: { coinbase?: { asset: string } }): Promise<Address> {
  if (b.coinbase && ctx.coinbase) return (await ctx.coinbase.depositAddress(b.coinbase.asset)).address;
  return resolve(ctx, i.to);
}

const safePropose = defineTool({
  name: "safe_propose",
  description:
    "Prepare a transfer (ETH or an ERC-20) from one of the owner's Safes as a Callisto proposal envelope: Mormo sends it to the owner as a file plus a paste-able line, and saves it in the vault under safe/. The owner imports it in Callisto, which re-verifies it, simulates it and collects owner signatures. Nothing is signed or sent by Mormo. Always needs the owner's approval first. Plain transfers only: no contract calls, and nothing that calls the Safe's own functions (a plain ETH self-send to the Safe, the owner's usual test transaction, is fine).",
  input: Input,
  confirm: () => "",
  needsApproval: async (i, ctx) => {
    const b = await build(ctx, i);
    // Pin what was shown: resolved addresses and the nonce are written back into the stored
    // action, so a name repointed during the approval window can't change the recipient.
    const resolvedTo = i.kind === "eth" ? b.p.to : await buildRecipient(ctx, i, b);
    const resolvedToken = i.token ? await resolve(ctx, i.token) : undefined;
    const nonce =
      i.nonce ??
      Number(
        await ctx.chain!.client.readContract({
          address: safeOf(ctx, i.safe).address,
          abi: [{ type: "function", name: "nonce", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }],
          functionName: "nonce",
        }),
      );
    Object.assign(i, { to: resolvedTo, token: resolvedToken, nonce, __coinbase_asset: b.coinbase?.asset });
    (i as { __summary?: string }).__summary =
      `PREPARE a ${b.safeLabel} transfer for Callisto (Safe nonce ${nonce}): send ${b.what} to ${b.toLabel}${i.note ? `\nNote: ${i.note.replace(/[\r\n]+/g, " ")}` : ""}\n` +
      `You'll get a proposal to import in Callisto, where it's simulated and signed. Nothing moves until enough owners sign and you execute it.`;
    return true;
  },
  async run(i, ctx) {
    if (!ctx.chain) throw new Error("no Ethereum node");
    if (i.__coinbase_asset && ctx.coinbase) {
      // Approved: remember this Coinbase address, or make sure it's still the remembered one.
      const pin = ctx.coinbase.pinned(i.__coinbase_asset);
      if (pin && pin.toLowerCase() !== i.to.toLowerCase()) throw new Error("the Coinbase deposit address changed since this was approved; not preparing it");
      if (!pin) ctx.coinbase.pin(i.__coinbase_asset, getAddress(i.to));
    }
    const b = await build(ctx, i);
    const description = `Mormo: ${b.what} to ${b.toLabel}${i.note ? `. ${i.note}` : ""}`;
    const { envelope, text } = await buildEnvelope(ctx.chain, b.p, description, i.nonce !== undefined ? BigInt(i.nonce) : undefined);
    const file = `${b.safeLabel.replace(/[^a-z0-9]+/gi, "-")}-nonce${envelope.safe_nonce}-${envelope.safe_tx_hash.slice(2, 10)}.json`;
    const json = JSON.stringify(envelope, null, 2);
    if (ctx.vault) ctx.vault.write(`safe/${file}`, json);
    await ctx.sendToOwner(`Safe proposal for Callisto (${b.safeLabel}, nonce ${envelope.safe_nonce}). Import the file, or paste:\n${text}`, [{ filename: file, data: Buffer.from(json) }]);
    // Lets the wallet watcher recognise this execution as the one the owner asked for.
    kvSet(ctx.db, `wallets.own_proposal.${envelope.safe_tx_hash.toLowerCase()}`, String(ctx.now()));
    return {
      prepared: true,
      nonce: envelope.safe_nonce,
      safe_tx_hash: envelope.safe_tx_hash,
      vault_path: ctx.vault ? `safe/${file}` : null,
      note: "Delivered to the owner as its own message with the file and paste line. Don't repeat the base64; just say it's ready to import in Callisto.",
    };
  },
});

export const SAFE_TOOLS: ToolDef[] = [safePropose] as ToolDef[];
