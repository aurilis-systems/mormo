import type Anthropic from "@anthropic-ai/sdk";
import { tx, type DB } from "../db.js";

type MessageParam = Anthropic.Beta.BetaMessageParam;

// A session is one append-only conversation with Claude. Sessions roll over after
// a quiet period, a size limit, or when the system prompt / tool set changes
// (a changed prefix would invalidate earlier thinking blocks). A fresh session
// starts with a plain-text recap of the last one, so continuity survives without
// replaying old thinking.

export class Sessions {
  constructor(private db: DB, private opts: { idleMs: number; maxMessages: number; prefixHash: string }) {
    db.exec("CREATE TABLE IF NOT EXISTS session_meta (session_id INTEGER PRIMARY KEY, prefix_hash TEXT NOT NULL)");
  }

  /** The live session id, or undefined if the next turn should start a new one. */
  live(now: number): number | undefined {
    const s = this.db
      .prepare(
        `SELECT s.id, s.last_active, m.prefix_hash, (SELECT COUNT(*) FROM messages WHERE session_id = s.id) AS n
         FROM sessions s LEFT JOIN session_meta m ON m.session_id = s.id ORDER BY s.id DESC LIMIT 1`,
      )
      .get() as { id: number; last_active: number; prefix_hash: string | null; n: number } | undefined;
    if (!s) return undefined;
    if (s.prefix_hash !== this.opts.prefixHash) return undefined;
    if (now - s.last_active > this.opts.idleMs) return undefined;
    if (s.n >= this.opts.maxMessages) return undefined;
    return s.id;
  }

  create(now: number): number {
    return tx(this.db, () => {
      const r = this.db.prepare("INSERT INTO sessions(started_at, last_active) VALUES(?, ?)").run(now, now);
      const id = Number(r.lastInsertRowid);
      this.db.prepare("INSERT INTO session_meta(session_id, prefix_hash) VALUES(?, ?)").run(id, this.opts.prefixHash);
      return id;
    });
  }

  /** Force the next turn to start fresh. */
  reset(): void {
    this.db.prepare("UPDATE sessions SET last_active = 0 WHERE id = (SELECT MAX(id) FROM sessions)").run();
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
      for (const m of msgs) ins.run(sessionId, m.role, JSON.stringify(m.content), now);
      this.db.prepare("UPDATE sessions SET last_active = ? WHERE id = ?").run(now, sessionId);
    });
  }

  /** Plain text of the last few exchanges of the most recent session, for the next session's opening. */
  recap(maxChars = 4000): string {
    const last = this.db.prepare("SELECT MAX(id) AS id FROM sessions").get() as { id: number | null };
    if (!last.id) return "";
    const lines: string[] = [];
    for (const m of this.load(last.id)) {
      const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
      for (const b of blocks ?? []) {
        if (b.type !== "text") continue;
        const t = (b as { text: string }).text.trim();
        if (t) lines.push(`${m.role === "user" ? "Owner/event" : "Mormo"}: ${t}`);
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
