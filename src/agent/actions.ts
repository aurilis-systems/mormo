import { randomInt } from "node:crypto";
import { audit, type DB } from "../db.js";
import { logApproval, summarize, type Outcome } from "../activity.js";
import { formatTime } from "../time.js";
import { actionHash } from "./approval.js";

// Pending actions: side effects Claude asked for that wait on the owner's "yes".
// The code is generated here and matched here; the model never sees a way to
// approve anything itself, and text inside an email can't either, because only
// messages that arrive on the owner's authenticated channel reach `parseReply`.
//
// Everything one turn asks for is one batch under one code, so answering one approval
// can't leave the rest of the same request to expire unnoticed. Each item is still its
// own row, claimed, hash-checked and logged on its own.

const ALPHABET = "ACDEFHJKMNPRTVWXY3479"; // no 0/O, 1/I/L, 2/Z, 5/S, 6/G, 8/B
const LETTERS = "ACDEFHJKMNPRTVWXY";
const DIGITS = "3479";
/** How long an approval waits: long enough to see it, short enough that the price, email or event it names is still the same. */
const TTL_MS = 30 * 60_000;
/**
 * Work on Mormo itself waits half a day. Nothing outside moves while it does (a ship is pinned to
 * its diff, and the shipper checks it against main again), and with half an hour a quarter of
 * these used to lapse unseen.
 */
const OWN_WORK = new Set(["code_change_request", "code_ship", "code_revert", "research_trial", "model_switch"]);
const OWN_WORK_TTL_MS = 12 * 3600_000;
export const ttlOf = (tool: string): number => (OWN_WORK.has(tool) ? OWN_WORK_TTL_MS : TTL_MS);

export interface PendingAction {
  /** The row's own key. Internal: never shown to anyone. */
  id: string;
  /** The code the owner sees and replies with; every item in a batch shares it. */
  code: string;
  /** The batch's number. Not the code, so the model may see it. */
  batch: number;
  /** Position in the batch, from 1, as numbered in the approval message. */
  item: number;
  tool: string;
  input: unknown;
  summary: string;
  /** actionHash of the input when it was asked for; its short form is in the approval text. */
  hash?: string;
  /** The legal check's note, shown under the item in the approval message. */
  note?: string;
  created_at: number;
  expires_at: number;
}

/**
 * A new code. Always a letter and a digit in it, so it can't be an ordinary word: codes are
 * now matched anywhere in a message, and "ok see you next YEAR" must never approve anything.
 */
export function newCode(): string {
  for (;;) {
    let s = "";
    for (let i = 0; i < 4; i++) s += ALPHABET[randomInt(ALPHABET.length)];
    if ([...s].some((c) => LETTERS.includes(c)) && [...s].some((c) => DIGITS.includes(c))) return s;
  }
}

/** Which items of a batch a reply approves: all but `except`, or just `only`. Numbers from 1. */
export type Selection = { except?: number[]; only?: number[] };

export type Reply =
  | { verdict: "approve" | "decline"; code?: string; pick?: Selection }
  /** Looks like an answer to an approval, but the code isn't an open one (a typo, an expired code). */
  | { verdict: "mismatch" }
  /** Names more than one open code. */
  | { verdict: "several" }
  /** Answers an approval that is closed now (approved, denied or expired): the caller says how it went. */
  | { verdict: "closed"; code: string };

const DECLINE = /\b(no|nope|n|deny|denied|decline|declined|cancel|don['’]?t|reject|stop)\b/i;
const APPROVE = /\b(yes|y|yep|yeah|yup|ok|okay|k|approve|approved|confirm|confirmed|sure|go|ship)\b/i;
const NUMS = String.raw`(\d+\b(?:(?:\s*,\s*|\s+and\s+|\s*&\s*|\s+)\d+\b)*)`;
const EXCEPT = new RegExp(String.raw`\b(?:except|but not|skip|without|minus)\s+(?:items?\s*|#)?${NUMS}`, "i");
const ONLY = new RegExp(String.raw`\b(?:only|just)\s+(?:items?\s*|#)?${NUMS}`, "i");
// The whole of a short reply that answers without a code ("yes", "no thanks" isn't one).
const BARE = /^\s*(yes|y|approve|confirm|ok|no|n|decline|cancel|deny)\b[\s,.:!-]*([ACDEFHJKMNPRTVWXY3479]{4})?\s*[.!]?\s*$/i;

const nums = (s: string) => [...s.matchAll(/\d+/g)].map((m) => Number(m[0]));

/** One edit away: a substitution, insertion, deletion or swap of two neighbours. */
export function oneOff(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    const diff = [...a].map((c, i) => (c === b[i] ? -1 : i)).filter((i) => i >= 0);
    if (diff.length === 1) return true;
    return diff.length === 2 && diff[1] === diff[0]! + 1 && a[diff[0]!] === b[diff[1]!] && a[diff[1]!] === b[diff[0]!];
  }
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  for (let i = 0; i < l.length; i++) if (l.slice(0, i) + l.slice(i + 1) === s) return true;
  return false;
}

/**
 * Recognise an answer to an approval. `open` is the codes waiting now. An open code counts
 * anywhere in the message, in any case, as a whole word; it approves with a yes-word or
 * when it's all there is, and a no-word anywhere makes it a refusal. Something one edit
 * away from an open code, or a yes/no with a code that isn't open, is a mismatch and never
 * approves. A bare yes/no, with no code at all, is returned for the caller to place.
 */
export function parseReply(text: string, open: string[] = [], closed: string[] = []): Reply | undefined {
  const codes = new Set(open.map((c) => c.toUpperCase()));
  const tokens = text.match(/[A-Za-z0-9]+/g) ?? [];
  const hits = [...new Set(tokens.map((t) => t.toUpperCase()).filter((t) => codes.has(t)))];
  if (hits.length > 1) return { verdict: "several" };
  const declines = DECLINE.test(text);
  const approves = APPROVE.test(text);
  // A code that was open once and is closed now, given the way an answer would be ("ok 3jaj",
  // "3JAJ" alone, "no 3jaj"): it approves nothing, but is told how it went, not "doesn't match".
  if (!hits.length) {
    const done = new Set(closed.map((c) => c.toUpperCase()));
    const late = [...new Set(tokens.map((t) => t.toUpperCase()).filter((t) => done.has(t)))];
    if (late.length === 1) {
      const left = text.replace(new RegExp(`\\b${late[0]}\\b`, "gi"), " ").replace(EXCEPT, " ").replace(ONLY, " ").replace(/[\s\p{P}]+/gu, "");
      if (approves || declines || !left) return { verdict: "closed", code: late[0]! };
    }
  }
  if (hits.length === 1) {
    const code = hits[0]!;
    if (declines) return { verdict: "decline", code };
    const rest = text.replace(new RegExp(`\\b${code}\\b`, "gi"), " ");
    const ex = EXCEPT.exec(rest);
    const only = ONLY.exec(rest);
    const pick: Selection = { ...(ex ? { except: nums(ex[1]!) } : {}), ...(only ? { only: nums(only[1]!) } : {}) };
    // "KPA3" or "KPA3 except 2" on its own approves; "what's KPA3 for?" goes to the conversation.
    const left = rest.replace(EXCEPT, " ").replace(ONLY, " ").replace(/[\s\p{P}]+/gu, "");
    if (!approves && left) return undefined;
    return { verdict: "approve", code, ...(ex || only ? { pick } : {}) };
  }
  // A near miss only counts when it looks meant as a code (it has a digit, as every code does)
  // or comes with a yes or no, so an ordinary word a letter off a code stays conversation.
  const near = tokens.some((t) => {
    const u = t.toUpperCase();
    return t.length >= 3 && t.length <= 5 && [...codes].some((c) => oneOff(u, c)) && (approves || declines || /\d/.test(t));
  });
  if (near) return { verdict: "mismatch" };
  const m = BARE.exec(text);
  if (!m) return undefined;
  if (m[2]) return { verdict: "mismatch" };
  return { verdict: /^(no|n|decline|cancel|deny)$/i.test(m[1]!) ? "decline" : "approve" };
}

/**
 * The code a yes/no answers: the one it names, or for a bare yes/no, the one approval in the
 * latest message Mormo sent, if that was recent and `bare` allows it. A list needs its code;
 * otherwise "ok" is just conversation.
 */
export function replyCode(reply: { code?: string }, last: { at: number; codes: string[] }, now: number, bare: boolean): string | undefined {
  if (reply.code) return reply.code;
  return bare && now - last.at < 15 * 60_000 && last.codes.length === 1 ? last.codes[0] : undefined;
}

/** The items a pick approves and the ones it leaves out, or why it can't be applied. Nothing partial on a bad pick. */
export function select(items: PendingAction[], pick: Selection = {}): { chosen: PendingAction[]; skipped: PendingAction[] } | { error: string } {
  const n = items.length;
  if (pick.except && pick.only) return { error: `Use "except" or "only", not both.` };
  const named = pick.except ?? pick.only ?? [];
  const bad = named.find((x) => x < 1 || x > n);
  if (bad !== undefined) return { error: `That approval has ${n} item${n === 1 ? "" : "s"}; there's no item ${bad}. Nothing was done.` };
  const keep = (a: PendingAction) => (pick.only ? pick.only.includes(a.item) : !(pick.except ?? []).includes(a.item));
  const chosen = items.filter(keep);
  if (!chosen.length) return { error: `That leaves nothing to approve. Reply "no ${items[0]?.code ?? ""}" to cancel it.` };
  return { chosen, skipped: items.filter((a) => !keep(a)) };
}

/** A canonical JSON form, keys sorted, so the same arguments hash the same in any order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

/** What makes two asks the same action: the tool and its arguments as asked. */
export function askHash(tool: string, input: unknown): string {
  // A trial explained in other words is still the same trial.
  const { purpose: _p, steps: _s, ...same } = tool === "research_trial" ? (input as Record<string, unknown>) : {};
  return actionHash(tool, canonical(tool === "research_trial" ? same : input));
}

/** An item's one-line description, the same one the activity log uses. */
export function brief(a: Pick<PendingAction, "tool" | "input" | "summary">, max = 100): string {
  const s = summarize(a.tool, a.input, a.summary);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Open approvals for the model: type, summary, times and batch, never the code. */
export function pendingView(pending: PendingAction[], tz: string) {
  const size = new Map<number, number>();
  for (const a of pending) size.set(a.batch, (size.get(a.batch) ?? 0) + 1);
  return pending.map((a) => ({
    batch: a.batch,
    item: `${a.item} of ${size.get(a.batch)}`,
    type: a.tool,
    summary: brief(a, 200),
    created: formatTime(a.created_at, tz),
    expires: formatTime(a.expires_at, tz),
  }));
}

/** Open approvals for the owner, by code, each item numbered. */
export function ownerList(pending: PendingAction[], tz: string): string {
  if (!pending.length) return "Nothing is waiting for approval.";
  const byCode = new Map<string, PendingAction[]>();
  for (const a of pending) byCode.set(a.code, [...(byCode.get(a.code) ?? []), a]);
  return [...byCode]
    .map(([code, items]) => `${code}, expires ${formatTime(items[0]!.expires_at, tz)}:\n${items.map((a) => `${a.item}. ${brief(a)}`).join("\n")}`)
    .join("\n\n");
}

/** How a batch stands: still open, or approved (all or part), denied or expired, when and where. */
export interface BatchState {
  batch: number;
  code: string;
  state: "pending" | "approved" | "denied" | "expired";
  /** When it was answered or lapsed; unknown for rows from before answers were timed. */
  at?: number;
  /** The channel it was answered on. */
  via?: string;
  expires_at: number;
  items: (PendingAction & { status: string })[];
}

const VIA: Record<string, string> = { app: "app", signal: "Signal", imessage: "iMessage", cli: "CLI", console: "console", dash: "dash", archive: "archiving" };

/** A channel as the owner reads it: "app", "Signal". */
export function viaLabel(via: string): string {
  return via
    .split("+")
    .map((v) => VIA[v] ?? v)
    .join(" or ");
}

/**
 * How a batch stands, in one line: "expires <time>" while open, then "approved at <time> via
 * app", "approved 2 of 3 at ...", "denied at ... via Signal" or "expired at ...".
 */
export function stateText(s: BatchState, tz: string): string {
  if (s.state === "pending") return `expires ${formatTime(s.expires_at, tz)}`;
  const when = s.at !== undefined ? ` at ${formatTime(s.at, tz)}` : "";
  const via = s.via && s.state !== "expired" ? ` via ${viaLabel(s.via)}` : "";
  const ran = s.items.filter((a) => a.status === "done" || a.status === "failed").length;
  const part = s.state === "approved" && ran < s.items.length ? ` ${ran} of ${s.items.length}` : "";
  return `${s.state}${part}${when}${via}`;
}

/** The answer to a code that names a closed batch: how it went, and that nothing more was done. */
export function alreadyText(s: BatchState, tz: string): string {
  if (s.state === "expired") return `${s.code} already ${stateText(s, tz)}, unanswered; nothing in it ran. Ask again if you still want it.`;
  return `${s.code} was already ${stateText(s, tz)}; nothing more was done.`;
}

type Row = { id: string; code: string; batch: number; item: number; tool: string; input: string; summary: string; input_hash: string | null; note: string | null; created_at: number; expires_at: number };
// Older rows have no batch columns: each is a batch of one under its own code.
const COLUMNS = "code AS id, COALESCE(batch_code, code) AS code, COALESCE(batch_id, rowid) AS batch, COALESCE(item, 1) AS item, tool, input, summary, input_hash, note, created_at, expires_at";
const toAction = ({ input_hash, note, ...r }: Row): PendingAction => ({ ...r, input: JSON.parse(r.input), ...(input_hash ? { hash: input_hash } : {}), ...(note ? { note } : {}) });

export class Actions {
  constructor(private db: DB) {}

  /** Ask for an action. With `batch` (a code from earlier this turn) it joins that batch; returns its code. */
  create(tool: string, input: unknown, summary: string, now: number, opts: { batch?: string; askHash?: string; note?: string } = {}): string {
    return this.add(tool, input, summary, now, opts).code;
  }

  /** As create, with the item's number in its batch. A batch with nothing left pending starts a new one. */
  add(tool: string, input: unknown, summary: string, now: number, opts: { batch?: string; askHash?: string; note?: string } = {}): { code: string; item: number } {
    this.expire(now);
    const head = opts.batch
      ? (this.db.prepare("SELECT batch_id AS batch, MAX(item) AS n, MIN(expires_at) AS exp FROM pending_actions WHERE batch_code = ? AND status = 'pending'").get(opts.batch) as
          | { batch: number | null; n: number | null; exp: number | null }
          | undefined)
      : undefined;
    let code: string;
    let batch: number;
    let item: number;
    let expires: number;
    if (opts.batch && head?.batch != null) {
      // A batch expires as one, at its soonest item's time.
      [code, batch, item, expires] = [opts.batch, head.batch, (head.n ?? 0) + 1, Math.min(head.exp ?? Infinity, now + ttlOf(tool))];
      this.db.prepare("UPDATE pending_actions SET expires_at = ? WHERE batch_code = ? AND status = 'pending' AND expires_at > ?").run(expires, opts.batch, expires);
    } else {
      code = newCode();
      while (this.db.prepare("SELECT 1 FROM pending_actions WHERE code = ? OR batch_code = ?").get(code, code)) code = newCode();
      batch = (this.db.prepare("SELECT COALESCE(MAX(COALESCE(batch_id, rowid)), 0) + 1 AS n FROM pending_actions").get() as { n: number }).n;
      [item, expires] = [1, now + ttlOf(tool)];
    }
    const json = JSON.stringify(input);
    const id = `${batch}.${item}`;
    this.db
      .prepare(
        "INSERT INTO pending_actions(code, tool, input, summary, created_at, expires_at, input_hash, batch_code, batch_id, item, ask_hash, note, expiry_told) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
      )
      .run(id, tool, json, summary, now, expires, actionHash(tool, json), code, batch, item, opts.askHash ?? askHash(tool, input), opts.note ?? null);
    audit(this.db, "action.requested", { batch, item, tool });
    return { code, item };
  }

  /**
   * A pending action that is the same as `hash` (an askHash): asked with the same tool and
   * arguments, or stored with them. Both, because a tool may pin details into its input after
   * the ask (code_ship pins the diff), and an approval made by Mormo's code has no ask.
   */
  duplicate(hash: string, now: number): PendingAction | undefined {
    const rows = this.db.prepare(`SELECT ${COLUMNS}, ask_hash FROM pending_actions WHERE status = 'pending' AND expires_at >= ? ORDER BY created_at`).all(now) as (Row & { ask_hash: string | null })[];
    for (const { ask_hash, ...r } of rows) {
      try {
        const a = toAction(r);
        if (ask_hash === hash || askHash(a.tool, a.input) === hash) return a;
      } catch {
        // A bad stored row can't be a duplicate.
      }
    }
    return undefined;
  }

  expire(now: number): void {
    const gone = this.db
      .prepare("SELECT tool, input, summary, expires_at FROM pending_actions WHERE status = 'pending' AND expires_at < ?")
      .all(now) as { tool: string; input: string; summary: string; expires_at: number }[];
    if (!gone.length) return;
    this.db.prepare("UPDATE pending_actions SET status = 'expired' WHERE status = 'pending' AND expires_at < ?").run(now);
    for (const g of gone) {
      try {
        logApproval(this.db, { ...g, input: JSON.parse(g.input) }, "expired", g.expires_at);
      } catch {
        // A bad stored row is skipped; the rest still get logged.
      }
    }
  }

  /** Batches that expired unanswered and haven't been reported, each returned once. */
  takeExpired(now: number): PendingAction[][] {
    this.expire(now);
    const rows = this.db.prepare(`SELECT ${COLUMNS} FROM pending_actions WHERE status = 'expired' AND expiry_told = 0 ORDER BY batch, item`).all() as Row[];
    if (!rows.length) return [];
    this.db.prepare("UPDATE pending_actions SET expiry_told = 1 WHERE status = 'expired' AND expiry_told = 0").run();
    const out = new Map<number, PendingAction[]>();
    for (const r of rows) {
      try {
        out.set(r.batch, [...(out.get(r.batch) ?? []), toAction(r)]);
      } catch {
        // A bad stored row is skipped.
      }
    }
    return [...out.values()];
  }

  /** Write an outcome to the activity log. The id identifies the row; neither it nor the code is stored. */
  private log(id: string, outcome: Outcome, extra: { out?: unknown; error?: string } = {}): void {
    // Never throws: completed() runs after the action did, and a logging fault there must not
    // turn a done action into a reported failure.
    try {
      const r = this.db.prepare("SELECT tool, input, summary FROM pending_actions WHERE code = ?").get(id) as { tool: string; input: string; summary: string } | undefined;
      if (r) logApproval(this.db, { ...r, input: JSON.parse(r.input) }, outcome, Date.now(), extra);
    } catch {
      // logApproval reports its own faults; a bad stored row is skipped.
    }
  }

  /** The approved action ran: log it with what it returned (for links to what it made). */
  completed(id: string, out: unknown): void {
    this.log(id, "completed", { out });
  }

  pending(now: number): PendingAction[] {
    this.expire(now);
    const rows = this.db.prepare(`SELECT ${COLUMNS} FROM pending_actions WHERE status = 'pending' ORDER BY batch, item`).all() as Row[];
    return rows.map(toAction);
  }

  /** The pending items under one code, in order. */
  batch(code: string, now: number): PendingAction[] {
    return this.pending(now)
      .filter((a) => a.code === code)
      .sort((a, b) => a.item - b.item);
  }

  /**
   * Whether an action is still the one its approval showed: the hash from when it was asked
   * for matches its input now. Rows from before hashes were kept have none and pass.
   */
  intact(a: PendingAction): boolean {
    return !a.hash || a.hash === actionHash(a.tool, JSON.stringify(a.input));
  }

  /**
   * How a batch stands, open or closed, by its code or its number; undefined if there's no such
   * batch (codes are never reused, so a closed one still names exactly one batch).
   */
  state(key: string | number, now: number): BatchState | undefined {
    this.expire(now);
    const where = typeof key === "number" ? "COALESCE(batch_id, rowid) = ?" : "COALESCE(batch_code, code) = ?";
    const rows = this.db
      .prepare(`SELECT ${COLUMNS}, status, resolved_at, resolved_via FROM pending_actions WHERE ${where} ORDER BY item`)
      .all(key) as (Row & { status: string; resolved_at: number | null; resolved_via: string | null })[];
    const items: BatchState["items"] = [];
    let at: number | undefined;
    let via: string | undefined;
    for (const { status, resolved_at, resolved_via, ...r } of rows) {
      try {
        items.push({ ...toAction(r), status });
      } catch {
        continue; // A bad stored row is left out.
      }
      if (status !== "expired" && status !== "pending" && resolved_at !== null && (at === undefined || resolved_at > at)) [at, via] = [resolved_at, resolved_via ?? undefined];
    }
    if (!items.length) return undefined;
    const has = (st: string) => items.some((a) => a.status === st);
    const state = has("pending") ? "pending" : has("done") || has("failed") ? "approved" : has("declined") ? "denied" : "expired";
    const first = items[0]!;
    const when = state === "expired" ? { at: first.expires_at } : state !== "pending" && at !== undefined ? { at, ...(via ? { via } : {}) } : {};
    return { batch: first.batch, code: first.code, state, ...when, expires_at: first.expires_at, items };
  }

  /** The newest batches that are closed, for the inbox's history. */
  recent(now: number, max = 30, offset = 0): BatchState[] {
    this.expire(now);
    const rows = this.db
      .prepare(
        `SELECT COALESCE(batch_id, rowid) AS batch FROM pending_actions GROUP BY 1
         HAVING SUM(status = 'pending') = 0 ORDER BY MAX(COALESCE(resolved_at, expires_at)) DESC LIMIT ? OFFSET ?`,
      )
      .all(max, offset) as { batch: number }[];
    return rows.flatMap((r) => this.state(r.batch, now) ?? []);
  }

  /** Codes of batches closed (answered or lapsed) in the last `within` ms, so a late "yes CODE" can be told how it went. */
  closedCodes(now: number, within = 7 * 86400_000): string[] {
    const open = new Set(this.pending(now).map((a) => a.code));
    const rows = this.db
      .prepare("SELECT DISTINCT COALESCE(batch_code, code) AS code FROM pending_actions WHERE status <> 'pending' AND COALESCE(resolved_at, expires_at) >= ?")
      .all(now - within) as { code: string }[];
    return rows.map((r) => r.code).filter((c) => !open.has(c));
  }

  /** Resolve a reply to the first pending action of its batch, or explain why not. */
  resolve(reply: { code?: string }, now: number): { action: PendingAction } | { error: string } {
    const pending = this.pending(now);
    if (!pending.length) return { error: "Nothing is waiting for approval (approvals expire after 30 minutes, those for work on Mormo itself after 12 hours)." };
    if (!reply.code) {
      if (pending.length === 1) return { action: pending[0]! };
      return { error: `${pending.length} actions are waiting. Reply with the code, e.g. "yes ${pending[0]!.code}".` };
    }
    const a = pending.find((p) => p.code === reply.code);
    return a ? { action: a } : { error: `No pending action with code ${reply.code}.` };
  }

  /**
   * Atomically claim an item so it can't run twice. `via` is the channel the owner answered on
   * ("app", "signal", ...): kept with the time, so the batch can later say how it was answered.
   */
  claim(id: string, status: "done" | "failed" | "declined", via?: string, at = Date.now()): boolean {
    const r = this.db
      .prepare("UPDATE pending_actions SET status = ?, resolved_at = ?, resolved_via = ? WHERE code = ? AND status = 'pending'")
      .run(status, at, via ?? null, id);
    audit(this.db, `action.${status}`, { id, ...(via ? { via } : {}) });
    if (r.changes === 1 && status === "declined") this.log(id, "denied");
    return r.changes === 1;
  }

  /** Close waiting items that no longer apply, as denials; `via` says what closed them. The rest of their batch stays open. */
  withdraw(match: (a: PendingAction) => boolean, via: string, now: number): PendingAction[] {
    return this.pending(now).filter((a) => match(a) && this.claim(a.id, "declined", via, now));
  }

  mark(id: string, status: "done" | "failed", error?: string): void {
    this.db.prepare("UPDATE pending_actions SET status = ? WHERE code = ?").run(status, id);
    audit(this.db, `action.${status}`, { id });
    if (status === "failed") this.log(id, "failed", { error });
  }
}
