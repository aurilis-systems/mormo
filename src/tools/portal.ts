import { z } from "zod";
import { OWNER } from "../bot/passkey.js";
import { AREA_INFO, AREAS, cleanAreas, USER_ID, type Area } from "../portal.js";
import { defineTool, type ToolCtx, type ToolDef } from "./types.js";
import { formatTime } from "../time.js";

// Managing portal users (src/portal.ts), which only the owner's channel can reach. Adding a user
// or sending a link gives someone access, so both wait for the owner's approval code, and the
// approval names the user and their exact areas, read here in code rather than written by the
// model. The link goes straight to the owner, never to the model. Revoking only takes access
// away, so it runs at once; listing reads names, areas and counts, nothing a user sent.

function portal(ctx: ToolCtx) {
  if (!ctx.portal) throw new Error("the portal comes with the trading bot, which needs the Ethereum node (chain.rpc_url) configured");
  return ctx.portal;
}

const UserId = z
  .string()
  .regex(USER_ID, "a short lowercase id: letters, digits, - or _")
  .refine((u) => u !== OWNER, "the owner isn't a portal user")
  .describe("The portal user's id, e.g. sam");
const User = z.object({ user: UserId });

/** "briefs: read your … ; status: the status page …": what the approval says each area grants. */
const describeAreas = (areas: readonly Area[]) => areas.map((a) => `${a}: ${AREA_INFO[a].grants}`).join("; ");
const NEVER = "Never for them, whatever the areas: money and portfolio, chat with Mormo, approvals, secrets, vault share admin, self-edits and shipping, settings, the bot's withdrawal address or key export.";

const portalUserAdd = defineTool({
  name: "portal_user_add",
  description: `Add someone to the private portal with only the areas named, then text the owner a one-time, 24-hour passkey enrollment link to forward (never shown to you). Areas: ${AREAS.map((a) => `${a}: ${AREA_INFO[a].grants.replace(/\byour\b/g, "the owner's")}`).join("; ")}. Nothing else can be granted. To send an existing user a new link, use portal_invite.`,
  input: z.object({
    user: UserId,
    display_name: z
      .string()
      .trim()
      .min(1)
      .max(60)
      .regex(/^[\p{L}\p{N} .'-]+$/u, "letters, digits, spaces, . ' -")
      .optional()
      .describe("Their name as the owner gave it, e.g. Sam Lee; defaults to the id"),
    areas: z.array(z.enum(AREAS)).min(1).describe("Exactly the areas the owner asked for"),
  }),
  ownerOnly: true,
  needsApproval: async () => true,
  confirm: (i) => {
    const areas = cleanAreas(i.areas);
    return `Add ${i.user} (${i.display_name ?? i.user}) to the portal with exactly: ${describeAreas(areas)}. Then text you a one-time, 24-hour passkey enrollment link for them to forward. ${NEVER}`;
  },
  async run(i, ctx) {
    const p = portal(ctx);
    const u = p.add(i.user, i.display_name ?? i.user, i.areas);
    await p.invite(u.name);
    return { message: `${u.name} added with ${u.areas.join(", ")}. Enrollment link texted to the owner to forward; ${u.name} then signs in at ${p.signInUrl}` };
  },
});

const portalInvite = defineTool({
  name: "portal_invite",
  description:
    "Text the owner a new one-time enrollment link for an existing portal user to forward (for a new device, a lost passkey, or to let a revoked user back in with the areas they had). It works once, within 24 hours, and registers that user's passkey. The link is never shown to you.",
  input: User,
  needsApproval: async () => true,
  confirm: (i, ctx) => {
    const u = portal(ctx).user(i.user);
    if (!u) throw new Error(`no portal user "${i.user}"; add them with portal_user_add`);
    return `${u.revoked_at === null ? "" : `Let ${i.user} back in (revoked now) and `}Text you a one-time, 24-hour passkey enrollment link for ${i.user} (${u.display_name}) to forward. With it they get exactly: ${describeAreas(u.areas)}.`;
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

const portalUsers = defineTool({
  name: "portal_users",
  description: "List the portal's users: their areas, when they were added or revoked, their last sign-in and how many passkeys they have.",
  input: z.object({}),
  async run(_i, ctx) {
    const iso = (t: number | null) => (t === null ? null : formatTime(t, ctx.cfg.timezone));
    return {
      users: portal(ctx)
        .list()
        .map((u) => ({ user: u.name, display_name: u.display_name, areas: u.areas, created: iso(u.created_at), revoked: iso(u.revoked_at), last_sign_in: iso(u.last_sign_in), passkeys: u.passkeys })),
    };
  },
});

// Only the page's link: what is shared is encrypted in the owner's browser and never passes
// through Mormo, so there's nothing else a tool could return.
const vaultShareLink = defineTool({
  name: "vault_share_link",
  description:
    "The link to the owner's private vault share page (tailnet only, signed), where the owner encrypts text or a small file in their browser and gets a one-time link for a portal user's portal, revokes shares and sees their log. You never see what is shared, the keys or passphrases. Use when the owner wants to send a portal user key material or other secrets.",
  input: z.object({}),
  async run(_i, ctx) {
    if (!ctx.vaultShares) throw new Error("vault shares come with the portal, which needs the trading bot's Ethereum node (chain.rpc_url) configured");
    return { url: ctx.vaultShares.ownerLink() };
  },
});

export const PORTAL_TOOLS: ToolDef[] = [portalUserAdd, portalInvite, portalRevoke, portalUsers, vaultShareLink] as ToolDef[];
