import { z } from "zod";
import { defineTool, type ToolDef } from "./types.js";

// The owner's app sign-in (src/app.ts). A passkey opens every private page, so a new one waits
// for the owner's approval code, runs only in a turn the owner's own message started, and the
// enrollment link goes straight to the owner, never to the model.

const appPasskeyLink = defineTool({
  name: "app_passkey_link",
  description:
    "Text the owner a one-time, 15-minute link to register a passkey for signing in to their private Mormo app at the pages host (home, ops, work, library, money). Use when the owner can't sign in or asks to add a device. The link is never shown to you. Passkeys already registered for the trading bot also work.",
  input: z.object({}),
  needsApproval: async () => true,
  // Never from an event, task or mail-driven turn: only when the owner asked in their own message.
  ownerOnly: true,
  confirm: () => "Text you a one-time, 15-minute link to register a passkey for signing in to your Mormo app. Anyone with the passkey can read all your private pages.",
  async run(_i, ctx) {
    if (!ctx.app) throw new Error("the app isn't set up");
    await ctx.sendToOwner(`🔑 Register a passkey for your Mormo app (one-time link, 15 minutes): ${ctx.app.enrollLink()}`, []);
    return { message: "Passkey link texted to the owner." };
  },
});

export const APP_TOOLS: ToolDef[] = [appPasskeyLink] as ToolDef[];
