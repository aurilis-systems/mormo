import { createHash, randomBytes } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DB } from "./db.js";
import { log } from "./log.js";
import { formatTime } from "./time.js";
import { maskCodes } from "./cli.js";
import { select, stateText, type BatchState, type PendingAction, type Selection } from "./agent/actions.js";
import { OWNER, type Assertion, type Passkeys } from "./bot/passkey.js";
import type { Attachment, Channel, OutKind } from "./channels/types.js";
import { MIRRORS, noteFor, type Mirror, type PushSettings, type Subscription } from "./push.js";
import { MARKDOWN_CSS, PART, RENDER_SCRIPT, parse, parseOwn, type Block } from "./markdown.js";
import { ChatLive, settled } from "./chat-live.js";
import { cardBody, mayBeCard, readCard, type CardHead } from "./cards.js";
import { fontFaceCss } from "./brief-font.js";
import { CHUNK, ChatUploads, LIMITS, MAX_FILES, MAX_UPLOAD,UPLOADS_SCHEMA, UploadError, byteRange, classify, serveHeaders, transcriptOf, view, type FileView, type UploadRow } from "./app-uploads.js";
import { SNOOZES, type AlertActions, type SnoozeFor } from "./alerts/actions.js";
import { snoozedText, STALE_MS, type Refusal, type ReminderView, type Snoozed } from "./reminders.js";
import { DEFAULT_PREFS, PrefsError, type AppPrefs } from "./app-prefs.js";
import { ModeError, type ModeView } from "./app-mode.js";
import { SENDER_PRESETS } from "./ui/sender-colors.js";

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

export const CHAT_PATH = "/app/chat/";
export const MANIFEST_PATH = "/app/manifest.webmanifest";
export const SW_PATH = "/app/sw.js";
/** The challenge purpose prefix for an app approval; never a sign-in or a bot action. */
export const APPROVE_PURPOSE = "chat_approve";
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

  /** Rows after `after` in order; with none given, the latest `max`. */
  since(after = 0, max = HISTORY): ChatRow[] {
    if (after > 0) return this.db.prepare("SELECT id, at, role, via, text, files, kind, card FROM chat_log WHERE id > ? ORDER BY id LIMIT ?").all(after, max) as unknown as ChatRow[];
    return (this.db.prepare("SELECT id, at, role, via, text, files, kind, card FROM chat_log ORDER BY id DESC LIMIT ?").all(max) as unknown as ChatRow[]).reverse();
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
  /** "expires <time>" while open, then how it went: "approved at <time> via app". */
  status: string;
  /** Each item's summary and legal note as stored (codes taken out), and once closed, what became of it. `more` is a build's brief, folded. */
  items: { item: number; summary: string; more?: string; moreLabel?: string; link?: string; note?: string; outcome?: string }[];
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
  const id = /^Ship self-edit #(\d+)\b/.exec(lines[0] ?? "")?.[1];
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

  /** A batch as its card shows it: the stored summaries and notes, codes out, and how it stands. */
  private view(s: BatchState, known: Map<string, BatchState | undefined>, now: number): ApprovalView {
    const outcome = (st: string) => (st === "done" ? "done" : st === "failed" ? "failed" : st === "declined" ? (s.state === "approved" ? "skipped" : "denied") : st);
    return {
      batch: s.batch,
      state: s.state,
      status: stateText(s, this.d.tz),
      items: s.items.map((a) => ({
        item: a.item,
        ...folded(a.tool, this.clean(a.summary, known, now)),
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
  messages(after: number, now = this.now(), known = new Map<string, BatchState | undefined>()) {
    const rows = this.d.log.since(after);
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

  /** A state-changing request from the app's own page: exact Origin, JSON body, not cross-site. */
  private sameOrigin(req: IncomingMessage): boolean {
    const site = req.headers["sec-fetch-site"];
    return req.headers.origin === this.origin && /^application\/json\b/i.test(req.headers["content-type"] ?? "") && (site === undefined || site === "same-origin");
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
        const messages = this.messages(after, now, known);
        return reply(200, {
          messages,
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
      if (req.method !== "POST" || !["send", "upload", "approve", "deny", "alert", "reminder", "prefs", "mode", ...(this.d.push ? ["push"] : [])].includes(path)) {
        req.resume();
        return reply(404, { error: "not found" });
      }
      if (path === "upload") return await this.upload(req, reply);
      if (!this.sameOrigin(req)) {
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

  /**
   * The home page's CSP with the panel's script: by nonce, plus the service worker and manifest.
   * Images, audio and fonts come from this origin only; blob: is the composer's own previews of
   * what is about to be sent and the voice note just recorded, made on the page from local files.
   */
  pageHeaders(nonce: string): Record<string, string> {
    return {
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; img-src data: blob: 'self'; media-src blob: 'self'; font-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "Cache-Control": "no-store",
    };
  }

  /** The panel for the home page: markup, the script (allowed by `nonce`) and its head tags. */
  panel(client: string): { nonce: string; html: string } {
    const nonce = randomBytes(16).toString("base64");
    return { nonce, html: `${PANEL}<script nonce="${nonce}">${client}${PANEL_SCRIPT}</script>` };
  }
}

/** The PWA's head tags: installable on the home screen, with the logo the pages server serves. */
export const PWA_HEAD = `<link rel="manifest" href="${MANIFEST_PATH}"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Mormo">`;

/** What the file picker offers: what Mormo can read. The server decides from the bytes anyway. */
const ACCEPT_FILES = ".pdf,.txt,.md,.csv,.json,.mp4,.mov,.m4v,.webm,application/pdf,text/plain,text/markdown,text/csv,application/json,video/mp4,video/quicktime,video/x-m4v,video/webm";
/** The server's limits, so the composer can refuse an oversized file before uploading it, and a video's piece size. */
const CLIENT_LIMITS = { image: LIMITS.image, pdf: LIMITS.pdf, text: LIMITS.text, video: LIMITS.video, chunk: CHUNK, files: MAX_FILES };

// Icons for the composer and thread: plain strokes in the text color, no emoji (the owner's rule).
const svg = (d: string) => `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICONS = {
  plus: svg(`<path d="M12 5v14M5 12h14"/>`),
  send: svg(`<path d="M12 19V5M5 12l7-7 7 7"/>`),
  mic: svg(`<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>`),
  x: svg(`<path d="M6 6l12 12M18 6L6 18"/>`),
  photo: svg(`<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10.5" r="1.5"/><path d="M21 16l-5-5-9 8"/>`),
  camera: svg(`<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>`),
  file: svg(`<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>`),
};

/**
 * The panel's look, on the shared stylesheet's tokens: a bordered thread, messages with their
 * time and sender in Berkeley Mono (served from /briefs/font/, as the briefs use it; the device's
 * mono without it), clear approval cards, and the composer pinned to the bottom above the safe
 * area and the keyboard (--kb, set from visualViewport). Touch targets are 44px or more; 16px
 * text keeps iOS from zooming into the input.
 */
export const PANEL_CSS = `
:root{--bm:"Berkeley Mono",var(--mono);--c-you:${DEFAULT_PREFS.colors.you};--c-mormo:${DEFAULT_PREFS.colors.mormo}}
.wrap{padding-bottom:calc(120px + env(safe-area-inset-bottom))}
#chat{margin-top:16px}
#settings .ah{display:block;margin:16px 0 4px;font-weight:600}#settings .ah:first-child{margin-top:0}#settings .acts{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0}
#mirror,#mode-dur{min-height:44px;font:16px var(--sans);color:var(--ink);background:var(--bg);border:1px solid var(--rule);border-radius:8px;padding:0 10px;max-width:100%}
#log{border:1px solid var(--rule);border-radius:12px;padding:12px 14px;min-height:200px;max-height:min(65vh,680px);overflow-y:auto;overscroll-behavior:contain}
#log:empty::before{content:"No messages yet.";color:var(--mute)}
.msg{margin:0 0 16px;padding-left:10px;border-left:3px solid transparent}.msg:last-child{margin-bottom:0}.msg.me{border-left-color:var(--c-you)}.msg.mo{border-left-color:var(--c-mormo)}
.msg.cont{margin-top:-12px;padding-top:4px}
.mh,.appr .ah,.note,#rec-time,.att .nm,.chip{font-family:var(--bm);font-size:12px;line-height:1.4;color:var(--mute)}
.mh{margin:0 0 2px;letter-spacing:.02em}.mt{white-space:pre-wrap;margin:0;line-height:1.5}.msg.me .md p{white-space:pre-wrap}
.mh .who{font-weight:600}.msg.me .who{color:color-mix(in srgb,var(--c-you) 65%,var(--ink))}.msg.mo .who{color:color-mix(in srgb,var(--c-mormo) 65%,var(--ink))}
.mh .tm{font:inherit;letter-spacing:inherit;color:inherit;background:none;border:0;padding:4px 0;margin:-4px 0;cursor:pointer;text-align:left;-webkit-tap-highlight-color:transparent}
.aa{margin:8px 0 0}.aa .note{margin:0 0 6px}.aa .acts{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 6px}.aa .acts[hidden]{display:none}
.btn.inv{border-color:var(--bad);color:var(--bad)}
#composer.drop{outline:2px dashed var(--mute);outline-offset:-4px}
.cl{display:flex;flex-wrap:wrap;align-items:center;gap:2px;margin:4px 0}.cl .meta{width:56px}
.sw{width:44px;height:44px;border:0;background:none;padding:8px;cursor:pointer}.sw span{display:block;width:28px;height:28px;border-radius:14px}.sw[aria-pressed=true] span{outline:2px solid var(--ink);outline-offset:2px}
.cl input[type=color]{width:44px;height:44px;border:0;padding:6px;background:none}
#tz{min-height:44px;font:16px var(--sans);color:var(--ink);background:var(--bg);border:1px solid var(--rule);border-radius:8px;padding:0 10px;width:100%;max-width:360px}
.ck{display:flex;gap:10px;align-items:center;min-height:44px}.ck input{width:22px;height:22px;margin:0}
.msg.ev .mt,.msg.ev .md{font-size:14px}
.msg .sc{border:1px solid var(--rule);border-radius:12px;padding:10px 12px;margin:2px 0 0;max-width:520px}.sc .st{margin:0 0 4px;font-weight:600;line-height:1.35;overflow-wrap:anywhere}
.sc .sk{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:0 0 8px;font-family:var(--bm);font-size:12px;color:var(--mute)}.sc .ss{padding:1px 8px;border:1px solid var(--rule);border-radius:999px;color:var(--ink)}
.sc .md .card{margin:8px 0 0}.note{margin:6px 0 0;white-space:pre-wrap;overflow-wrap:anywhere}
.mf{display:flex;flex-wrap:wrap;gap:8px;margin:6px 0 0}
.mf .ph img{display:block;width:120px;height:120px;object-fit:cover;border-radius:8px;border:1px solid var(--rule)}
.mf .au{flex-basis:100%}.mf video{display:block;max-width:100%;max-height:360px;border-radius:8px;margin-bottom:6px}.mf audio{display:block;width:100%;max-width:360px;height:44px}.mf .tr{margin:4px 0 0;white-space:pre-wrap}
.chip{display:inline-flex;align-items:center;min-height:44px;padding:0 12px;border:1px solid var(--rule);border-radius:8px;text-decoration:none;color:var(--ink)}
.appr{border:1px solid var(--rule);border-radius:12px;padding:10px 12px;margin:0 0 12px;font-size:14px}
.msg .appr{margin:6px 0 0}.appr.pending{border-left:3px solid var(--ink)}.appr:not(.pending){color:var(--mute)}
.appr .ah{margin:0 0 6px;letter-spacing:.02em}.appr.pending .ah{color:var(--ink)}.appr .exp{margin-left:6px;color:var(--mute)}
.appr .it{margin:0 0 6px;white-space:pre-wrap}.appr .more{margin:0 0 6px}.appr .more summary{min-height:44px;line-height:44px;cursor:pointer;color:var(--mute)}.appr label{display:flex;gap:10px;align-items:flex-start;min-height:44px;margin:0}
.appr input[type=checkbox]{width:22px;height:22px;margin:2px 0 0;flex:none}
.appr .acts{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}
.btn{min-height:44px;padding:0 18px;border-radius:22px;border:1px solid var(--ink);background:var(--bg);color:var(--ink);cursor:pointer}.btn.pri{background:var(--ink);color:var(--bg)}.btn:disabled{opacity:.5}
#out:empty{display:none}
#composer{position:fixed;left:0;right:0;bottom:var(--kb,0px);z-index:10;background:var(--bg);border-top:1px solid var(--rule);padding:8px max(8px,env(safe-area-inset-right)) calc(8px + env(safe-area-inset-bottom)) max(8px,env(safe-area-inset-left))}
#composer.kb{padding-bottom:8px}
#composer>*{max-width:760px;margin-left:auto;margin-right:auto}
.row{display:flex;align-items:flex-end;gap:4px}
.ib{flex:none;width:44px;height:44px;border:0;border-radius:22px;background:none;color:var(--ink);display:inline-flex;align-items:center;justify-content:center;padding:0;cursor:pointer;-webkit-tap-highlight-color:transparent}
.ib.pri{background:var(--ink);color:var(--bg)}.ib:disabled{opacity:.4}
#mic{touch-action:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}
#mic.on{transform:scale(1.25)}
#text{flex:1;min-width:0;min-height:44px;max-height:calc(5 * 1.4em + 22px);resize:none;margin:0;padding:11px 14px;font:16px/1.4 var(--sans);color:var(--ink);background:var(--bg);border:1px solid var(--rule);border-radius:22px;overflow-y:auto}
#text:focus{outline:none;border-color:var(--mute)}
#rec{flex:1;display:flex;align-items:center;gap:8px;min-height:44px;overflow:hidden}
#rec-dot{width:10px;height:10px;border-radius:5px;background:var(--ink);animation:blink 1s infinite}
@keyframes blink{50%{opacity:.2}}
#rec-hint{flex:1;text-align:center;white-space:nowrap}
#menu{display:flex;gap:8px;margin-bottom:8px}
#menu[hidden],#tray[hidden],#rec[hidden],.ib[hidden]{display:none}
#menu button{display:inline-flex;align-items:center;gap:6px;min-height:44px;padding:0 14px;border:1px solid var(--rule);border-radius:22px;background:var(--bg);color:var(--ink);cursor:pointer}
#tray{display:flex;gap:10px;overflow-x:auto;padding:10px 4px 6px;margin-bottom:4px}
.att{position:relative;flex:none;width:76px}
.att .th{display:flex;align-items:center;justify-content:center;width:76px;height:76px;border:1px solid var(--rule);border-radius:8px;overflow:hidden;color:var(--mute)}
.att .th img{width:100%;height:100%;object-fit:cover}
.att .nm{display:block;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.att .bar{height:3px;margin-top:2px;background:var(--ink);width:0}
.att .x{position:absolute;top:-14px;right:-14px;width:44px;height:44px;border:0;background:none;padding:0;color:var(--ink);cursor:pointer}
.att .x span{display:inline-flex;width:22px;height:22px;border-radius:11px;background:var(--bg);border:1px solid var(--rule);align-items:center;justify-content:center}
.att .x svg{width:14px;height:14px}
.att .er{display:block;color:var(--bad);font-size:12px;line-height:1.3}
.att .re{display:block;min-height:44px;padding:0;border:0;background:none;color:var(--link);text-decoration:underline;font-size:13px;cursor:pointer}
@media(prefers-reduced-motion:reduce){#rec-dot{animation:none}#mic.on{transform:none}}
${MARKDOWN_CSS}`;

/** The panel's CSS with Berkeley Mono's faces first, when the font is installed. */
export function panelCss(): string {
  return fontFaceCss() + PANEL_CSS;
}

// No heading above the thread (the owner's call): the bordered window is the chat. The settings
// below it are plain controls; the push ones show once the script knows what this browser can do.
const PANEL = `<div id="chat"><div id="approvals"></div><div id="log" aria-live="polite"></div><p id="typing" class="meta" hidden>Mormo is typing…</p><p id="out" class="meta" role="status"></p></div>
<h2>Settings</h2><div id="settings"><div id="mode-set" hidden><p class="ah">Mode</p><p id="mode-now" class="meta"></p>
<div id="mode-pick" class="acts" role="group" aria-label="Mode"></div>
<label for="mode-dur" class="ah">Smart and fast last</label><select id="mode-dur"></select>
<p class="meta">Costs are rough, against standard. A change applies from your next message.</p></div>
<div id="push-set"><p class="ah">Notifications on this device</p><p id="push-state" class="meta">Checking…</p>
<div class="acts"><button type="button" id="push-on" class="btn pri" hidden>Turn on notifications</button><button type="button" id="push-test" class="btn" hidden>Send test notification</button><button type="button" id="push-off" class="btn" hidden>Turn off here</button><button type="button" id="push-all" class="btn" hidden>Turn off on all devices</button></div>
<div id="mirror-set" hidden><label for="mirror" class="ah" id="mirror-to"></label><select id="mirror"><option value="all">Everything</option><option value="urgent">Urgent and critical alerts only</option><option value="off">Nothing</option></select>
<p class="meta">It also gets anything a notification couldn't reach.</p></div></div>
<p class="ah">Sender colors</p><div class="cl"><span class="meta">you</span><span id="col-you"></span><input type="color" id="pick-you" aria-label="Custom color for you"></div><div class="cl"><span class="meta">mormo</span><span id="col-mormo"></span><input type="color" id="pick-mormo" aria-label="Custom color for mormo"></div>
<label for="tz" class="ah">Time zone for local times</label><input id="tz" list="tz-list" placeholder="auto (device)" autocomplete="off" spellcheck="false" aria-describedby="tz-note"><datalist id="tz-list"></datalist>
<p id="tz-note" class="meta"></p><label class="ck"><input type="checkbox" id="tz-city">Show the city name instead of "local"</label></div>
<div id="composer">
<div id="menu" hidden><button type="button" id="pick-photo">${ICONS.photo}Photos</button><button type="button" id="pick-camera">${ICONS.camera}Camera</button><button type="button" id="pick-file">${ICONS.file}File</button></div>
<div id="tray" hidden></div>
<form id="say" class="row">
<button type="button" id="add" class="ib" aria-label="Attach" aria-expanded="false" hidden>${ICONS.plus}</button>
<button type="button" id="rec-x" class="ib" aria-label="Cancel recording" hidden>${ICONS.x}</button>
<div id="rec" hidden><span id="rec-dot"></span><span id="rec-time">0:00</span><span id="rec-hint" class="meta">slide left to cancel</span></div>
<textarea id="text" rows="1" placeholder="Message Mormo" aria-label="Message" autocomplete="off"></textarea>
<button type="submit" id="send" class="ib pri" aria-label="Send">${ICONS.send}</button>
<button type="button" id="mic" class="ib pri" aria-label="Voice note: hold to record, or click to start" hidden>${ICONS.mic}</button>
</form>
<input type="file" id="f-photo" accept="image/*,video/*" multiple hidden><input type="file" id="f-camera" accept="image/*" capture="environment" hidden><input type="file" id="f-file" accept="${ACCEPT_FILES}" multiple hidden>
</div>`;

/**
 * The panel's pure helpers, kept apart so tests can run them (test/app-chat.test.ts). Times are
 * display only: the thread shows each message's stored instant as "2026-12-30 03:23 UTC
 * (22:23 local)" in the reader's zone, with formatTime's day marker when the local calendar date
 * differs from the UTC date ("(22:23[-1] local)"; dmark is dayMark's browser twin, tested against
 * it), and a tap shows the full stamp with seconds, both dates and the zone's name.
 * A paste attaches files when it holds files and no rich text (a screenshot, a copied file); rich
 * text goes in as its plain text, whatever images come with it.
 * sentText is what a message is sent as: blank lines around it go, but a pasted block keeps its
 * first line's indent, so its columns still line up. The server's sentText is its twin.
 */
export const PANEL_HELPERS = `
function p2(n){return String(n).padStart(2,'0');}
function zparts(ms,tz){const o={};for(const x of new Intl.DateTimeFormat('en-US',{timeZone:tz,hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'}).formatToParts(new Date(ms)))o[x.type]=x.value;return o;}
function zcity(tz){return (tz.split('/').pop()||tz).replace(/_/g,' ');}
function isUtc(tz){return /^(Etc\\/)?(UTC|UCT|Universal|Zulu|Greenwich|GMT([+-]?0)?)$/.test(tz);}
function dmark(ms,l){const d=new Date(ms),n=Math.round((Date.UTC(+l.year,+l.month-1,+l.day)-Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),d.getUTCDate()))/864e5);return n?'['+(n>0?'+':'-')+Math.abs(n)+']':'';}
function stamp(ms,tz,city){const d=new Date(ms),u=d.getUTCFullYear()+'-'+p2(d.getUTCMonth()+1)+'-'+p2(d.getUTCDate())+' '+p2(d.getUTCHours())+':'+p2(d.getUTCMinutes())+' UTC';if(isUtc(tz))return u;
 const l=zparts(ms,tz);return u+' ('+l.hour+':'+l.minute+dmark(ms,l)+' '+(city?zcity(tz):'local')+')';}
function fullStamp(ms,tz){const u=new Date(ms).toISOString().slice(0,19).replace('T',' ')+' UTC';if(isUtc(tz))return u;const l=zparts(ms,tz);return u+' ('+l.year+'-'+l.month+'-'+l.day+' '+l.hour+':'+l.minute+':'+l.second+' '+tz+')';}
function sentText(s){const t=s.replace(/^(?:[ \\t]*\\r?\\n)+/,'').trimEnd();return t.includes('\\n')?t:t.trim();}
function pasteAction(cd){if(!cd)return '';const types=[...(cd.types||[])],files=[...(cd.files||[])],rich=types.includes('text/html')&&!!(cd.getData('text/plain')||'').trim();
 if(files.length&&!rich)return 'files';return rich?'text':'';}
`;

// The client: Mormo's replies, and the owner's messages with code in them (parseOwn), arrive as a
// parsed markdown tree and are built element by element
// (RENDER_SCRIPT, src/markdown.ts); everything else is text (textContent), https links the only
// markup made from it. File names and transcripts are text too. The only innerHTML is the fixed
// icons above. Events, notices and approval cards share one quieter look: mono header, smaller text.
const PANEL_SCRIPT = `${RENDER_SCRIPT}${PANEL_HELPERS}
const API=${JSON.stringify(CHAT_PATH)},ICON=${JSON.stringify(ICONS)},LIM=${JSON.stringify(CLIENT_LIMITS)},PRESETS=${JSON.stringify(SENDER_PRESETS)};
const MAXPX=2048,MAXREC=600,HOLD_MIN=500,GROUP_MS=5*60000;
let after=0,shown='',first=true,timer,typing=false,attach=false,tray=[],rec=null,hold=null,starting=false,polling=false,repoll=false,draft=null,lastHead=null,prefs=${JSON.stringify(DEFAULT_PREFS)};
const waiting=new Set(),cards=new Map(),open=new Set(),shownAlerts=new Set(),alertViews=new Map(),shownReminders=new Set(),reminderViews=new Map();
const $=i=>document.getElementById(i);
function el(t,c,x){const e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e;}
function icon(n){const s=el('span');s.innerHTML=ICON[n];return s.firstChild;}
function size(n){return n<1024*1024?Math.max(1,Math.round(n/1024))+' KB':(n/1048576).toFixed(1)+' MB';}
function clock(s){s=Math.floor(s);return Math.floor(s/60)+':'+String(s%60).padStart(2,'0');}
function body(t){const f=document.createDocumentFragment();let last=0;for(const m of t.matchAll(/https:\\/\\/[^\\s<>"']*[^\\s<>"'.,;:!?)]/g)){f.append(t.slice(last,m.index));const a=el('a',null,m[0]);a.href=m[0];a.target='_blank';a.rel='noopener noreferrer';f.append(a);last=m.index+m[0].length;}f.append(t.slice(last));return f;}
function transcript(p,f){if(f.transcript==null&&!f.gone){p.textContent='Transcribing…';p.className='tr meta';waiting.add(f.id);}else{p.textContent=f.transcript||'(no transcript)';p.className='tr';waiting.delete(f.id);}}
function files(fs){const d=el('div','mf');for(const f of fs){const u=API+'file/'+f.id;
 if(f.kind==='audio'){const w=el('div','au');if(f.gone)w.append(el('span','chip','voice note · no longer kept'));else{const a=el('audio');a.controls=true;a.preload='metadata';a.src=u;w.append(a);}const p=el('p');p.dataset.f=f.id;transcript(p,f);w.append(p);d.append(w);continue;}
 if(f.gone){d.append(el('span','chip',f.name+' · no longer kept'));continue;}
 if(f.kind==='video'&&f.own){const w=el('div','au');const v=el('video');v.controls=true;v.playsInline=true;v.preload='metadata';v.src=u;const a=el('a','chip',f.name+' · '+size(f.size));a.href=u;a.download=f.name;w.append(v,a);d.append(w);continue;}
 if(f.kind==='video'){d.append(el('span','chip',f.name+' · video · '+size(f.size)));continue;}
 if(f.kind==='image'){const a=el('a','ph');a.href=u;a.target='_blank';a.rel='noopener';const i=el('img');i.src=u;i.alt=f.name;i.loading='lazy';a.append(i);d.append(a);}
 else{const a=el('a','chip',f.name+' · '+size(f.size));a.href=u;a.download=f.name;d.append(a);}}return d;}
// A message's header: the sender in their color, its kind if an event, and its time in the reader's
// zone. The next message from the same sender, of the same kind, within 5 minutes shares it.
function msgHead(who,kind,at,fallback){const h=el('p','mh');h.append(el('span','who',who));if(kind)h.append(' · '+kind);h.append(' · ');
 if(at){const t=el('button','tm',stamp(at,zone(),prefs.city));t.type='button';t.dataset.at=String(at);h.append(t);}else h.append(fallback||'');return h;}
function addMsgs(ms){const l=$('log');const near=l.scrollHeight-l.scrollTop-l.clientHeight<80;for(const m of ms){if(m.id<=after)continue;const ev=m.kind&&m.kind!=='reply';const who=m.role==='owner'?'you':'mormo',key=who+'|'+(ev?m.kind:'');
 const cont=!!lastHead&&lastHead.key===key&&m.at&&m.at-lastHead.at<GROUP_MS&&m.at>=lastHead.at;lastHead={key,at:m.at||0};
 const d=el('div','msg '+(m.role==='owner'?'me':'mo')+(ev?' ev':'')+(cont?' cont':''));if(!cont)d.append(msgHead(who,ev?m.kind:'',m.at,m.time));
 if(m.doc){if(m.card){const c=el('div','sc');c.append(el('p','st',m.card.title));const k=el('p','sk');k.append(el('span',null,m.card.kind),el('span','ss',m.card.status));c.append(k,mdDoc(m.doc));
  if(m.alert){const a=el('div','aa');a.dataset.alert=String(m.alert);c.append(a);shownAlerts.add(m.alert);const v=alertViews.get(m.alert);if(v)drawAlert(a,JSON.parse(v));}
  if(m.reminder){const a=el('div','aa');a.dataset.reminder=String(m.reminder);a.dataset.at=String(m.at||0);c.append(a);shownReminders.add(m.reminder);const v=reminderViews.get(m.reminder);if(v)drawReminder(a,JSON.parse(v));}d.append(c);}else d.append(mdDoc(m.doc));for(const n of m.notes||[]){const p=el('p','note');p.append(body(n));d.append(p);}}
 else if(m.text){const t=el('p','mt');t.append(body(m.text));d.append(t);}if(m.files)d.append(files(m.files));for(const b of m.approvals||[]){const c=el('section','appr');c.dataset.batch=String(b);c.append(el('p','meta','Approval'));d.append(c);cards.delete(b);open.add(b);}if(live)live.before(d);else l.append(d);after=Math.max(after,m.id);}if(ms.length&&(near||first))l.scrollTop=l.scrollHeight;first=false;}
// A card: the batch's items as stored, with Approve and Deny while open, how it went once closed.
function card(d,a){d.textContent='';d.className='appr '+a.state;d.dataset.batch=String(a.batch);d.setAttribute('aria-label','Approval');const live=a.state==='pending';
 const h=el('p','ah',live?'Needs your OK':a.status.charAt(0).toUpperCase()+a.status.slice(1));if(live)h.append(el('span','exp',a.status));d.append(h);
 for(const i of a.items){const p=el('div','it'),t=(a.items.length>1?i.item+'. ':'')+i.summary+(i.outcome?' · '+i.outcome:'');
  if(live&&a.items.length>1){const c=el('input');c.type='checkbox';c.checked=true;c.dataset.item=String(i.item);const lb=el('label');lb.append(c,el('span',null,t));p.append(lb);}else p.textContent=t;
  d.append(p);if(i.more){const m=el('details','more');m.append(el('summary',null,i.moreLabel||'Full brief'),el('div','it',i.more));d.append(m);}if(i.link&&/^\\/changes\\/\\d+$/.test(i.link)){const p=el('p','rv'),a=el('a',null,'Full review');a.href=i.link;p.append(a);d.append(p);}if(i.note)d.append(el('p','meta',i.note));}
 if(!live)return;
 if(a.items.length>1)d.append(el('p','meta','Untick an item to approve all except it.'));
 const acts=el('div','acts'),ok=el('button','btn pri','Approve with passkey'),no=el('button','btn','Deny');ok.addEventListener('click',()=>approve(a.batch,d,ok));no.addEventListener('click',()=>deny(a.batch,no));acts.append(ok,no);d.append(acts);}
// Cards in the thread, redrawn only when their batch changed, so ticks survive a poll.
function update(list){for(const a of list){if(a.state==='pending')open.add(a.batch);else open.delete(a.batch);const k=JSON.stringify(a);if(cards.get(a.batch)===k)continue;cards.set(a.batch,k);
 for(const d of document.querySelectorAll('#log .appr[data-batch="'+a.batch+'"]'))card(d,a);}}
// Above the thread: open batches whose request isn't in the loaded thread.
function approvals(list){const top=list.filter(a=>!document.querySelector('#log .appr[data-batch="'+a.batch+'"]'));const key=JSON.stringify(top);if(key===shown)return;shown=key;const box=$('approvals');box.textContent='';
 for(const a of top){const d=el('section');card(d,a);box.append(d);}}
async function approve(batch,d,btn){btn.disabled=true;try{
 const except=[...d.querySelectorAll('input[type=checkbox]')].filter(c=>!c.checked).map(c=>Number(c.dataset.item));
 const c=await post(API+'approve',{step:'begin',batch,except});
 const cr=await navigator.credentials.get({publicKey:{challenge:unb(c.challenge),rpId:c.rpId,allowCredentials:c.ids.map(i=>({type:'public-key',id:unb(i)})),userVerification:'required',timeout:60000}});
 await post(API+'approve',{step:'finish',challenge:c.challenge,assertion:{id:cr.id,clientDataJSON:b64u(cr.response.clientDataJSON),authenticatorData:b64u(cr.response.authenticatorData),signature:b64u(cr.response.signature)}});
 say('Approved. Mormo is on it.');poll();}catch(e){say('Not approved: '+e.message);poll();}finally{btn.disabled=false;}}
async function deny(batch,btn){btn.disabled=true;try{await post(API+'deny',{batch});say('Denied.');poll();}catch(e){say('Not denied: '+e.message);poll();}finally{btn.disabled=false;}}
async function poll(){if(polling){repoll=true;return;}polling=true;clearTimeout(timer);try{const r=await fetch(API+'messages?after='+after+(waiting.size?'&files='+[...waiting].join(','):'')+(open.size?'&cards='+[...open].join(','):'')+(shownAlerts.size?'&alerts='+[...shownAlerts].slice(-50).join(','):'')+(shownReminders.size?'&reminders='+[...shownReminders].slice(-50).join(','):'')+(document.hidden?'':'&fg=1'),{headers:{accept:'application/json'}});
 if(r.redirected||r.status===401){location.href='/app/login';return;}
 const j=await r.json();if(j.prefs){prefs=j.prefs;applyPrefs();}if(j.mode)drawMode(j.mode);if(stale&&(!repoll||j.messages.some(m=>m.role==='mormo')))unlive();addMsgs(j.messages);update([...(j.cards||[]),...j.approvals]);approvals(j.approvals);alertsUpdate(j.alerts||[]);remindersUpdate(j.reminders||[]);typing=!!j.typing;$('typing').hidden=!typing;
 if(!!j.attach!==attach){attach=!!j.attach;buttons();}
 for(const f of j.files||[])for(const p of document.querySelectorAll('[data-f="'+f.id+'"]'))transcript(p,f);jump();}catch(e){}finally{polling=false;}
 if(repoll){repoll=false;return poll();}
 timer=setTimeout(poll,document.hidden?15000:typing||waiting.size?1500:3000);}
// The reply as it's written: one message at the end of the thread, replaced by the finished one
// from the log in the same frame. If this stream is down, the poll above still brings everything.
let es,live=null,stale=false,again;
function unlive(){stale=false;if(live)live.remove();live=null;}
function showLive(doc){const l=$('log'),near=l.scrollHeight-l.scrollTop-l.clientHeight<80;stale=false;
 if(!live){live=el('div','msg mo');live.setAttribute('aria-live','off');live.append(msgHead('mormo','',0,'now'),el('div'));l.append(live);}
 live.lastChild.replaceWith(mdDoc(doc));if(near)l.scrollTop=l.scrollHeight;}
function listen(){clearTimeout(again);if(es)es.close();es=null;if(document.hidden||!window.EventSource)return;const s=es=new EventSource(API+'stream');
 s.onmessage=e=>{const j=JSON.parse(e.data);if(j.doing){$('typing').textContent=j.doing+'…';$('typing').hidden=false;return;}$('typing').textContent='Mormo is typing…';if(j.doc)return showLive(j.doc);stale=true;poll();};
 s.onerror=()=>{if(s===es&&s.readyState===2)again=setTimeout(listen,5000);};}
// The row: the mic while there is nothing to send, send once there is; the recording bar in place of + and the input.
function buttons(){const empty=!$('text').value.trim()&&!tray.length,r=!!rec;
 $('add').hidden=!attach||r;$('text').hidden=r;$('rec').hidden=!r;$('rec-x').hidden=!r;
 $('mic').hidden=!(r||(attach&&empty));$('send').hidden=!$('mic').hidden;
 const m=$('mic');m.textContent='';m.append(icon(r&&rec.locked?'send':'mic'));m.classList.toggle('on',r&&!rec.locked);m.setAttribute('aria-label',r?(rec.locked?'Send voice note':'Release to send'):'Voice note: hold to record, or click to start');
 if(r)$('menu').hidden=true;$('add').setAttribute('aria-expanded',String(!$('menu').hidden));}
function grow(){const t=$('text');t.style.height='auto';t.style.height=t.scrollHeight+2+'px';}
// Attachments: each uploads as soon as it is picked, with progress, cancel and retry.
function drawTray(){const t=$('tray');t.textContent='';t.hidden=!tray.length;for(const it of tray){const d=el('div','att');const th=el('div','th');if(it.url){const i=el('img');i.src=it.url;i.alt='';th.append(i);}else th.append(icon(it.voice?'mic':'file'));d.append(th,el('span','nm',it.name));
  if(it.state==='up'||it.state==='prep'){const b=el('div','bar');b.style.width=Math.round((it.pct||0)*100)+'%';it.bar=b;d.append(b);}
  if(it.state==='err'){d.append(el('span','er',it.err));if(it.blob){const r=el('button','re','Retry');r.type='button';r.addEventListener('click',()=>upload(it));d.append(r);}}
  const x=el('button','x');x.type='button';x.setAttribute('aria-label','Remove '+it.name);const s=el('span');s.append(icon('x'));x.append(s);x.addEventListener('click',()=>drop(it));d.append(x);t.append(d);}buttons();}
function drop(it){if(it.xhr)it.xhr.abort();if(it.url)URL.revokeObjectURL(it.url);tray=tray.filter(i=>i!==it);drawTray();}
function clearTray(){for(const it of tray)if(it.url)URL.revokeObjectURL(it.url);tray=[];drawTray();}
function base(n){const i=n.lastIndexOf('.');return i>0?n.slice(0,i):n||'photo';}
// Photos are re-encoded as JPEG at most 2048px on the long side: HEIC becomes something the
// model reads, a 12 MP shot fits the 5 MB limit, and the location in its metadata is dropped.
async function prepImage(f){if(f.type==='image/gif'&&f.size<=LIM.image)return f;const u=URL.createObjectURL(f);try{const i=new Image();i.src=u;await i.decode();
 const s=Math.min(1,MAXPX/Math.max(i.naturalWidth,i.naturalHeight)),c=document.createElement('canvas');c.width=Math.max(1,Math.round(i.naturalWidth*s));c.height=Math.max(1,Math.round(i.naturalHeight*s));c.getContext('2d').drawImage(i,0,0,c.width,c.height);
 let q=.85,b;do{b=await new Promise(r=>c.toBlob(r,'image/jpeg',q));q-=.15;}while(b&&b.size>LIM.image&&q>.3);if(!b)throw 0;return new File([b],base(f.name)+'.jpg',{type:'image/jpeg'});}
 catch(e){throw new Error("can't read this photo here; save it as JPEG and try again");}finally{URL.revokeObjectURL(u);}}
async function addFiles(list,photo){for(const f of list){if(tray.length>=LIM.files){say('At most '+LIM.files+' files per message.');break;}
 if(f.type.startsWith('video/')||/\\.(mp4|mov|m4v|webm)$/i.test(f.name)){const it={name:f.name||'video',video:true,state:'up',pct:0,blob:f};tray.push(it);
  if(f.size>LIM.video){it.state='err';it.err='too large (max '+size(LIM.video)+')';delete it.blob;drawTray();continue;}upload(it);continue;}
 const img=photo||f.type.startsWith('image/')||/\\.(heic|heif)$/i.test(f.name);const it={name:f.name||(img?'photo':'file'),state:'prep',pct:0};tray.push(it);drawTray();
 try{it.blob=img?await prepImage(f):f;}catch(e){it.state='err';it.err=e.message;drawTray();continue;}
 if(img)it.url=URL.createObjectURL(it.blob);const lim=img?LIM.image:f.type==='application/pdf'||/\\.pdf$/i.test(f.name)?LIM.pdf:LIM.text;
 if(it.blob.size>lim){it.state='err';it.err='too large (max '+size(lim)+')';delete it.blob;drawTray();continue;}upload(it);}}
// A video goes in pieces; Retry after a dropped connection carries on from what the server has.
function uploadVideo(it){it.state='up';it.err='';drawTray();const total=it.blob.size;
 const next=()=>{const off=it.got||0;const x=new XMLHttpRequest();it.xhr=x;x.open('POST',API+'upload');
  x.setRequestHeader('content-type',it.blob.type||'application/octet-stream');x.setRequestHeader('x-upload-name',encodeURIComponent(it.blob.name||it.name));
  x.setRequestHeader('x-upload-total',String(total));x.setRequestHeader('x-upload-offset',String(off));if(it.part)x.setRequestHeader('x-upload-id',it.part);
  x.upload.onprogress=e=>{if(e.lengthComputable&&it.bar){it.pct=(off+e.loaded)/total;it.bar.style.width=Math.round(it.pct*100)+'%';}};
  x.onload=()=>{it.xhr=null;let j={};try{j=JSON.parse(x.responseText);}catch(e){}if(x.status===401){location.href='/app/login';return;}
   if(x.status===201){it.state='done';it.id=j.id;drawTray();return;}
   if(x.status===200||(x.status===409&&typeof j.received==='number')){it.part=j.id||it.part;it.got=j.received;it.pct=it.got/total;return next();}
   if(x.status===404){it.part=null;it.got=0;}
   it.state='err';it.err=j.error||'upload failed ('+x.status+')';drawTray();};
  x.onerror=()=>{it.xhr=null;it.state='err';it.err='network error; Retry carries on';drawTray();};
  x.send(it.blob.slice(off,Math.min(total,off+LIM.chunk)));};
 next();}
function upload(it){if(it.video)return uploadVideo(it);it.state='up';it.pct=0;it.err='';drawTray();const x=new XMLHttpRequest();it.xhr=x;x.open('POST',API+'upload');
 x.setRequestHeader('content-type',it.blob.type||'application/octet-stream');x.setRequestHeader('x-upload-name',encodeURIComponent(it.blob.name||it.name));
 x.upload.onprogress=e=>{if(e.lengthComputable&&it.bar){it.pct=e.loaded/e.total;it.bar.style.width=Math.round(it.pct*100)+'%';}};
 x.onload=()=>{it.xhr=null;let j={};try{j=JSON.parse(x.responseText);}catch(e){}if(x.status===401){location.href='/app/login';return;}
  if(x.status===201){it.state='done';it.id=j.id;if(it.voice)return sendVoice(it);}else{it.state='err';it.err=j.error||'upload failed ('+x.status+')';}drawTray();};
 x.onerror=()=>{it.xhr=null;it.state='err';it.err='network error; is Tailscale on?';drawTray();};x.send(it.blob);}
// Each message carries a client id, kept across retries, so the server says it once however often it's sent.
function newCid(){if(crypto.randomUUID)return crypto.randomUUID();const a=new Uint8Array(16);crypto.getRandomValues(a);return [...a].map(b=>b.toString(16).padStart(2,'0')).join('');}
function send(text,ids,cid){return post(API+'send',{text,uploads:ids,cid});}
async function sendVoice(it){try{await send('',[it.id],it.cid);drop(it);say('');poll();}catch(e){it.state='err';it.err='not sent: '+e.message;drawTray();}}
$('say').addEventListener('submit',async e=>{e.preventDefault();if(rec)return;const t=sentText($('text').value);
 if(tray.some(i=>i.state==='up'||i.state==='prep'))return say('Wait for the attachments to finish uploading.');
 if(tray.some(i=>i.state==='err'))return say('Retry or remove the attachment that failed.');
 const ids=tray.map(i=>i.id);if(!t&&!ids.length)return;const b=$('send');b.disabled=true;const key=t+'\\n'+ids.join(',');if(!draft||draft.key!==key)draft={key,cid:newCid()};
 try{await send(t,ids,draft.cid);draft=null;$('text').value='';grow();clearTray();say('');poll();}catch(e){say('Not sent: '+e.message);}finally{b.disabled=false;buttons();}});
$('text').addEventListener('keydown',e=>{if(e.key==='Enter'&&(e.metaKey||e.ctrlKey))$('say').requestSubmit();});
$('text').addEventListener('input',()=>{grow();buttons();});
$('add').addEventListener('click',()=>{$('menu').hidden=!$('menu').hidden;buttons();});
for(const [b,f] of [['pick-photo','f-photo'],['pick-camera','f-camera'],['pick-file','f-file']]){$(b).addEventListener('click',()=>{$('menu').hidden=true;buttons();$(f).click();});
 $(f).addEventListener('change',e=>{const l=[...e.target.files];e.target.value='';addFiles(l,f!=='f-file');});}
// Voice: hold the mic to record and release to send, slide left (or X) to cancel, slide up to
// lock; with a mouse or the keyboard, click to start and click again to send. The microphone is
// asked for only when the mic is first used.
async function startRec(locked){if(rec||starting)return;if(!navigator.mediaDevices||!window.MediaRecorder)return say("This browser can't record audio.");
 const h=hold;let stream;starting=true;try{stream=await navigator.mediaDevices.getUserMedia({audio:true});}
 catch(e){return say(e.name==='NotAllowedError'||e.name==='SecurityError'?'Microphone access is off for Mormo. Allow it in Settings (on iPhone: Settings > Apps > Safari > Microphone), then try again.':e.name==='NotFoundError'?'No microphone found.':'Microphone error: '+e.message);}
 finally{starting=false;}
 // Released while the permission prompt was up: that first hold only granted the microphone.
 if(!locked&&(!h||h.up)){stream.getTracks().forEach(t=>t.stop());return say('Microphone ready. Hold the mic to record, release to send.');}
 const type=['audio/mp4','audio/webm;codecs=opus','audio/webm','audio/ogg;codecs=opus'].find(t=>MediaRecorder.isTypeSupported(t));
 let mr;try{mr=type?new MediaRecorder(stream,{mimeType:type}):new MediaRecorder(stream);}catch(e){stream.getTracks().forEach(t=>t.stop());return say("Can't record: "+e.message);}
 const chunks=[];mr.ondataavailable=e=>{if(e.data&&e.data.size)chunks.push(e.data);};
 rec={mr,stream,chunks,start:Date.now(),locked:!!locked};mr.start(1000);say('');
 $('rec-hint').textContent=locked?'tap send when done':'slide left to cancel';$('rec-hint').style.transform='';$('rec-time').textContent='0:00';
 rec.tick=setInterval(()=>{const s=(Date.now()-rec.start)/1000;$('rec-time').textContent=clock(s);if(s>=MAXREC)stopRec(true);},250);buttons();}
function stopRec(keep){const r=rec;if(!r)return;rec=null;clearInterval(r.tick);const secs=(Date.now()-r.start)/1000;
 r.mr.onstop=()=>{r.stream.getTracks().forEach(t=>t.stop());if(!keep)return;const type=(r.mr.mimeType||'audio/mp4').split(';')[0];const blob=new Blob(r.chunks,{type});
  if(!blob.size)return say('Nothing was recorded.');const ext=type.includes('webm')?'webm':type.includes('ogg')?'ogg':'m4a';
  const it={name:'voice note '+clock(secs),voice:true,cid:newCid(),state:'up',pct:0,blob:new File([blob],'voice-note.'+ext,{type})};tray.push(it);upload(it);};
 try{r.mr.stop();}catch(e){r.stream.getTracks().forEach(t=>t.stop());}if(!keep)say('Recording cancelled.');buttons();}
// Touch goes by pointer events, and the click a touch also fires is ignored; a mouse or the
// keyboard clicks once to start and again to send.
const mic=$('mic');let lastTouch=0,tapSend=false;
mic.addEventListener('pointerdown',e=>{if(e.pointerType==='mouse')return;lastTouch=Date.now();e.preventDefault();if(rec&&rec.locked){tapSend=true;return;}if(rec||starting)return;
 try{mic.setPointerCapture(e.pointerId);}catch(x){}hold={x:e.clientX,y:e.clientY,up:false};startRec(false);});
mic.addEventListener('pointermove',e=>{if(!hold||!rec||rec.locked)return;const dx=e.clientX-hold.x,dy=e.clientY-hold.y;
 if(dx<-100){hold=null;return stopRec(false);}if(dy<-80){rec.locked=true;$('rec-hint').textContent='locked: tap send when done';$('rec-hint').style.transform='';return buttons();}
 $('rec-hint').style.transform='translateX('+Math.min(0,dx)+'px)';});
mic.addEventListener('pointerup',e=>{if(e.pointerType==='mouse')return;lastTouch=Date.now();if(tapSend){tapSend=false;return stopRec(true);}const h=hold;hold=null;if(h)h.up=true;if(!rec||rec.locked)return;
 if(Date.now()-rec.start<HOLD_MIN){stopRec(false);return say('Hold the mic to record, release to send.');}stopRec(true);});
mic.addEventListener('pointercancel',()=>{tapSend=false;const h=hold;hold=null;if(h)h.up=true;if(rec&&!rec.locked)stopRec(false);});
mic.addEventListener('click',()=>{if(Date.now()-lastTouch<1000)return;if(rec){if(rec.locked)stopRec(true);return;}startRec(true);});
$('rec-x').addEventListener('click',()=>stopRec(false));
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&rec)stopRec(false);});
// The iOS keyboard shrinks the visual viewport, not the layout one: lift the composer by the difference.
const vv=window.visualViewport;function kb(){const h=vv?Math.max(0,Math.round(innerHeight-vv.height-vv.offsetTop)):0;document.documentElement.style.setProperty('--kb',h+'px');$('composer').classList.toggle('kb',h>0);}
if(vv){vv.addEventListener('resize',kb);vv.addEventListener('scroll',kb);}
document.addEventListener('visibilitychange',()=>{listen();if(!document.hidden)poll();});
if('serviceWorker' in navigator)navigator.serviceWorker.register(${JSON.stringify(SW_PATH)},{scope:'/'}).catch(()=>{});
// A tapped approval notification opens /#batch-N: scroll to that card once the thread has it.
let want=0;function wantFrom(h){const m=/^#batch-([0-9]+)$/.exec(h||'');if(m){want=Number(m[1]);open.add(want);}}
function jump(){if(!want)return;const c=document.querySelector('#log .appr[data-batch="'+want+'"],#approvals .appr[data-batch="'+want+'"]');if(!c)return;want=0;c.scrollIntoView({block:'center'});const b=c.querySelector('button');if(b)b.focus({preventScroll:true});}
wantFrom(location.hash);
if('serviceWorker' in navigator)navigator.serviceWorker.addEventListener('message',e=>{const u=e.data&&typeof e.data.open==='string'?e.data.open:'';if(!u.startsWith('/'))return;const h=u.indexOf('#');if(h>=0){wantFrom(u.slice(h));history.replaceState(null,'',u);poll();}});
// Notifications: asked for only on a tap (iOS allows nothing else), and only in the installed app on iPhone.
const PUSH=API+'push';let pushKey='';
function vis(id,on){$(id).hidden=!on;}
function pushSays(t,on,off){$('push-state').textContent=t;vis('push-on',!!off);vis('push-test',!!on);vis('push-off',!!on);if(on)vis('push-all',true);}
function deviceName(){const u=navigator.userAgent;const os=/iPhone/.test(u)?'iPhone':/iPad/.test(u)?'iPad':/Android/.test(u)?'Android':/Mac OS X/.test(u)?'Mac':/Windows/.test(u)?'Windows':/Linux/.test(u)?'Linux':'device';
 const br=/Edg\\//.test(u)?'Edge':/Firefox\\//.test(u)?'Firefox':/Chrome\\//.test(u)?'Chrome':/Safari\\//.test(u)?'Safari':'';return (os+' '+br).trim();}
async function pushSub(){const r=await navigator.serviceWorker.ready;return r.pushManager.getSubscription();}
async function pushInit(){try{const r=await fetch(PUSH,{headers:{accept:'application/json'}});if(!r.ok)throw new Error(r.status);const j=await r.json();pushKey=j.key;vis('mirror-set',!!j.mirror);if(j.mirror){$('mirror').value=j.mirror;$('mirror-to').textContent=j.mirror_to+' also gets';}vis('push-all',j.devices>0);}catch(e){$('push-set').hidden=true;return;}
 if(!('serviceWorker' in navigator)||!('PushManager' in window)||!('Notification' in window)){
  const ios=/iPhone|iPad/.test(navigator.userAgent)&&!navigator.standalone;return pushSays(ios?'On iPhone, add Mormo to the Home Screen first (Share, then Add to Home Screen) and open it from there.':"This browser can't show notifications.");}
 if(Notification.permission==='denied')return pushSays('Notifications are blocked for Mormo in this browser\\'s settings.');
 const s=Notification.permission==='granted'?await pushSub():null;
 if(!s)return pushSays('Off on this device.',false,true);
 // Seen again: tell the server, so a subscription it pruned or one the browser renewed is current.
 try{await post(PUSH,{action:'subscribe',subscription:s.toJSON(),device:deviceName()});pushSays('On for this device.',true);}catch(e){pushSays('Not saved: '+e.message,false,true);}}
$('push-on').addEventListener('click',async()=>{const b=$('push-on');b.disabled=true;try{
 const p=await Notification.requestPermission();if(p!=='granted')return pushSays(p==='denied'?'Notifications are blocked for Mormo in this browser\\'s settings.':'Not turned on.',false,p!=='denied');
 const r=await navigator.serviceWorker.ready;const s=await r.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:unb(pushKey)});
 await post(PUSH,{action:'subscribe',subscription:s.toJSON(),device:deviceName()});pushSays('On for this device.',true);}catch(e){pushSays('Not turned on: '+e.message,false,true);}finally{b.disabled=false;}});
$('push-test').addEventListener('click',async()=>{const b=$('push-test');b.disabled=true;try{const s=await pushSub();if(!s)throw new Error('not subscribed here');const j=await post(PUSH,{action:'test',endpoint:s.endpoint});$('push-state').textContent=j.delivered?'Test sent. It should arrive in a few seconds.':'The push service didn\\'t take it; try turning notifications off and on.';}catch(e){$('push-state').textContent='Test failed: '+e.message;}finally{b.disabled=false;}});
$('push-off').addEventListener('click',async()=>{try{const s=await pushSub();if(s){await post(PUSH,{action:'unsubscribe',endpoint:s.endpoint});await s.unsubscribe();}pushSays('Off on this device.',false,true);}catch(e){$('push-state').textContent='Not turned off: '+e.message;}});
$('push-all').addEventListener('click',async()=>{if(!confirm('Stop notifications on every device, this one included?'))return;try{await post(PUSH,{action:'unsubscribe',all:true});const s=await pushSub();if(s)await s.unsubscribe();vis('push-all',false);pushSays('Off on every device.',false,true);}catch(e){$('push-state').textContent='Not turned off: '+e.message;}});
$('mirror').addEventListener('change',async()=>{const m=$('mirror');try{await post(PUSH,{action:'mirror',value:m.value});say('Setting saved.');}catch(e){say('Not saved: '+e.message);}});
// Alert cards: Acknowledge, Snooze (1h, 4h, next 09:00 local) and Investigate, drawn from the
// alert's state as the server last gave it, so a card acked on Signal flips here too.
function drawAlert(b,a){b.textContent='';const z=zone(),c=b.parentNode,pill=c&&c.querySelector?c.querySelector('.ss'):null;
 if(pill)pill.textContent=a.status==='acked'?'acknowledged':a.status==='resolved'?'resolved':a.snoozedUntil?'snoozed':a.severity;
 const lines=[];if(a.status==='acked'&&a.ackedAt)lines.push('acknowledged '+stamp(a.ackedAt,z,prefs.city));if(a.snoozedUntil)lines.push('snoozed until '+stamp(a.snoozedUntil,z,prefs.city));
 if(a.investigating)lines.push('investigating (read-only)…');else if(a.findings)lines.push('investigated '+stamp(a.findings.at,z,prefs.city)+': '+a.findings.text);
 for(const t of lines)b.append(el('p','note',t));
 const acts=el('div','acts'),menu=el('div','acts');menu.hidden=true;
 const btn=(t,cls,f)=>{const x=el('button',cls,t);x.type='button';x.addEventListener('click',()=>f(x));return x;};
 if(a.status==='open'){acts.append(btn('Acknowledge','btn',x=>alertAct(a.id,{action:'ack'},x)));
  const sn=btn('Snooze','btn',()=>{menu.hidden=!menu.hidden;sn.setAttribute('aria-expanded',String(!menu.hidden));});sn.setAttribute('aria-expanded','false');acts.append(sn);
  for(const [k,t] of [['1h','1 hour'],['4h','4 hours'],['9am','next 09:00']])menu.append(btn(t,'btn',x=>alertAct(a.id,{action:'snooze',for:k,tz:zone()},x)));}
 if(a.investigate&&!a.investigating)acts.append(btn('Investigate','btn inv',x=>alertAct(a.id,{action:'investigate'},x)));
 if(acts.children.length)b.append(acts,menu);}
function alertsUpdate(list){for(const a of list){const k=JSON.stringify(a);if(alertViews.get(a.id)===k)continue;alertViews.set(a.id,k);
 for(const b of document.querySelectorAll('#log .aa[data-alert="'+a.id+'"]'))drawAlert(b,a);}}
async function alertAct(id,b,x){x.disabled=true;try{const j=await post(API+'alert',Object.assign({id},b));if(j.alert)alertsUpdate([j.alert]);say(j.message||'');}catch(e){say('Not done: '+e.message);}finally{x.disabled=false;poll();}}
// Reminder cards: Snooze (the configured choices) and Done, drawn from the reminder's state as the
// server last gave it, so a card snoozed on Signal flips here too. A card sent before the
// reminder's latest firing is for an earlier occurrence: it says so and has no buttons.
function drawReminder(b,v){b.textContent='';const z=zone(),at=Number(b.dataset.at)||0,c=b.parentNode,pill=c&&c.querySelector?c.querySelector('.ss'):null;
 const stale=!!(v.firedAt&&at&&v.firedAt>at+${STALE_MS});
 if(pill&&!stale&&v.state!=='open'&&v.state!=='scheduled')pill.textContent=v.state==='expired'?'too old to snooze':v.state;
 const lines=[];if(stale)lines.push('went off again '+stamp(v.firedAt,z,prefs.city));else if(v.state==='snoozed'&&v.snoozedUntil)lines.push('snoozed until '+stamp(v.snoozedUntil,z,prefs.city));else if(v.state==='done'&&v.doneAt)lines.push('done '+stamp(v.doneAt,z,prefs.city));
 for(const t of lines)b.append(el('p','note',t));if(stale||(v.state!=='open'&&v.state!=='snoozed'))return;
 const acts=el('div','acts'),menu=el('div','acts');menu.hidden=true;
 const btn=(t,f)=>{const x=el('button','btn',t);x.type='button';x.addEventListener('click',()=>f(x));return x;};
 const sn=btn('Snooze',()=>{menu.hidden=!menu.hidden;sn.setAttribute('aria-expanded',String(!menu.hidden));});sn.setAttribute('aria-expanded','false');acts.append(sn,btn('Done',x=>reminderAct(v.id,{action:'done',at},x)));
 for(const o of v.snooze)menu.append(btn(o.label,x=>reminderAct(v.id,{action:'snooze',for:o.key,at},x)));b.append(acts,menu);}
function remindersUpdate(list){for(const v of list){const k=JSON.stringify(v);if(reminderViews.get(v.id)===k)continue;reminderViews.set(v.id,k);
 for(const b of document.querySelectorAll('#log .aa[data-reminder="'+v.id+'"]'))drawReminder(b,v);}}
async function reminderAct(id,b,x){x.disabled=true;try{const j=await post(API+'reminder',Object.assign({id},b));if(j.reminder)remindersUpdate([j.reminder]);say(j.message||'');}catch(e){say('Not done: '+e.message);}finally{x.disabled=false;poll();}}
// Mode: how Mormo runs, as the server gives it on every poll, so a switch made in the chat shows
// here too. A tap goes through mode_set's own code on the server and applies from the next message.
let modeKey='';
function drawMode(v){const k=JSON.stringify(v);if(k===modeKey)return;modeKey=k;$('mode-set').hidden=false;
 $('mode-now').textContent='Now: '+v.text+'.';const box=$('mode-pick');box.textContent='';
 for(const m of v.modes){const on=m.mode===v.mode,b=el('button',on?'btn pri':'btn',m.mode+' · '+(m.cost===1?'1x':'~'+m.cost+'x'));b.type='button';b.title=m.model;b.setAttribute('aria-pressed',String(on));b.addEventListener('click',()=>pickMode(m.mode,b));box.append(b);}
 const d=$('mode-dur');if(!d.options.length){for(const o of v.durations){const x=el('option',null,o.label);x.value=o.key;d.append(x);}d.value='day';}
 if(v.mode!=='standard'&&!v.until)d.value='changed';}
async function pickMode(m,x){if(x)x.disabled=true;try{drawMode(await post(API+'mode',m==='standard'?{mode:m}:{mode:m,duration:$('mode-dur').value}));say('Mode set to '+m+'. It applies from your next message.');}catch(e){say('Not changed: '+e.message);}finally{if(x)x.disabled=false;}}
$('mode-dur').addEventListener('change',()=>{const v=modeKey?JSON.parse(modeKey):null;if(v&&v.mode!=='standard')pickMode(v.mode);});
// Display settings, per user on the server: sender colors and the zone times show in.
let ZONES=[];try{ZONES=Intl.supportedValuesOf('timeZone');}catch(e){}
function okZone(z){try{new Intl.DateTimeFormat('en-US',{timeZone:z});return true;}catch(e){return false;}}
function zone(){if(prefs.tz&&prefs.tz!=='auto'&&okZone(prefs.tz))return prefs.tz;try{return Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC';}catch(e){return 'UTC';}}
function findZone(q){const s=q.trim().toLowerCase().replace(/\\s+/g,'_');if(!s)return '';return ZONES.find(z=>z.toLowerCase()===s)||ZONES.find(z=>z.toLowerCase().split('/').pop()===s)||ZONES.find(z=>z.toLowerCase().includes(s))||'';}
function retime(){for(const t of document.querySelectorAll('#log .tm')){t.textContent=stamp(Number(t.dataset.at),zone(),prefs.city);delete t.dataset.full;}for(const [id,k] of alertViews)for(const b of document.querySelectorAll('#log .aa[data-alert="'+id+'"]'))drawAlert(b,JSON.parse(k));for(const [id,k] of reminderViews)for(const b of document.querySelectorAll('#log .aa[data-reminder="'+id+'"]'))drawReminder(b,JSON.parse(k));}
function applyPrefs(){const r=document.documentElement.style;r.setProperty('--c-you',prefs.colors.you);r.setProperty('--c-mormo',prefs.colors.mormo);
 for(const w of ['you','mormo']){const box=$('col-'+w);box.textContent='';for(const p of PRESETS){const b=el('button','sw');b.type='button';b.setAttribute('aria-label',p.name+' for '+w);b.setAttribute('aria-pressed',String(p.hex===prefs.colors[w]));const s=el('span');s.style.background=p.hex;b.append(s);b.addEventListener('click',()=>savePrefs({colors:{[w]:p.hex}}));box.append(b);}$('pick-'+w).value=prefs.colors[w];}
 $('tz').value=prefs.tz==='auto'?'':prefs.tz;$('tz-city').checked=!!prefs.city;$('tz-note').textContent='Local times show in '+zcity(zone())+(prefs.tz==='auto'?', from this device.':'.')+' Clear the box for auto (device).';retime();}
async function savePrefs(p){try{prefs=await post(API+'prefs',p);applyPrefs();say('Settings saved.');}catch(e){say('Not saved: '+e.message);}}
for(const w of ['you','mormo'])$('pick-'+w).addEventListener('change',e=>savePrefs({colors:{[w]:e.target.value}}));
{const dl=$('tz-list');const o=el('option');o.value='auto (device)';dl.append(o);for(const z of ZONES){const x=el('option');x.value=z;x.label=zcity(z);dl.append(x);}}
$('tz').addEventListener('change',()=>{const v=$('tz').value.trim();if(!v||/^auto/i.test(v))return savePrefs({tz:'auto'});const z=findZone(v);if(!z)return say('No time zone found for "'+v+'".');savePrefs({tz:z});});
$('tz-city').addEventListener('change',e=>savePrefs({city:!!e.target.checked}));
// Tap a time for the full stamp, copied; tap again for the short one.
$('log').addEventListener('click',e=>{const t=e.target&&e.target.closest?e.target.closest('.tm'):null;if(!t)return;const at=Number(t.dataset.at);
 if(t.dataset.full){delete t.dataset.full;t.textContent=stamp(at,zone(),prefs.city);return;}const f=fullStamp(at,zone());t.dataset.full='1';t.textContent=f;
 if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(f).then(()=>say('Copied '+f),()=>{});});
// Paste and drop attach files as the + button does (same limits, thumbnails and X); rich text pastes as plain text.
$('text').addEventListener('paste',e=>{const a=pasteAction(e.clipboardData);if(!a)return;e.preventDefault();
 if(a==='text'){const t=$('text');t.setRangeText(e.clipboardData.getData('text/plain'),t.selectionStart,t.selectionEnd,'end');grow();buttons();return;}
 if(!attach)return say("Attachments aren't set up.");addFiles([...e.clipboardData.files],false);});
let drag=0;const hasFiles=e=>!!e.dataTransfer&&[...(e.dataTransfer.types||[])].includes('Files');
document.addEventListener('dragenter',e=>{if(!hasFiles(e))return;e.preventDefault();drag++;$('composer').classList.add('drop');});
document.addEventListener('dragover',e=>{if(!hasFiles(e))return;e.preventDefault();e.dataTransfer.dropEffect=attach?'copy':'none';});
document.addEventListener('dragleave',e=>{if(!hasFiles(e))return;if(--drag<=0){drag=0;$('composer').classList.remove('drop');}});
document.addEventListener('drop',e=>{if(!hasFiles(e))return;e.preventDefault();drag=0;$('composer').classList.remove('drop');if(!attach)return say("Attachments aren't set up.");addFiles([...e.dataTransfer.files],false);});
applyPrefs();
pushInit();
buttons();poll();listen();`;

/** The web app manifest. Named colors: hex belongs to src/ui alone. */
export const MANIFEST = JSON.stringify({
  name: "Mormo",
  short_name: "Mormo",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "white",
  theme_color: "white",
  icons: [
    { src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
    { src: "/favicon.svg", sizes: "any", type: "image/svg+xml" },
  ],
});

/**
 * The service worker. It is there so the app installs; it caches nothing and hands every request
 * to the network, so no message, approval or page is ever stored on the phone. Old caches, should
 * any exist, are deleted. A page that can't load (Tailscale off) gets a plain offline note.
 *
 * It also shows Web Push notifications (src/push.ts). Every push is shown, as iOS requires; the
 * payload is only a title, a short preview and a path. A tap focuses an open app window and
 * tells it where to go (an approval's card), or opens the app there; only paths on this origin
 * are opened.
 */
export const SERVICE_WORKER = `self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.map(n=>caches.delete(n)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{if(e.request.mode!=='navigate')return;e.respondWith(fetch(e.request).catch(()=>new Response('<!DOCTYPE html><meta name="viewport" content="width=device-width"><title>Mormo</title><p>Mormo is reachable only over the tailnet. Check that Tailscale is connected, then reload.</p>',{headers:{'content-type':'text/html; charset=utf-8'}})));});
self.addEventListener('push',e=>{let d={};try{d=e.data?e.data.json():{};}catch(x){}
 const url=typeof d.url==='string'&&d.url.startsWith('/')&&!d.url.startsWith('//')?d.url:'/';
 e.waitUntil(self.registration.showNotification(String(d.title||'Mormo').slice(0,60),{body:String(d.body||'').slice(0,200),tag:d.tag||undefined,renotify:!!d.tag,icon:'/apple-touch-icon.png',data:{url}}));});
self.addEventListener('notificationclick',e=>{e.notification.close();const url=(e.notification.data&&e.notification.data.url)||'/';
 e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(cs=>{const c=cs.find(w=>{const u=new URL(w.url);return u.origin===self.location.origin&&u.pathname==='/';});
  if(c)return c.focus().then(w=>(w||c).postMessage({open:url}));return self.clients.openWindow(url);}));});
`;

/** The manifest and the service worker, served without a session (neither holds anything private). */
export function pwaFile(path: string): { type: string; body: string; headers?: Record<string, string> } | undefined {
  if (path === MANIFEST_PATH) return { type: "application/manifest+json", body: MANIFEST };
  if (path === SW_PATH)
    return {
      type: "text/javascript; charset=utf-8",
      body: SERVICE_WORKER,
      // Its scope is the whole app, from "/"; its own fetches stay on this origin.
      headers: { "Service-Worker-Allowed": "/", "Content-Security-Policy": "default-src 'none'; connect-src 'self'; img-src 'self'" },
    };
  return undefined;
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

/** A message as sent from the composer: PANEL_HELPERS' sentText, the browser's twin, does the same. */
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
