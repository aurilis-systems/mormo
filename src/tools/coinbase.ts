import { z } from "zod";
import { getAddress, isAddress } from "viem";
import { defineTool, untrusted, type ToolCtx, type ToolDef } from "./types.js";

function cb(ctx: ToolCtx) {
  if (!ctx.coinbase?.configured) throw new Error("Coinbase isn't connected (the owner adds a View-only API key; see docs/setup.md)");
  return ctx.coinbase;
}

const coinbaseBalances = defineTool({
  name: "coinbase_balances",
  description: "The owner's Coinbase balances (non-zero), with USD values from Coinbase's spot prices, largest first. Read-only: Mormo's Coinbase key can't trade or move funds.",
  input: z.object({}),
  readsPrivateData: true,
  async run(_i, ctx) {
    const rows = await cb(ctx).balances();
    return untrusted("coinbase", { balances: rows, total_usd: Math.round(rows.reduce((s, r) => s + (r.usd ?? 0), 0) * 100) / 100 });
  },
});

const coinbaseDeposit = defineTool({
  name: "coinbase_deposit_address",
  description: "The owner's Coinbase deposit address on Ethereum mainnet for an asset (ETH, USDC, ...), and whether it matches the one Mormo remembered. To send there from a Safe, use safe_propose with to: 'coinbase'.",
  input: z.object({ asset: z.string().regex(/^[A-Za-z0-9]{2,10}$/).default("ETH") }),
  readsPrivateData: true,
  async run(i, ctx) {
    const c = cb(ctx);
    const live = await c.liveDepositAddress(i.asset);
    const pin = c.pinned(i.asset);
    return { asset: i.asset.toUpperCase(), network: "ethereum", address: live, remembered: pin ?? null, matches: pin ? pin.toLowerCase() === live.toLowerCase() : null };
  },
});

const coinbaseRepin = defineTool({
  name: "coinbase_repin",
  description: "When Coinbase reports a new deposit address for an asset (Mormo refuses to use a changed one), accept it after the owner has checked it in the Coinbase app. Always needs their approval.",
  input: z.object({ asset: z.string().regex(/^[A-Za-z0-9]{2,10}$/), address: z.string() }),
  confirm: (i, ctx) =>
    `Use ${i.address} as your Coinbase ${i.asset.toUpperCase()} deposit address from now on (replacing ${ctx.coinbase?.pinned(i.asset) ?? "nothing remembered"}). Check it matches Coinbase app → Receive → ${i.asset.toUpperCase()} → Ethereum before approving.`,
  async run(i, ctx) {
    if (!isAddress(i.address)) throw new Error("not an address");
    const c = cb(ctx);
    const live = await c.liveDepositAddress(i.asset);
    if (live.toLowerCase() !== i.address.toLowerCase()) throw new Error(`Coinbase's API now says ${live}, not ${i.address}; not changing anything`);
    c.pin(i.asset, getAddress(i.address));
    return { asset: i.asset.toUpperCase(), address: getAddress(i.address) };
  },
});

export const COINBASE_TOOLS: ToolDef[] = [coinbaseBalances, coinbaseDeposit, coinbaseRepin] as ToolDef[];
