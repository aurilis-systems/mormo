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

async function build(ctx: ToolCtx, i: z.infer<typeof Input>): Promise<{ p: Proposal; what: string; safeLabel: string; toLabel: string; to: Address; coinbase?: { asset: string; changed: boolean; previous?: Address } }> {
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
  let coinbase: { asset: string; changed: boolean; previous?: Address } | undefined;
  if (i.to.trim().toLowerCase() === "coinbase") {
    if (!ctx.coinbase?.configured) throw new Error("Coinbase isn't connected");
    // Which Coinbase account a token goes to is decided by its contract address, not by the
    // symbol the contract reports (any contract can call itself "USDC").
    const COINBASE_TOKENS: Record<string, string> = {
      "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": "USDC",
      "0xdac17f958d2ee523a2206206994597c13d831ec7": "USDT",
      "0x6b175474e89094c44da98b954eedeac495271d0f": "DAI",
      "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf": "CBBTC",
      "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599": "WBTC",
      "0x514910771af9ca656af840dff83e8264ecf986ca": "LINK",
      "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984": "UNI",
      "0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9": "AAVE",
    };
    const asset = i.kind === "eth" ? "ETH" : COINBASE_TOKENS[token!.toLowerCase()];
    if (!asset) throw new Error(`no Coinbase mapping for token ${token}; send to a deposit address instead`);
    const d = await ctx.coinbase.depositAddress(asset);
    to = d.address;
    coinbase = { asset, changed: d.changed, previous: d.previous };
  } else to = await resolve(ctx, i.to);
  // The trading bot's hot wallet must never be linked on chain to the owner's Safes.
  const bot = ctx.bot?.signer.address;
  if (bot && to.toLowerCase() === bot.toLowerCase()) throw new Error("the trading bot's wallet can't be funded from a watched Safe (it would link them on chain); fund it from an exchange");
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
    ? `your Coinbase ${coinbase.asset} deposit address ${to} (newest Ethereum address of your ${coinbase.asset} Wallet, from Coinbase's API${coinbase.changed ? `; Coinbase has rotated it since last time (${coinbase.previous})` : ""})`
    : i.to === to
      ? to
      : `${i.to} = ${to}`;
  return { p, what, safeLabel: safe.label, toLabel, to, coinbase };
}

const safePropose = defineTool({
  name: "safe_propose",
  description:
    "Prepare a transfer (ETH or an ERC-20) from one of the owner's Safes as a Callisto proposal envelope: Mormo sends it to the owner as a file plus a paste-able line, and saves it in the vault under safe/. The owner imports it in Callisto, which re-verifies it, simulates it and collects owner signatures. Nothing is signed or sent by Mormo. Always needs the owner's approval first. Self-sends are supported and are the owner's usual test: 'a self send' or 'send X from mysafe to itself' means to is the Safe's own address or name (e.g. safe: mysafe.eth, to: mysafe.eth), kind eth. What's refused is contract calls, including calls to the Safe's own admin functions (owners, threshold, modules), never a plain ETH self-send.",
  input: Input,
  confirm: () => "",
  needsApproval: async (i, ctx) => {
    const b = await build(ctx, i);
    // Pin what was shown: resolved addresses and the nonce are written back into the stored
    // action, so a name repointed during the approval window can't change the recipient.
    // The recipient the approval shows, as resolved once in build(): never fetched a second time.
    const resolvedTo = b.to;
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
    // Remember the Coinbase address used, so the next approval can say if Coinbase rotated it.
    if (i.__coinbase_asset && ctx.coinbase) ctx.coinbase.pin(i.__coinbase_asset, getAddress(i.to));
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
