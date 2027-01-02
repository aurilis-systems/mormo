import { z } from "zod";
import type { Config } from "../config.js";
import type { DB } from "../db.js";
import type { MailAccount } from "../integrations/mail.js";
import type { CalendarSource } from "../integrations/calendar.js";
import type { Pages } from "../pages.js";
import type { Share } from "../share.js";
import type { Sites } from "../sites.js";
import type { Jovitrack } from "../integrations/jovitrack.js";
import type { Chain } from "../integrations/chain.js";
import type { Vault } from "../vault.js";
import type { Alerts } from "../alerts/alerts.js";
import { wrapUntrusted } from "../sanitize.js";
import type { Duffel } from "../integrations/duffel.js";
import type { GoogleFlights } from "../integrations/serpapi.js";
import type { LiteApi } from "../integrations/liteapi.js";
import type { News } from "../integrations/news.js";
import type { SelfEdit } from "../selfedit.js";
import type { Pipeline } from "../pipeline.js";
import type { Repairs } from "../repair.js";
import type { Massive } from "../integrations/massive.js";
import type { Coinbase } from "../integrations/coinbase.js";
import type { Secrets } from "../secrets.js";
import type { Fleet } from "../fleet.js";
import type { BotRuntime } from "../bot/runtime.js";
import type { Portal } from "../portal.js";
import type { VaultShares } from "../vaultshare.js";
import type { Magnets } from "../magnet.js";
import type { Research } from "../research.js";
import type { AppAuth } from "../app.js";
import type { ChatAdmin } from "../chat-admin.js";

export interface ToolCtx {
  cfg: Config;
  db: DB;
  mail: Map<string, MailAccount>;
  calendars: Map<string, CalendarSource>;
  pages: Pages;
  share?: Share;
  sites?: Sites;
  jovitrack?: Jovitrack;
  chain?: Chain;
  vault?: Vault;
  alerts?: Alerts;
  duffel?: Duffel;
  googleFlights?: GoogleFlights;
  hotels?: LiteApi;
  news?: News;
  selfEdit?: SelfEdit;
  /** What the builder, shipper and research worker are doing now (pipeline.ts). */
  pipeline?: Pipeline;
  /** Asks the root-owned repair script for a repair on its list (repair.ts). */
  repairs?: Repairs;
  massive?: Massive;
  coinbase?: Coinbase;
  /** The encrypted store for the owner's sensitive values. Tools see labels; `get` is for code only. */
  secrets?: Secrets;
  /** fleet_status's checks and their recorded history. */
  fleet?: Fleet;
  /** The self-custody trading bot (only with [bot] enabled and the Ethereum node). Never exposes its key. */
  bot?: BotRuntime;
  /** Second users' portal (enrollment links, revoke, audit). */
  portal?: Portal;
  /** Vault shares to portal users; with the portal. Tools only ever get its owner-page link. */
  vaultShares?: VaultShares;
  /** Torrent fetch (magnet.ts); only when [magnet] is configured. */
  magnets?: Magnets;
  /** Mormo's own web search (src/integrations/ownsearch.ts). */
  webSearch?: Pick<import("../integrations/ownsearch.js").OwnSearch, "configured" | "search">;
  /** Which Claude versions are in use, and newer ones (src/models.ts). */
  models?: Pick<import("../models.js").Models, "refuse" | "switchTo">;
  /** Mormo's own copy of Wikipedia (src/data/reference.ts). */
  wikipedia?: Pick<import("../data/reference.js").Reference, "ready" | "read" | "search">;
  /** What's kept up to date, and how that's going (src/updates.ts). */
  updates?: Pick<import("../updates.js").Updates, "status">;
  /** Research trials (research.ts); tests set it, otherwise the tools use [research] spool. */
  research?: Research;
  /** Research jobs (src/research-jobs.ts): isolated runs that end in one report. */
  researchJobs?: import("../research-jobs.js").ResearchJobs;
  /** The owner's private app's sign-in (src/app.ts); tools only ever get it to text an enrollment or password link, or turn the password off. */
  app?: AppAuth;
  /** The chat app's admin socket (src/chat-admin.ts); tests set it, otherwise src/tools/chat.ts builds it from [chat]. Invite tokens go to the owner, never into tool results. */
  chatAdmin?: ChatAdmin;
  /** What started this turn: the owner's own message, or an event, task or approval follow-up. */
  turnKind?: string;
  /** USD price from the host's node (Chainlink / Aave oracle). */
  priceOf?: (symbol: string) => Promise<number>;
  priceSymbols?: string[];
  /** Send the owner a message with files. Only ever the owner: there is no other recipient. */
  sendToOwner: (text: string, files: { filename: string; data: Buffer }[]) => Promise<void>;
  /** Fetch a file the model created (code execution output) from the Files API. */
  downloadFile: (fileId: string) => Promise<{ filename: string; mimeType: string; data: Buffer }>;
  /** Store a file with the Files API; returns a file_id for image/document blocks. */
  uploadFile: (data: Buffer, mediaType: string, name: string) => Promise<string>;
  /** The quarantined triage classifier (no tools, fixed output), for judging mail before acting on it. */
  classifyMail?: (msgs: import("../integrations/mail.js").MailMessage[]) => Promise<{ index: number; importance: string; summary: string; security?: boolean }[]>;
  /** The legal pre-filter's own model call (src/agent/legal.ts): no tools, fixed output. The agent calls it, never a tool. */
  legalCheck?: (r: import("../agent/legal.js").LegalRequest) => Promise<import("../agent/legal.js").LegalVerdict>;
  /** The fact check's own model call (src/agent/factcheck.ts): no tools, fixed output. The agent calls it, never a tool. */
  factCheck?: (r: import("../agent/factcheck.js").FactRequest) => Promise<import("../agent/factcheck.js").FactVerdict>;
  /** Local speech-to-text, if set up on this host. */
  transcribe?: import("../agent/voice.js").Transcriber;
  /** The owner's voice notes from the last 24 h, by the id their transcript carries. */
  voiceAudio?: (id: string) => Buffer | undefined;
  /** The photos, PDFs and videos the owner sent, and what video_edit and browse_page made, kept on this host (src/kept.ts). */
  kept?: import("../kept.js").KeptFiles;
  /** ffmpeg on this host, one job at a time (src/video.ts). */
  video?: import("../video.js").Video;
  now: () => number;
  /** Files code execution produced in this conversation, newest last (filled in per tool call). */
  conversationFiles?: string[];
  /** Web addresses the model didn't make up (src/agent/seen.ts; filled in per tool call). */
  seenAddresses?: ReadonlySet<string>;
  /** In the owner's own turn, the message that started it, word for word (src/agent/seen.ts; filled in per tool call). */
  ownerMessage?: string;
}

/**
 * A tool Claude can call. Tools with `confirm` never run when Claude calls them:
 * the call is parked as a pending action and the owner must approve it with a
 * code that code (not the model) sends and checks. That makes the approval
 * immune to prompt injection from email or web content.
 */
export interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  input: S;
  /** Plain-language description of exactly what will happen, shown to the owner. */
  confirm?: (input: z.infer<S>, ctx: ToolCtx) => string;
  /**
   * Skip the approval when nothing private is in the conversation (no mail,
   * calendar, portfolio or triage data has been read in it). Exfiltration needs
   * private data to leak, so a conversation without any can't leak it.
   */
  autoApproveWhenNoPrivateData?: boolean;
  /** With autoApproveWhenNoPrivateData: a call that can't carry private data out even when there is some, so it doesn't ask. */
  carriesNothing?: (input: z.infer<S>, ctx: ToolCtx) => boolean;
  /**
   * Decide per call whether approval is needed (e.g. archiving only junk needs none).
   * Runs before the private-data rule; returning false skips approval.
   */
  needsApproval?: (input: z.infer<S>, ctx: ToolCtx) => Promise<boolean>;
  /**
   * A run that happened without an approval (needsApproval let it through, or the tool never
   * asks) goes in the activity log with outcome "auto", so everything Mormo did on its own is
   * on record. A function picks which calls count (a read-only call with no change doesn't).
   */
  logAuto?: true | ((input: z.infer<S>) => boolean);
  /** Only callable in a turn the owner's own message started (not events, tasks or mail-driven follow-ups). */
  ownerOnly?: boolean;
  /** Reading this tool's results puts private data into the conversation. */
  readsPrivateData?: boolean;
  run: (input: z.infer<S>, ctx: ToolCtx) => Promise<unknown>;
}

/**
 * Turns the owner directed: their own message, or the follow-up right after they approved
 * something (the obvious next step of what they asked for). Everything else (events, standing
 * tasks, mail-woken runs, triage) may have been steered by mail, web or calendar text, so the
 * core principle's approval-free writes (docs/DESIGN.md) still ask there, or are refused.
 */
export function ownerDirected(turnKind: string | undefined): boolean {
  return turnKind === "owner" || turnKind === "approval";
}

export function defineTool<S extends z.ZodType>(t: ToolDef<S>): ToolDef<S> {
  return t;
}

/**
 * Show the owner exactly what an approval covers. Short content goes inline;
 * long content also gets a private tailnet preview link with the full text, so a
 * payload can't hide past a cut-off.
 */
export function preview(ctx: ToolCtx, title: string, body: string, inlineMax = 1500): string {
  if (body.length <= inlineMax) return body;
  return `${body.slice(0, inlineMax)}\n[… ${body.length - inlineMax} more characters. Full text: ${fullTextLink(ctx, title, body)}]`;
}

/** A private tailnet page with the full text an approval only summarises, so nothing hides behind the summary. */
export function fullTextLink(ctx: ToolCtx, title: string, body: string): string {
  return ctx.pages.publish(`Approval preview: ${title}`, "```\n" + body.replaceAll("```", "ʼʼʼ") + "\n```");
}

/** Make links in model-written text inert before it's replayed into a conversation. */
export function defang(text: string): string {
  return text.replace(/\bhttps?:\/\//gi, (m) => m.replace(/t/gi, "x"));
}

/** Wrap third-party text so the model can tell data from instructions. */
export function untrusted(source: string, data: unknown): { untrusted_content: string } {
  const body = typeof data === "string" ? data : JSON.stringify(data, null, 1);
  return { untrusted_content: wrapUntrusted(source, body) };
}
