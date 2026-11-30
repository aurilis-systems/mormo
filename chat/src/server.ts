import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APP_NAME } from "./config.ts";
import { log } from "./log.ts";
import { MAX_CIPHERTEXT, type Queue } from "./queue.ts";
import type { Bucket, RateLimiter } from "./ratelimit.ts";
import { EnrollError, type Account, type Store } from "./store.ts";

// The public side, behind Caddy on loopback. It serves the static client and a small JSON API:
// invite redemption, passkey sign-in, public key lookup, and a relay for opaque ciphertext. The
// server never sees a plaintext message: the browser encrypts before sending (public/e2e.js),
// and the relay accepts exactly {to, ciphertext} with ciphertext as base64url bytes.
//
// Nothing here logs a request: no paths, bodies, usernames, cookies, user agents or addresses.

export const COOKIE = "__Host-chat_session";
const MAX_BODY = 128 * 1024;
const LONG_POLL_MS = 25_000;

const HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; connect-src 'self'; img-src 'self'; style-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), bluetooth=(), interest-cohort=()",
};

/** The client's files, read once at start. The name placeholder is filled in from APP_NAME. */
const STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/join": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/e2e.js": { file: "e2e.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
  "/manifest.webmanifest": { file: "manifest.webmanifest", type: "application/manifest+json" },
  "/icon.svg": { file: "icon.svg", type: "image/svg+xml" },
};

export interface ChatServerOptions {
  store: Store;
  queue: Queue;
  limiter: RateLimiter;
  origin: string;
  publicDir: string;
}

class HttpError extends Error {
  readonly status: number;
  readonly body: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) {
    super(String(status));
    this.status = status;
    this.body = body;
  }
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function loadStatic(dir: string): Map<string, { body: Buffer; type: string }> {
  const out = new Map<string, { body: Buffer; type: string }>();
  for (const [path, { file, type }] of Object.entries(STATIC)) {
    let text = readFileSync(join(dir, file), "utf8");
    text = text.replaceAll("{{APP_NAME}}", file.endsWith(".webmanifest") ? JSON.stringify(APP_NAME).slice(1, -1) : escapeHtml(APP_NAME));
    out.set(path, { body: Buffer.from(text), type });
  }
  return out;
}

function cookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

/** Caddy sets X-Forwarded-For to the client's address; this port is loopback-only. */
function clientAddress(req: IncomingMessage): string {
  const fwd = req.headers["x-forwarded-for"];
  const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
  return first || req.socket.remoteAddress || "unknown";
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) throw new HttpError(415, { error: "json only" });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, { error: "too large" });
    chunks.push(c as Buffer);
  }
  let v: unknown;
  try {
    v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, { error: "bad json" });
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, { error: "bad json" });
  return v as Record<string, unknown>;
}

/** Opaque bytes, base64url, within size. The server never looks inside. */
export function parseCiphertext(v: unknown): Buffer | undefined {
  if (typeof v !== "string" || v.length > Math.ceil((MAX_CIPHERTEXT * 4) / 3) + 4 || !/^[A-Za-z0-9_-]+$/.test(v)) return undefined;
  const b = Buffer.from(v, "base64url");
  return b.length >= 16 && b.length <= MAX_CIPHERTEXT ? b : undefined;
}

export function createChatServer(o: ChatServerOptions): Server {
  const files = loadStatic(o.publicDir);
  const rpId = new URL(o.origin).hostname;
  const secure = o.origin.startsWith("https:");

  function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string | string[]> = {}): void {
    res.writeHead(status, { ...HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store", ...extra });
    res.end(JSON.stringify(body));
  }

  function sessionCookie(t: string, maxAge: number): string {
    return `${COOKIE}=${t}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  }

  function limit(bucket: Bucket, who: string): void {
    if (!o.limiter.hit(bucket, who)) throw new HttpError(429, { error: "slow down" });
  }

  function signedIn(req: IncomingMessage): Account {
    const a = o.store.session(cookie(req, COOKIE));
    if (!a) throw new HttpError(401, { error: "sign in" });
    return a;
  }

  async function api(req: IncomingMessage, res: ServerResponse, path: string, ip: string): Promise<void> {
    const method = req.method ?? "GET";
    // State changes come only from our own pages: the cookie is SameSite=Strict, and the Origin
    // header must be exactly ours.
    if (method !== "GET" && req.headers.origin !== o.origin) throw new HttpError(403, { error: "wrong origin" });

    if (method === "POST" && path === "/api/username-available") {
      limit("username", ip);
      const b = await readJson(req);
      return send(res, 200, o.store.usernameAvailable(b.username));
    }
    if (method === "POST" && path === "/api/enroll/options") {
      limit("enroll", ip);
      const b = await readJson(req);
      const challenge = o.store.enrollChallenge(b.token);
      if (!challenge) throw new HttpError(410, { error: "invite", reason: "invite" });
      return send(res, 200, { challenge, rp: { id: rpId, name: APP_NAME } });
    }
    if (method === "POST" && path === "/api/enroll") {
      limit("enroll", ip);
      const b = await readJson(req);
      try {
        const a = o.store.enroll({
          token: b.token as string,
          challenge: b.challenge as string,
          username: b.username,
          registration: b.registration as never,
          keys: b.keys as never,
        });
        const t = o.store.createSession(a.id);
        return send(res, 200, { username: a.username }, { "Set-Cookie": sessionCookie(t, 30 * 86400) });
      } catch (e) {
        if (e instanceof EnrollError) throw new HttpError(e.reason === "taken" ? 409 : 400, { error: "enroll", reason: e.reason });
        throw e;
      }
    }
    if (method === "POST" && path === "/api/login/options") {
      limit("login", ip);
      return send(res, 200, { challenge: o.store.loginChallenge(), rpId });
    }
    if (method === "POST" && path === "/api/login") {
      limit("login", ip);
      const b = await readJson(req);
      const a = o.store.login(b.challenge, b.assertion as never);
      if (!a) throw new HttpError(401, { error: "sign-in failed" });
      const t = o.store.createSession(a.id);
      return send(res, 200, { username: a.username }, { "Set-Cookie": sessionCookie(t, 30 * 86400) });
    }
    if (method === "POST" && path === "/api/logout") {
      o.store.endSession(cookie(req, COOKIE));
      return send(res, 200, { ok: true }, { "Set-Cookie": sessionCookie("", 0) });
    }
    if (method === "GET" && path === "/api/me") {
      return send(res, 200, { username: signedIn(req).username });
    }
    const keys = /^\/api\/users\/([^/]{1,40})\/keys$/.exec(path);
    if (method === "GET" && keys) {
      const me = signedIn(req);
      limit("keys", `acct:${me.id}`);
      const k = o.store.keysOf(decodeURIComponent(keys[1]!));
      if (!k) throw new HttpError(404, { error: "no such user" });
      return send(res, 200, { username: k.username, dh: k.dh, sig: k.sig });
    }
    if (method === "POST" && path === "/api/messages") {
      const me = signedIn(req);
      limit("message", `acct:${me.id}`);
      const b = await readJson(req);
      // Exactly these two fields, so a client can't put a readable copy alongside the ciphertext.
      if (Object.keys(b).sort().join(",") !== "ciphertext,to") throw new HttpError(400, { error: "send {to, ciphertext} only" });
      const ct = parseCiphertext(b.ciphertext);
      if (!ct) throw new HttpError(400, { error: "ciphertext must be base64url bytes" });
      const to = o.store.keysOf(b.to);
      if (!to) throw new HttpError(404, { error: "no such user" });
      const id = o.queue.put(me.id, me.username, to.id, ct);
      if (id === "full") throw new HttpError(503, { error: "queue full, try later" });
      return send(res, 200, { id });
    }
    if (method === "GET" && path === "/api/inbox") {
      const me = signedIn(req);
      let msgs = o.queue.pending(me.id);
      if (msgs.length === 0 && new URL(req.url ?? "/", "http://x").searchParams.get("wait") === "1") {
        const w = o.queue.wait(me.id, LONG_POLL_MS);
        // The response's close, not the request's: a GET's request "closes" as soon as it's read.
        res.on("close", w.cancel);
        await w.done;
        msgs = o.queue.pending(me.id);
      }
      return send(res, 200, { messages: msgs });
    }
    if (method === "POST" && path === "/api/ack") {
      const me = signedIn(req);
      const b = await readJson(req);
      const ids = Array.isArray(b.ids) ? b.ids.filter((x): x is string => typeof x === "string").slice(0, 200) : [];
      return send(res, 200, { deleted: o.queue.ack(me.id, ids) });
    }
    throw new HttpError(404, { error: "not found" });
  }

  return createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://local");
    const path = url.pathname;
    const ip = o.limiter.addressId(clientAddress(req));
    if (!o.limiter.hit("request", ip)) return send(res, 429, { error: "slow down" });

    if (path.startsWith("/api/")) {
      api(req, res, path, ip).catch((e: unknown) => {
        if (e instanceof HttpError) return send(res, e.status, e.body);
        log("error", "http");
        if (!res.headersSent) send(res, 500, { error: "internal error" });
      });
      return;
    }
    const f = files.get(path);
    if (!f || (req.method !== "GET" && req.method !== "HEAD")) {
      res.writeHead(404, { ...HEADERS, "Content-Type": "text/plain" });
      return void res.end("not found");
    }
    res.writeHead(200, { ...HEADERS, "Content-Type": f.type, "Cache-Control": "no-cache" });
    res.end(req.method === "HEAD" ? undefined : f.body);
  });
}
