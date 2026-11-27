import { z } from "zod";
import { PORTAL_USERS } from "../portal.js";
import { defineTool, type ToolCtx, type ToolDef } from "./types.js";

// Managing portal users (src/portal.ts), which only the owner's channel can reach. An invite
// gives someone trading controls, so it waits for the owner's approval code, and the link goes
// straight to the owner, never to the model. Revoking only takes access away, so it runs at once.

function portal(ctx: ToolCtx) {
  if (!ctx.portal) throw new Error("the portal comes with the trading bot, which needs the Ethereum node (chain.rpc_url) configured");
  return ctx.portal;
}

const User = z.object({ user: z.enum(Object.keys(PORTAL_USERS) as [string, ...string[]]).describe("The portal user, e.g. bort") });

const portalInvite = defineTool({
  name: "portal_invite",
  description:
    "Text the owner a one-time enrollment link for a portal user (bort: trading bot controls and a limited ops view) to forward. It works once, within 24 hours, and registers that user's passkey. The link is never shown to you.",
  input: User,
  needsApproval: async () => true,
  confirm: (i) => {
    const u = PORTAL_USERS[i.user]!;
    return `Text you a one-time, 24-hour passkey enrollment link for ${i.user} (${u.name}, ${u.email}) to forward. With it they can start, pause, kill and withdraw the trading bot (withdrawals only to your fixed address) and see the bot, host health and build status on the ops page.`;
  },
  async run(i, ctx) {
    await portal(ctx).invite(i.user);
    return { message: `Enrollment link for ${i.user} texted to the owner to forward. ${i.user} then signs in at ${portal(ctx).signInUrl}` };
  },
});

const portalRevoke = defineTool({
  name: "portal_revoke",
  description: "Cut a portal user off now: ends their sessions, deletes their passkeys and burns any unused enrollment link. Takes effect on their next request.",
  input: User,
  async run(i, ctx) {
    const r = portal(ctx).revoke(i.user);
    return { message: `${i.user} revoked: ${r.sessions} session(s) ended, ${r.passkeys} passkey(s) deleted.` };
  },
});

// Only the page's link: what is shared is encrypted in the owner's browser and never passes
// through Mormo, so there's nothing else a tool could return.
const vaultShareLink = defineTool({
  name: "vault_share_link",
  description:
    "The link to the owner's private vault share page (tailnet only, signed), where the owner encrypts text or a small file in their browser and gets a one-time link for bort's portal, revokes shares and sees their log. You never see what is shared, the keys or passphrases. Use when the owner wants to send bort key material or other secrets.",
  input: z.object({}),
  async run(_i, ctx) {
    if (!ctx.vaultShares) throw new Error("vault shares come with the portal, which needs the trading bot's Ethereum node (chain.rpc_url) configured");
    return { url: ctx.vaultShares.ownerLink() };
  },
});

export const PORTAL_TOOLS: ToolDef[] = [portalInvite, portalRevoke, vaultShareLink] as ToolDef[];
