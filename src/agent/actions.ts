import { randomInt } from "node:crypto";
import { audit, type DB } from "../db.js";
import { logApproval, type Outcome } from "../activity.js";
import { actionHash } from "./approval.js";

// Pending actions: side effects Claude asked for that wait on the owner's "yes".
// The code is generated here and matched here; the model never sees a way to
// approve anything itself, and text inside an email can't either, because only
// messages that arrive on the owner's authenticated channel reach `parseReply`.

const ALPHABET = "ACDEFHJKMNPRTVWXY3479"; // no 0/O, 1/I/L, 2/Z, 5/S, 6/G, 8/B
const TTL_MS = 30 * 60_000;

export interface PendingAction {
  code: string;
  tool: string;
  input: unknown;
  summary: string;
  /** actionHash of the input when it was asked for; its short form is in the approval text. */
  hash?: string;
}

export function newCode(): string {
  let s = "";
  for (let i = 0; i < 4; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return s;
}

export type Reply = { verdict: "approve" | "decline"; code?: string };

/** Recognise an approval or refusal. Bare yes/no only counts when exactly one action is pending. */
export function parseReply(text: string): Reply | undefined {
  // A code is only something that fits the code alphabet, so "yes sure" isn't one.
  const m = /^\s*(yes|y|approve|confirm|ok|no|n|decline|cancel|deny)\b[\s,.:!-]*([ACDEFHJKMNPRTVWXY3479]{4})?\s*[.!]?\s*$/i.exec(text);
  if (!m) return undefined;
  const verdict = /^(no|n|decline|cancel|deny)$/i.test(m[1]!) ? "decline" : "approve";
  return { verdict, code: m[2]?.toUpperCase() };
}

export class Actions {
  constructor(private db: DB) {}

  create(tool: string, input: unknown, summary: string, now: number): string {
    this.expire(now);
    let code = newCode();
    while (this.db.prepare("SELECT 1 FROM pending_actions WHERE code = ?").get(code)) code = newCode();
    const json = JSON.stringify(input);
    this.db
      .prepare("INSERT INTO pending_actions(code, tool, input, summary, created_at, expires_at, input_hash) VALUES(?, ?, ?, ?, ?, ?, ?)")
      .run(code, tool, json, summary, now, now + TTL_MS, actionHash(tool, json));
    audit(this.db, "action.requested", { code, tool });
    return code;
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

  /** Write an outcome to the activity log. The code identifies the row; it isn't stored. */
  private log(code: string, outcome: Outcome, extra: { out?: unknown; error?: string } = {}): void {
    // Never throws: completed() runs after the action did, and a logging fault there must not
    // turn a done action into a reported failure.
    try {
      const r = this.db.prepare("SELECT tool, input, summary FROM pending_actions WHERE code = ?").get(code) as { tool: string; input: string; summary: string } | undefined;
      if (r) logApproval(this.db, { ...r, input: JSON.parse(r.input) }, outcome, Date.now(), extra);
    } catch {
      // logApproval reports its own faults; a bad stored row is skipped.
    }
  }

  /** The approved action ran: log it with what it returned (for links to what it made). */
  completed(code: string, out: unknown): void {
    this.log(code, "completed", { out });
  }

  pending(now: number): PendingAction[] {
    this.expire(now);
    const rows = this.db
      .prepare("SELECT code, tool, input, summary, input_hash FROM pending_actions WHERE status = 'pending' ORDER BY created_at")
      .all() as { code: string; tool: string; input: string; summary: string; input_hash: string | null }[];
    return rows.map(({ input_hash, ...r }) => ({ ...r, input: JSON.parse(r.input), ...(input_hash ? { hash: input_hash } : {}) }));
  }

  /**
   * Whether an action is still the one its approval showed: the hash from when it was asked
   * for matches its input now. Rows from before hashes were kept have none and pass.
   */
  intact(a: PendingAction): boolean {
    return !a.hash || a.hash === actionHash(a.tool, JSON.stringify(a.input));
  }

  /** Resolve a reply to a single pending action, or explain why not. */
  resolve(reply: Reply, now: number): { action: PendingAction } | { error: string } {
    const pending = this.pending(now);
    if (!pending.length) return { error: "Nothing is waiting for approval (approvals expire after 30 minutes)." };
    if (!reply.code) {
      if (pending.length === 1) return { action: pending[0]! };
      return { error: `${pending.length} actions are waiting. Reply with the code, e.g. "yes ${pending[0]!.code}".` };
    }
    const a = pending.find((p) => p.code === reply.code);
    return a ? { action: a } : { error: `No pending action with code ${reply.code}.` };
  }

  /** Atomically claim an action so it can't run twice. */
  claim(code: string, status: "done" | "failed" | "declined"): boolean {
    const r = this.db.prepare("UPDATE pending_actions SET status = ? WHERE code = ? AND status = 'pending'").run(status, code);
    audit(this.db, `action.${status}`, { code });
    if (r.changes === 1 && status === "declined") this.log(code, "denied");
    return r.changes === 1;
  }

  mark(code: string, status: "done" | "failed", error?: string): void {
    this.db.prepare("UPDATE pending_actions SET status = ? WHERE code = ?").run(status, code);
    audit(this.db, `action.${status}`, { code });
    if (status === "failed") this.log(code, "failed", { error });
  }
}
