import { z } from "zod";
import { defineTool, untrusted, type ToolCtx, type ToolDef } from "./types.js";

// The self-custody trading bot. bot_status only reads. bot_control's start, withdraw, setup,
// enrollment link and withdrawal-address change wait for the owner's approval code; pause and
// kill don't, since they only ever make the bot safer. The private key is never reachable here.

function rt(ctx: ToolCtx) {
  if (!ctx.bot) throw new Error("the trading bot is off: it needs [bot] enabled = true and the Ethereum node (chain.rpc_url)");
  return ctx.bot;
}

const botStatus = defineTool({
  name: "bot_status",
  description:
    "The self-custody ETH/USDC trading bot: status (setup/ready/running/paused/stopped/killed), its wallet address, balances, position, the current run's P&L vs holding ETH, fees, gas, recent trades, limits, and the dashboard link. Read-only.",
  input: z.object({}),
  readsPrivateData: true,
  async run(_i, ctx) {
    const r = rt(ctx);
    const snap = await r.bot.snapshot();
    // CoW and node error text can land in last_error and trade fields, so it's all wrapped.
    return untrusted("trading bot", {
      ...snap,
      address: r.signer.address ?? null,
      withdraw_address: r.signer.withdrawAddress ?? null,
      passkeys_enrolled: r.passkeys.enrolled,
      key_exported: r.signer.exported,
      recent_trades: r.bot.trades(10),
      dashboard: r.signer.address ? r.dashboardLink() : null,
    });
  },
});

const Input = z.object({
  action: z.enum(["setup", "start", "pause", "kill", "withdraw", "passkey_link", "confirm_withdraw_address"]),
  withdraw_address: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional().describe("For setup: the one address withdrawals may ever go to (0x only, not ENS)"),
  hours: z.number().min(1).max(72).optional().describe("For start: run length, default 24"),
  change_id: z.string().regex(/^[0-9a-f]{12}$/).optional().describe("For confirm_withdraw_address: the id from the passkey-confirmed change"),
});

const SAFE_ACTIONS = new Set(["pause", "kill"]);

const botControl = defineTool({
  name: "bot_control",
  description:
    "Control the trading bot. setup (needs withdraw_address; makes a fresh wallet, texts the owner a passkey link), start (real-money run, default 24h), pause, kill (cancel orders, sell to USDC), withdraw (everything to the fixed withdrawal address), passkey_link (text a new passkey enrollment link), confirm_withdraw_address (apply a change the owner already confirmed with a passkey on the dashboard). Everything except pause and kill waits for the owner's approval.",
  input: Input,
  needsApproval: async (i) => !SAFE_ACTIONS.has(i.action),
  confirm: (i, ctx) => {
    const r = ctx.bot;
    const to = r?.signer.withdrawAddress ?? "(not set)";
    switch (i.action) {
      case "setup":
        return `Set up the trading bot: generate a fresh hot wallet, fix withdrawals to ${i.withdraw_address ?? "(missing)"} (changing it later needs your passkey and approval), add it as a watched wallet, and text you a passkey link.`;
      case "start":
        return `Start the trading bot with real money on mainnet for ${i.hours ?? 24}h (ETH/USDC via CoW, SL -2%, TP +4%, 10% daily loss limit, max 20 trades/day).`;
      case "withdraw":
        return `Withdraw everything in the bot wallet (USDC, WETH, then ETH less gas) to ${to}.`;
      case "passkey_link":
        return "Text you a one-time link to register another passkey for the bot's controls (export, withdraw, start).";
      case "confirm_withdraw_address":
        return `Change the bot's withdrawal address (passkey-confirmed change ${i.change_id ?? "?"}) from ${to}.`;
      default:
        return `Trading bot: ${i.action}.`;
    }
  },
  async run(i, ctx) {
    const r = rt(ctx);
    switch (i.action) {
      case "setup": {
        if (!i.withdraw_address) throw new Error("setup needs withdraw_address");
        const out = await r.setup(i.withdraw_address);
        return { ...out, note: "Passkey enrollment link texted to the owner. The bot is idle until it's funded and the owner presses Start.", dashboard: r.dashboardLink() };
      }
      case "start":
        return { message: await r.bot.start(i.hours) };
      case "pause":
        return { message: await r.bot.pause("paused by Mormo") };
      case "kill":
        return { message: await r.bot.kill("kill switch (Mormo)") };
      case "withdraw":
        return { message: await r.bot.withdraw() };
      case "passkey_link":
        await r.sendEnrollLink();
        return { message: "Enrollment link texted to the owner." };
      case "confirm_withdraw_address": {
        if (!i.change_id) throw new Error("confirm_withdraw_address needs change_id");
        return { message: `Withdrawal address is now ${r.confirmWithdrawChange(i.change_id)}.` };
      }
    }
  },
});

export const BOT_TOOLS: ToolDef[] = [botStatus, botControl] as ToolDef[];
