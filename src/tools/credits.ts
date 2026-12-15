import { z } from "zod";
import { defineTool, untrusted, type ToolDef } from "./types.js";
import { balances, deadline, getCredit, howToUse, listCredits, localDate, syncDoc, updateCredit, upsertCredit, CREDITS_DOC, type Credit, type CreditFields } from "../travel/credits.js";

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

/** What the tools return for a credit: the row plus its deadline and how to spend it. */
function view(c: Credit, today: string) {
  const d = deadline(c);
  return {
    id: c.id,
    airline: c.airline,
    code: c.code,
    traveler: c.traveler,
    amount: c.amount,
    currency: c.currency,
    expires: c.expires,
    travel_by: c.travel_by,
    days_left: d ? Math.round((Date.parse(d) - Date.parse(today)) / 86400_000) : null,
    status: c.status,
    verified: !!c.verified,
    // What the email replaced, until the owner confirms the new values.
    before_email: c.previous ? JSON.parse(c.previous) : undefined,
    source_email: c.source_email,
    notes: c.notes,
    how_to_use: howToUse(c),
  };
}

const credits_list = defineTool({
  name: "credits_list",
  description:
    `The owner's airline credits (eCredits, future flight credits, travel credits) from Mormo's ledger: the balance per airline, then each credit soonest deadline first, with how to use it. Unverified ones were added or changed from airline email and await the owner's confirmation (before_email shows what they replaced). The vault doc ${CREDITS_DOC} is generated from this ledger.`,
  input: z.object({
    airline: z.string().optional().describe("Only this airline"),
    include_inactive: z.boolean().default(false).describe("Also used and expired credits"),
  }),
  readsPrivateData: true,
  async run(i, ctx) {
    const today = localDate(ctx.now(), ctx.cfg.timezone);
    const want = i.airline?.toLowerCase();
    const rows = listCredits(ctx.db, today, { all: i.include_inactive }).filter((c) => !want || c.airline.toLowerCase().includes(want) || want.includes(c.airline.toLowerCase()));
    // Codes and traveler names can come from airline email.
    return untrusted("credits", { today, balances: balances(rows, today), credits: rows.map((c) => view(c, today)) });
  },
});

const Fields = {
  traveler: z.string().max(80).nullable().optional(),
  amount: z.number().min(0).nullable().optional().describe("Remaining value"),
  currency: z.string().length(3).optional().describe("ISO code; default USD"),
  expires: Day.nullable().optional().describe("Expiry (book-by) date"),
  travel_by: Day.nullable().optional().describe("Date travel must be completed by"),
  status: z.enum(["active", "used", "expired"]).optional(),
  notes: z.string().max(500).nullable().optional(),
  how_to_use: z.string().max(800).nullable().optional().describe("Only to override the airline's standard instructions"),
};

const credits_upsert = defineTool({
  name: "credits_upsert",
  description:
    "Add an airline credit to the ledger, or change the one with the same airline and code. When several credits share a code (one per ticket), the amount picks one; otherwise use credits_update with the id. What the owner tells you directly counts as confirmed.",
  input: z.object({ airline: z.string().min(2).max(40), code: z.string().min(3).max(30).describe("Credit, eCredit, ticket or confirmation number"), ...Fields }),
  ownerOnly: true,
  async run(i, ctx) {
    const today = localDate(ctx.now(), ctx.cfg.timezone);
    const r = upsertCredit(ctx.db, { ...(i as CreditFields & { airline: string; code: string }), verified: true }, ctx.now());
    await syncDoc(ctx.db, ctx.vault, today);
    return { created: r.created, credit: view(r.credit, today) };
  },
});

const credits_update = defineTool({
  name: "credits_update",
  description:
    "Change a credit in the ledger by id: adjust the amount or dates, mark it used or expired, or confirm one that came from email (verified: true, after the owner says it's right).",
  input: z.object({ id: z.number().int(), code: z.string().min(3).max(30).optional(), airline: z.string().min(2).max(40).optional(), verified: z.boolean().optional(), ...Fields }),
  ownerOnly: true,
  async run(i, ctx) {
    const today = localDate(ctx.now(), ctx.cfg.timezone);
    if (!getCredit(ctx.db, i.id)) throw new Error(`no credit with id ${i.id}`);
    const { id, ...f } = i;
    const c = updateCredit(ctx.db, id, f as CreditFields, ctx.now());
    await syncDoc(ctx.db, ctx.vault, today);
    return view(c, today);
  },
});

export const CREDIT_TOOLS: ToolDef[] = [credits_list, credits_upsert, credits_update] as ToolDef[];
