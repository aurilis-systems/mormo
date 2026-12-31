import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { tx, type DB } from "./db.js";

// The photos, PDFs and videos the owner sends, and the videos video_edit makes from them, kept until
// the owner deletes them. The model provider holds the copy a conversation names, but an upload
// can't be downloaded back, so without these the history would only be whole on that provider.
// Videos never go to the provider; they're here for video_edit (src/video.ts) and to send back.
// Voice notes and text files aren't here: their words are in the conversation.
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
  /** When the owner deleted it on the files page; it can be put back until TRASH_MS later. */
  trashed_at: number | null;
}

/** How long a file deleted on the files page can be put back. */
export const TRASH_MS = 7 * 86400_000;

const keeps = (type: string) => /^(image\/|application\/pdf$|video\/(mp4|quicktime|x-m4v|webm)$)/.test(type.split(";")[0]!.trim().toLowerCase());

/** sha256 of a file, read in pieces: a video can be gigabytes. */
function hashFile(path: string): { sha: string; size: number } {
  const h = createHash("sha256");
  const fd = openSync(path, "r");
  const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
  let size = 0;
  try {
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0; size += n) h.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return { sha: h.digest("hex"), size };
}

export class KeptFiles {
  /** Told the path of each channel copy a delete removed. */
  onDelete?: (path: string) => void;

  constructor(
    private db: DB,
    readonly dir: string,
  ) {
    db.exec(SCHEMA);
    if (!(db.prepare("PRAGMA table_info(kept_files)").all() as { name: string }[]).some((c) => c.name === "trashed_at")) db.exec("ALTER TABLE kept_files ADD COLUMN trashed_at INTEGER");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  /** Keep a file sent at `path`; its id, or undefined for a kind that isn't kept. */
  keep(path: string, f: { type: string; name?: string; note?: string; at: number }): number | undefined {
    if (!keeps(f.type)) return undefined;
    const { sha, size } = hashFile(path);
    const to = join(this.dir, sha);
    if (!existsSync(to)) {
      // A second name for the same bytes when it's on this disk (the app's uploads are), else a copy.
      rmSync(`${to}.part`, { force: true });
      try {
        linkSync(path, `${to}.part`);
      } catch {
        copyFileSync(path, `${to}.part`);
      }
      renameSync(`${to}.part`, to);
    }
    return this.record(sha, size, f, `path:${path}`);
  }

  /** Keep a file Mormo made (video_edit's output, browse_page's pictures and PDFs), moved here from `path`; its id. */
  store(path: string, f: { type: string; name: string; note?: string; at: number }): number {
    const { sha, size } = hashFile(path);
    const to = join(this.dir, sha);
    if (!existsSync(to)) {
      try {
        renameSync(path, to);
      } catch {
        copyFileSync(path, `${to}.part`);
        renameSync(`${to}.part`, to);
      }
    }
    rmSync(path, { force: true });
    return this.record(sha, size, f);
  }

  private record(sha: string, size: number, f: { type: string; name?: string; note?: string; at: number }, ref?: string): number {
    return tx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO kept_files(sha, at, type, name, size, note) VALUES(?, ?, ?, ?, ?, ?)
           ON CONFLICT(sha) DO UPDATE SET at = excluded.at, name = excluded.name, note = excluded.note, trashed_at = NULL`,
        )
        .run(sha, f.at, f.type, f.name ?? "", size, (f.note ?? "").slice(0, 200));
      const { id } = this.db.prepare("SELECT id FROM kept_files WHERE sha = ?").get(sha) as { id: number };
      if (ref) this.link(id, ref);
      return id;
    });
  }

  /** Where a kept file's bytes are, if they're here: for ffmpeg, and to send or publish a video without reading it all in. */
  path(id: number): string | undefined {
    const f = this.get(id);
    const p = f && join(this.dir, f.sha);
    return p && existsSync(p) ? p : undefined;
  }

  link(id: number, ref: string): void {
    this.db.prepare("INSERT INTO kept_refs(ref, file) VALUES(?, ?) ON CONFLICT(ref) DO UPDATE SET file = excluded.file").run(ref, id);
  }

  /** The file behind a ref ("anthropic:…" as a conversation names it, or "path:…"), if its bytes are here. */
  find(ref: string): KeptFile | undefined {
    const file = this.db.prepare("SELECT f.* FROM kept_refs r JOIN kept_files f ON f.id = r.file WHERE r.ref = ? AND f.trashed_at IS NULL").get(ref) as unknown as KeptFile | undefined;
    return file && existsSync(join(this.dir, file.sha)) ? file : undefined;
  }

  open(ref: string): { file: KeptFile; data: Buffer } | undefined {
    const file = this.find(ref);
    return file && { file, data: readFileSync(join(this.dir, file.sha)) };
  }

  get(id: number): KeptFile | undefined {
    return this.db.prepare("SELECT * FROM kept_files WHERE id = ? AND trashed_at IS NULL").get(id) as unknown as KeptFile | undefined;
  }

  // Deleted on the files page: gone for the chat, the tools and the library at once, its bytes
  // still here until purge(), so a slip can be undone.
  trash(id: number, now: number): boolean {
    return this.db.prepare("UPDATE kept_files SET trashed_at = ? WHERE id = ? AND trashed_at IS NULL").run(now, id).changes > 0;
  }

  restore(id: number): boolean {
    return this.db.prepare("UPDATE kept_files SET trashed_at = NULL WHERE id = ? AND trashed_at IS NOT NULL").run(id).changes > 0;
  }

  trashed(): KeptFile[] {
    return this.db.prepare("SELECT * FROM kept_files WHERE trashed_at IS NOT NULL ORDER BY trashed_at DESC").all() as unknown as KeptFile[];
  }

  /** Delete for good what has been in the trash long enough; how many. */
  purge(now: number): number {
    return this.trashed().filter((f) => now - f.trashed_at! > TRASH_MS && this.delete(f.id)).length;
  }

  /** What they all take up, the trash counted. */
  bytes(): number {
    return (this.db.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM kept_files").get() as { n: number }).n;
  }

  /** Newest first, matching the name or what was written with it. */
  list(query = "", limit = 20): KeptFile[] {
    return this.db
      .prepare("SELECT * FROM kept_files WHERE trashed_at IS NULL AND instr(lower(name || ' ' || note), lower(?)) > 0 ORDER BY at DESC, id DESC LIMIT ?")
      .all(query, limit) as unknown as KeptFile[];
  }

  /** Delete a file and every copy of it on this host; false if there's no such file. */
  delete(id: number): boolean {
    const file = this.db.prepare("SELECT * FROM kept_files WHERE id = ?").get(id) as unknown as KeptFile | undefined;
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
export const label = (f: KeptFile): string => f.name || (f.type.startsWith("image/") ? "photo" : f.type.startsWith("video/") ? "video" : basename(f.type));
