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

// A password opens the same pages as a passkey, so setting one is gated the same way. The
// password itself is typed only into the linked form; the model never sees it or the link.
const appPasswordLink = defineTool({
  name: "app_password_link",
  description:
    "Text the owner a one-time, tailnet-only, 15-minute link to set (or replace) a username and password for signing in to their private Mormo app, for when a passkey won't work. The owner types the password only into that form, never in chat; never ask for it. Setting a new one ends every password session. The link is never shown to you.",
  input: z.object({}),
  needsApproval: async () => true,
  ownerOnly: true,
  confirm: () => "Text you a one-time, 15-minute link to set a password for signing in to your Mormo app. Anyone with the password can read all your private pages; every password sign-in will alert you.",
  async run(_i, ctx) {
    if (!ctx.app?.password) throw new Error("the app isn't set up");
    const url = ctx.app.password.link();
    try {
      await ctx.sendToOwner(`🔑 Set a password for your Mormo app (one use, tailnet only, expires in 15 minutes): ${url}`, []);
    } catch {
      // A fixed message, so a send error can't carry the link into the tool result.
      throw new Error("couldn't send the link to the owner; try again in a minute");
    }
    return { message: "Password link texted to the owner. You'll see an alert once it's set." };
  },
});

// Turning it off only takes access away, so it needs no code; still only on the owner's own word.
const appPasswordOff = defineTool({
  name: "app_password_off",
  description:
    "Turn off username and password sign-in to the owner's Mormo app: deletes the stored password hash and signs out every password session. Passkeys keep working. Use when the owner asks, e.g. after an unexpected password sign-in alert. app_password_link turns it back on with a new password.",
  input: z.object({}),
  ownerOnly: true,
  async run(_i, ctx) {
    if (!ctx.app?.password) throw new Error("the app isn't set up");
    const had = ctx.app.password.off();
    return { message: had ? "Password sign-in is off; the password is deleted and its sessions ended." : "No password was set; password sign-in is off." };
  },
});

export const APP_TOOLS: ToolDef[] = [appPasskeyLink, appPasswordLink, appPasswordOff] as ToolDef[];
