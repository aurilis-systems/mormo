import { randomInt } from "node:crypto";
import { audit, type DB } from "../db.js";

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
    this.db
      .prepare("INSERT INTO pending_actions(code, tool, input, summary, created_at, expires_at) VALUES(?, ?, ?, ?, ?, ?)")
      .run(code, tool, JSON.stringify(input), summary, now, now + TTL_MS);
    audit(this.db, "action.requested", { code, tool });
    return code;
  }

  expire(now: number): void {
    this.db.prepare("UPDATE pending_actions SET status = 'expired' WHERE status = 'pending' AND expires_at < ?").run(now);
  }

  pending(now: number): PendingAction[] {
    this.expire(now);
    const rows = this.db
      .prepare("SELECT code, tool, input, summary FROM pending_actions WHERE status = 'pending' ORDER BY created_at")
      .all() as { code: string; tool: string; input: string; summary: string }[];
    return rows.map((r) => ({ ...r, input: JSON.parse(r.input) }));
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
    return r.changes === 1;
  }

  mark(code: string, status: "done" | "failed"): void {
    this.db.prepare("UPDATE pending_actions SET status = ? WHERE code = ?").run(status, code);
    audit(this.db, `action.${status}`, { code });
  }
}
