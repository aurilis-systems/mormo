import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, createReadStream, createWriteStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, closeSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join, relative } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { promisify } from "node:util";
import type { DB } from "./db.js";
import { log } from "./log.js";
import { privateRequest } from "./ops.js";
import { escapeHtml, renderPage } from "./pages.js";
import type { Share } from "./share.js";
import {
  contentSha,
  GB,
  isSha,
  JobState,
  type JobFile,
  type ManifestEntry,
  overCap,
  parseMagnet,
  sanitizePaths,
  shaPath,
  WorkerState,
} from "./magnet-core.js";

// Torrent fetch, Mormo's side (the worker is magnet-worker.ts; what they share and the spool
// layout are in magnet-core.ts). Mormo queues a job file, polls the worker's state files and,
// when a download completes, copies it out of the worker's directory into its own store,
// hashing as it goes, then scans it with ClamAV and serves it on the tailnet at /m/<sha>.
//
// The worker's directory is treated as hostile: whatever handled torrent data may have been
// taken over, so it could plant a symlink or hardlink there pointing at Mormo's own files and
// wait for Mormo to copy and serve them. The copy walks the tree itself (never the worker's
// file list), refuses links and anything not a plain file, opens with O_NOFOLLOW, and refuses
// any file owned by Mormo's own user: the worker's files are the worker's. Copies are 0600,
// never executable, and archives stay as they are.
//
// Nothing here makes anything public. Only publish() uploads, and only magnet_publish calls
// it, after the owner's code-checked approval.

export const MAGNET_SCHEMA = `
CREATE TABLE IF NOT EXISTS magnet_jobs (
  id TEXT PRIMARY KEY,
  infohash TEXT NOT NULL,
  magnet TEXT NOT NULL,
  name TEXT,
  state TEXT NOT NULL,
  total_bytes INTEGER,
  done_bytes INTEGER,
  peers INTEGER,
  speed_bps REAL,
  eta_s INTEGER,
  error TEXT,
  sha TEXT,
  file_count INTEGER,
  bytes INTEGER,
  scan TEXT,
  scan_hits TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS magnet_jobs_state ON magnet_jobs(state);
CREATE TABLE IF NOT EXISTS magnet_public (
  sha TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  url TEXT NOT NULL,
  objects TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  deleted_at INTEGER
);
`;

/** States in which the worker still has the job. */
const ACTIVE = ["queued", "metadata", "downloading", "paused", "collecting"];

export interface MagnetOptions {
  db: DB;
  /** Mormo's home; content lives in <home>/magnet/<sha>/. */
  home: string;
  spool: string;
  baseUrl: string;
  maxBytes: number;
  quotaBytes: number;
  seedRatio: number;
  keepDays: number;
  scanCommand: string[];
  /** Text the owner (completion, rejection, scan hits). */
  notify: (text: string) => Promise<void>;
  alert?: (a: { source: string; key: string; severity: "info" | "notify" | "urgent"; title: string; detail: string }) => Promise<unknown>;
  resolveAlert?: (key: string) => void;
  share?: Share;
  now?: () => number;
  /** Mormo's own uid, whose files are never copied out of the worker's directory. Tests override it. */
  ownUid?: number;
}

export interface JobRow {
  id: string;
  infohash: string;
  name: string | null;
  state: string;
  total_bytes: number | null;
  done_bytes: number | null;
  peers: number | null;
  speed_bps: number | null;
  eta_s: number | null;
  error: string | null;
  sha: string | null;
  file_count: number | null;
  bytes: number | null;
  scan: string | null;
  scan_hits: string | null;
  pinned: number;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  deleted_at: number | null;
}

export type ScanResult = { scan: "clean" } | { scan: "infected"; hits: { path: string; signature: string }[] } | { scan: "unscanned"; reason: string };

const exec = promisify(execFile);

/** Run the scanner on a directory. clamdscan/clamscan: exit 0 clean, 1 found something, else an error. */
export async function scanDir(cmd: string[], dir: string): Promise<ScanResult> {
  const [bin, ...args] = cmd;
  if (!bin) return { scan: "unscanned", reason: "no scan command configured" };
  try {
    await exec(bin, [...args, dir], { timeout: 6 * 3600_000, maxBuffer: 16 * 1024 * 1024 });
    return { scan: "clean" };
  } catch (e) {
    const err = e as { code?: number | string; stdout?: string; stderr?: string };
    if (err.code === "ENOENT") return { scan: "unscanned", reason: `${bin} isn't installed` };
    if (err.code === 1) {
      const hits = (err.stdout ?? "")
        .split("\n")
        .map((l) => /^(.*): (.+) FOUND$/.exec(l.trim()))
        .filter((m): m is RegExpExecArray => !!m)
        .map((m) => ({ path: relative(dir, m[1]!), signature: m[2]!.slice(0, 200) }));
      return { scan: "infected", hits: hits.length ? hits : [{ path: "?", signature: "unknown" }] };
    }
    return { scan: "unscanned", reason: `${bin} failed: ${String(err.stderr ?? e).trim().slice(0, 200)}` };
  }
}

/** What private serving shows inline. Everything else downloads; HTML and SVG never render. */
const INLINE: Record<string, string> = {
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mkv: "video/x-matroska", mov: "video/quicktime",
  mp3: "audio/mpeg", m4a: "audio/mp4", flac: "audio/flac", ogg: "audio/ogg", opus: "audio/ogg", wav: "audio/wav",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  pdf: "application/pdf", txt: "text/plain; charset=utf-8", nfo: "text/plain; charset=utf-8", srt: "text/plain; charset=utf-8", md: "text/plain; charset=utf-8",
};

/** Content type and disposition for a stored file. Flagged content always downloads. */
export function typeFor(path: string, flagged = false): { type: string; disposition: string } {
  const name = path.split("/").pop() ?? "file";
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  const type = flagged ? undefined : INLINE[ext];
  const enc = encodeURIComponent(name);
  return type ? { type, disposition: `inline; filename*=UTF-8''${enc}` } : { type: "application/octet-stream", disposition: `attachment; filename*=UTF-8''${enc}` };
}

/** A single "bytes=a-b" range against a file of `size`; undefined for none or multi-range, "bad" for unsatisfiable. */
export function parseRange(h: string | undefined, size: number): { start: number; end: number } | "bad" | undefined {
  if (!h) return undefined;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m || (!m[1] && !m[2])) return undefined;
  let start: number;
  let end: number;
  if (!m[1]) {
    const n = Number(m[2]);
    if (n === 0) return "bad";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  if (start >= size || start > end) return "bad";
  return { start, end };
}

const mdEscape = (s: string) => s.replace(/[\\`*_[\]()<>#|!~]/g, "\\$&");
const gb = (n: number) => (n >= GB ? `${(n / GB).toFixed(2)} GB` : `${(n / 1024 ** 2).toFixed(1)} MB`);
/** Torrent text going into a message to the owner: one line, short. */
const oneLine = (s: string | null | undefined, max = 120) => (s ?? "").replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, max);

export class Magnets {
  private now: () => number;
  private store: string;
  private busy = false;

  constructor(private o: MagnetOptions) {
    this.now = o.now ?? Date.now;
    this.store = join(o.home, "magnet");
    mkdirSync(this.store, { recursive: true, mode: 0o700 });
    // A copy-out cut short by a restart: the worker still has the files and says "complete",
    // so the next poll starts the copy again (collect clears the half-made one).
    o.db.prepare("UPDATE magnet_jobs SET state = 'downloading' WHERE state = 'collecting'").run();
  }

  get share(): Share | undefined {
    return this.o.share;
  }

  get keepDays(): number {
    return this.o.keepDays;
  }

  private dirs() {
    return { jobs: join(this.o.spool, "jobs"), state: join(this.o.spool, "state"), data: join(this.o.spool, "data") };
  }

  row(id: string): JobRow | undefined {
    return this.o.db.prepare("SELECT * FROM magnet_jobs WHERE id = ?").get(id) as JobRow | undefined;
  }

  list(limit = 20): JobRow[] {
    return this.o.db.prepare("SELECT * FROM magnet_jobs ORDER BY created_at DESC LIMIT ?").all(limit) as unknown as JobRow[];
  }

  /** Bytes held or reserved: stored content (each sha once) plus the known size of active jobs. */
  usedBytes(exclude?: string): number {
    const stored = this.o.db.prepare("SELECT COALESCE(SUM(bytes), 0) AS n FROM (SELECT sha, MAX(bytes) AS bytes FROM magnet_jobs WHERE state = 'complete' AND deleted_at IS NULL GROUP BY sha)").get() as { n: number };
    const active = this.o.db
      .prepare(`SELECT COALESCE(SUM(total_bytes), 0) AS n FROM magnet_jobs WHERE state IN (${ACTIVE.map(() => "?").join(",")}) AND id != ?`)
      .get(...ACTIVE, exclude ?? "") as { n: number };
    return stored.n + active.n;
  }

  private quotaLeft(exclude?: string): number {
    return this.o.quotaBytes - this.usedBytes(exclude);
  }

  /** Validate and queue. The same torrent already queued or held comes back as that job. */
  enqueue(magnet: string): { id: string; name?: string; existing?: boolean; state: string } {
    const m = parseMagnet(magnet);
    const have = this.o.db.prepare(`SELECT id, state, name FROM magnet_jobs WHERE infohash = ? AND deleted_at IS NULL AND state IN (${[...ACTIVE, "complete"].map(() => "?").join(",")})`).get(m.infohash, ...ACTIVE, "complete") as
      | { id: string; state: string; name: string | null }
      | undefined;
    if (have) return { id: have.id, name: have.name ?? undefined, existing: true, state: have.state };
    const left = this.quotaLeft();
    if (left <= 0) throw new Error(`the torrent disk quota (${gb(this.o.quotaBytes)}) is full; delete or unpin old downloads first`);
    const id = [...randomBytes(10)].map((b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
    const now = this.now();
    const job: JobFile = { id, magnet: m.uri, max_bytes: this.o.maxBytes, quota_left_bytes: left, seed_ratio: this.o.seedRatio, created_at: now };
    const { jobs } = this.dirs();
    const path = join(jobs, `${id}.json`);
    writeFileSync(`${path}.tmp`, JSON.stringify(job), { mode: 0o640 });
    renameSync(`${path}.tmp`, path);
    this.o.db.prepare("INSERT INTO magnet_jobs(id, infohash, magnet, name, state, created_at, updated_at) VALUES(?, ?, ?, ?, 'queued', ?, ?)").run(id, m.infohash, m.uri, m.name ?? null, now, now);
    return { id, name: m.name, state: "queued" };
  }

  /** The worker's heartbeat, or why there isn't a usable one. */
  worker(): { vpn: "up" | "down" | "no worker"; reason?: string; at?: number } {
    try {
      const w = WorkerState.parse(JSON.parse(readFileSync(join(this.dirs().state, "worker.json"), "utf8")));
      if (this.now() - w.at > 60_000) return { vpn: "no worker", reason: w.vpn === "down" ? `worker stopped: ${w.reason ?? "VPN down"}` : "worker isn't running", at: w.at };
      return { vpn: w.vpn, reason: w.reason, at: w.at };
    } catch {
      return { vpn: "no worker", reason: "the torrent worker hasn't started (see docs/magnet-fetch.md)" };
    }
  }

  /** Stop wanting a job: the worker sees its job file gone and deletes its copy. */
  private release(id: string): void {
    rmSync(join(this.dirs().jobs, `${id}.json`), { force: true });
  }

  private update(id: string, fields: Partial<JobRow>): void {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    this.o.db.prepare(`UPDATE magnet_jobs SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(...(Object.values(fields) as (string | number | null)[]), this.now(), id);
  }

  /** One pass: VPN alert, progress, size re-check, completion. Called every 30 s. */
  async poll(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const active = this.o.db.prepare(`SELECT * FROM magnet_jobs WHERE state IN (${ACTIVE.map(() => "?").join(",")})`).all(...ACTIVE) as unknown as JobRow[];
      const w = this.worker();
      const running = active.filter((j) => j.state !== "collecting");
      if (running.length && w.vpn !== "up") {
        await this.o.alert?.({
          source: "magnet",
          key: "magnet:vpn",
          severity: "notify",
          title: w.vpn === "down" ? "Torrent VPN is down; downloads paused" : "Torrent worker isn't running; downloads stalled",
          detail: `${w.reason ?? ""} ${running.length} job${running.length === 1 ? "" : "s"} waiting. Traffic never falls back to the home connection.`.trim(),
        });
      } else this.o.resolveAlert?.("magnet:vpn");

      for (const j of active) {
        if (j.state === "collecting") continue;
        let s: JobState;
        try {
          s = JobState.parse(JSON.parse(readFileSync(join(this.dirs().state, `${j.id}.json`), "utf8")));
        } catch {
          continue;
        }
        if (s.id !== j.id) continue;
        const progress = { total_bytes: s.total_bytes ?? j.total_bytes, done_bytes: s.done_bytes ?? null, peers: s.peers ?? null, speed_bps: s.speed_bps ?? null, eta_s: s.eta_s ?? null, error: s.error ?? null };
        if (s.state === "rejected" || s.state === "failed") {
          this.update(j.id, { ...progress, state: s.state });
          this.release(j.id);
          await this.o.notify(`⛔ Torrent ${j.id} ${s.state === "rejected" ? "rejected" : "failed"}: ${oneLine(s.error, 200)}`);
          continue;
        }
        // Checked here too, against the quota as it is now: two jobs queued together each saw the same room.
        if (s.total_bytes !== undefined && j.total_bytes === null) {
          const why = overCap(s.total_bytes, this.o.maxBytes, this.quotaLeft(j.id));
          if (why) {
            this.update(j.id, { ...progress, state: "rejected", error: why });
            this.release(j.id);
            await this.o.notify(`⛔ Torrent ${j.id} rejected: ${why}`);
            continue;
          }
        }
        this.update(j.id, { ...progress, state: s.state === "complete" ? "collecting" : s.state, name: s.name ?? j.name });
        if (s.state === "complete") await this.complete(j.id);
      }
    } finally {
      this.busy = false;
    }
  }

  /** Copy out, hash, scan, host, tell the owner. Any failure marks the job failed and says why. */
  private async complete(id: string): Promise<void> {
    try {
      const r = await this.collect(id);
      this.release(id);
      const j = this.row(id)!;
      const size = gb(r.bytes);
      const scan = r.scan.scan === "clean" ? "ClamAV: clean." : r.scan.scan === "infected" ? `⚠️ ClamAV flagged ${r.scan.hits.length} file${r.scan.hits.length === 1 ? "" : "s"} (${r.scan.hits.slice(0, 3).map((h) => oneLine(h.signature, 60)).join(", ")}). Don't open ${r.scan.hits.length === 1 ? "it" : "them"}; it can't be published.` : `Not scanned: ${r.scan.reason}.`;
      await this.o.notify(`⬇️ Torrent ${id} done: ${oneLine(j.name) || "(no name)"} (${size}, ${r.files} file${r.files === 1 ? "" : "s"}).\nPrivate link: ${this.privateUrl(r.sha)}\n${scan}`);
      if (r.scan.scan === "infected")
        await this.o.alert?.({ source: "magnet", key: `magnet:scan:${r.sha}`, severity: "notify", title: `ClamAV flagged torrent ${id}`, detail: r.scan.hits.slice(0, 5).map((h) => `${h.path}: ${h.signature}`).join("\n") });
    } catch (e) {
      log.error("magnet: collect failed", { error: String(e) });
      this.update(id, { state: "failed", error: `couldn't take the download in: ${String((e as Error).message ?? e).slice(0, 200)}` });
      this.release(id);
      await this.o.notify(`⛔ Torrent ${id} downloaded but couldn't be taken in: ${String((e as Error).message ?? e).slice(0, 200)}`);
    }
  }

  privateUrl(sha: string): string {
    return `${this.o.baseUrl.replace(/\/$/, "")}${shaPath(sha)}`;
  }

  /** The safe copy out of the worker's directory (see the top of this file). */
  async collect(id: string): Promise<{ sha: string; bytes: number; files: number; scan: ScanResult }> {
    const src = join(this.dirs().data, id);
    const me = this.o.ownUid ?? process.getuid?.() ?? -1;
    const found: { rel: string; size: number }[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 16) throw new Error("directory tree too deep");
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        const st = lstatSync(p);
        if (st.isSymbolicLink()) throw new Error("the download contains a symlink; refused");
        if (st.isDirectory()) walk(p, depth + 1);
        else if (st.isFile()) {
          // aria2's own control files, left only if a download didn't finish cleanly.
          if (name.endsWith(".aria2")) continue;
          found.push({ rel: relative(src, p), size: st.size });
        } else throw new Error("the download contains something that isn't a file; refused");
        if (found.length > 10_000) throw new Error("over 10,000 files");
      }
    };
    if (lstatSync(src).isSymbolicLink()) throw new Error("the download directory is a symlink; refused");
    walk(src, 0);
    if (!found.length) throw new Error("no files in the download");
    const total = found.reduce((a, f) => a + f.size, 0);
    if (total > this.o.maxBytes) throw new Error(`${gb(total)} on disk is over the per-download cap`);

    const tmp = join(this.store, `.in-${id}`);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(join(tmp, "files"), { recursive: true, mode: 0o700 });
    const names = sanitizePaths(found.map((f) => f.rel));
    const entries: ManifestEntry[] = [];
    try {
      for (let n = 0; n < found.length; n++) {
        const f = found[n]!;
        const fd = openSync(join(src, f.rel), constants.O_RDONLY | constants.O_NOFOLLOW);
        const st = fstatSync(fd);
        // Checked on the open file, so swapping a path between the walk and here doesn't help.
        if (!st.isFile() || st.nlink !== 1 || st.uid === me) {
          closeSync(fd);
          throw new Error("the download contains a linked file or one owned by Mormo; refused");
        }
        const dest = join(tmp, "files", names[n]!);
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        const hash = createHash("sha256");
        let size = 0;
        await pipeline(
          createReadStream("", { fd, autoClose: true }),
          new Transform({
            transform(chunk: Buffer, _enc, cb) {
              size += chunk.length;
              if (size > st.size) return cb(new Error("a file grew while being copied"));
              hash.update(chunk);
              cb(null, chunk);
            },
          }),
          createWriteStream(dest, { mode: 0o600, flags: "wx" }),
        );
        entries.push({ path: names[n]!, size, sha256: hash.digest("hex") });
      }
    } catch (e) {
      rmSync(tmp, { recursive: true, force: true });
      throw e;
    }
    const { sha } = contentSha(entries);
    const bytes = entries.reduce((a, e) => a + e.size, 0);
    const final = join(this.store, sha);
    if (existsSync(final)) rmSync(tmp, { recursive: true, force: true }); // same content as an earlier job
    else {
      writeFileSync(join(tmp, "manifest.json"), JSON.stringify(entries), { mode: 0o600 });
      renameSync(tmp, final);
    }
    const scan = await scanDir(this.o.scanCommand, join(final, "files"));
    this.update(id, {
      state: "complete",
      sha,
      bytes,
      file_count: entries.length,
      total_bytes: bytes,
      done_bytes: bytes,
      eta_s: null,
      speed_bps: null,
      scan: scan.scan,
      scan_hits: scan.scan === "infected" ? JSON.stringify(scan.hits) : scan.scan === "unscanned" ? JSON.stringify(scan.reason) : null,
      completed_at: this.now(),
      error: null,
    });
    return { sha, bytes, files: entries.length, scan };
  }

  private manifest(sha: string): ManifestEntry[] | undefined {
    if (!isSha(sha)) return undefined;
    try {
      return JSON.parse(readFileSync(join(this.store, sha, "manifest.json"), "utf8")) as ManifestEntry[];
    } catch {
      return undefined;
    }
  }

  /** The live job holding this content, if any. */
  private holder(sha: string): JobRow | undefined {
    return this.o.db.prepare("SELECT * FROM magnet_jobs WHERE sha = ? AND state = 'complete' AND deleted_at IS NULL ORDER BY completed_at DESC LIMIT 1").get(sha) as JobRow | undefined;
  }

  pin(id: string, pinned: boolean): void {
    const j = this.row(id);
    if (!j || j.deleted_at) throw new Error(`no torrent job ${id}`);
    this.update(id, { pinned: pinned ? 1 : 0 });
  }

  /** Cancel an active job or delete a finished one's private copy. Public copies stay until unpublished. */
  delete(id: string): void {
    const j = this.row(id);
    if (!j || j.deleted_at) throw new Error(`no torrent job ${id}`);
    if (j.state === "collecting") throw new Error("it's being taken in right now; try again in a minute");
    this.release(id);
    this.update(id, { deleted_at: this.now(), state: ACTIVE.includes(j.state) ? "cancelled" : j.state });
    if (j.sha && !this.holder(j.sha)) rmSync(join(this.store, j.sha), { recursive: true, force: true });
  }

  /** Delete private copies past keep_days unless pinned, and public copies past their expiry. */
  async sweep(): Promise<number> {
    const cutoff = this.now() - this.o.keepDays * 86400_000;
    const due = this.o.db.prepare("SELECT id FROM magnet_jobs WHERE deleted_at IS NULL AND pinned = 0 AND state != 'collecting' AND created_at <= ?").all(cutoff) as { id: string }[];
    for (const r of due) this.delete(r.id);
    const expired = this.o.db.prepare("SELECT sha FROM magnet_public WHERE deleted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?").all(this.now()) as { sha: string }[];
    for (const r of expired) await this.unpublish(r.sha).catch((e) => log.warn("magnet: unpublish failed", { error: String(e) }));
    return due.length + expired.length;
  }

  /** Whether a job's content may go public, and why not. Approval and run both check it. */
  publishable(id: string): { job: JobRow; sha: string; entries: ManifestEntry[] } {
    const j = this.row(id);
    if (!j || j.deleted_at) throw new Error(`no torrent job ${id}`);
    if (j.state !== "complete" || !j.sha) throw new Error(`torrent ${id} isn't finished (${j.state})`);
    if (j.scan === "infected") throw new Error(`ClamAV flagged torrent ${id}; it can't be published`);
    if (j.scan !== "clean") throw new Error(`torrent ${id} wasn't scanned (${j.scan_hits ? JSON.parse(j.scan_hits) : "no result"}); only clean content can be published`);
    const live = this.o.db.prepare("SELECT url FROM magnet_public WHERE sha = ? AND deleted_at IS NULL").get(j.sha) as { url: string } | undefined;
    if (live) throw new Error(`already public at ${live.url}`);
    const entries = this.manifest(j.sha);
    if (!entries) throw new Error("the stored copy is missing");
    return { job: j, sha: j.sha, entries };
  }

  /**
   * Copy the content to share.pasiphae.io/m/<sha>. Only magnet_publish calls this, after the
   * owner approved this exact sha. A single file goes at m/<sha> itself; several get a listing
   * page at m/<sha>/index.html and each file under m/<sha>/<path>.
   */
  async publish(id: string, sha: string, expiresInDays?: number): Promise<{ url: string; expires_at: number | null; files: number }> {
    const share = this.o.share;
    if (!share) throw new Error("public sharing isn't configured");
    const p = this.publishable(id);
    if (p.sha !== sha) throw new Error("the content changed since it was approved; nothing was published");
    const base = `${share.prefix}/${sha}`;
    const files = join(this.store, sha, "files");
    const objects: string[] = [];
    let url: string;
    try {
      if (p.entries.length === 1) {
        const e = p.entries[0]!;
        const t = typeFor(e.path);
        // Publicly, only plain media and documents show inline; everything else downloads.
        url = await share.putFromDisk(base, join(files, e.path), e.size, t.type, t.disposition);
        objects.push(base);
      } else {
        for (const e of p.entries) {
          const name = `${base}/${e.path}`;
          const t = typeFor(e.path);
          await share.putFromDisk(name, join(files, e.path), e.size, t.type, t.disposition);
          objects.push(name);
        }
        const title = oneLine(p.job.name, 200) || sha.slice(0, 12);
        const md = `${p.entries.length} files, ${gb(p.job.bytes ?? 0)}. sha256 of the manifest: \`${sha}\`\n\n| file | size |\n|---|---|\n${p.entries
          .map((e) => `| [${mdEscape(e.path)}](${e.path.split("/").map(encodeURIComponent).join("/")}) | ${gb(e.size)} |`)
          .join("\n")}`;
        url = await share.putBuffer(`${base}/index.html`, Buffer.from(renderPage(title, md, { public: true }), "utf8"), "text/html; charset=utf-8");
        objects.push(`${base}/index.html`);
      }
    } catch (e) {
      // Take back whatever went up, so a half-published copy doesn't linger outside the records.
      for (const o of objects) await share.deleteObject(o).catch(() => undefined);
      throw e;
    }
    const now = this.now();
    const expires = expiresInDays ? now + expiresInDays * 86400_000 : null;
    this.o.db
      .prepare("INSERT INTO magnet_public(sha, job_id, url, objects, created_at, expires_at, deleted_at) VALUES(?, ?, ?, ?, ?, ?, NULL) ON CONFLICT(sha) DO UPDATE SET job_id = excluded.job_id, url = excluded.url, objects = excluded.objects, created_at = excluded.created_at, expires_at = excluded.expires_at, deleted_at = NULL")
      .run(sha, id, url, JSON.stringify(objects), now, expires);
    return { url, expires_at: expires, files: p.entries.length };
  }

  /** Remove a public copy, by job id, sha or public URL. Only objects in Mormo's own records. */
  async unpublish(ref: string): Promise<{ url: string }> {
    const share = this.o.share;
    if (!share) throw new Error("public sharing isn't configured");
    const r = ref.trim();
    const row = this.o.db
      .prepare("SELECT p.sha, p.url, p.objects FROM magnet_public p LEFT JOIN magnet_jobs j ON j.sha = p.sha WHERE p.deleted_at IS NULL AND (p.sha = ? OR p.url = ? OR p.job_id = ? OR j.id = ?) LIMIT 1")
      .get(r, r, r, r) as { sha: string; url: string; objects: string } | undefined;
    if (!row) throw new Error(`${r} isn't a live public torrent copy Mormo published`);
    for (const o of JSON.parse(row.objects) as string[]) await share.deleteObject(o);
    this.o.db.prepare("UPDATE magnet_public SET deleted_at = ? WHERE sha = ?").run(this.now(), row.sha);
    return { url: row.url };
  }

  publicCopy(sha: string | null): { url: string; expires_at: number | null } | undefined {
    if (!sha) return undefined;
    return this.o.db.prepare("SELECT url, expires_at FROM magnet_public WHERE sha = ? AND deleted_at IS NULL").get(sha) as { url: string; expires_at: number | null } | undefined;
  }

  /** For the ops page: states, sizes and progress, never torrent names (third-party text). */
  opsView(): { vpn: string; reason?: string; used_bytes: number; quota_bytes: number; jobs: { id: string; state: string; pct: number | null; total_bytes: number | null; peers: number | null; eta_s: number | null }[] } {
    const w = this.worker();
    const jobs = this.o.db.prepare(`SELECT id, state, total_bytes, done_bytes, peers, eta_s FROM magnet_jobs WHERE state IN (${ACTIVE.map(() => "?").join(",")}) ORDER BY created_at`).all(...ACTIVE) as {
      id: string;
      state: string;
      total_bytes: number | null;
      done_bytes: number | null;
      peers: number | null;
      eta_s: number | null;
    }[];
    return {
      vpn: w.vpn,
      reason: w.reason,
      used_bytes: this.usedBytes(),
      quota_bytes: this.o.quotaBytes,
      jobs: jobs.map((j) => ({ id: j.id, state: j.state, pct: j.total_bytes ? Math.floor(((j.done_bytes ?? 0) / j.total_bytes) * 100) : null, total_bytes: j.total_bytes, peers: j.peers, eta_s: j.eta_s })),
    };
  }

  // ── Private serving: /m/<sha> on the tailnet pages server ──────────────────

  /**
   * The /m/ route. Served only to the private host on the tailnet (privateRequest, like /ops),
   * so pointing a public name at the server never exposes it. Files are looked up in the
   * manifest, never by joining the URL onto a path. Range requests, so video seeks and streams.
   */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> {
    if (!privateRequest(req, this.o.baseUrl)) {
      req.resume();
      res.writeHead(403, headers).end();
      return true;
    }
    const m = /^\/m\/([0-9a-f]{64})(\/.*)?$/.exec(url.pathname);
    const notFound = () => res.writeHead(404, headers).end("not found\n");
    if (!m) return notFound(), true;
    const sha = m[1]!;
    const job = this.holder(sha);
    const entries = job && this.manifest(sha);
    if (!job || !entries) return notFound(), true;
    const flagged = job.scan === "infected";
    const rest = m[2];
    if (entries.length === 1 && (rest === undefined || rest === "/")) return this.sendFile(req, res, headers, sha, entries[0]!, flagged), true;
    if (rest === undefined) {
      res.writeHead(301, { ...headers, Location: `/m/${sha}/` }).end();
      return true;
    }
    if (rest === "/") {
      const hits = new Set(flagged ? (JSON.parse(job.scan_hits ?? "[]") as { path: string }[]).map((h) => h.path) : []);
      const title = oneLine(job.name, 200) || sha.slice(0, 12);
      const md = `${entries.length} files, ${gb(job.bytes ?? 0)}. ${job.scan === "clean" ? "ClamAV: clean." : job.scan === "infected" ? "⚠️ ClamAV flagged files below; everything here downloads, nothing opens in the browser." : "Not scanned."}\n\n| file | size |\n|---|---|\n${entries
        .map((e) => `| ${hits.has(e.path) ? "⚠️ " : ""}[${mdEscape(e.path)}](${e.path.split("/").map(encodeURIComponent).join("/")}) | ${gb(e.size)} |`)
        .join("\n")}`;
      res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" }).end(renderPage(title, md));
      return true;
    }
    let path: string;
    try {
      path = rest
        .slice(1)
        .split("/")
        .map((s) => decodeURIComponent(s))
        .join("/");
    } catch {
      return notFound(), true;
    }
    const e = entries.find((x) => x.path === path);
    if (!e) return notFound(), true;
    this.sendFile(req, res, headers, sha, e, flagged);
    return true;
  }

  private sendFile(req: IncomingMessage, res: ServerResponse, headers: Record<string, string>, sha: string, e: ManifestEntry, flagged: boolean): void {
    const file = join(this.store, sha, "files", e.path);
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      res.writeHead(404, headers).end("not found\n");
      return;
    }
    const t = typeFor(e.path, flagged);
    const base = { ...headers, "Content-Type": t.type, "Content-Disposition": t.disposition, "Accept-Ranges": "bytes", ETag: `"${e.sha256}"` };
    const range = parseRange(req.headers.range, size);
    if (range === "bad") {
      res.writeHead(416, { ...base, "Content-Range": `bytes */${size}` }).end();
      return;
    }
    const { start, end } = range ?? { start: 0, end: size - 1 };
    res.writeHead(range ? 206 : 200, { ...base, "Content-Length": String(size ? end - start + 1 : 0), ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}) });
    if (req.method === "HEAD" || size === 0) {
      res.end();
      return;
    }
    const s = createReadStream(file, { start, end });
    s.on("error", () => res.destroy());
    s.pipe(res);
  }
}
