import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { timingSafeEqual, createHash } from "node:crypto";
import type { ChatDb } from "./chatdb.js";
import type { Sender } from "./send.js";

const run = promisify(execFile);

// The relay's API, for Mormo on its host only:
//   GET  /health                 → { ok, head }
//   GET  /events?after=<rowid>   → SSE stream of owner messages (id = rowid)
//   GET  /attachments/<id>       → bytes of an attachment on an owner message
//   POST /send { text, files? }  → sends to the owner (the only possible recipient)
// Three locks: it listens on the Mac's tailnet address, answers only peers on an
// allowlist, and every request needs the shared bearer token.

export interface RelayServerOptions {
  chat: ChatDb;
  sender: Sender;
  token: string;
  allowedPeers: string[];
  pollMs?: number;
  /** HEIC → JPEG (Claude can't read HEIC). Defaults to macOS `sips`. */
  convertHeic?: (path: string) => Promise<Buffer>;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

const MAX_BODY = 64 * 1024 * 1024;
const MAX_ATTACHMENT = 100 * 1024 * 1024;

async function sipsToJpeg(path: string): Promise<Buffer> {
  const dir = mkdtempSync(join(tmpdir(), "relay-"));
  try {
    const out = join(dir, "out.jpg");
    await run("/usr/bin/sips", ["-s", "format", "jpeg", "-s", "formatOptions", "85", path, "--out", out], { timeout: 60_000 });
    return readFileSync(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const peerOf = (req: IncomingMessage) => (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");

export function tokenOk(header: string | undefined, token: string): boolean {
  const m = /^Bearer (.+)$/.exec(header ?? "");
  if (!m) return false;
  // Hash both sides so the comparison is constant-time regardless of length.
  const a = createHash("sha256").update(m[1]!).digest();
  const b = createHash("sha256").update(token).digest();
  return timingSafeEqual(a, b);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_BODY) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

export function createRelayServer(o: RelayServerOptions): Server {
  if (o.token.length < 32) throw new Error("relay: token must be at least 32 characters");
  const log = o.log ?? (() => {});
  const convert = o.convertHeic ?? sipsToJpeg;
  const pollMs = o.pollMs ?? 1000;
  // One send at a time: Messages.app doesn't like concurrent AppleScript sends.
  let lane: Promise<unknown> = Promise.resolve();

  return createServer(async (req, res) => {
    const peer = peerOf(req);
    if (!o.allowedPeers.includes(peer)) {
      log("rejected peer", { peer });
      res.destroy();
      return;
    }
    if (!tokenOk(req.headers.authorization, o.token)) {
      log("bad token", { peer });
      return json(res, 401, { error: "unauthorized" });
    }
    const url = new URL(req.url ?? "/", "http://relay");
    try {
      if (req.method === "GET" && url.pathname === "/health") return json(res, 200, { ok: true, head: o.chat.head() });

      if (req.method === "GET" && url.pathname === "/events") {
        const from = url.searchParams.get("after") ?? req.headers["last-event-id"];
        let cursor = from !== undefined && /^\d+$/.test(String(from)) ? Number(from) : o.chat.head();
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
        res.write(`: relay ready at ${cursor}\n\n`);
        let alive = true;
        let beat = Date.now();
        const tick = () => {
          if (!alive) return;
          try {
            for (const m of o.chat.since(cursor)) {
              res.write(`id: ${m.rowid}\ndata: ${JSON.stringify(m)}\n\n`);
              cursor = m.rowid;
            }
            if (Date.now() - beat > 20_000) {
              beat = Date.now();
              res.write(": ping\n\n");
            }
          } catch (e) {
            log("poll failed", { error: String(e) });
          }
          setTimeout(tick, pollMs);
        };
        req.on("close", () => (alive = false));
        tick();
        return;
      }

      const att = /^\/attachments\/(\d+)$/.exec(url.pathname);
      if (req.method === "GET" && att) {
        const a = o.chat.attachmentPath(Number(att[1]));
        if (!a) return json(res, 404, { error: "not found" });
        if (statSync(a.path).size > MAX_ATTACHMENT) return json(res, 413, { error: "too large" });
        const heic = /heic|heif/i.test(a.mime) || /\.hei[cf]$/i.test(a.path);
        const data = heic ? await convert(a.path) : readFileSync(a.path);
        res.writeHead(200, {
          "Content-Type": heic ? "image/jpeg" : a.mime,
          "Content-Length": data.length,
          "X-Filename": encodeURIComponent(heic ? a.name.replace(/\.hei[cf]$/i, "") + ".jpg" : a.name),
          "Cache-Control": "no-store",
        });
        res.end(data);
        return;
      }

      if (req.method === "POST" && url.pathname === "/send") {
        const body = JSON.parse((await readBody(req)).toString("utf8")) as { text?: unknown; files?: { name?: unknown; data?: unknown }[] };
        const text = typeof body.text === "string" ? body.text : "";
        const files = (Array.isArray(body.files) ? body.files : []).map((f) => {
          if (typeof f.name !== "string" || typeof f.data !== "string") throw new Error("bad file");
          return { name: f.name, data: Buffer.from(f.data, "base64") };
        });
        if (!text && !files.length) return json(res, 400, { error: "nothing to send" });
        const job = lane.then(() => o.sender.send(text, files));
        lane = job.catch(() => {});
        await job;
        log("sent", { chars: text.length, files: files.length });
        return json(res, 200, { ok: true });
      }
      json(res, 404, { error: "not found" });
    } catch (e) {
      log("request failed", { path: url.pathname, error: String(e) });
      if (!res.headersSent) json(res, 500, { error: "failed" });
      else res.end();
    }
  });
}
