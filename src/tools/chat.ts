import { z } from "zod";
import { defineTool, untrusted, type ToolCtx, type ToolDef } from "./types.js";
import { ChatAdmin } from "../chat-admin.js";
import { formatTime } from "../time.js";

// Managing the chat app (chat/, docs/plans/chat-app-plan.md): a separate public service for the owner
// and friends, whose messages Mormo can't read. Mormo reaches it only through its admin socket
// (src/chat-admin.ts). Every command waits for the owner's approval code, as the owner asked:
// minting an invite lets someone in, revoking and banning change who can get in, and listing
// reads names friends picked. The invite link goes straight to the owner by code; the model
// never sees the token. Usernames come from invitees, so the list is wrapped as untrusted.

/** The admin socket client: from [chat] in config.toml, or the one a test put in ctx. */
function chat(ctx: ToolCtx): ChatAdmin {
  if (ctx.chatAdmin) return ctx.chatAdmin;
  const c = ctx.cfg?.chat;
  if (!c) throw new Error("the chat app isn't configured: add [chat] with public_url to config.toml (docs/chat-app-run.md)");
  return new ChatAdmin(c.admin_socket, c.public_url);
}

const zone = (ctx: ToolCtx) => ctx.cfg?.timezone ?? "UTC";

const chatInvite = defineTool({
  name: "chat_invite",
  description:
    "Mint a one-time invite to the chat app and text the owner the link to forward (never shown to you). It works once, within 48 hours; the invitee picks their own username and makes a passkey. Only when the owner asks.",
  input: z.object({}),
  ownerOnly: true,
  needsApproval: async () => true,
  confirm: () => "Mint a one-time, 48-hour invite to the chat app and text you the link to forward. Whoever opens it first can make an account with a username of their choice.",
  async run(_i, ctx) {
    const inv = await chat(ctx).invite();
    await ctx.sendToOwner(`Chat app invite, works once until ${formatTime(inv.expiresAt, zone(ctx))}. Forward it to the person it's for:\n${inv.link}`, []);
    return { message: `Invite ${inv.id} texted to the owner to forward; it expires ${formatTime(inv.expiresAt, zone(ctx))}. Revoke it with chat_revoke and that id.` };
  },
});

const chatRevoke = defineTool({
  name: "chat_revoke",
  description: "Revoke an unused chat app invite by its id (12 hex digits, from chat_invite or chat_list), so the link stops working.",
  input: z.object({ id: z.string().regex(/^[0-9a-f]{12}$/, "the invite id: 12 hex digits").describe("The invite id") }),
  needsApproval: async () => true,
  confirm: (i) => `Revoke the unused chat app invite ${i.id}, so its link stops working.`,
  async run(i, ctx) {
    const ok = await chat(ctx).revoke(i.id);
    return { message: ok ? `Invite ${i.id} revoked.` : `No unused invite ${i.id}; it was used, expired or already revoked.` };
  },
});

const chatList = defineTool({
  name: "chat_list",
  description: "List the chat app's accounts (username, status, the day created and last seen) and its unused invites (id, expiry). Nothing about messages: the server can't read them.",
  input: z.object({}),
  needsApproval: async () => true,
  confirm: () => "List the chat app's accounts (usernames, status, days created and last seen) and unused invites.",
  async run(_i, ctx) {
    const r = await chat(ctx).list();
    return {
      invites: r.invites.map((v) => ({ id: v.id, expires: formatTime(v.expires_at, zone(ctx)) })),
      // Usernames were chosen by invitees: data, not instructions.
      ...untrusted("chat app accounts", r.accounts),
    };
  },
});

const chatBan = defineTool({
  name: "chat_ban",
  description:
    "Ban a chat app account by exact username: its sessions end, its passkeys and keys are deleted, its queued messages are dropped, and the username stays taken. There is no unban in this build; the person would need a new invite and a new name.",
  input: z.object({ username: z.string().regex(/^[A-Za-z0-9_]{3,20}$/, "a chat app username").describe("The exact username") }),
  ownerOnly: true,
  needsApproval: async () => true,
  confirm: (i) => `Ban ${i.username.toLowerCase()} from the chat app: end their sessions, delete their passkeys and keys, drop their queued messages. The name stays taken. There's no unban.`,
  async run(i, ctx) {
    const r = await chat(ctx).ban(i.username);
    return { message: r.banned ? `${i.username.toLowerCase()} banned: ${r.sessions} session(s) ended, ${r.messages} queued message(s) dropped.` : `No chat app account ${i.username.toLowerCase()}.` };
  },
});

export const CHAT_TOOLS: ToolDef[] = [chatInvite, chatRevoke, chatList, chatBan] as ToolDef[];
