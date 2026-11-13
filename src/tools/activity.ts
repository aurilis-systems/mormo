import { z } from "zod";
import { defineTool, untrusted, type ToolDef } from "./types.js";
import { activityLink, queryActivity, resolveLinks } from "../activity.js";
import { formatLocal } from "../time.js";

const activityLog = defineTool({
  // Summaries name recipients, events and bookings.
  readsPrivateData: true,
  name: "activity_log",
  description:
    "What Mormo has done with the owner's approval, newest first: every approval's outcome (completed, failed, denied, expired) with its type (the tool, e.g. mail_send, calendar_create, code_ship, hotel_book, share_publish, secret_reveal), a one-line summary and links to what it made (self-edit review page, vault doc, published URL). Use for 'what did we do last week', 'did that email go out', 'what have I shipped'. Filters: days back (default 7), type (a tool name or its prefix, e.g. hotel for hotel_book and hotel_cancel), text (matched in the summary). Read-only. Also returns the private activity page link, which lists everything.",
  input: z.object({
    days: z.number().positive().max(3650).default(7),
    type: z.string().max(60).optional(),
    text: z.string().max(200).optional(),
    max: z.number().int().min(1).max(200).default(50),
  }),
  async run(i, ctx) {
    const rows = queryActivity(ctx.db, { since: ctx.now() - i.days * 86400_000, type: i.type, text: i.text, max: i.max });
    return {
      page: activityLink(ctx.pages),
      count: rows.length,
      // Summaries can quote third-party text (subjects, hotel names, page titles).
      ...untrusted(
        "activity_log",
        rows.map((r) => ({ when: formatLocal(r.at, ctx.cfg.timezone), type: r.type, outcome: r.outcome, summary: r.summary, detail: r.detail ?? undefined, links: resolveLinks(ctx.pages, r.links) })),
      ),
    };
  },
});

export const ACTIVITY_TOOLS: ToolDef[] = [activityLog] as ToolDef[];
