import { randomBytes } from "node:crypto";
import { JWT } from "google-auth-library";
import { type Config, readSecret } from "./config.js";
import type { DB } from "./db.js";
import { renderPage } from "./pages.js";
import { iconsHash, loadIcons, type Icon } from "./icons.js";
import { log } from "./log.js";

// Public publishing to a GCS bucket behind share.pasiphae.io. The service account
// holds a custom role with only storage.objects.create and .delete, conditioned
// on the object name starting with "m/". It can't read, list or touch anything
// else in the bucket. Every object lands under a random path, and
// `ifGenerationMatch=0` refuses to replace an existing object. Mormo also only
// deletes objects recorded in its own `shares` table.
//
// The favicons live under the same prefix (the role can't write the bucket root), at a path
// named by their hash: a new logo gets a new path, so nothing ever needs replacing. The SVG
// among them is the committed logo file, not content Mormo was handed, so it can't script the host.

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

  private async put(name: string, body: Buffer, contentType: string): Promise<void> {
    const url =
      `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(this.s.bucket)}/o` +
      `?uploadType=media&ifGenerationMatch=0&name=${encodeURIComponent(name)}`;
    await this.client.request({ url, method: "POST", data: body, headers: { "Content-Type": contentType } });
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
    const iconBase = await this.ensureIcons();
    await this.put(name, Buffer.from(renderPage(title, markdown, { public: true, iconBase }), "utf8"), "text/html; charset=utf-8");
    const url = `${this.s.base_url.replace(/\/$/, "")}/${name}`;
    const now = Date.now();
    const expires = expiresInDays ? now + expiresInDays * 86400_000 : null;
    this.db.prepare("INSERT INTO shares(name, url, title, created_at, expires_at) VALUES(?, ?, ?, ?, ?)").run(name, url, title, now, expires);
    return { url, expires_at: expires };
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

  list(includeDeleted = false): { url: string; title: string; created_at: number; expires_at: number | null; deleted_at: number | null }[] {
    return this.db
      .prepare(`SELECT url, title, created_at, expires_at, deleted_at FROM shares ${includeDeleted ? "" : "WHERE deleted_at IS NULL"} ORDER BY created_at DESC LIMIT 200`)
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
