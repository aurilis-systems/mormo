import { z } from "zod";
import { defineTool, type ToolCtx, type ToolDef } from "./types.js";
import { formatTime } from "../time.js";
import { LABEL, normalizeLabel } from "../secrets.js";
import { MASTER_LABEL } from "../bot/signer.js";

// The model works with labels only. Links are made and sent by code straight to the owner,
// so neither a value nor a live link ever lands in a tool result or the conversation.

function store(ctx: ToolCtx) {
  if (!ctx.secrets) throw new Error("the secret store isn't set up");
  return ctx.secrets;
}

const Label = z
  .string()
  .transform((s) => s.trim().toLowerCase().replace(/\s+/g, " "))
  .pipe(z.string().regex(LABEL, "1-48 letters, digits, spaces, dots, dashes or underscores"))
  .describe("A short name for the value, e.g. 'amex', 'passport', 'ktn', 'front door code'");

/**
 * The trading bot's master key is managed by code: revealing it would bypass the bot's one-time
 * passkey export, and replacing or deleting it would lock the funds in the bot wallet.
 */
function notReserved(label: string): void {
  if (normalizeLabel(label) === MASTER_LABEL) throw new Error(`${MASTER_LABEL} belongs to the trading bot and can't be revealed, replaced or deleted here; the bot's dashboard has a one-time passkey export`);
}

/** Send a link to the owner. A send error is replaced with a fixed message, so it can't carry the link into a tool result. */
async function sendLink(ctx: ToolCtx, text: string): Promise<void> {
  try {
    await ctx.sendToOwner(text, []);
  } catch {
    throw new Error("couldn't send the link to the owner; try again in a minute");
  }
}

const secretRequestLink = defineTool({
  name: "secret_request_link",
  description:
    "Ask the owner to store a sensitive value (card, passport or Known Traveler number, door code, account number) in Mormo's encrypted store. Mormo's code sends them a one-time, tailnet-only form link (15 minutes); you never see the link or the value. You're told when it's stored, with at most its last 4. Storing under an existing label replaces the old value. Use this whenever the owner wants Mormo to keep such a value; never ask them to type it in chat.",
  input: z.object({ label: Label }),
  ownerOnly: true,
  async run(i, ctx) {
    notReserved(i.label);
    const url = store(ctx).requestLink(i.label);
    await sendLink(ctx, `🔒 Enter ${i.label} here (one use, tailnet only, expires in 15 minutes):\n${url}`);
    return { status: "link sent", label: i.label, replaces_existing: store(ctx).has(i.label), note: "The owner got the form link directly. You'll be told once it's stored." };
  },
});

const secretList = defineTool({
  name: "secret_list",
  description: "What's in Mormo's encrypted secret store: labels, last 4 (only for values of 8+ characters), when stored or changed, and the last reveal. Never the values.",
  input: z.object({}),
  readsPrivateData: true,
  async run(_i, ctx) {
    const iso = (t: number | null) => (t ? formatTime(t, ctx.cfg.timezone) : null);
    return store(ctx)
      .list()
      .map((s) => ({ label: s.label, last4: s.last4, created: iso(s.created_at), updated: iso(s.updated_at), last_reveal: iso(s.last_reveal) }));
  },
});

const secretReveal = defineTool({
  name: "secret_reveal",
  description:
    "Show the owner a stored value. Always needs their approval code. Once approved, Mormo's code sends them a one-time tailnet link that shows the value once (expires in 5 minutes); the message holds only the label and the link. You only learn that the link was sent.",
  input: z.object({ label: Label }),
  ownerOnly: true,
  confirm: (i, ctx) => {
    notReserved(i.label);
    if (!store(ctx).has(i.label)) throw new Error(`nothing is stored under ${normalizeLabel(i.label)}; check secret_list`);
    return `Send you a one-time link (5 minutes) that shows ${i.label} once.`;
  },
  async run(i, ctx) {
    notReserved(i.label);
    const url = store(ctx).revealLink(i.label);
    await sendLink(ctx, `🔑 ${i.label}: ${url}\n(one use, tailnet only, expires in 5 minutes)`);
    return "link sent";
  },
});

const secretDelete = defineTool({
  name: "secret_delete",
  description: "Delete a stored value from the encrypted store. Always needs the owner's approval code. The audit log keeps the label and when it was deleted.",
  input: z.object({ label: Label }),
  ownerOnly: true,
  confirm: (i, ctx) => {
    notReserved(i.label);
    if (!store(ctx).has(i.label)) throw new Error(`nothing is stored under ${normalizeLabel(i.label)}; check secret_list`);
    return `Delete the stored value ${i.label}. This can't be undone.`;
  },
  async run(i, ctx) {
    notReserved(i.label);
    if (!store(ctx).delete(i.label)) throw new Error(`nothing is stored under ${i.label}`);
    return { deleted: i.label };
  },
});

export const SECRET_TOOLS: ToolDef[] = [secretRequestLink, secretList, secretReveal, secretDelete] as ToolDef[];
