import { randomBytes } from "node:crypto";
import { JWT } from "google-auth-library";
import { type Config, readSecret } from "./config.js";
import type { DB } from "./db.js";
import { renderPage } from "./pages.js";

// Public publishing to a GCS bucket behind share.pasiphae.io. The service account
// holds a custom role with only storage.objects.create and .delete, conditioned
// on the object name starting with "m/". It can't read, list or touch anything
// else in the bucket. Every object lands under a random path, and
// `ifGenerationMatch=0` refuses to replace an existing object. Mormo also only
// deletes objects recorded in its own `shares` table.

export class Share {
  private client: JWT;
  constructor(private s: NonNullable<Config["share"]>, cfg: Config, private db: DB) {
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

  async publishPage(title: string, markdown: string, expiresInDays?: number): Promise<{ url: string; expires_at: number | null }> {
    const slug =
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 60) || "page";
    const name = `${this.s.prefix}/${randomBytes(16).toString("base64url")}/${slug}.html`;
    await this.put(name, Buffer.from(renderPage(title, markdown, { public: true }), "utf8"), "text/html; charset=utf-8");
    const url = `${this.s.base_url.replace(/\/$/, "")}/${name}`;
    const now = Date.now();
    const expires = expiresInDays ? now + expiresInDays * 86400_000 : null;
    this.db.prepare("INSERT INTO shares(name, url, title, created_at, expires_at) VALUES(?, ?, ?, ?, ?)").run(name, url, title, now, expires);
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
