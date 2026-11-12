import { z } from "zod";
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
  description: "The owner's Coinbase deposit address on Ethereum mainnet for an asset (ETH, USDC, ...), and the one last used for a proposal (Coinbase rotates them; older ones keep working). To send there from a Safe, use safe_propose with to: 'coinbase'.",
  input: z.object({ asset: z.string().regex(/^[A-Za-z0-9]{2,10}$/).default("ETH") }),
  readsPrivateData: true,
  async run(i, ctx) {
    const c = cb(ctx);
    const live = await c.liveDepositAddress(i.asset);
    const pin = c.pinned(i.asset);
    return { asset: i.asset.toUpperCase(), network: "ethereum", address: live, last_used: pin ?? null };
  },
});

export const COINBASE_TOOLS: ToolDef[] = [coinbaseBalances, coinbaseDeposit] as ToolDef[];
