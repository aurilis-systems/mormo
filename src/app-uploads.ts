import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DB } from "./db.js";
import type { Attachment } from "./channels/types.js";
import type { KeptFiles } from "./kept.js";
import { sniffVideo } from "./video.js";

// What the owner attaches in the app's chat (src/app-chat.ts): photos, videos, voice notes, PDFs
// and plain text files. Each one is uploaded on its own before the message is sent, so the composer
// can show progress and retry one file; the send then names the uploads it carries, and they go
// to the owner's handler as attachments, exactly like a Signal message's files. A video comes in
// CHUNK-sized pieces (begin, then append), so one can be gigabytes and a dropped connection
// carries on where it stopped; it is then kept for video_edit (src/kept.ts, src/video.ts).
//
// The type is decided here from the file's first bytes, never from what the browser declared or
// the name: a file that isn't one of the kinds below is refused, so an HTML page or an SVG can't
// be stored and served back as something the browser runs. Nothing uploaded is ever executed;
// the voice pipeline feeds audio to ffmpeg on stdin with only the pipe protocol (src/agent/voice.ts).
// Files Mormo sends the owner are kept here too (keep), so the thread shows them. Those can be of
// any type: one that isn't a kind below is only ever offered as a download.
// Files sit in Mormo's state dir, owner-only, under random names. The owner's are deleted after a day,
// the same as the dash's dropped files and the kept voice notes, and Mormo's after 30. A photo or PDF that was sent is
// then served from the kept copy (src/kept.ts). The row stays, so the thread can still say what
// was sent (and the voice transcript) after the file is gone.

export const UPLOADS_SCHEMA = `
-- Files in the app's chat. msg is the chat_log row once sent; gone once deleted; own is 1 for a file Mormo sent.
CREATE TABLE IF NOT EXISTS chat_files (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  msg INTEGER,
  transcript TEXT,
  gone INTEGER NOT NULL DEFAULT 0,
  own INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS chat_files_msg ON chat_files(msg);
`;

export type UploadKind = "image" | "audio" | "file" | "video";

/** Per kind, after the browser has downscaled photos: images to the API's 5 MB, PDFs to 25 MB, videos to 4 GB. */
export const LIMITS: Record<string, number> = {
  image: 5 * 1024 * 1024,
  audio: 25 * 1024 * 1024,
  pdf: 25 * 1024 * 1024,
  text: 1024 * 1024,
  video: 4 * 1024 ** 3,
};
/** The most a single upload request may carry; a video comes as many of these (CHUNK each). */
export const MAX_UPLOAD = 25 * 1024 * 1024;
/** A video's pieces: small enough that a dropped connection costs little, few enough to be quick. */
export const CHUNK = 8 * 1024 * 1024;
/** A video upload nothing has been added to for this long is dropped. */
export const PART_IDLE_MS = 3600_000;
/** Disk a video upload must leave free, so a large one can't fill the host. */
export const FREE_MARGIN = 2 * 1024 ** 3;
/** Files one message may carry. */
export const MAX_FILES = 10;
/** How long a file the owner sent is kept: a day, as the dash's files and the kept voice notes. */
export const KEEP_MS = 24 * 3600_000;
/** How long a file Mormo sent is kept: the thread is where the owner goes back for it. */
export const KEEP_OWN_MS = 30 * 24 * 3600_000;

const ID = /^[0-9a-f]{24}$/;
const TEXT_TYPES: Record<string, string> = { txt: "text/plain", md: "text/markdown", markdown: "text/markdown", csv: "text/csv", json: "application/json" };

export class UploadError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** More for the composer, e.g. how much of a video upload the server has. */
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const mb = (n: number) => `${Math.round(n / (1024 * 1024))} MB`;

/**
 * What an upload is, from its bytes: the kind and the one type it is stored and served as. Throws
 * an UploadError the composer shows as is.
 */
export function classify(data: Buffer, declared: string, name: string): { kind: UploadKind; type: string } {
  const d = declared.split(";")[0]!.trim().toLowerCase();
  const head = (a: number, b: number) => data.subarray(a, b).toString("latin1");
  let r: { kind: UploadKind; type: string; limit: string } | undefined;
  if (!data.length) throw new UploadError(400, "the file is empty");
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) r = { kind: "image", type: "image/jpeg", limit: "image" };
  else if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) r = { kind: "image", type: "image/png", limit: "image" };
  else if (head(0, 4) === "GIF8") r = { kind: "image", type: "image/gif", limit: "image" };
  else if (head(0, 4) === "RIFF" && head(8, 12) === "WEBP") r = { kind: "image", type: "image/webp", limit: "image" };
  else if (head(4, 8) === "ftyp" && /^(heic|heix|hevc|heim|heis|mif1|msf1|avif)/.test(head(8, 12)))
    // The composer re-encodes photos as JPEG; one that arrives as HEIC came from somewhere else.
    throw new UploadError(415, "HEIC and AVIF photos can't be read here; pick the photo again from the library, or export it as JPEG");
  else if (head(4, 8) === "ftyp" && d.startsWith("audio/")) r = { kind: "audio", type: "audio/mp4", limit: "audio" };
  else if (data.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) && d.startsWith("audio/")) r = { kind: "audio", type: "audio/webm", limit: "audio" };
  else if (head(0, 4) === "OggS") r = { kind: "audio", type: "audio/ogg", limit: "audio" };
  else if (head(0, 4) === "RIFF" && head(8, 12) === "WAVE") r = { kind: "audio", type: "audio/wav", limit: "audio" };
  else if (head(0, 3) === "ID3") r = { kind: "audio", type: "audio/mpeg", limit: "audio" };
  else if (sniffVideo(data, d)) r = { kind: "video", type: sniffVideo(data, d)!, limit: "video" };
  else if (head(0, 5) === "%PDF-") r = { kind: "file", type: "application/pdf", limit: "pdf" };
  else {
    // Plain text only by name or declared type, and only if it really is text: UTF-8, no NULs.
    const ext = name.split(".").pop()?.toLowerCase() ?? "";
    const type = TEXT_TYPES[ext] ?? (Object.values(TEXT_TYPES).includes(d) ? d : undefined);
    if (type && !data.includes(0) && isUtf8(data)) r = { kind: "file", type, limit: "text" };
  }
  if (!r) throw new UploadError(415, "Mormo takes photos, videos (MP4, MOV, M4V, WebM), voice notes, PDFs and plain text files (.txt, .md, .csv, .json); save other documents as PDF");
  if (data.length > LIMITS[r.limit]!) throw new UploadError(413, `${r.limit === "pdf" ? "PDFs" : r.limit === "text" ? "text files" : r.kind === "image" ? "photos" : r.kind === "video" ? "videos" : "voice notes"} are at most ${mb(LIMITS[r.limit]!)}`);
  return { kind: r.kind, type: r.type };
}

function isUtf8(data: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(data);
    return true;
  } catch {
    return false;
  }
}

/** A name safe to store and show: no path, no control characters, at most 100 characters. */
export function cleanName(name: string, kind: UploadKind): string {
  const base = name.split(/[/\\]/).pop() ?? "";
  return base.replace(/[^\p{L}\p{N}._ ()-]+/gu, "_").slice(-100) || (kind === "image" ? "photo" : kind === "audio" ? "voice note" : kind === "video" ? "video" : "file");
}

export interface UploadRow {
  id: string;
  at: number;
  kind: UploadKind;
  type: string;
  name: string;
  size: number;
  sent: number;
  msg: number | null;
  transcript: string | null;
  gone: number;
  /** 1 for a file Mormo sent. */
  own: number;
}

/** What the panel shows of a file: never its path. */
export interface FileView {
  id: string;
  kind: UploadKind;
  name: string;
  size: number;
  gone: boolean;
  transcript?: string;
  /** Mormo sent it: a video of its own is small enough to play in the thread. */
  own?: true;
}

export const view = (r: UploadRow): FileView => ({ id: r.id, kind: r.kind, name: r.name, size: r.size, gone: !!r.gone, ...(r.transcript != null ? { transcript: r.transcript } : {}), ...(r.own ? { own: true as const } : {}) });

export class ChatUploads {
  constructor(
    private db: DB,
    readonly dir: string,
    private now: () => number = Date.now,
    private kept?: KeptFiles,
  ) {
    db.exec(UPLOADS_SCHEMA);
    const cols = db.prepare("PRAGMA table_info(chat_files)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "own")) db.exec("ALTER TABLE chat_files ADD COLUMN own INTEGER NOT NULL DEFAULT 0");
    if (kept)
      kept.onDelete = (path) => {
        if (dirname(path) === dir) db.prepare("UPDATE chat_files SET gone = 1 WHERE id = ?").run(basename(path));
      };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Video uploads a restart cut short: what they had is only known in memory.
    for (const f of readdirSync(dir)) if (f.endsWith(".part")) rmSync(join(dir, f), { force: true });
  }

  /** Video uploads under way, by id: appended in order to <id>.part until they reach their total. */
  private parts = new Map<string, { type: string; name: string; total: number; got: number; at: number }>();

  /**
   * The first piece of a video. Its bytes decide that it is one (the same rule as classify), and
   * the whole must fit the video limit and leave the disk FREE_MARGIN; the row only exists once
   * every piece is in. A video that fits in one piece is stored at once.
   */
  begin(first: Buffer, declared: string, name: string, total: number): UploadRow | { id: string; received: number } {
    const type = sniffVideo(first, declared);
    if (!first.length) throw new UploadError(400, "the file is empty");
    if (!type) throw new UploadError(415, "only videos (MP4, MOV, M4V, WebM) upload in parts");
    if (!Number.isSafeInteger(total) || total < first.length) throw new UploadError(400, "bad upload size");
    if (total > LIMITS.video!) throw new UploadError(413, `videos are at most ${mb(LIMITS.video!)}`);
    const s = statfsSync(this.dir);
    const pending = [...this.parts.values()].reduce((n, p) => n + p.total - p.got, 0);
    if (Number(s.bavail) * Number(s.bsize) - pending < total + FREE_MARGIN) throw new UploadError(507, "not enough free space on Mormo's server for this video");
    const id = randomBytes(12).toString("hex");
    writeFileSync(join(this.dir, `${id}.part`), first, { mode: 0o600, flag: "wx" });
    this.parts.set(id, { type, name: cleanName(name, "video"), total, got: first.length, at: this.now() });
    return first.length === total ? this.finish(id) : { id, received: first.length };
  }

  /** The next piece of a video at `offset`; one out of order is refused with how much the server has, so the composer carries on from there. */
  append(id: string, offset: number, chunk: Buffer): UploadRow | { id: string; received: number } {
    const p = ID.test(id) ? this.parts.get(id) : undefined;
    if (!p) throw new UploadError(404, "this upload has expired; attach the video again");
    if (offset !== p.got) throw new UploadError(409, "out of order", { id, received: p.got });
    if (!chunk.length || p.got + chunk.length > p.total) throw new UploadError(400, "bad upload size");
    appendFileSync(join(this.dir, `${id}.part`), chunk);
    p.got += chunk.length;
    p.at = this.now();
    return p.got === p.total ? this.finish(id) : { id, received: p.got };
  }

  private finish(id: string): UploadRow {
    const p = this.parts.get(id)!;
    this.parts.delete(id);
    renameSync(join(this.dir, `${id}.part`), join(this.dir, id));
    const row: UploadRow = { id, at: this.now(), kind: "video", type: p.type, name: p.name, size: p.total, sent: 0, msg: null, transcript: null, gone: 0, own: 0 };
    this.db.prepare("INSERT INTO chat_files(id, at, kind, type, name, size) VALUES(?, ?, ?, ?, ?, ?)").run(id, row.at, row.kind, row.type, row.name, row.size);
    return row;
  }

  /** Check and store one upload; its row. */
  put(data: Buffer, declared: string, name: string): UploadRow {
    const { kind, type } = classify(data, declared, name);
    return this.store(data, kind, type, name, false);
  }

  /** Keep a file Mormo is sending the owner; its row. Any type: an unknown one is stored as plain bytes to download. */
  keep(data: Buffer, name: string): UploadRow {
    let what: { kind: UploadKind; type: string } = { kind: "file", type: "application/octet-stream" };
    try {
      what = classify(data, "", name);
    } catch {
      // Not a kind the browser may show, or too big for the model: still the owner's to download.
    }
    return this.store(data, what.kind, what.type, name, true);
  }

  private store(data: Buffer, kind: UploadKind, type: string, name: string, own: boolean): UploadRow {
    const id = randomBytes(12).toString("hex");
    writeFileSync(join(this.dir, id), data, { mode: 0o600, flag: "wx" });
    const row: UploadRow = { id, at: this.now(), kind, type, name: cleanName(name, kind), size: data.length, sent: Number(own), msg: null, transcript: null, gone: 0, own: Number(own) };
    this.db.prepare("INSERT INTO chat_files(id, at, kind, type, name, size, sent, own) VALUES(?, ?, ?, ?, ?, ?, ?, ?)").run(id, row.at, kind, type, row.name, row.size, row.sent, row.sent);
    return row;
  }

  get(id: string): UploadRow | undefined {
    if (!ID.test(id)) return undefined;
    return this.db.prepare("SELECT * FROM chat_files WHERE id = ?").get(id) as unknown as UploadRow | undefined;
  }

  /**
   * Take uploads for one message: each must exist, be unsent and still kept. All or none, so a
   * message never goes out with some of its files silently missing, and no file goes out twice.
   */
  take(ids: string[]): Attachment[] {
    if (ids.length > MAX_FILES) throw new UploadError(400, `at most ${MAX_FILES} files per message`);
    if (new Set(ids).size !== ids.length) throw new UploadError(400, "the same file twice");
    const rows = ids.map((id) => this.get(id));
    if (rows.some((r) => !r || r.sent || r.gone || this.now() - r.at > KEEP_MS)) throw new UploadError(409, "an attachment is missing or was already sent; attach it again");
    const mark = this.db.prepare("UPDATE chat_files SET sent = 1 WHERE id = ? AND sent = 0");
    this.db.exec("BEGIN");
    try {
      for (const r of rows) if (Number(mark.run(r!.id).changes) !== 1) throw new UploadError(409, "an attachment was already sent");
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return rows.map((r) => ({ path: join(this.dir, r!.id), contentType: r!.type, filename: r!.name, size: r!.size, upload: r!.id }));
  }

  /** Where a video Mormo sent is on disk, to stream it; undefined for anything else, or once gone. */
  ownVideo(id: string): { row: UploadRow; path: string } | undefined {
    const row = this.get(id);
    const path = row && join(this.dir, row.id);
    return row?.own && row.kind === "video" && !row.gone && path && existsSync(path) ? { row, path } : undefined;
  }

  /** The stored bytes and how to serve them, or undefined once gone. */
  file(id: string): { row: UploadRow; data: Buffer } | undefined {
    const row = this.get(id);
    const p = row && join(this.dir, row.id);
    if (!row || row.gone || !p) return undefined;
    const data = existsSync(p) ? readFileSync(p) : this.kept?.open(`path:${p}`)?.data;
    return data && { row, data };
  }

  /** Whether a file has a kept copy (src/kept.ts), so the library lists that instead. */
  isKept(id: string): boolean {
    return !!this.kept?.find(`path:${join(this.dir, id)}`);
  }

  /** The chat's own copy on disk, to stream it. */
  onDisk(id: string): { path: string; row: UploadRow } | undefined {
    const row = this.get(id);
    const path = join(this.dir, id);
    return row && !row.gone && /^[0-9a-f]{24}$/.test(id) && existsSync(path) ? { path, row } : undefined;
  }

  /** Delete the chat's own copy now, at the owner's word; the thread then says it's gone. */
  drop(id: string): boolean {
    const f = this.onDisk(id);
    if (!f) return false;
    rmSync(f.path, { force: true });
    this.db.prepare("UPDATE chat_files SET gone = 1 WHERE id = ?").run(id);
    return true;
  }

  /** Hourly: files past their time are deleted, and marked gone unless a kept copy stands in; rows of files never sent go too. */
  prune(now = this.now()): void {
    for (const [id, p] of this.parts)
      if (now - p.at > PART_IDLE_MS) {
        this.parts.delete(id);
        rmSync(join(this.dir, `${id}.part`), { force: true });
      }
    const old = this.db.prepare("SELECT id, sent FROM chat_files WHERE gone = 0 AND at < CASE own WHEN 1 THEN ? ELSE ? END").all(now - KEEP_OWN_MS, now - KEEP_MS) as { id: string; sent: number }[];
    for (const r of old) {
      rmSync(join(this.dir, r.id), { force: true });
      if (r.sent && this.kept?.find(`path:${join(this.dir, r.id)}`)) continue;
      if (r.sent) this.db.prepare("UPDATE chat_files SET gone = 1 WHERE id = ?").run(r.id);
      else this.db.prepare("DELETE FROM chat_files WHERE id = ?").run(r.id);
    }
  }
}

/**
 * Headers for serving a stored file back to the owner's page. The type is the one decided from
 * the bytes; nosniff and a sandboxing CSP stop a browser from treating it as anything else, and
 * PDFs and text download rather than open on this origin. Nothing is cached on the phone.
 */
export function serveHeaders(row: Pick<UploadRow, "kind" | "type" | "name">): Record<string, string> {
  const inline = row.kind !== "file";
  const ascii = row.name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return {
    "Content-Type": row.type.startsWith("text/") || row.type === "application/json" ? `${row.type}; charset=utf-8` : row.type,
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(row.name)}`,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cache-Control": "no-store",
    "Accept-Ranges": "bytes",
  };
}

/** A single byte range ("bytes=a-b", "bytes=a-", "bytes=-n"), as Safari asks for audio; undefined for the whole file. */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | "bad" | undefined {
  if (!header) return undefined;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return "bad";
  let start: number, end: number;
  if (!m[1]) {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  if (start > end || start >= size) return "bad";
  return { start, end };
}

/**
 * What the thread shows under a voice note: the transcript out of the attachment block the
 * agent got, marked when the server doubted it, or the note's own words when there is no text.
 */
export function transcriptOf(blocks: { type: string; text?: string }[]): string | undefined {
  const t = blocks.find((b) => b.type === "text" && b.text?.startsWith("[voice note"))?.text ?? blocks.find((b) => b.type === "text")?.text;
  if (!t) return undefined;
  const nl = t.indexOf("\n");
  if (nl < 0) return t.replace(/^\[|\]$/g, "").replace(/; audio kept 24 h as [0-9a-f]+ for voice_retranscribe/, "");
  const said = t.slice(nl + 1).trim();
  return /LOW CONFIDENCE/.test(t.slice(0, nl)) ? `(unclear) ${said}` : said;
}
