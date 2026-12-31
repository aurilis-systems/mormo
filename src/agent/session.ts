import type Anthropic from "@anthropic-ai/sdk";
import { kvGet, kvSet, tx, type DB } from "../db.js";
import { conversation, keep } from "./conversation.js";

type MessageParam = Anthropic.Beta.BetaMessageParam;

// A session is one append-only conversation with Claude. Sessions roll over after
// a quiet period, a size limit, or when the system prompt / tool set changes
// (a changed prefix would invalidate earlier thinking blocks). A fresh session
// starts with a plain-text recap of the last one, so continuity survives without
// replaying old thinking.

/** The last conversation the owner cleared: it and earlier ones are never recapped. */
const NO_RECAP = "session.no_recap_to";

export class Sessions {
  constructor(private db: DB, private opts: { idleMs: number; maxMessages: number; prefixHash: string }) {
    db.exec("CREATE TABLE IF NOT EXISTS session_meta (session_id INTEGER PRIMARY KEY, prefix_hash TEXT NOT NULL)");
  }

  /**
   * The conversation the next message belongs to.
   * - Same setup, recent, not too long: continue it.
   * - Setup changed (a deploy changed the prompt or tools) but otherwise live:
   *   carry the whole conversation into a new session with thinking blocks
   *   removed. Those are bound to the old prefix; removing all of them keeps
   *   the replay valid. Context survives restarts this way.
   * - Idle or too long: start fresh (`isNew`), and the caller seeds it with
   *   notes and a transcript of the last one.
   */
  resume(now: number): { sid: number; history: MessageParam[]; isNew: boolean } {
    const s = this.db
      .prepare(
        `SELECT s.id, s.last_active, m.prefix_hash, (SELECT COUNT(*) FROM messages WHERE session_id = s.id) AS n
         FROM sessions s LEFT JOIN session_meta m ON m.session_id = s.id ORDER BY s.id DESC LIMIT 1`,
      )
      .get() as { id: number; last_active: number; prefix_hash: string | null; n: number } | undefined;
    const live = s && now - s.last_active <= this.opts.idleMs && s.n < this.opts.maxMessages;
    if (s && live && s.prefix_hash === this.opts.prefixHash) return { sid: s.id, history: this.load(s.id), isNew: false };
    if (s && live) {
      const carried = stripThinking(this.load(s.id));
      const sid = this.create(now);
      if (carried.length) this.append(sid, now, ...carried);
      return { sid, history: carried, isNew: carried.length === 0 };
    }
    return { sid: this.create(now), history: [], isNew: true };
  }

  create(now: number): number {
    return tx(this.db, () => {
      const r = this.db.prepare("INSERT INTO sessions(started_at, last_active) VALUES(?, ?)").run(now, now);
      const id = Number(r.lastInsertRowid);
      this.db.prepare("INSERT INTO session_meta(session_id, prefix_hash) VALUES(?, ?)").run(id, this.opts.prefixHash);
      return id;
    });
  }

  /** The setup (model, prompt, tools) the next turn runs with; a change carries the conversation over. */
  setPrefix(hash: string): void {
    this.opts.prefixHash = hash;
  }

  /** Force the next turn to start fresh. */
  reset(): void {
    this.db.prepare("UPDATE sessions SET last_active = 0 WHERE id = (SELECT MAX(id) FROM sessions)").run();
  }

  /** As reset(), and the fresh conversation gets no recap of this one or any before it: the owner cleared the chat. */
  startOver(): void {
    this.reset();
    kvSet(this.db, NO_RECAP, String((this.db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM sessions").get() as { id: number }).id));
  }

  load(sessionId: number): MessageParam[] {
    const rows = this.db.prepare("SELECT role, content FROM messages WHERE session_id = ? ORDER BY id").all(sessionId) as {
      role: "user" | "assistant";
      content: string;
    }[];
    return rows.map((r) => ({ role: r.role, content: JSON.parse(r.content) }));
  }

  append(sessionId: number, now: number, ...msgs: MessageParam[]): void {
    tx(this.db, () => {
      const ins = this.db.prepare("INSERT INTO messages(session_id, role, content, created_at) VALUES(?, ?, ?, ?)");
      for (const m of msgs) {
        const content = JSON.stringify(m.content);
        const id = Number(ins.run(sessionId, m.role, content, now).lastInsertRowid);
        keep(this.db, { id, session_id: sessionId, role: m.role, content, created_at: now });
      }
      this.db.prepare("UPDATE sessions SET last_active = ? WHERE id = ?").run(now, sessionId);
    });
  }

  /**
   * A readable transcript of the most recent session other than `exceptSid`:
   * owner and Mormo text, events, and one line per tool call. Used to seed a
   * fresh conversation so it knows what was going on.
   */
  previousId(exceptSid: number): number | undefined {
    const r = this.db.prepare("SELECT MAX(id) AS id FROM sessions WHERE id <> ?").get(exceptSid) as { id: number | null };
    return r.id ?? undefined;
  }

  transcript(exceptSid: number, maxChars = 30_000): string {
    const last = { id: this.previousId(exceptSid) };
    if (!last.id || last.id <= Number(kvGet(this.db, NO_RECAP) ?? 0)) return "";
    const lines: string[] = [];
    for (const m of conversation(this.db, last.id)) {
      for (const p of m.parts) {
        if (p.t === "text" && p.text.trim()) {
          // The previous session's own carried-over preamble isn't worth repeating.
          if (p.text.startsWith("[New conversation.")) {
            if (p.text.includes("[contains private data]")) lines.push("(earlier context contained private data) [contains private data]");
            continue;
          }
          // Continuation lines are indented, so text quoted in a message (an email, a task
          // result) can't start a line that passes for "Owner/event:" or "Mormo:".
          lines.push(`${m.role === "user" ? "Owner/event" : "Mormo"}: ${p.text.trim().replace(/\n/g, "\n  ")}`);
        } else if (p.t === "call") {
          lines.push(`  (Mormo used ${p.tool} ${JSON.stringify(p.input ?? {}).slice(0, 160)})`);
        }
      }
    }
    let out = "";
    for (let i = lines.length - 1; i >= 0; i--) {
      if (out.length + lines[i]!.length > maxChars) break;
      out = lines[i] + "\n" + out;
    }
    return out.trim();
  }
}

/** Remove every thinking block; drop messages left empty. */
export function stripThinking(msgs: MessageParam[]): MessageParam[] {
  const out: MessageParam[] = [];
  for (const m of msgs) {
    if (typeof m.content === "string") {
      out.push(m);
      continue;
    }
    const content = (m.content ?? []).filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking");
    if (content.length) out.push({ ...m, content } as MessageParam);
  }
  return out;
}
