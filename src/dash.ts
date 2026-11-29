import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, join } from "node:path";
import type { DB } from "./db.js";
import { log } from "./log.js";
import { redactCardNumbers } from "./secrets.js";
import type { Attachment, Channel, InboundMessage } from "./channels/types.js";

// pasiphae-dash as a way to reach Mormo from the owner's desk: chat, and silencing alerts.
//
// The dash holds a P-256 key generated inside the Mac's Secure Enclave: it can't be
// exported, so a copied key file is useless anywhere else. Every request carries a
// timestamp and a one-time nonce, signed together with the method, path and a hash of
// the body. Mormo accepts only keys listed in secrets/dash-device-keys, only within two
// minutes of its own clock, and never the same nonce twice. That sits inside TLS
// (Caddy, mormo.pasiphae.io) inside WireGuard (the tailnet), and the pages server only
// answers tailnet peers at all.
//
// The read-only dash token (status) is separate: it can't send messages or silence anything.

export const DASH_SCHEMA = `
CREATE TABLE IF NOT EXISTS dash_messages (
  id INTEGER PRIMARY KEY,
  dir TEXT NOT NULL CHECK (dir IN ('in','out')),
  text TEXT NOT NULL,
  files TEXT NOT NULL DEFAULT '[]',
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dash_nonces (
  nonce TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
`;

const WINDOW_MS = 120_000;
const VERSION = "mormo-dash-v1";

export function signingString(method: string, path: string, time: string, nonce: string, body: Buffer): string {
  return [VERSION, method.toUpperCase(), path, time, nonce, createHash("sha256").update(body).digest("hex")].join("\n");
}

export class DashAuth {
  private keys: { label: string; key: KeyObject }[] = [];

  constructor(private db: DB, keyFile: string) {
    if (!existsSync(keyFile)) return;
    for (const line of readFileSync(keyFile, "utf8").split("\n")) {
      const [b64, ...label] = line.trim().split(/\s+/);
      if (!b64 || b64.startsWith("#")) continue;
      const key = createPublicKey({ key: Buffer.from(b64, "base64"), format: "der", type: "spki" });
      if (key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("dash device keys must be P-256");
      this.keys.push({ label: label.join(" ") || "dash", key });
    }
  }

  get enabled(): boolean {
    return this.keys.length > 0;
  }

  /** Checks a request's signature; returns the device label, or why it failed. */
  check(method: string, path: string, headers: IncomingMessage["headers"], body: Buffer, now = Date.now()): { ok: true; device: string } | { ok: false; why: string } {
    const time = String(headers["x-mormo-time"] ?? "");
    const nonce = String(headers["x-mormo-nonce"] ?? "");
    const sig = String(headers["x-mormo-signature"] ?? "");
    if (!/^\d{13}$/.test(time) || !/^[0-9a-f]{32}$/.test(nonce) || !sig) return { ok: false, why: "missing signature headers" };
    if (Math.abs(now - Number(time)) > WINDOW_MS) return { ok: false, why: "clock skew or stale request" };
    const msg = Buffer.from(signingString(method, path, time, nonce, body));
    const raw = Buffer.from(sig, "base64");
    const device = this.keys.find((k) => raw.length === 64 && verify("sha256", msg, { key: k.key, dsaEncoding: "ieee-p1363" }, raw));
    if (!device) return { ok: false, why: "bad signature" };
    // Only after the signature checks out, so nobody can fill the table with junk.
    this.db.prepare("DELETE FROM dash_nonces WHERE at < ?").run(now - 2 * WINDOW_MS);
    const fresh = this.db.prepare("INSERT OR IGNORE INTO dash_nonces(nonce, at) VALUES(?, ?)").run(nonce, now);
    if (!fresh.changes) return { ok: false, why: "replayed nonce" };
    return { ok: true, device: device.label };
  }
}

export interface DashFile {
  id: string;
  name: string;
  mime: string;
}

const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf", json: "application/json", txt: "text/plain", md: "text/markdown", csv: "text/csv" };

/**
 * How a dropped file is served back. Its stored type is whatever the uploading client said,
 * so only the known types above go inline; text/html or image/svg+xml download instead of
 * rendering as a page on this origin.
 */
export function fileTypeHeaders(mime: string): Record<string, string> {
  return Object.values(MIME).includes(mime) ? { "Content-Type": mime } : { "Content-Type": "application/octet-stream", "Content-Disposition": "attachment" };
}

/**
 * The dash as a channel. It counts as reachable only while the chat window is open
 * (it polls every few seconds); otherwise send() fails and MultiChannel falls back
 * to Signal, so nothing waits unseen on a closed window.
 */
export class DashChannel implements Channel {
  readonly name = "dash";
  private onMessage?: (m: InboundMessage) => void;
  private lastPoll = 0;
  private typingOn = false;
  private filesDir: string;

  constructor(private db: DB, home: string, private presentMs = 20_000) {
    this.filesDir = join(home, "dash", "files");
    mkdirSync(this.filesDir, { recursive: true, mode: 0o700 });
  }

  async start(onMessage: (m: InboundMessage) => void): Promise<void> {
    this.onMessage = onMessage;
  }

  get present(): boolean {
    return Date.now() - this.lastPoll < this.presentMs;
  }

  available(): boolean {
    return this.present;
  }

  private store(name: string, data: Buffer, mime?: string): DashFile {
    const clean = basename(name).replace(/[^A-Za-z0-9._ -]+/g, "_").slice(-100) || "file";
    const id = randomBytes(12).toString("hex");
    writeFileSync(join(this.filesDir, id), data, { mode: 0o600 });
    return { id, name: clean, mime: mime && /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : (MIME[clean.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream") };
  }

  /** A message typed (and maybe files dropped) in the dash. Files go to Mormo like Signal attachments. */
  receive(text: string, files: { name: string; data: Buffer; mime?: string }[] = []): number {
    const now = Date.now();
    const stored = files.map((f) => this.store(f.name, f.data, f.mime));
    // The chat log keeps card numbers cut to their last 4. The message itself goes on whole, in
    // memory only: main redacts it again and tells the model what it removed.
    const kept = redactCardNumbers(text).text;
    const id = Number(this.db.prepare("INSERT INTO dash_messages(dir, text, files, at) VALUES('in', ?, ?, ?)").run(kept, JSON.stringify(stored), now).lastInsertRowid);
    const attachments: Attachment[] = stored.map((f, i) => ({ path: join(this.filesDir, f.id), contentType: f.mime, filename: f.name, size: files[i]!.data.length }));
    this.onMessage?.({ text, attachments, ref: `dash:${id}`, receivedAt: now });
    return id;
  }

  async send(text: string, files: string[] = []): Promise<void> {
    if (!this.present) throw new Error("the dash chat isn't open");
    const stored: DashFile[] = files.map((p) => this.store(basename(p).replace(/^[0-9a-f]{12}-/, ""), readFileSync(p)));
    this.db.prepare("INSERT INTO dash_messages(dir, text, files, at) VALUES('out', ?, ?, ?)").run(text, JSON.stringify(stored), Date.now());
    this.typingOn = false;
  }

  async typing(on: boolean): Promise<void> {
    this.typingOn = on;
  }

  /** What the dash fetches: messages after an id, and whether Mormo is working on a reply. */
  poll(after: number): { messages: { id: number; dir: string; text: string; at: number; files: DashFile[] }[]; typing: boolean } {
    this.lastPoll = Date.now();
    // A fresh window gets the last day; after that, only what's new.
    const rows = (
      after > 0
        ? this.db.prepare("SELECT id, dir, text, files, at FROM dash_messages WHERE id > ? ORDER BY id LIMIT 200").all(after)
        : this.db.prepare("SELECT * FROM (SELECT id, dir, text, files, at FROM dash_messages WHERE at > ? ORDER BY id DESC LIMIT 100) ORDER BY id").all(Date.now() - 86400_000)
    ) as { id: number; dir: string; text: string; files: string; at: number }[];
    return { messages: rows.map((r) => ({ ...r, files: JSON.parse(r.files) as DashFile[] })), typing: this.typingOn };
  }

  file(id: string): { data: Buffer; name: string; mime: string } | undefined {
    if (!/^[0-9a-f]{24}$/.test(id)) return undefined;
    const p = join(this.filesDir, id);
    if (!existsSync(p)) return undefined;
    const row = (this.db.prepare("SELECT files FROM dash_messages WHERE files LIKE ? LIMIT 1").get(`%${id}%`) as { files: string } | undefined)?.files;
    const meta = row ? (JSON.parse(row) as DashFile[]).find((f) => f.id === id) : undefined;
    return { data: readFileSync(p), name: meta?.name ?? "file", mime: meta?.mime ?? "application/octet-stream" };
  }

  /** Housekeeping: the transcript lives a week, files a day. */
  prune(): void {
    const old = this.db.prepare("SELECT files FROM dash_messages WHERE at < ? AND files != '[]'").all(Date.now() - 86400_000) as { files: string }[];
    for (const r of old) for (const f of JSON.parse(r.files) as DashFile[]) rmSync(join(this.filesDir, f.id), { force: true });
    this.db.prepare("DELETE FROM dash_messages WHERE at < ?").run(Date.now() - 7 * 86400_000);
  }

  async stop(): Promise<void> {}
}

export interface DashApiDeps {
  auth: DashAuth;
  channel: DashChannel;
  ack: (id?: number) => number[];
  record: (text: string) => void;
}

const MAX_BODY = 64 * 1024;
/** Chat messages can carry files (base64 in JSON). */
const MAX_CHAT_BODY = 48 * 1024 * 1024;
const MAX_FILES = 10;

/** Handles /dash/* on the pages server. Returns false for paths it doesn't own. */
export async function handleDash(d: DashApiDeps, req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> {
  if (!url.pathname.startsWith("/dash/")) return false;
  // Cheap checks before reading up to 48 MB: declared size, and a timestamp in the window.
  const limit = req.method === "POST" && url.pathname === "/dash/chat" ? MAX_CHAT_BODY : MAX_BODY;
  const t = Number(req.headers["x-mormo-time"]);
  if (Number(req.headers["content-length"] ?? 0) > limit || !Number.isFinite(t) || Math.abs(Date.now() - t) > 120_000) {
    res.writeHead(401, headers).end();
    return true;
  }
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > (req.method === "POST" && url.pathname === "/dash/chat" ? MAX_CHAT_BODY : MAX_BODY)) {
      res.writeHead(413, headers).end();
      return true;
    }
    chunks.push(c as Buffer);
  }
  const body = Buffer.concat(chunks);
  const auth = d.auth.check(req.method ?? "GET", url.pathname + url.search, req.headers, body);
  const json = (status: number, v: unknown) => res.writeHead(status, { ...headers, "Content-Type": "application/json" }).end(JSON.stringify(v));
  if (!auth.ok) {
    log.warn("dash: rejected request", { path: url.pathname, why: auth.why });
    json(401, { error: auth.why });
    return true;
  }
  const input = () => (body.length ? (JSON.parse(body.toString("utf8")) as Record<string, unknown>) : {});
  try {
    if (req.method === "GET" && url.pathname === "/dash/chat") {
      json(200, d.channel.poll(Number(url.searchParams.get("after") ?? 0) || 0));
    } else if (req.method === "POST" && url.pathname === "/dash/chat") {
      const i = input();
      const text = typeof i.text === "string" ? i.text.trim() : "";
      const raw = Array.isArray(i.files) ? (i.files as { name?: unknown; mime?: unknown; data?: unknown }[]) : [];
      if (raw.length > MAX_FILES) return json(400, { error: `up to ${MAX_FILES} files` }), true;
      const files = raw.map((f) => {
        if (typeof f.name !== "string" || typeof f.data !== "string") throw new Error("bad file");
        return { name: f.name, mime: typeof f.mime === "string" ? f.mime : undefined, data: Buffer.from(f.data, "base64") };
      });
      if ((!text && !files.length) || text.length > 8000) return json(400, { error: "text (up to 8000 chars) or files required" }), true;
      json(200, { id: d.channel.receive(text, files) });
    } else if (req.method === "GET" && url.pathname.startsWith("/dash/file/")) {
      const f = d.channel.file(url.pathname.slice("/dash/file/".length));
      if (!f) json(404, { error: "not found" });
      else res.writeHead(200, { ...headers, ...fileTypeHeaders(f.mime), "X-Filename": encodeURIComponent(f.name) }).end(f.data);
    } else if (req.method === "POST" && url.pathname === "/dash/alerts/ack") {
      const id = input().id;
      const ids = d.ack(typeof id === "number" && Number.isInteger(id) ? id : undefined);
      if (ids.length) d.record(`The owner silenced alert${ids.length === 1 ? "" : "s"} ${ids.map((i) => `#${i}`).join(", ")} from pasiphae-dash.`);
      json(200, { acked: ids });
    } else json(404, { error: "not found" });
  } catch (e) {
    log.error("dash: request failed", { path: url.pathname, error: String(e) });
    json(500, { error: "failed" });
  }
  return true;
}
