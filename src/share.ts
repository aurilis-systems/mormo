import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { JWT } from "google-auth-library";
import { type Config, readSecret } from "./config.js";
import { type DB, tx } from "./db.js";
import { renderPage } from "./pages.js";
import { iconsHash, loadIcons, type Icon } from "./icons.js";
import { log } from "./log.js";

// Public publishing to a GCS bucket behind share.pasiphae.io. The service account
// holds a custom role with only storage.objects.create and .delete, conditioned
// on the object name starting with "m/". It can't read, list or touch anything
// else in the bucket. Every object lands under a random path, and
// `ifGenerationMatch=0` refuses to replace an existing object. The one exception is an
// in-place update of a page (a stable link for a living page), and like deletion that
// only touches live pages recorded in Mormo's own `shares` table.
//
// Pages go up with Cache-Control: no-cache. GCS otherwise serves public objects with
// max-age=3600, so someone reopening an updated link could get the old version for an
// hour; no-cache makes browsers revalidate against the ETag GCS sends, so an update shows
// at once and an unchanged page still comes back as a cheap 304.
//
// The favicons live under the same prefix (the role can't write the bucket root), at a path
// named by their hash: a new logo gets a new path, so nothing ever needs replacing. The SVG
// among them is the committed logo file, not content Mormo was handed, so it can't script the host.

/** Versions of each page kept server-side (the current one included), for diffs and rollback. */
const KEEP_VERSIONS = 10;

/**
 * What changed between two versions, for an approval: line counts, and a sample of removed
 * then added lines. Lines are compared as multisets, not with a true diff: linear in size,
 * and a moved line doesn't count as a change.
 */
export function lineChanges(before: string, after: string, max = 12): { added: number; removed: number; sample: string[] } {
  const count = (lines: string[]) => {
    const m = new Map<string, number>();
    for (const l of lines) m.set(l, (m.get(l) ?? 0) + 1);
    return m;
  };
  const only = (xs: string[], other: Map<string, number>) =>
    xs.filter((l) => {
      const n = other.get(l) ?? 0;
      if (n > 0) other.set(l, n - 1);
      return n === 0 && l.trim() !== "";
    });
  const a = before.split("\n");
  const b = after.split("\n");
  const removed = only(a, count(b));
  const added = only(b, count(a));
  const clip = (l: string) => (l.length > 160 ? `${l.slice(0, 160)}…` : l);
  const sample = [...removed.map((l) => `- ${clip(l)}`), ...added.map((l) => `+ ${clip(l)}`)];
  return { added: added.length, removed: removed.length, sample: sample.length > max ? [...sample.slice(0, max), `… ${sample.length - max} more changed lines`] : sample };
}

export class Share {
  private client: JWT;
  private iconBase?: Promise<string | undefined>;
  constructor(private s: NonNullable<Config["share"]>, cfg: Config, private db: DB, private icons: Map<string, Icon> = loadIcons()) {
    const key = JSON.parse(readSecret(cfg, s.key_file));
    this.client = new JWT({
      email: key.client_email,
      key: key.private_key,
      scopes: ["https://www.googleapis.com/auth/devstorage.read_write"],
    });
  }

  get host(): string {
    return new URL(this.s.base_url).host;
  }

  /** Upload a new object. `replace` overwrites instead: only for a live page found in Mormo's records. */
  private async put(name: string, body: Buffer, contentType: string, opts: { cacheControl?: string; replace?: boolean } = {}): Promise<void> {
    const base = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(this.s.bucket)}/o`;
    const q = `${opts.replace ? "" : "&ifGenerationMatch=0"}&name=${encodeURIComponent(name)}`;
    if (!opts.cacheControl) {
      await this.client.request({ url: `${base}?uploadType=media${q}`, method: "POST", data: body, headers: { "Content-Type": contentType } });
      return;
    }
    // Setting Cache-Control takes a multipart upload: the object's metadata as JSON, then its bytes.
    const boundary = `mormo-${randomBytes(12).toString("hex")}`;
    const meta = JSON.stringify({ contentType, cacheControl: opts.cacheControl });
    const data = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`),
      body,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    await this.client.request({ url: `${base}?uploadType=multipart${q}`, method: "POST", data, headers: { "Content-Type": `multipart/related; boundary=${boundary}` } });
  }

  /** Upload the icons once per logo; resolves to their URL. Without it a page still goes out, just without icons. */
  private ensureIcons(): Promise<string | undefined> {
    if (!this.icons.size) return Promise.resolve(undefined);
    this.iconBase ??= (async () => {
      const dir = `${this.s.prefix}/icons/${iconsHash(this.icons)}`;
      for (const i of this.icons.values()) {
        try {
          await this.put(`${dir}/${i.name}`, i.body, i.type);
        } catch (e) {
          // 412: an earlier run already uploaded it (same hash, same bytes).
          if ((e as { response?: { status?: number } }).response?.status !== 412) throw e;
        }
      }
      return `${this.s.base_url.replace(/\/$/, "")}/${dir}/`;
    })().catch((e) => {
      log.warn("share: icon upload failed", { error: String(e) });
      this.iconBase = undefined; // try again with the next page
      return undefined;
    });
    return this.iconBase;
  }

  async publishPage(title: string, markdown: string, expiresInDays?: number): Promise<{ url: string; expires_at: number | null }> {
    const slug =
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 60) || "page";
    const name = `${this.s.prefix}/${randomBytes(16).toString("base64url")}/${slug}.html`;
    await this.putPage(name, title, markdown);
    const url = `${this.s.base_url.replace(/\/$/, "")}/${name}`;
    const now = Date.now();
    const expires = expiresInDays ? now + expiresInDays * 86400_000 : null;
    tx(this.db, () => {
      this.db.prepare("INSERT INTO shares(name, url, title, created_at, expires_at, updated_at) VALUES(?, ?, ?, ?, ?, ?)").run(name, url, title, now, expires, now);
      this.keepVersion(name, title, markdown, now);
    });
    return { url, expires_at: expires };
  }

  private async putPage(name: string, title: string, markdown: string, replace = false): Promise<void> {
    const iconBase = await this.ensureIcons();
    await this.put(name, Buffer.from(renderPage(title, markdown, { public: true, iconBase }), "utf8"), "text/html; charset=utf-8", { cacheControl: "no-cache", replace });
  }

  /** Record a version, keeping only the newest few per page. */
  private keepVersion(name: string, title: string, markdown: string, at: number): void {
    this.db.prepare("INSERT INTO share_versions(name, title, markdown, created_at) VALUES(?, ?, ?, ?)").run(name, title, markdown, at);
    this.db
      .prepare("DELETE FROM share_versions WHERE name = ? AND id NOT IN (SELECT id FROM share_versions WHERE name = ? ORDER BY id DESC LIMIT ?)")
      .run(name, name, KEEP_VERSIONS);
  }

  /**
   * A live page Mormo published, with its current text if on record (pages published
   * before versions were kept have none). Refuses files, unknown, deleted and expired URLs.
   */
  livePage(url: string): { name: string; url: string; title: string; expires_at: number | null; markdown?: string } {
    const row = this.db.prepare("SELECT name, url, title, expires_at FROM shares WHERE url = ? AND deleted_at IS NULL").get(url.trim()) as
      | { name: string; url: string; title: string; expires_at: number | null }
      | undefined;
    if (!row || !row.name.endsWith(".html")) throw new Error(`${url.trim()} isn't a live page Mormo published (unknown, deleted, or a file); nothing was published`);
    if (row.expires_at !== null && row.expires_at <= Date.now()) throw new Error(`${row.url} has expired; nothing was published`);
    const v = this.db.prepare("SELECT markdown FROM share_versions WHERE name = ? ORDER BY id DESC LIMIT 1").get(row.name) as { markdown: string } | undefined;
    return { ...row, markdown: v?.markdown };
  }

  /** Earlier versions of a page, newest first, for rolling back. */
  versions(url: string): { title: string; markdown: string; created_at: number }[] {
    return this.db
      .prepare("SELECT v.title, v.markdown, v.created_at FROM share_versions v JOIN shares s ON s.name = v.name WHERE s.url = ? ORDER BY v.id DESC")
      .all(url.trim()) as never;
  }

  /**
   * Replace a live page's content at the same URL. The expiry restarts from now when
   * given and stays as it was otherwise.
   */
  async replacePage(url: string, title: string, markdown: string, expiresInDays?: number): Promise<{ url: string; expires_at: number | null; updated: true }> {
    const page = this.livePage(url);
    await this.putPage(page.name, title, markdown, true);
    const now = Date.now();
    const expires = expiresInDays ? now + expiresInDays * 86400_000 : page.expires_at;
    tx(this.db, () => {
      this.db.prepare("UPDATE shares SET title = ?, expires_at = ?, updated_at = ? WHERE name = ?").run(title, expires, now, page.name);
      this.keepVersion(page.name, title, markdown, now);
    });
    return { url: page.url, expires_at: expires, updated: true };
  }

  /**
   * A file on the public share host. Only types that can't run code there: no HTML, no SVG
   * (both could script the share domain). Same records and expiry as pages.
   */
  async publishFile(filename: string, data: Buffer, expiresInDays?: number): Promise<{ url: string; expires_at: number | null }> {
    const SAFE: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf", csv: "text/csv; charset=utf-8", txt: "text/plain; charset=utf-8", json: "application/json", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", mp4: "video/mp4", mov: "video/quicktime", zip: "application/zip" };
    const safe = filename.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(-100) || "file";
    const type = SAFE[safe.split(".").pop()?.toLowerCase() ?? ""];
    if (!type) throw new Error(`${safe}: only images, PDFs, CSV/text/JSON, audio, video and zip can be shared publicly`);
    const name = `${this.s.prefix}/${randomBytes(16).toString("base64url")}/${safe}`;
    await this.put(name, data, type);
    const url = `${this.s.base_url.replace(/\/$/, "")}/${name}`;
    const now = Date.now();
    const expires = expiresInDays ? now + expiresInDays * 86400_000 : null;
    this.db.prepare("INSERT INTO shares(name, url, title, created_at, expires_at) VALUES(?, ?, ?, ?, ?)").run(name, url, safe, now, expires);
    return { url, expires_at: expires };
  }

  /**
   * Upload a file from disk under `name`, streamed (torrent content can be gigabytes). For
   * magnet_publish only, which keeps its own records of what it put up (magnet.ts). The caller
   * picks the type; anything that could script the share host goes as an attachment download.
   * Never replaces an existing object.
   */
  async putFromDisk(name: string, path: string, size: number, contentType: string, disposition: string): Promise<string> {
    if (!name.startsWith(`${this.s.prefix}/`)) throw new Error("outside the share prefix");
    const base = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(this.s.bucket)}/o`;
    const boundary = `mormo-${randomBytes(12).toString("hex")}`;
    const meta = JSON.stringify({ contentType, contentDisposition: disposition, cacheControl: "public, max-age=3600" });
    const head = Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`);
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const body = Readable.from(
      (async function* () {
        yield head;
        yield* createReadStream(path);
        yield tail;
      })(),
    );
    await this.client.request({
      url: `${base}?uploadType=multipart&ifGenerationMatch=0&name=${encodeURIComponent(name)}`,
      method: "POST",
      data: body,
      headers: { "Content-Type": `multipart/related; boundary=${boundary}`, "Content-Length": String(head.length + size + tail.length) },
    });
    return `${this.s.base_url.replace(/\/$/, "")}/${name}`;
  }

  /** A small object from memory (magnet_publish's file listing page), same rules as putFromDisk. */
  async putBuffer(name: string, body: Buffer, contentType: string): Promise<string> {
    if (!name.startsWith(`${this.s.prefix}/`)) throw new Error("outside the share prefix");
    await this.put(name, body, contentType, { cacheControl: "no-cache" });
    return `${this.s.base_url.replace(/\/$/, "")}/${name}`;
  }

  get prefix(): string {
    return this.s.prefix;
  }

  /** Delete one object by name, for magnet_unpublish; the caller only passes names from its own records. */
  async deleteObject(name: string): Promise<void> {
    if (!name.startsWith(`${this.s.prefix}/`)) throw new Error("outside the share prefix");
    try {
      await this.client.request({ url: `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(this.s.bucket)}/o/${encodeURIComponent(name)}`, method: "DELETE" });
    } catch (e) {
      if ((e as { response?: { status?: number } }).response?.status !== 404) throw e;
    }
  }

  /** Delete a page Mormo published. Refuses anything not in its own records. */
  async remove(url: string): Promise<void> {
    const row = this.db.prepare("SELECT name FROM shares WHERE url = ? AND deleted_at IS NULL").get(url.trim()) as { name: string } | undefined;
    if (!row) throw new Error("not a live page Mormo published");
    try {
      await this.client.request({
        url: `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(this.s.bucket)}/o/${encodeURIComponent(row.name)}`,
        method: "DELETE",
      });
    } catch (e) {
      // Already gone is fine.
      if ((e as { response?: { status?: number } }).response?.status !== 404) throw e;
    }
    this.db.prepare("UPDATE shares SET deleted_at = ? WHERE name = ?").run(Date.now(), row.name);
  }

  list(includeDeleted = false): { url: string; title: string; created_at: number; updated_at: number; expires_at: number | null; deleted_at: number | null }[] {
    return this.db
      .prepare(`SELECT url, title, created_at, COALESCE(updated_at, created_at) AS updated_at, expires_at, deleted_at FROM shares ${includeDeleted ? "" : "WHERE deleted_at IS NULL"} ORDER BY created_at DESC LIMIT 200`)
      .all() as never;
  }

  /** Delete pages past their expiry. Called by the scheduler. */
  async sweep(): Promise<number> {
    const due = this.db.prepare("SELECT url FROM shares WHERE deleted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?").all(Date.now()) as { url: string }[];
    let n = 0;
    for (const r of due) {
      try {
        await this.remove(r.url);
        n++;
      } catch {
        /* retried on the next sweep */
      }
    }
    return n;
  }
}
