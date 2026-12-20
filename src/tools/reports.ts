import { z } from "zod";
import { defineTool, type ToolDef } from "./types.js";
import { checkReport, REPORT_KINDS, type Report, type ReportKind } from "../report-template.js";
import { homeLink, reportLink, reportsArchiveLink, saveReport } from "../reports.js";

const s = (max: number) => z.string().min(1).max(max);
const Url = z.string().url().max(4000);

const Section = z.object({
  title: s(120),
  text: z.string().max(4000).optional().describe("Plain text; blank lines split paragraphs"),
  rows: z.array(z.object({ label: s(80), value: s(200), note: z.string().max(300).optional() })).max(60).optional().describe("Label/value rows; values set in mono"),
  items: z
    .array(z.object({ text: s(600), url: Url.optional(), meta: z.string().max(60).optional().describe("Short mono prefix: time, outlet"), note: z.string().max(400).optional() }))
    .max(80)
    .optional(),
  links: z.array(z.object({ label: s(80), url: Url })).max(20).optional().describe("Plain links, one per line"),
  chart: z
    .object({
      label: z.string().max(80).optional(),
      unit: z.string().max(20).optional(),
      points: z.array(z.object({ x: s(40).describe("Axis label: date or time"), y: z.number() })).min(2).max(2000),
    })
    .optional()
    .describe("Inline line plot, points oldest first"),
  wx: z
    .object({
      place: z.string().max(80).optional(),
      alerts: z.array(z.object({ title: s(160), detail: z.string().max(600).optional(), until: z.string().max(60).optional() })).max(10),
      periods: z
        .array(z.object({ name: s(40), temp: s(30), summary: s(200), precip: z.string().max(40).optional(), wind: z.string().max(40).optional() }))
        .length(4),
    })
    .optional()
    .describe("wx kind only: active alerts (empty if none) and exactly 4 periods"),
  flights: z
    .array(
      z.object({
        title: s(160).describe("Airline and flight numbers, e.g. 'Delta DL 1234 → DL 88'"),
        depart: z.object({ airport: s(8), time: s(20).describe("Local time at the airport, e.g. 07:05"), date: z.string().max(30).optional() }),
        arrive: z.object({ airport: s(8), time: s(20).describe("Local time at the airport"), date: z.string().max(30).optional().describe("Give it when it's a different day") }),
        duration: z.string().max(30).optional(),
        connections: z.array(z.object({ airport: s(8), time: s(30).describe("Connection time, e.g. 1h 05m"), note: z.string().max(120).optional() })).max(4).describe("Empty for nonstop"),
        fares: z.array(z.object({ name: s(60), price: s(30), url: Url, note: z.string().max(160).optional() })).min(1).max(8).describe("Each fare with its booking link"),
        pick: z.boolean().optional(),
        note: z.string().max(400).optional(),
      }),
    )
    .max(12)
    .optional()
    .describe("flights kind only"),
});

const reportPublish = defineTool({
  // No approval, and usable from standing tasks, like brief_publish: the page is only on the
  // owner's tailnet behind a signed link, every field is escaped into a fixed template, and
  // its CSP blocks scripts and external loads.
  name: "report_publish",
  description:
    "Publish a report (weather, flights, news, a price chart, or other) as a private web page on the owner's tailnet in Mormo's one shared look, and get back its link to text with a 1-2 line summary. The default way to send wx, flights, news and charts. Every report is kept in a reports archive, and each page links home. Fields are plain text (no HTML or markdown). headline: one sentence, the answer. sections are numbered in order; each can hold text, rows (label/value), items (list, each optionally linked), links (one per line), chart (line plot), and, by kind: wx (alerts first, then exactly 4 periods, from the weather tool) or flights (each option with departure AND arrival local times, every connection with its time, fare options each with its booking link from flight_book_links, exactly one marked pick: true). Links must be http(s). For a price chart prefer price_chart, which publishes this page from real price data.",
  input: z.object({
    kind: z.enum(REPORT_KINDS as [ReportKind, ...ReportKind[]]),
    title: s(200).describe("Short, e.g. 'BTV → SFO, Fri Dec 4' or 'Burlington weather, Thu'"),
    headline: s(400),
    sections: z.array(Section).min(1).max(30),
  }),
  async run(i, ctx) {
    const r = i as Report;
    checkReport(r);
    const id = saveReport(ctx.db, r, ctx.now());
    return { id, url: reportLink(ctx.pages, id), archive: reportsArchiveLink(ctx.pages), home: homeLink(ctx.pages) };
  },
});

export const REPORT_TOOLS: ToolDef[] = [reportPublish] as ToolDef[];
