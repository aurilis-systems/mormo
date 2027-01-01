import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DB } from "./db.js";
import { log } from "./log.js";
import { formatTime } from "./time.js";
import { maskCodes } from "./cli.js";
import { select, stateText, type BatchState, type PendingAction, type Selection } from "./agent/actions.js";
import { ownLinks, shortText } from "./agent/approval.js";
import { OWNER, type Assertion, type Passkeys } from "./bot/passkey.js";
import type { Attachment, Channel, OutKind } from "./channels/types.js";
import { MIRRORS, noteFor, type Mirror, type PushSettings, type Subscription } from "./push.js";
import { PART, parse, parseOwn, type Block } from "./markdown.js";
import { ChatLive, settled } from "./chat-live.js";
import { cardBody, mayBeCard, readCard, type CardHead } from "./cards.js";
import { ChatUploads, MAX_UPLOAD, UPLOADS_SCHEMA, UploadError, byteRange, classify, serveHeaders, transcriptOf, view, type FileView, type UploadRow } from "./app-uploads.js";
import { SNOOZES, type AlertActions, type SnoozeFor } from "./alerts/actions.js";
import { snoozedText, STALE_MS, type Refusal, type ReminderView, type Snoozed } from "./reminders.js";
import { DEFAULT_PREFS, PrefsError, type AppPrefs } from "./app-prefs.js";
import { ModeError, type ModeView } from "./app-mode.js";
import { CHAT_PATH, sameOrigin } from "./app-page.js";
import { ERASE, hiddenTo, isErase, type History } from "./history.js";
import type { LoudAlert } from "./app-nav.js";

// The chat panel on the owner's app home: the same one conversation Mormo has with the owner
// over Signal, not a thread of its own. Every text Mormo sends the owner, on any channel, is
// logged here before it goes out (recordTo), and so is every message the owner sends, from any
// channel; the panel reads that log. A message typed in the app goes into the same handler as
// one from Signal (main.ts's inbound), so it is owner input with the same time stamp, and its
// reply goes out on Signal as always and shows up here.
//
// Approvals show inline. Approve needs a fresh passkey assertion (user verification required),
// not just the session: the challenge is bound to the batch, the items it approves and a digest
// of each item as stored, and the server runs the approval it stored with the challenge, through
// the same path a typed "yes CODE" takes. The claim in src/agent/actions.ts decides, so whichever
// of the app and Signal answers first wins. Deny needs only the session: it can't cause a side
// effect. Approve and deny are rate limited together. The browser never sees an approval code: an
// approval request in the thread is shown as its batch's card instead (the summaries and notes
// as stored), any other code as "batch N", and a code typed into the app approves nothing
// (main.ts answers it with a pointer to the buttons). A card shows how its batch went once it's
// closed, whichever channel answered: "approved at <time> via Signal", denied or expired.
//
// Who may use it: the routes sit behind the app's requireSession (tailnet peer, private host, a
// live owner session) and check the user is the owner again here; a portal user's cookie never
// gets past the pages server's guard. Every state-changing request needs an Origin of exactly
// the app's origin and a JSON body, because the session cookie is SameSite=Lax and Mormo
// publishes pages on other hosts of the same site. Sends are rate limited.
//
// Attachments (photos, voice notes, PDFs, text files) are uploaded one by one to /app/chat/upload,
// checked and stored by src/app-uploads.ts, and a send names the uploads it carries; they reach
// the owner's handler as attachments, like a Signal message's. An upload is raw bytes, so it can't
// pass the JSON check: it needs the exact Origin and an X-Upload-Name header instead, which no
// cross-site form can send and no cross-origin script can send without a preflight we never answer.
// The composer itself is described in docs/app.md.
//
// An alert card has Acknowledge, Snooze and, on the alerts that get it, Investigate
// (src/alerts/actions.ts, docs/app.md). They need the session only, not a passkey:
// acking or snoozing stops reminders and an investigation only reads, so none of them can move
// money or reach anyone. They take the same origin check and their own rate limit. The card
// redraws from the alert's state on each poll, whichever channel acted.
//
// A reminder card has Snooze (the configured choices) and Done (src/reminders.ts,
// docs/app.md), on the same terms: the session, the origin check and the same rate
// limit; a snooze only delays a note to the owner and moves their own event nobody else is on.
//
// Nothing is kept on the phone: messages are fetched over the tailnet into the page, files are
// served no-store, and the service worker (there so the app installs on the home screen) caches
// nothing.

export const CHAT_SCHEMA = `
-- The conversation as the owner sees it: what they sent and what Mormo sent them, in order.
CREATE TABLE IF NOT EXISTS chat_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  role TEXT NOT NULL,
  via TEXT NOT NULL,
  text TEXT NOT NULL,
  files INTEGER NOT NULL DEFAULT 0,
  kind TEXT,
  card INTEGER
);
`;

/** The challenge purpose prefix for an app approval; never a sign-in or a bot action. */
export const APPROVE_PURPOSE = "chat_approve";
/** The same for erasing the chat's history: "chat_erase:<how much>". */
export const ERASE_PURPOSE = "chat_erase";
/** How long after lapsing an approval can be asked for again with one tap. */
const AGAIN_MS = 3 * 86400_000;
/** What one message from the app may carry, as the CLI. */
export const MAX_TEXT = 8000;
/** Sends allowed per minute: plenty for typing, too few to flood the conversation. */
export const SEND_LIMIT = 12;
/** Approve and deny requests allowed per minute: a few retries of a passkey prompt, not guessing. */
export const ANSWER_LIMIT = 20;
/** Uploads allowed per minute: a handful of photos at once, not a flood. */
export const UPLOAD_LIMIT = 30;
/** Alert button presses and settings changes allowed per minute: a few taps, not a script. */
export const ACTION_LIMIT = 20;
/** How much history the panel opens with. */
const HISTORY = 100;
/** The live stream: open panels at once, how often a draft is sent, and how often the session is checked again. */
const MAX_STREAMS = 8;
const DRAFT_MS = 80;
const STREAM_CHECK_MS = 20_000;
const MAX_BODY = 32 * 1024;
/** A client message id: random, from the page. Remembered long enough to cover any retry. */
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const CLIENT_ID_MS = 30 * 60_000;

export type ChatRole = "owner" | "mormo";
export interface ChatRow {
  id: number;
  at: number;
  role: ChatRole;
  via: string;
  text: string;
  files: number;
  /** What a message from Mormo is (OutKind); null for the owner's and for rows from before kinds were kept. */
  kind: OutKind | null;
  /** 1 when Mormo's code sent it as a kind that can be a card, 0 for the model's own text; null for rows from before this was kept. */
  card: number | null;
}

/** A poll from the open panel this recent means the owner has the app on screen. */
const ON_SCREEN_MS = 8_000;

const ROW = "id, at, role, via, text, files, kind, card";

export class ChatLog {
  private typingSince = 0;
  /** What open panels hear at once (/app/chat/stream). */
  readonly live = new ChatLive();
  private seenAt = 0;

  constructor(
    private db: DB,
    private now: () => number = Date.now,
  ) {
    db.exec(CHAT_SCHEMA);
    db.exec(UPLOADS_SCHEMA);
    // Logs from before message kinds were kept; their rows show as replies.
    const cols = db.prepare("PRAGMA table_info(chat_log)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "kind")) db.exec("ALTER TABLE chat_log ADD COLUMN kind TEXT");
    if (!cols.some((c) => c.name === "card")) db.exec("ALTER TABLE chat_log ADD COLUMN card INTEGER");
  }

  /** One message; `uploads` are the app files it carries, linked so the thread can show them. */
  add(role: ChatRole, via: string, text: string, files = 0, uploads: string[] = [], kind?: OutKind, card?: boolean): number {
    const id = Number(this.db.prepare("INSERT INTO chat_log(at, role, via, text, files, kind, card) VALUES(?, ?, ?, ?, ?, ?, ?)").run(this.now(), role, via, text, files, kind ?? null, card === undefined ? null : Number(card)).lastInsertRowid);
    const link = this.db.prepare("UPDATE chat_files SET msg = ? WHERE id = ? AND msg IS NULL");
    for (const u of uploads) link.run(id, u);
    // A reply that also asks for approval is logged as the approval.
    if (role === "mormo" && ["reply", "approval"].includes(kind ?? "reply")) this.live.clear();
    this.live.changed();
    return id;
  }

  /** The app files of these messages, by message id. */
  files(ids: number[]): Map<number, FileView[]> {
    const out = new Map<number, FileView[]>();
    if (!ids.length) return out;
    const rows = this.db.prepare(`SELECT * FROM chat_files WHERE msg IN (${ids.map(() => "?").join(",")}) ORDER BY rowid`).all(...ids) as unknown as UploadRow[];
    for (const r of rows) out.set(r.msg!, [...(out.get(r.msg!) ?? []), view(r)]);
    return out;
  }

  /** Files by id, so the panel can pick up a transcript that arrived after its message showed. */
  fileViews(ids: string[]): FileView[] {
    const ok = ids.filter((i) => /^[0-9a-f]{24}$/.test(i)).slice(0, 20);
    if (!ok.length) return [];
    return (this.db.prepare(`SELECT * FROM chat_files WHERE id IN (${ok.map(() => "?").join(",")})`).all(...ok) as unknown as UploadRow[]).map(view);
  }

  /**
   * After an app voice note went through the voice pipeline: what the agent was given becomes the
   * transcript the thread shows under the player. Returns the blocks unchanged.
   */
  heard<T extends { type: string; text?: string }>(a: Attachment, blocks: T[]): T[] {
    if (a.upload && a.contentType.startsWith("audio/")) {
      try {
        this.db.prepare("UPDATE chat_files SET transcript = ? WHERE id = ?").run(transcriptOf(blocks) ?? "", a.upload);
      } catch (e) {
        log.warn("app chat: couldn't keep a transcript", { error: String(e) });
      }
    }
    return blocks;
  }

  /** Rows after `after` in order; with none given, the latest `max`. Never those the owner cleared away (src/history.ts). */
  since(after = 0, max = HISTORY): ChatRow[] {
    const hidden = hiddenTo(this.db);
    if (after > 0) return this.db.prepare(`SELECT ${ROW} FROM chat_log WHERE id > ? ORDER BY id LIMIT ?`).all(Math.max(after, hidden), max) as unknown as ChatRow[];
    return this.before(Number.MAX_SAFE_INTEGER, max);
  }

  /** The `max` rows just before `id`, in order. */
  before(id: number, max = HISTORY): ChatRow[] {
    return (this.db.prepare(`SELECT ${ROW} FROM chat_log WHERE id < ? AND id > ? ORDER BY id DESC LIMIT ?`).all(id, hiddenTo(this.db), max) as unknown as ChatRow[]).reverse();
  }

  setTyping(on: boolean): void {
    this.typingSince = on ? this.now() : 0;
    this.live.changed();
  }

  /** Whether Mormo is working on a reply. A turn left "typing" by a crash stops counting after 5 minutes. */
  typing(): boolean {
    return this.typingSince > 0 && this.now() - this.typingSince < 5 * 60_000;
  }

  /** The panel polled while on screen (it polls every 3 seconds then, every 15 hidden). */
  seen(): void {
    this.seenAt = this.now();
  }

  /** Whether the app is open on screen right now, so a message needs no push to be seen. */
  onScreen(): boolean {
    return this.seenAt > 0 && this.now() - this.seenAt < ON_SCREEN_MS;
  }
}

/**
 * The channel everything uses, with each text logged and its files kept (`keep`, by path: the
 * stored file's id) before it is sent: the app has them whether or not anything else delivers, and
 * the channel itself is unchanged. (A reply the CLI alone gets, while
 * the owner is talking there, never reaches the channel and isn't logged.)
 */
export function recordTo(chatLog: ChatLog, channel: Channel, keep?: (path: string) => string): Channel {
  const kept = (files: string[] = []) =>
    files.flatMap((f) => {
      try {
        return keep ? [keep(f)] : [];
      } catch (e) {
        log.error("app chat: couldn't keep a file Mormo sent", { error: String(e) });
        return [];
      }
    });
  return {
    name: channel.name,
    start: (onMessage) => channel.start(onMessage),
    send: async (text, files, kind) => {
      try {
        // Its kind as the push names it (an approval or alert known by its text), so the thread can show events quieter.
        chatLog.add("mormo", channel.name, text, files?.length ?? 0, kept(files), noteFor(text, kind).kind, mayBeCard(kind));
      } catch (e) {
        log.warn("app chat: couldn't log an outbound message", { error: String(e) });
      }
      await channel.send(text, files, kind);
    },
    available: channel.available ? () => channel.available!() : undefined,
    typing: async (on) => {
      chatLog.setTyping(on);
      await channel.typing?.(on);
    },
    stop: () => channel.stop(),
  };
}

export interface ChatDeps {
  log: ChatLog;
  passkeys: Passkeys;
  baseUrl: string;
  tz: string;
  /** Origins besides the app's whose addresses can be tapped on a card: Mormo's sites and shares. */
  ownSites?: string[];
  pending: (now: number) => PendingAction[];
  /** How a batch stands, by code or number, open or closed (Actions.state). */
  state: (key: string | number, now: number) => BatchState | undefined;
  /** The owner's message from the app, with any files it carries, into the same handler as Signal's. */
  say: (text: string, attachments: Attachment[]) => void;
  /** Where attachments are checked and kept; without it the app sends text only. */
  uploads?: ChatUploads;
  /** A voice note re-muxed or transcoded so iOS Safari plays it and shows its length (src/agent/voice.ts playableAudio). */
  playable?: (data: Buffer, type: string) => Promise<Buffer | undefined>;
  /** Run an approval the owner just signed with their passkey, as a typed "yes CODE" would. */
  approve: (code: string, pick?: Selection) => void;
  decline: (code: string) => void;
  /** Notifications on each device and what a messaging app still gets (src/push.ts); without it, no settings. */
  push?: PushSettings;
  now?: () => number;
  /** Whether a request's session is still live, checked while its stream stays open. */
  signedIn?: (req: IncomingMessage) => boolean;
  /** How often that is (tests). */
  streamCheckMs?: number;
  /** Alert cards' buttons (src/alerts/actions.ts); without it, alert cards have none. */
  alerts?: Pick<AlertActions, "views" | "ack" | "snooze" | "investigate">;
  /** Reminder cards' buttons (src/reminders.ts); without it, reminder cards have none. `at`: when the card was sent. */
  reminders?: {
    views: (ids: number[]) => ReminderView[];
    snooze: (id: number, preset: string, at?: number) => Promise<Snoozed | Refusal>;
    done: (id: number, at?: number) => { ok: true; id: number; already: boolean } | Refusal;
  };
  /** Each user's display settings (src/app-prefs.ts); without them, the defaults. */
  prefs?: { get: (user: string) => AppPrefs; set: (user: string, patch: unknown) => AppPrefs };
  /** Closed batches, newest first (Actions.recent), for the inbox. */
  closed?: (now: number, max: number, offset: number) => BatchState[];
  /** Urgent and critical alerts still open (src/app-nav.ts loudAlerts). */
  loud?: () => LoudAlert[];
  /** Reminders that went off and are neither done nor snoozed (src/reminders.ts openReminders). */
  reminded?: () => { id: number; text: string; fired_at: number }[];
  /** Clearing and erasing the chat (src/history.ts). */
  history?: Pick<History, "view" | "startOver" | "showAgain" | "erase">;
  /** End every session but this request's; how many. */
  signOutOthers?: (req: IncomingMessage) => number;
  /** How Mormo runs and the switch for it (src/app-mode.ts); without it, settings show no mode. */
  mode?: { get: () => ModeView; set: (body: unknown) => ModeView };
}

type Route = (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>, user: string) => Promise<void>;

/** One message as the panel gets it. */
export interface ChatMessage {
  id: number;
  role: ChatRole;
  /** Mormo's messages only: a reply, or an event (reminder, task, alert, approval, notice…). */
  kind?: OutKind;
  time: string;
  /** When it was logged (UTC ms): the panel shows it in the reader's zone (display only). */
  at: number;
  /** On an alert's card: the alert's number, so the card gets its buttons and state. */
  alert?: number;
  /** On a reminder's card: the reminder's number, so the card gets its buttons and state. */
  reminder?: number;
  /** The message as text, codes masked: what shows when there is no `doc`. */
  text: string;
  /** Mormo's reply as a parsed markdown tree (src/markdown.ts), or the owner's message with code in it. */
  doc?: Block[];
  /** A system message's card head (src/cards.ts): shown as the card's header, `doc` under it. */
  card?: CardHead;
  /** With a `doc`: the notices after the reply and file counts, as plain lines. */
  notes?: string[];
  files?: FileView[];
  approvals?: number[];
}

/** What the panel shows of a batch, open or closed: never its code. */
export interface ApprovalView {
  batch: number;
  state: BatchState["state"];
  /** The first line of what it would do, for a line on its own. */
  title: string;
  /** "expires <time>" while open, then how it went: "approved at <time> via app". */
  status: string;
  expires: number;
  /** It lapsed unanswered lately, so the card offers to have it set up again. */
  again?: true;
  /** Each item's summary and legal note as stored (codes taken out), and once closed, what became of it. `more` is a build's brief, folded. */
  items: { item: number; summary: string; more?: string; moreLabel?: string; link?: string; urls?: string[]; note?: string; outcome?: string }[];
}

/** Where a code would be, in the few texts that name one Mormo no longer knows. Never the code. */
const APP_MASK = "····";
/**
 * A build's approval carries its whole brief, often 400 words: the card shows what it starts and
 * keeps the brief one tap away. Only builds, which run in a sandbox and need a second approval to
 * ship; for anything else (an email, a transfer, a ship) the text is what's being approved, so it
 * all shows. Signal and the approval's page have the brief in full.
 */
function folded(tool: string, summary: string): { summary: string; more?: string; moreLabel?: string; link?: string } {
  if (tool === "code_ship") return shipFolded(summary);
  const cut = tool === "code_change_request" ? summary.indexOf("\n\n") : -1;
  return cut < 0 ? { summary } : { summary: summary.slice(0, cut), more: summary.slice(cut).trim() };
}

/**
 * A ship approval (shipSummary in src/selfedit.ts) on its card: what ships with its counts, and
 * the checks, in two lines; the safety-critical and dependency warnings, in words, always shown;
 * the diff_hash line folded. Its file list (cut at eight) and bare signed diff URL give way to
 * a "Full review" link to the review page, which lists every file. Signal keeps the text whole.
 */
export function shipFolded(text: string): { summary: string; more?: string; moreLabel?: string; link?: string } {
  const lines = text.split("\n");
  const id = /^Ship (?:self-edit|build) #(\d+)\b/.exec(lines[0] ?? "")?.[1];
  if (!id) return { summary: text };
  const isFiles = (l: string) => /^\d+ files?, \+\d+ −\d+/.test(l);
  const counts = /^(\d+ files?, \+\d+ −\d+)/.exec(lines.find(isFiles) ?? "")?.[1];
  const warn = lines.filter((l) => l.startsWith("⚠️")).map((l) => l.replace(/^⚠️\s*/, "").replace(/^Touches safety-critical code:/, "Safety-critical:").replace(/^Adds or changes dependencies:/, "Dependencies:"));
  const checks = lines.find((l) => l.startsWith("Checks "));
  const rest = lines.slice(1).filter((l) => l.trim() && !isFiles(l) && !l.startsWith("⚠️") && l !== checks && !l.startsWith("Diff: "));
  return {
    summary: [`${lines[0]}${counts ? ` ${counts}.` : ""}`, ...(checks ? [checks] : []), ...warn].join("\n"),
    ...(rest.length ? { more: rest.join("\n"), moreLabel: "Details" } : {}),
    link: `/changes/${id}`,
  };
}

/** The head of an approval request message (agent.ts approvalMessage), with its code. */
const REQUEST = /^🔐 Needs your OK[^\n]*\(code ([ACDEFHJKMNPRTVWXY3479]{4})\)/;
/** Something that could be a code: four of the code alphabet, a letter and a digit among them. */
const CODE_LIKE = /\b(?=[A-Za-z0-9]*[3479])(?=[A-Za-z0-9]*[ACDEFHJKMNPRTVWXYacdefhjkmnprtvwxy])[ACDEFHJKMNPRTVWXY3479acdefhjkmnprtvwxy]{4}\b/g;

/** What a challenge is bound to: each item's row, tool, hash and input as stored now. */
export function batchDigest(items: PendingAction[]): string {
  const h = createHash("sha256");
  for (const a of [...items].sort((x, y) => x.item - y.item)) h.update(JSON.stringify([a.id, a.tool, a.hash ?? "", a.input, a.expires_at])).update("\n");
  return h.digest("base64url").slice(0, 32);
}

export function approvePurpose(batch: number, except: number[], digest: string): string {
  return `${APPROVE_PURPOSE}:${batch}:${except.join(".")}:${digest}`;
}

function parsePurpose(p: string): { batch: number; except: number[]; digest: string } | undefined {
  const m = /^chat_approve:(\d+):((?:\d+(?:\.\d+)*)?):([A-Za-z0-9_-]{32})$/.exec(p);
  if (!m) return undefined;
  return { batch: Number(m[1]), except: m[2] ? m[2].split(".").map(Number) : [], digest: m[3]! };
}

export class AppChat {
  private sends: number[] = [];
  private uploadsMade: number[] = [];
  private answers: number[] = [];
  private acts: number[] = [];
  /** Client message ids of recent sends, so a retried send (its reply lost) isn't said twice. */
  private sentIds = new Map<string, number>();
  private now: () => number;
  private streams = new Set<() => void>();
  /** Lapsed batches the owner has already asked for again. */
  private askedAgain = new Set<number>();

  constructor(private d: ChatDeps) {
    this.now = d.now ?? Date.now;
  }

  private get origin(): string {
    return new URL(this.d.baseUrl).origin;
  }

  /**
   * Text with every code taken out: one Mormo knows (open or closed) becomes "batch N", which the
   * model may see anyway; anything else in a code's shape is masked. `known` caches lookups.
   */
  private clean(text: string, known: Map<string, BatchState | undefined>, now: number): string {
    const out = text.replace(CODE_LIKE, (t) => {
      const c = t.toUpperCase();
      if (!known.has(c)) known.set(c, this.d.state(c, now));
      const s = known.get(c);
      return s ? `batch ${s.batch}` : t;
    });
    return maskCodes(out, [], APP_MASK);
  }

  /** With the addresses in it that can be tapped. */
  private linked<T extends { summary: string; more?: string }>(i: T): T & { urls?: string[] } {
    const urls = ownLinks(`${i.summary}\n${i.more ?? ""}`, [this.origin, ...(this.d.ownSites ?? [])]);
    return urls.length ? { ...i, urls } : i;
  }

  /** A batch as its card shows it: the stored summaries and notes, codes out, and how it stands. */
  private view(s: BatchState, known: Map<string, BatchState | undefined>, now: number): ApprovalView {
    const outcome = (st: string) => (st === "done" ? "done" : st === "failed" ? "failed" : st === "declined" ? (s.state === "approved" ? "skipped" : "denied") : st);
    const top = s.items[0];
    const first = this.clean(top ? shortText(top.tool, top.summary).split("\n")[0]! : "", known, now);
    return {
      batch: s.batch,
      state: s.state,
      title: `${first.length > 140 ? `${first.slice(0, 139)}…` : first}${s.items.length > 1 ? ` (+${s.items.length - 1} more)` : ""}`,
      status: stateText(s, this.d.tz),
      expires: s.expires_at,
      ...(s.state === "expired" && now - s.expires_at < AGAIN_MS && !this.askedAgain.has(s.batch) ? { again: true as const } : {}),
      items: s.items.map((a) => ({
        item: a.item,
        ...this.linked(folded(a.tool, this.clean(shortText(a.tool, a.summary), known, now))),
        ...(a.note ? { note: this.clean(a.note, known, now) } : {}),
        ...(s.state === "pending" ? {} : { outcome: outcome(a.status) }),
      })),
    };
  }

  /** Open approvals by batch, codes left out. */
  approvals(now = this.now(), known = new Map<string, BatchState | undefined>()): ApprovalView[] {
    const codes = [...new Set(this.d.pending(now).map((a) => a.code))];
    return codes.flatMap((c) => {
      const s = this.d.state(c, now);
      return s?.state === "pending" ? [this.view(s, known, now)] : [];
    });
  }

  /** How many things wait on the owner: open approvals, and urgent alerts nobody has acknowledged. The nav shows it. */
  waiting(now = this.now()): number {
    return new Set(this.d.pending(now).map((a) => a.batch)).size + (this.d.loud?.().length ?? 0);
  }

  /** Closed batches, newest first, as their cards show them. */
  closedApprovals(max: number, offset = 0, now = this.now()): ApprovalView[] {
    const known = new Map<string, BatchState | undefined>();
    return (this.d.closed?.(now, max, offset) ?? []).map((s) => this.view(s, known, now));
  }

  /** The inbox's cards: what waits on the owner, then the last few approvals closed. */
  private inbox(now: number) {
    const loud = this.d.loud?.() ?? [];
    const reminded = this.d.reminded?.() ?? [];
    const alerts = new Map((this.d.alerts?.views(loud.map((a) => a.id)) ?? []).map((v) => [v.id, v]));
    const reminders = new Map((this.d.reminders?.views(reminded.map((r) => r.id)) ?? []).map((v) => [v.id, v]));
    return {
      waiting: this.waiting(now),
      approvals: this.approvals(now),
      alerts: loud.flatMap((a) => (alerts.has(a.id) ? [{ id: a.id, title: a.title, detail: a.detail.slice(0, 400), at: a.created_at, view: alerts.get(a.id)! }] : [])),
      reminders: reminded.flatMap((r) => (reminders.has(r.id) ? [{ id: r.id, text: r.text, at: r.fired_at, view: reminders.get(r.id)! }] : [])),
      closed: this.closedApprovals(5, 0, now),
    };
  }

  /** Cards for these batches, open or closed, so the panel can update the ones it shows. */
  cards(batches: number[], now = this.now(), known = new Map<string, BatchState | undefined>()): ApprovalView[] {
    return [...new Set(batches)].slice(0, 50).flatMap((b) => {
      const s = this.d.state(b, now);
      return s ? [this.view(s, known, now)] : [];
    });
  }

  /**
   * History after `after`, times in the owner's format. An approval request Mormo sent is
   * replaced by its batch's card (`approvals`), so the app shows the card where the request
   * was, never its code; any other code becomes "batch N".
   */
  messages(after: number, now = this.now(), known = new Map<string, BatchState | undefined>(), before?: number) {
    const rows = before === undefined ? this.d.log.since(after) : this.d.log.before(before);
    const files = this.d.log.files(rows.filter((r) => r.files).map((r) => r.id));
    return rows.map((r): ChatMessage => {
      const shown = files.get(r.id) ?? [];
      // Files from Signal or iMessage, and those Mormo sent before it kept them, are only counted.
      const rest = r.files - shown.length;
      const cards: number[] = [];
      const all = r.text.split(PART);
      const parts = all.filter((p) => {
        const m = r.role === "mormo" ? REQUEST.exec(p) : null;
        const s = m ? this.d.state(m[1]!, now) : undefined;
        if (s) cards.push(s.batch);
        return !s;
      });
      const text = this.clean(parts.join(PART), known, now);
      const more = rest > 0 ? `(${rest} file${rest === 1 ? "" : "s"} attached; not shown here)` : "";
      const kind = r.role === "mormo" ? (r.kind ?? "reply") : undefined;
      // The first part of Mormo's message is markdown, rendered from a parsed tree: what the model
      // wrote, or a system message's card (src/cards.ts), whose head becomes the card's header.
      // Approval requests come from code in a fixed shape and are shown as their batch's card;
      // the notices after a reply stay text, shown as quieter lines. The owner's messages stay text
      // too, except for code: in one with a fence or backticks only those are read (parseOwn).
      // An alert that isn't a card (the mail digest, older rows) quotes outside text unescaped, so
      // it stays text: a link label in an email summary can't hide where it goes.
      const lead = r.role === "mormo" && parts[0] === all[0] && !REQUEST.test(all[0]!) && all[0]!.trim() ? this.clean(all[0]!, known, now) : "";
      // Read as a card only if code sent it as one: a reply that copies a card's shape stays a reply.
      const isCard = r.card === null ? mayBeCard(kind) || kind === "approval" : !!r.card;
      const head = lead && isCard ? readCard(lead) : undefined;
      const written = !!lead && (kind !== "alert" || !!head);
      const first = written ? lead : "";
      const md = written
        ? { ...(head ? { card: head } : {}), doc: parse(head ? cardBody(first) : first, this.d.baseUrl), notes: [...parts.slice(1).map((p) => this.clean(p, known, now)), ...(more ? [more] : [])] }
        : r.role === "owner" && /`|~~~/.test(text)
          ? { doc: parseOwn(text), notes: more ? [more] : [] }
          : {};
      return {
        id: r.id,
        role: r.role,
        ...(kind ? { kind } : {}),
        time: formatTime(r.at, this.d.tz),
        at: r.at,
        text: text + (more ? `${text ? "\n" : ""}${more}` : ""),
        ...md,
        ...(head && kind === "alert" && /^Alert #\d+$/.test(head.kind) ? { alert: Number(head.kind.slice(7)) } : {}),
        ...(head && kind === "reminder" && /^Reminder #\d+$/.test(head.kind) ? { reminder: Number(head.kind.slice(10)) } : {}),
        ...(shown.length ? { files: shown } : {}),
        ...(cards.length ? { approvals: cards } : {}),
      };
    });
  }

  /** Whether an event fits its per-minute limit; counts it if so. */
  private allow(list: number[], limit: number, now: number): boolean {
    const live = list.filter((t) => now - t < 60_000);
    list.splice(0, list.length, ...live);
    if (list.length >= limit) return false;
    list.push(now);
    return true;
  }

  /** Why a batch can't be answered: how it went ("already approved at <time> via Signal"), or that it's gone. */
  private closed(batch: number, now: number): string {
    const s = Number.isInteger(batch) ? this.d.state(batch, now) : undefined;
    return s && s.state !== "pending" ? `already ${stateText(s, this.d.tz)}` : "already answered or expired";
  }

  /**
   * An alert card's button, after the owner and origin checks: ack, snooze for one of the fixed
   * choices ("9am" in the device's zone if it sent a valid one), or start a read-only
   * investigation. Each answers with a line for the panel; the card redraws from the next poll.
   */
  private alertAction(b: Record<string, unknown>, reply: (code: number, body: unknown) => void): void {
    const alerts = this.d.alerts;
    if (!alerts) return reply(404, { error: "alerts aren't set up" });
    const id = Number(b.id);
    if (!Number.isInteger(id) || id <= 0) return reply(400, { error: "bad alert" });
    const view = () => alerts.views([id])[0];
    switch (b.action) {
      case "ack": {
        const acked = alerts.ack(id);
        if (!acked.length) return reply(409, { error: view() ? `alert #${id} is already acknowledged or resolved` : `there's no alert #${id}` });
        log.info("app chat: alert acknowledged", { id });
        return reply(200, { ok: true, message: `Acknowledged #${id}.`, alert: view() });
      }
      case "snooze": {
        if (!SNOOZES.includes(b.for as SnoozeFor)) return reply(400, { error: "snooze for 1h, 4h or 9am" });
        const r = alerts.snooze(id, b.for as SnoozeFor, typeof b.tz === "string" ? b.tz : undefined);
        if ("error" in r) return reply(409, { error: r.error });
        return reply(200, { ok: true, message: `Snoozed #${id} until ${formatTime(r.snoozed_until!, this.d.tz)}.`, alert: view() });
      }
      case "investigate": {
        const r = alerts.investigate(id);
        if ("error" in r) return reply(r.status, { error: r.error });
        return reply(202, { ok: true, message: `Investigating #${id}, read-only. The findings will follow.`, alert: view() });
      }
      default:
        return reply(400, { error: "unknown action" });
    }
  }

  /**
   * A reminder card's button, after the owner and origin checks: snooze for one of the configured
   * choices, or done. `at` is when the card was sent, so a card for an earlier occurrence is told
   * it's out of date rather than acting on the newer one.
   */
  private async reminderAction(b: Record<string, unknown>, reply: (code: number, body: unknown) => void): Promise<void> {
    const reminders = this.d.reminders;
    if (!reminders) return reply(404, { error: "reminders aren't set up" });
    const id = Number(b.id);
    if (!Number.isInteger(id) || id <= 0) return reply(400, { error: "bad reminder" });
    const at = typeof b.at === "number" && Number.isFinite(b.at) ? b.at : undefined;
    const view = () => reminders.views([id])[0];
    switch (b.action) {
      case "snooze": {
        if (typeof b.for !== "string" || b.for.length > 20) return reply(400, { error: "snooze for one of the card's choices" });
        const r = await reminders.snooze(id, b.for, at);
        if (!r.ok) return reply(r.status, { error: r.error, reminder: view() });
        return reply(200, { ok: true, message: snoozedText(r, this.d.tz), reminder: view() });
      }
      case "done": {
        const r = reminders.done(id, at);
        if (!r.ok) return reply(r.status, { error: r.error, reminder: view() });
        return reply(200, { ok: true, message: `Reminder #${id} ${r.already ? "was already" : "is"} done.`, reminder: view() });
      }
      default:
        return reply(400, { error: "unknown action" });
    }
  }

  /**
   * Settings' history buttons, after the owner and origin checks. Hiding and showing again need the
   * session only. Erasing can't be undone, so it needs a fresh passkey check, over a challenge that
   * says how much goes.
   */
  private async historyAction(b: Record<string, unknown>, reply: (code: number, body: unknown) => void): Promise<void> {
    const h = this.d.history;
    if (!h) return reply(404, { error: "not set up here" });
    const say = (message: string) => reply(200, { ok: true, message, history: h.view() });
    if (b.action === "start_over") {
      await h.startOver();
      return say("Started over. The next message begins a new conversation.");
    }
    if (b.action === "show_again") {
      h.showAgain();
      return say("The earlier messages are back in the chat.");
    }
    if (b.action !== "erase") return reply(400, { error: "unknown action" });
    if (b.step === "begin") {
      if (!isErase(b.older)) return reply(400, { error: "choose what to erase" });
      if (!this.d.passkeys.enrolled) return reply(400, { error: "no passkey registered; ask Mormo for an app passkey link" });
      return reply(200, { challenge: this.d.passkeys.challenge(`${ERASE_PURPOSE}:${b.older}`), rpId: this.d.passkeys.rpId, ids: this.d.passkeys.credentialIds(OWNER) });
    }
    if (b.step !== "finish" || typeof b.challenge !== "string" || !b.assertion || typeof b.assertion !== "object") return reply(400, { error: "bad request" });
    let purpose: string;
    try {
      purpose = this.d.passkeys.verify(b.challenge, b.assertion as Assertion, OWNER);
    } catch (e) {
      log.warn("app chat: erase assertion refused", { error: String(e).slice(0, 200) });
      return reply(403, { error: "passkey check failed; nothing was erased" });
    }
    const what = purpose.startsWith(`${ERASE_PURPOSE}:`) ? purpose.slice(ERASE_PURPOSE.length + 1) : "";
    if (!isErase(what)) return reply(403, { error: "not a request to erase" });
    const n = await h.erase(what);
    return say(`Erased (${ERASE[what].toLowerCase()}): ${n.chat.toLocaleString("en-US")} from the chat, ${n.model.toLocaleString("en-US")} from what the model was sent.`);
  }

  private allowSend(now: number): boolean {
    return this.allow(this.sends, SEND_LIMIT, now);
  }

  /**
   * The settings' push actions, after the same-origin check: save or drop this device's
   * subscription, push it a test, or set what Signal still gets. Limited with sends, so a loop
   * in the page can't flood the push service.
   */
  private async pushAction(b: Record<string, unknown>, now: number, reply: (code: number, body: unknown) => void): Promise<void> {
    const push = this.d.push!;
    if (!this.allowSend(now)) return reply(429, { error: "too many requests; wait a minute" });
    const endpoint = typeof b.endpoint === "string" ? b.endpoint : "";
    switch (b.action) {
      case "subscribe":
        try {
          const added = push.subscribe(b.subscription as Subscription, typeof b.device === "string" ? b.device : "device");
          if (added) log.info("app chat: a device turned on notifications");
          return reply(200, { ok: true, devices: push.count() });
        } catch (e) {
          return reply(400, { error: e instanceof Error ? e.message : "bad subscription" });
        }
      case "unsubscribe":
        // "all": the owner saw a device they don't know in the alert for it, and stops every one.
        if (b.all === true) push.unsubscribeAll();
        else push.unsubscribe(endpoint);
        return reply(200, { ok: true, devices: push.count() });
      case "test": {
        if (!push.has(endpoint)) return reply(404, { error: "this device isn't subscribed; turn notifications on first" });
        const r = await push.test(endpoint);
        return reply(200, { delivered: r.delivered });
      }
      case "mirror":
        if (!MIRRORS.includes(b.value as Mirror)) return reply(400, { error: "pick all, urgent or off" });
        push.setMirror(b.value as Mirror);
        log.info("app chat: mirror set", { mirror: b.value });
        return reply(200, { ok: true });
      default:
        return reply(400, { error: "unknown action" });
    }
  }

  /**
   * Server-sent events for the open panel: `{doc}` is the reply so far, rendered as a message is
   * (codes out), `{doing}` what Mormo is on ("Searching the web"), and `{}` means fetch, with any
   * draft finished or taken back. It carries nothing
   * the poll doesn't end up with, so a panel without it only waits longer.
   */
  private stream(req: IncomingMessage, res: ServerResponse, headers: Record<string, string>): void {
    // no-transform: a compressing proxy would hold the text back.
    res.writeHead(200, { ...headers, "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" });
    const known = new Map<string, BatchState | undefined>();
    let timer: NodeJS.Timeout | undefined;
    let sent = "";
    let told: string | undefined;
    const event = () => {
      const { text, doing } = this.d.log.live;
      if (doing && doing !== told) res.write(`data: ${JSON.stringify({ doing })}\n\n`);
      told = doing;
      if (text === undefined) {
        sent = "";
        return void (doing || res.write("data: {}\n\n"));
      }
      // Drafts are paced, and a slow phone gets the latest one rather than a queue of them.
      timer ??= setTimeout(() => {
        timer = undefined;
        const now = this.d.log.live.text;
        if (now === undefined) return;
        if (res.writableNeedDrain) return event();
        const show = settled(this.clean(now, known, this.now()));
        if (show.trim() && show !== sent) res.write(`data: ${JSON.stringify({ doc: parse((sent = show), this.d.baseUrl) })}\n\n`);
      }, DRAFT_MS);
    };
    const stop = this.d.log.live.listen(event);
    // Requests are checked as they arrive and this one stays open, so its session is checked again.
    const beat = setInterval(() => (this.d.signedIn?.(req) === false ? close() : res.write(": here\n\n")), this.d.streamCheckMs ?? STREAM_CHECK_MS);
    const close = () => {
      stop();
      clearInterval(beat);
      clearTimeout(timer);
      this.streams.delete(close);
      res.end();
    };
    res.on("close", close);
    this.streams.add(close);
    if (this.streams.size > MAX_STREAMS) this.streams.values().next().value!();
    res.write("retry: 1000\n\n");
    event();
  }

  /** /app/chat/*, behind requireSession. */
  handle: Route = async (req, res, url, headers, user) => {
    const reply = (code: number, body: unknown) => void res.writeHead(code, { ...headers, "Content-Type": "application/json" }).end(JSON.stringify(body));
    // requireSession admits only the owner today; this keeps chat the owner's if that changes.
    if (user !== OWNER) {
      req.resume();
      return reply(403, { error: "only the owner can use chat" });
    }
    const path = url.pathname.slice(CHAT_PATH.length);
    try {
      if (req.method === "GET" && path === "messages") {
        req.resume();
        const after = Math.max(0, Math.floor(Number(url.searchParams.get("after")) || 0));
        const now = this.now();
        // Voice notes the panel shows as still transcribing, so their transcript fills in.
        const waiting = (url.searchParams.get("files") ?? "").split(",").filter(Boolean);
        // Cards the panel shows as open, so each flips to how it went once answered anywhere.
        const asked = (url.searchParams.get("cards") ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
        // Alert cards the panel shows, so each redraws once acked, snoozed or investigated anywhere.
        const alertsAsked = (url.searchParams.get("alerts") ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
        const remindersAsked = (url.searchParams.get("reminders") ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
        const known = new Map<string, BatchState | undefined>();
        if (url.searchParams.get("fg") === "1") this.d.log.seen();
        // Scrolled back: the page of messages before the oldest one shown.
        const before = Math.floor(Number(url.searchParams.get("before")) || 0) || undefined;
        const messages = this.messages(after, now, known, before);
        const loud = this.d.loud?.() ?? [];
        return reply(200, {
          messages,
          ...(after === 0 ? { more: messages.length > 0 && this.d.log.before(messages[0]!.id, 1).length > 0 } : {}),
          waiting: this.waiting(now),
          loud: loud.map((a) => ({ id: a.id, title: a.title, severity: a.severity })),
          approvals: this.approvals(now, known),
          cards: this.cards([...messages.flatMap((m) => m.approvals ?? []), ...asked], now, known),
          alerts: this.d.alerts ? this.d.alerts.views([...messages.flatMap((m) => (m.alert ? [m.alert] : [])), ...alertsAsked].slice(-50)) : [],
          reminders: this.d.reminders ? this.d.reminders.views([...messages.flatMap((m) => (m.reminder ? [m.reminder] : [])), ...remindersAsked].slice(-50)) : [],
          // The settings with the first page of history, so the first draw is already in them.
          ...(after === 0 ? { prefs: this.d.prefs?.get(user) ?? DEFAULT_PREFS } : {}),
          // On every poll, so a switch made in the chat ("smart mode on") or a lapse shows without a reload.
          ...(this.d.mode ? { mode: this.d.mode.get() } : {}),
          typing: this.d.log.typing(),
          passkey: this.d.passkeys.enrolled > 0,
          attach: !!this.d.uploads,
          ...(waiting.length ? { files: this.d.log.fileViews(waiting) } : {}),
        });
      }
      if (req.method === "GET" && path === "inbox") {
        req.resume();
        return reply(200, this.inbox(this.now()));
      }
      if (req.method === "GET" && path === "stream") {
        req.resume();
        // Another of Mormo's sites couldn't read it, but could use up the open streams.
        if (!["same-origin", undefined].includes(req.headers["sec-fetch-site"] as string | undefined)) return reply(403, { error: "wrong origin" });
        return this.stream(req, res, headers);
      }
      if (req.method === "GET" && path.startsWith("file/")) {
        req.resume();
        return this.serveFile(req, res, path.slice(5), headers);
      }
      if (req.method === "GET" && path === "push" && this.d.push) {
        req.resume();
        return reply(200, { key: this.d.push.publicKey, ...(this.d.push.mirrorTo ? { mirror: this.d.push.mirror(), mirror_to: this.d.push.mirrorTo } : {}), devices: this.d.push.count() });
      }
      if (req.method !== "POST" || !["send", "upload", "approve", "deny", "again", "alert", "reminder", "prefs", "mode", "history", "signout", ...(this.d.push ? ["push"] : [])].includes(path)) {
        req.resume();
        return reply(404, { error: "not found" });
      }
      if (path === "upload") return await this.upload(req, reply);
      if (!sameOrigin(req, this.origin)) {
        req.resume();
        log.warn("app chat: refused a request from another origin", { path });
        return reply(403, { error: "wrong origin" });
      }
      const b = (await readBody(req)) as Record<string, unknown>;
      const now = this.now();
      if (path === "send") {
        const text = typeof b.text === "string" ? sentText(b.text) : "";
        const ids = Array.isArray(b.uploads) ? b.uploads.map(String) : [];
        if (!text && !ids.length) return reply(400, { error: "empty message" });
        if (text.length > MAX_TEXT) return reply(413, { error: `messages are at most ${MAX_TEXT} characters` });
        if (ids.length && !this.d.uploads) return reply(400, { error: "attachments aren't set up" });
        // The page gives each message an id and keeps it across retries: one already said is
        // acknowledged, not said again (its uploads, already taken, would refuse it anyway).
        const cid = typeof b.cid === "string" && CLIENT_ID.test(b.cid) ? b.cid : undefined;
        for (const [k, at] of this.sentIds) if (now - at > CLIENT_ID_MS) this.sentIds.delete(k);
        if (cid && this.sentIds.has(cid)) return reply(202, { ok: true, duplicate: true });
        if (!this.allowSend(now)) return reply(429, { error: "too many messages; wait a minute" });
        let attachments: Attachment[] = [];
        try {
          attachments = ids.length ? this.d.uploads!.take(ids) : [];
        } catch (e) {
          if (e instanceof UploadError) return reply(e.status, { error: e.message });
          throw e;
        }
        if (cid) this.sentIds.set(cid, now);
        this.d.say(text, attachments);
        return reply(202, { ok: true });
      }
      if (path === "push") return await this.pushAction(b, now, reply);
      if (path === "again") {
        // The owner's own words, naming only the batch: what it was for is in Mormo's record, and
        // text from outside in a summary must not come back as if the owner had said it.
        const batch = Number(b.batch);
        const s = Number.isInteger(batch) ? this.d.state(batch, now) : undefined;
        if (s?.state !== "expired") return reply(409, { error: s ? `it's ${stateText(s, this.d.tz)}` : "there's no such request" });
        if (this.askedAgain.has(batch)) return reply(409, { error: "already asked" });
        if (!this.allowSend(now)) return reply(429, { error: "too many messages; wait a minute" });
        this.askedAgain.add(batch);
        this.d.say(`Approval batch ${batch} expired before I answered it. If it still makes sense, check nothing has changed and ask me for it again.`, []);
        return reply(202, { ok: true });
      }
      if (path === "signout") {
        if (!this.d.signOutOthers) return reply(404, { error: "not set up here" });
        const n = this.d.signOutOthers(req);
        log.info("app: signed out other devices", { sessions: n });
        return reply(200, { ok: true, message: n ? `Signed out ${n} other session${n === 1 ? "" : "s"}.` : "No other device was signed in." });
      }
      if (path === "history") {
        if (!this.allow(this.answers, ANSWER_LIMIT, now)) return reply(429, { error: "too many tries; wait a minute" });
        return await this.historyAction(b, reply);
      }
      if (path === "alert" || path === "reminder" || path === "prefs" || path === "mode") {
        if (!this.allow(this.acts, ACTION_LIMIT, now)) return reply(429, { error: "too many taps; wait a minute" });
        if (path === "alert") return this.alertAction(b, reply);
        if (path === "reminder") return await this.reminderAction(b, reply);
        if (path === "mode") {
          if (!this.d.mode) return reply(404, { error: "the mode can't be changed here" });
          try {
            const v = this.d.mode.set(b);
            log.info("app chat: mode set", { mode: v.mode });
            return reply(200, v);
          } catch (e) {
            if (e instanceof ModeError) return reply(400, { error: e.message });
            throw e;
          }
        }
        if (!this.d.prefs) return reply(404, { error: "settings aren't kept here" });
        try {
          return reply(200, this.d.prefs.set(user, b));
        } catch (e) {
          if (e instanceof PrefsError) return reply(400, { error: e.message });
          throw e;
        }
      }
      // Approve and deny, begin and finish alike: a failing passkey or a script can't retry fast.
      if (!this.allow(this.answers, ANSWER_LIMIT, now)) {
        log.warn("app chat: approval attempts rate limited", { path });
        return reply(429, { error: "too many tries; wait a minute" });
      }
      const batch = Number(b.batch);
      const items = Number.isInteger(batch) ? this.d.pending(now).filter((a) => a.batch === batch) : [];
      if (path === "deny") {
        if (!items.length) return reply(409, { error: this.closed(batch, now) });
        log.info("app chat: denied", { batch });
        this.d.decline(items[0]!.code);
        return reply(202, { ok: true });
      }
      // approve
      if (b.step === "begin") {
        if (!items.length) return reply(409, { error: this.closed(batch, now) });
        if (!this.d.passkeys.enrolled) return reply(400, { error: "no passkey registered; ask Mormo for an app passkey link" });
        const except = Array.isArray(b.except) ? [...new Set(b.except.map(Number))].sort((x, y) => x - y) : [];
        if (except.some((n) => !Number.isInteger(n))) return reply(400, { error: "bad selection" });
        const sel = select(items, except.length ? { except } : {});
        if ("error" in sel) return reply(400, { error: sel.error.replace(/Reply "no [^"]*" to cancel it\./, "Use Deny to cancel it.") });
        const challenge = this.d.passkeys.challenge(approvePurpose(batch, except, batchDigest(items)));
        return reply(200, { challenge, rpId: this.d.passkeys.rpId, ids: this.d.passkeys.credentialIds(OWNER) });
      }
      if (b.step === "finish" && typeof b.challenge === "string" && b.assertion && typeof b.assertion === "object") {
        let purpose: string;
        try {
          // Only the owner's passkey, with user verification, over a challenge still live and unused.
          purpose = this.d.passkeys.verify(b.challenge, b.assertion as Assertion, OWNER);
        } catch (e) {
          log.warn("app chat: approval assertion refused", { error: String(e).slice(0, 200) });
          return reply(403, { error: "passkey check failed; nothing was approved" });
        }
        const p = parsePurpose(purpose);
        if (!p) return reply(403, { error: "not an approval" });
        // What runs is what the challenge was issued for, looked up again now; the body names nothing.
        const live = this.d.pending(this.now()).filter((a) => a.batch === p.batch);
        if (!live.length) return reply(409, { error: this.closed(p.batch, this.now()) });
        if (batchDigest(live) !== p.digest) return reply(409, { error: "the approval changed since you opened it; nothing was done" });
        log.info("app chat: approved with a passkey", { batch: p.batch, except: p.except.length });
        this.d.approve(live[0]!.code, p.except.length ? { except: p.except } : undefined);
        return reply(202, { ok: true });
      }
      return reply(400, { error: "bad request" });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.warn("app chat: request failed", { path, error: msg.slice(0, 200) });
      if (!res.headersSent) reply(400, { error: msg.slice(0, 200) });
    }
  };

  /**
   * One attachment, as raw bytes. Not JSON, so instead of the JSON check it needs the exact Origin,
   * a same-origin fetch and the X-Upload-Name header (which forces a CORS preflight we never answer).
   */
  private async upload(req: IncomingMessage, reply: (code: number, body: unknown) => void): Promise<void> {
    const site = req.headers["sec-fetch-site"];
    const name = req.headers["x-upload-name"];
    if (req.headers.origin !== this.origin || (site !== undefined && site !== "same-origin") || typeof name !== "string") {
      req.resume();
      log.warn("app chat: refused an upload from another origin");
      return reply(403, { error: "wrong origin" });
    }
    if (!this.d.uploads) {
      req.resume();
      return reply(404, { error: "attachments aren't set up" });
    }
    if (Number(req.headers["content-length"] ?? 0) > MAX_UPLOAD) {
      req.resume();
      return reply(413, { error: `files are at most ${MAX_UPLOAD / (1024 * 1024)} MB` });
    }
    // A video's pieces after the first are one upload, not many, for the rate limit.
    const part = typeof req.headers["x-upload-id"] === "string" ? req.headers["x-upload-id"] : undefined;
    if (!part && !this.allow(this.uploadsMade, UPLOAD_LIMIT, this.now())) {
      req.resume();
      return reply(429, { error: "too many files; wait a minute" });
    }
    let data: Buffer;
    try {
      data = await readRaw(req, MAX_UPLOAD);
    } catch {
      return reply(413, { error: `files are at most ${MAX_UPLOAD / (1024 * 1024)} MB` });
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(name);
    } catch {
      decoded = "";
    }
    const total = req.headers["x-upload-total"];
    if (typeof total === "string") {
      // A video, in pieces (src/app-uploads.ts): 200 with how much is in, 201 with the file once whole.
      try {
        const up = this.d.uploads;
        const r = part ? up.append(part, Number(req.headers["x-upload-offset"]), data) : up.begin(data, req.headers["content-type"] ?? "", decoded, Number(total));
        if ("received" in r) return reply(200, r);
        log.info("app chat: file uploaded", { kind: r.kind, type: r.type, size: r.size });
        return reply(201, view(r));
      } catch (e) {
        if (e instanceof UploadError) return reply(e.status, { error: e.message, ...e.extra });
        throw e;
      }
    }
    try {
      let declared = req.headers["content-type"] ?? "";
      const { kind, type } = classify(data, declared, decoded);
      // A voice note is stored as iOS can play it, with its length (docs/app.md); the
      // voice pipeline then reads that copy. If it can't be converted, the original is kept.
      const playable = kind === "audio" && this.d.playable ? await this.d.playable(data, type).catch(() => undefined) : undefined;
      if (playable?.length) {
        data = playable;
        declared = "audio/mp4";
        decoded = decoded.replace(/\.[A-Za-z0-9]{1,5}$/, "") + ".m4a";
      } else if (kind === "audio" && this.d.playable) log.warn("app chat: a voice note couldn't be made playable on iOS; kept as uploaded", { type });
      const row = this.d.uploads.put(data, declared, decoded);
      log.info("app chat: file uploaded", { kind: row.kind, type: row.type, size: row.size });
      return reply(201, view(row));
    } catch (e) {
      if (e instanceof UploadError) return reply(e.status, { error: e.message });
      throw e;
    }
  }

  /** A stored file back to the owner's page, with ranges for Safari's audio player. */
  private serveFile(req: IncomingMessage, res: ServerResponse, id: string, headers: Record<string, string>): void {
    // A video Mormo sent (90 MB at most) plays in the thread, streamed. The owner's own don't: they
    // can be gigabytes, and file_publish gives a link.
    const v = this.d.uploads?.ownVideo(id);
    if (v) {
      const size = statSync(v.path).size;
      const h = { ...headers, ...serveHeaders(v.row) };
      const range = byteRange(typeof req.headers.range === "string" ? req.headers.range : undefined, size);
      if (range === "bad") return void res.writeHead(416, { ...h, "Content-Range": `bytes */${size}` }).end();
      if (range) res.writeHead(206, { ...h, "Content-Range": `bytes ${range.start}-${range.end}/${size}`, "Content-Length": String(range.end - range.start + 1) });
      else res.writeHead(200, { ...h, "Content-Length": String(size) });
      return void createReadStream(v.path, range ?? {}).on("error", () => res.destroy()).pipe(res);
    }
    if (this.d.uploads?.get(id)?.kind === "video") return void res.writeHead(404, { ...headers, "Content-Type": "text/plain" }).end("ask Mormo for a link to this video\n");
    const f = this.d.uploads?.file(id);
    if (!f) return void res.writeHead(404, { ...headers, "Content-Type": "text/plain" }).end("no longer kept\n");
    const h = { ...headers, ...serveHeaders(f.row) };
    const range = byteRange(typeof req.headers.range === "string" ? req.headers.range : undefined, f.data.length);
    if (range === "bad") return void res.writeHead(416, { ...h, "Content-Range": `bytes */${f.data.length}` }).end();
    // An explicit length on both: Safari's player won't read a duration from a chunked reply.
    if (range) return void res.writeHead(206, { ...h, "Content-Range": `bytes ${range.start}-${range.end}/${f.data.length}`, "Content-Length": String(range.end - range.start + 1) }).end(f.data.subarray(range.start, range.end + 1));
    res.writeHead(200, { ...h, "Content-Length": String(f.data.length) }).end(f.data);
  }
}

/** A raw body up to `max` bytes. Past that it rejects at once and drains the rest unread, so the 413 still reaches the page. */
function readRaw(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    const onData = (c: Buffer) => {
      n += c.length;
      if (n <= max) return void chunks.push(c);
      req.off("data", onData);
      req.resume();
      reject(new Error("body too large"));
    };
    req.on("data", onData);
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** A message as sent from the composer: src/web/helpers.js has the browser's twin. */
export function sentText(s: string): string {
  const t = s.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
  return t.includes("\n") ? t : t.trim();
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_BODY) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("bad request");
  return v;
}
