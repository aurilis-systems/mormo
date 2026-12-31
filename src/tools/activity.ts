import { z } from "zod";
import { defineTool, untrusted, type ToolDef } from "./types.js";
import { activityLink, countActivity, parseTerms, queryActivity, resolveLinks, type Outcome } from "../activity.js";
import { formatTime } from "../time.js";
import { Actions, pendingView } from "../agent/actions.js";

const activityLog = defineTool({
  // Summaries name recipients, events and bookings.
  readsPrivateData: true,
  name: "activity_log",
  description:
    "What Mormo has done, newest first: every approval's outcome (completed, failed, denied, expired), and every write it did without one because the owner asked for it or it was the next step of an approval (auto: a calendar event without attendees, a note, a reminder, a task, a setting), with its type (the tool, e.g. mail_send, calendar_create, code_ship, hotel_book, share_publish, secret_reveal), a one-line summary and links to what it made (self-edit review page, vault doc, published URL). Use for 'what did we do last week', 'did that email go out', 'what have I shipped'. Filters: days back (default 7, always applies), type (a tool name or its prefix, e.g. hotel for hotel_book and hotel_cancel; one or a list, any of), outcome (a list, any of), text (words matched in the summary, detail or type; every word must match, or any word if it contains OR or terms is any; \"quoted phrases\" stay together). match: all (default) needs every given filter among type, outcome and text; any needs one. Returns total matches; page with offset (next_offset when there's more). Read-only. Also returns the private activity page link, which lists everything, with the same filters and paging.",
  input: z.object({
    days: z.number().positive().max(3650).default(7),
    type: z.union([z.string().max(60), z.array(z.string().max(60)).max(20)]).optional(),
    outcome: z.array(z.enum(["completed", "failed", "denied", "expired", "auto"] satisfies Outcome[])).max(5).optional(),
    text: z.string().max(200).optional(),
    terms: z.enum(["all", "any"]).default("all"),
    match: z.enum(["all", "any"]).default("all"),
    max: z.number().int().min(1).max(200).default(50),
    offset: z.number().int().min(0).default(0),
  }),
  async run(i, ctx) {
    const parsed = parseTerms(i.text ?? "");
    const q = {
      since: ctx.now() - i.days * 86400_000,
      types: i.type === undefined ? [] : Array.isArray(i.type) ? i.type : [i.type],
      outcomes: i.outcome,
      terms: parsed.terms,
      anyTerm: i.terms === "any" || parsed.anyTerm,
      match: i.match,
    };
    const total = countActivity(ctx.db, q);
    const rows = queryActivity(ctx.db, { ...q, max: i.max, offset: i.offset });
    const next = i.offset + rows.length;
    return {
      page: activityLink(ctx.pages),
      count: rows.length,
      total,
      ...(next < total ? { next_offset: next } : {}),
      // Summaries can quote third-party text (subjects, hotel names, page titles).
      ...untrusted(
        "activity_log",
        rows.map((r) => ({ when: formatTime(r.at, ctx.cfg.timezone), type: r.type, outcome: r.outcome, summary: r.summary, detail: r.detail ?? undefined, links: resolveLinks(ctx.pages, r.links) })),
      ),
    };
  },
});

const approvalsPending = defineTool({
  // Summaries name recipients, events and bookings.
  readsPrivateData: true,
  name: "approvals_pending",
  description:
    "The approvals waiting on the owner right now, oldest first: each one's batch (everything queued in one turn shares a batch and one code), its item number in the batch, type (the tool), a one-line summary, when it was asked for and when it expires (30 minutes after, or 12 hours for work on Mormo itself). Never the codes: only the owner sees those. Use it before saying whether something is still waiting, so you don't guess; anything not listed was approved, denied or expired, and activity_log says which. Read-only.",
  input: z.object({}),
  async run(_i, ctx) {
    const open = new Actions(ctx.db).pending(ctx.now());
    // Summaries can quote third-party text (subjects, hotel names, page titles).
    return { count: open.length, ...untrusted("approvals_pending", pendingView(open, ctx.cfg.timezone)) };
  },
});

export const ACTIVITY_TOOLS: ToolDef[] = [activityLog, approvalsPending] as ToolDef[];
