import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tx, type DB } from "./db.js";

// The photos and PDFs the owner sends, kept until the owner deletes them. The model provider holds
// the copy a conversation names, but an upload can't be downloaded back, so without these the
// history would only be whole on that provider. Voice notes and text files aren't here: their words
// are in the conversation.
//
// One file per distinct content, named by its hash, in <home>/files (owner-only). kept_refs says
// what else names it: "anthropic:<file id>", as the conversation table does, and "path:<file>",
// the channel's own short-lived copy. Deleting removes all of those here at once; the provider's
// copy waits in kept_refs with no file until no conversation that can still be replayed names it,
// because a replay naming a missing file is refused.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kept_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sha TEXT NOT NULL UNIQUE,
  at INTEGER NOT NULL,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS kept_refs (ref TEXT PRIMARY KEY, file INTEGER);
`;

export interface KeptFile {
  id: number;
  sha: string;
  /** When it was last sent. */
  at: number;
  type: string;
  name: string;
  size: number;
  /** What the owner wrote with it, to find it by. */
  note: string;
}

const keeps = (type: string) => /^(image\/|application\/pdf$)/.test(type.split(";")[0]!.trim().toLowerCase());

export class KeptFiles {
  /** Told the path of each channel copy a delete removed. */
  onDelete?: (path: string) => void;

  constructor(
    private db: DB,
    readonly dir: string,
  ) {
    db.exec(SCHEMA);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  /** Keep a file sent at `path`; its id, or undefined for a kind that isn't kept. */
  keep(path: string, f: { type: string; name?: string; note?: string; at: number }): number | undefined {
    if (!keeps(f.type)) return undefined;
    const data = readFileSync(path);
    const sha = createHash("sha256").update(data).digest("hex");
    const to = join(this.dir, sha);
    if (!existsSync(to)) {
      writeFileSync(`${to}.part`, data, { mode: 0o600 });
      renameSync(`${to}.part`, to);
    }
    return tx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO kept_files(sha, at, type, name, size, note) VALUES(?, ?, ?, ?, ?, ?)
           ON CONFLICT(sha) DO UPDATE SET at = excluded.at, name = excluded.name, note = excluded.note`,
        )
        .run(sha, f.at, f.type, f.name ?? "", data.length, (f.note ?? "").slice(0, 200));
      const { id } = this.db.prepare("SELECT id FROM kept_files WHERE sha = ?").get(sha) as { id: number };
      this.link(id, `path:${path}`);
      return id;
    });
  }

  link(id: number, ref: string): void {
    this.db.prepare("INSERT INTO kept_refs(ref, file) VALUES(?, ?) ON CONFLICT(ref) DO UPDATE SET file = excluded.file").run(ref, id);
  }

  /** The file behind a ref ("anthropic:…" as a conversation names it, or "path:…"), if its bytes are here. */
  find(ref: string): KeptFile | undefined {
    const file = this.db.prepare("SELECT f.* FROM kept_refs r JOIN kept_files f ON f.id = r.file WHERE r.ref = ?").get(ref) as unknown as KeptFile | undefined;
    return file && existsSync(join(this.dir, file.sha)) ? file : undefined;
  }

  open(ref: string): { file: KeptFile; data: Buffer } | undefined {
    const file = this.find(ref);
    return file && { file, data: readFileSync(join(this.dir, file.sha)) };
  }

  get(id: number): KeptFile | undefined {
    return this.db.prepare("SELECT * FROM kept_files WHERE id = ?").get(id) as unknown as KeptFile | undefined;
  }

  /** Newest first, matching the name or what was written with it. */
  list(query = "", limit = 20): KeptFile[] {
    return this.db
      .prepare("SELECT * FROM kept_files WHERE instr(lower(name || ' ' || note), lower(?)) > 0 ORDER BY at DESC, id DESC LIMIT ?")
      .all(query, limit) as unknown as KeptFile[];
  }

  /** Delete a file and every copy of it on this host; false if there's no such file. */
  delete(id: number): boolean {
    const file = this.get(id);
    if (!file) return false;
    const paths = (this.db.prepare("SELECT ref FROM kept_refs WHERE file = ? AND ref LIKE 'path:%'").all(id) as { ref: string }[]).map((r) => r.ref.slice(5));
    for (const p of [join(this.dir, file.sha), ...paths]) rmSync(p, { force: true });
    tx(this.db, () => {
      this.db.prepare("DELETE FROM kept_refs WHERE file = ? AND ref LIKE 'path:%'").run(id);
      this.db.prepare("UPDATE kept_refs SET file = NULL WHERE file = ?").run(id);
      this.db.prepare("DELETE FROM kept_files WHERE id = ?").run(id);
    });
    for (const p of paths) this.onDelete?.(p);
    return true;
  }

  /** The provider's copies of deleted files that nothing can replay any more, by file id. */
  unused(): string[] {
    const refs = (this.db.prepare("SELECT ref FROM kept_refs WHERE file IS NULL").all() as { ref: string }[]).map((r) => r.ref.slice(r.ref.indexOf(":") + 1));
    if (!refs.length) return [];
    // Only the latest conversation is ever replayed (Sessions.resume), plus messages waiting out an outage.
    const live = this.db.prepare(
      `SELECT EXISTS(SELECT 1 FROM messages WHERE session_id = (SELECT MAX(id) FROM sessions) AND instr(content, :id) > 0)
           OR EXISTS(SELECT 1 FROM api_queue WHERE instr(blocks, :id) > 0) AS n`,
    );
    return refs.filter((id) => !(live.get({ id: `"${id}"` }) as { n: number }).n);
  }

  /** The provider no longer has it. */
  forget(fileId: string): void {
    this.db.prepare("DELETE FROM kept_refs WHERE file IS NULL AND ref = ?").run(`anthropic:${fileId}`);
  }
}

/** How a file reads in a list or an approval. */
export const label = (f: KeptFile): string => f.name || (f.type.startsWith("image/") ? "photo" : basename(f.type));
