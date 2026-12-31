import { rmSync } from "node:fs";
import { join } from "node:path";
import { kvGet, kvSet, tx, type DB } from "./db.js";
import { log } from "./log.js";
import type { Sessions } from "./agent/session.js";

// The owner's own controls over the chat's history, in Settings. Nothing else changes or deletes a
// message (CLAUDE.md, "Don't lose data"), and no tool reaches this.
//
// Starting over hides the thread so far and ends the conversation, so the model's next turn is sent
// none of it. The rows stay, and the thread can be shown again. Erasing deletes: the thread, what
// the model was sent and said (messages and its copy in conversation), and the files only the
// thread held. Notes, files kept in the library, approvals, alerts, tasks, briefs and reports are
// records of their own and stay. Copies out of reach here: nightly backups,
// until they expire; the snapshots taken before deploys, until someone removes them; and whatever
// the model's maker keeps under its own terms.

export const ERASE = { "90d": "Older than 90 days", "30d": "Older than 30 days", all: "Everything" } as const;
export type EraseWhat = keyof typeof ERASE;
export const isErase = (v: unknown): v is EraseWhat => typeof v === "string" && Object.hasOwn(ERASE, v);

const HIDDEN = "chat.hidden_to";
/** Thread rows up to this one are hidden. */
export const hiddenTo = (db: DB): number => Number(kvGet(db, HIDDEN) ?? 0) || 0;

export interface HistoryView {
  /** Messages the thread shows, and those hidden by starting over. */
  shown: number;
  hidden: number;
  text: string;
}

export interface HistoryDeps {
  db: DB;
  sessions: Pick<Sessions, "startOver">;
  /** Runs it between turns, never during one. */
  lane: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Where the thread's own copies of files are (ChatUploads). */
  uploadsDir?: string;
  /** The thread changed. */
  changed?: () => void;
  now?: () => number;
}

export class History {
  private now: () => number;
  constructor(private d: HistoryDeps) {
    this.now = d.now ?? Date.now;
  }

  view(): HistoryView {
    const r = this.d.db.prepare("SELECT COALESCE(SUM(id > :h), 0) AS shown, COALESCE(SUM(id <= :h), 0) AS hidden FROM chat_log").get({ h: hiddenTo(this.d.db) }) as { shown: number; hidden: number };
    const n = (c: number) => `${c.toLocaleString("en-US")} message${c === 1 ? "" : "s"}`;
    return { ...r, text: `${n(r.shown)} in the chat${r.hidden ? `, ${n(r.hidden)} hidden` : ""}.` };
  }

  /** A clean thread and a new conversation, everything still on disk. */
  startOver(): Promise<void> {
    return this.d.lane(async () => {
      const { m } = this.d.db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM chat_log").get() as { m: number };
      kvSet(this.d.db, HIDDEN, String(m));
      this.d.sessions.startOver();
      this.d.changed?.();
      log.info("history: started over", { hidden_to: m });
    });
  }

  /** The thread as it was. The conversation that ended stays ended. */
  showAgain(): void {
    kvSet(this.d.db, HIDDEN, "0");
    this.d.changed?.();
  }

  /** Delete for good. A conversation goes as a whole, by its last message; the counts are of the thread's messages and the model's. */
  erase(what: EraseWhat): Promise<{ chat: number; model: number }> {
    return this.d.lane(async () => {
      const { db } = this.d;
      const before = what === "all" ? Infinity : this.now() - Number.parseInt(what, 10) * 86400_000;
      const cut = Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER;
      if (what === "all") this.d.sessions.startOver();
      // Freed pages are overwritten, not just unlinked.
      db.exec("PRAGMA secure_delete = ON");
      const files = this.d.uploadsDir ? (db.prepare("SELECT f.id FROM chat_files f JOIN chat_log c ON c.id = f.msg WHERE c.at < ?").all(cut) as { id: string }[]) : [];
      const n = tx(db, () => {
        const old = "SELECT session_id FROM messages GROUP BY session_id HAVING MAX(created_at) < ?";
        db.prepare(`DELETE FROM conversation WHERE session_id IN (${old})`).run(cut);
        const model = Number(db.prepare(`DELETE FROM messages WHERE session_id IN (${old})`).run(cut).changes);
        db.prepare("DELETE FROM chat_files WHERE msg IN (SELECT id FROM chat_log WHERE at < ?)").run(cut);
        // The old dashboard's copy of the thread, where it was ever used.
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'dash_messages'").get()) db.prepare("DELETE FROM dash_messages WHERE at < ?").run(cut);
        return { chat: Number(db.prepare("DELETE FROM chat_log WHERE at < ?").run(cut).changes), model };
      });
      for (const f of files) rmSync(join(this.d.uploadsDir!, f.id), { force: true });
      // The write-ahead log held copies of the pages too.
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      this.d.changed?.();
      log.info("history: erased by the owner", { what, ...n });
      return n;
    });
  }
}
