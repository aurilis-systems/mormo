import { randomBytes } from "node:crypto";
import { JWT } from "google-auth-library";
import { type Config, readSecret } from "./config.js";
import { renderPage } from "./pages.js";

// Public publishing to a GCS bucket behind share.pasiphae.io. The service account
// only holds storage.objectCreator on that bucket: it can add new objects, and
// can't read, list, overwrite or delete anything. Every object lands under a random
// prefix, and `ifGenerationMatch=0` refuses to replace an existing object.

export class Share {
  private client: JWT;
  constructor(private s: NonNullable<Config["share"]>, cfg: Config) {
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

  async publishPage(title: string, markdown: string): Promise<string> {
    const slug =
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 60) || "page";
    const name = `${this.s.prefix}/${randomBytes(16).toString("base64url")}/${slug}.html`;
    await this.put(name, Buffer.from(renderPage(title, markdown, { public: true }), "utf8"), "text/html; charset=utf-8");
    return `${this.s.base_url.replace(/\/$/, "")}/${name}`;
  }
}
