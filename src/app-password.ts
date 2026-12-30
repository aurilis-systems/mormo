import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tx, type DB } from "./db.js";
import { log } from "./log.js";
import { SECRET_HEADERS } from "./secrets.js";
import { OWNER } from "./bot/passkey.js";
import type { AlertInput } from "./alerts/alerts.js";
import * as ui from "./ui/index.js";
import { formatTime } from "./time.js";

// Username and password sign-in for the owner's app (src/app.ts), next to the passkey: for
// when the phone can't do a passkey (a broken sensor). Passkeys stay the default.
//
// Owner only. There is one password row, always the owner's; nothing here creates one for a
// portal user, and AppAuth.session() only ever accepts the owner's sessions anyway.
//
// The password never goes through the chat. Mormo's code texts the owner a one-time,
// 15-minute form link (/app/password/<token>, private host only, like secret_request_link's),
// and only a scrypt hash with its own salt is stored. Setting a new password replaces the old
// one and ends every password session; turning it off deletes the hash and does the same.
//
// Guessing is slowed three ways: scrypt itself, 5 failures per 15 minutes per address, and a
// global backoff once failures from everywhere pile up (an attacker with many addresses).
// Every successful password sign-in raises a notify alert; a run of failures an urgent one.

export const PASSWORD_LINK_TTL = 15 * 60_000;
export const PASSWORD_PATH = "/app/password/";
/** Failures counted per address and globally over this window. */
export const FAIL_WINDOW = 15 * 60_000;
export const IP_FAIL_LIMIT = 5;
/** Past this many failures in the window from all addresses, every attempt waits (doubling). */
export const GLOBAL_FAIL_LIMIT = 10;
export const MIN_PASSWORD = 12;
// Bounds the work one request can ask of scrypt.
const MAX_PASSWORD = 256;
const MAX_USERNAME = 64;
export const DEFAULT_USERNAME = "owner";

export const PASSWORD_SCHEMA = `
CREATE TABLE IF NOT EXISTS app_password (
  user TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  -- scrypt$<log2 N>$<r>$<p>$<salt>$<key>, base64url; never the password.
  hash TEXT NOT NULL,
  set_at INTEGER NOT NULL
);
-- Only a hash of each link token is kept.
CREATE TABLE IF NOT EXISTS app_password_links (
  token_hash TEXT PRIMARY KEY,
  user TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE IF NOT EXISTS app_password_failures (
  ip TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS app_password_failures_at ON app_password_failures(at);
`;

// ── Hashing ──────────────────────────────────────────────────────────────────

// N = 2^15, r = 8: about 32 MB and tens of milliseconds per hash, OWASP's scrypt floor.
const SCRYPT = { logN: 15, r: 8, p: 1, keylen: 32 };

function scryptAsync(password: string, salt: Buffer, logN: number, r: number, p: number, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password.normalize("NFC"), salt, keylen, { N: 2 ** logN, r, p, maxmem: 256 * 2 ** logN * r }, (e, k) => (e ? reject(e) : resolve(k))),
  );
}

/** A salted scrypt hash of a password, with its parameters, as one string. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT.logN, SCRYPT.r, SCRYPT.p, SCRYPT.keylen);
  return ["scrypt", SCRYPT.logN, SCRYPT.r, SCRYPT.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

/** Whether a password matches a stored hash; the comparison takes the same time either way. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [kind, logN, r, p, salt, key] = stored.split("$");
  if (kind !== "scrypt" || !salt || !key) return false;
  const want = Buffer.from(key, "base64url");
  const got = await scryptAsync(password, Buffer.from(salt, "base64url"), Number(logN), Number(r), Number(p), want.length);
  return timingSafeEqual(got, want);
}

/** A stand-in to hash against when there's no password, so a miss costs the same time as a wrong one. */
const DUMMY = hashPassword(randomBytes(16).toString("hex"));

const sha = (s: string) => createHash("sha256").update(s).digest();
const sameText = (a: string, b: string) => timingSafeEqual(sha(a), sha(b));
const normUser = (u: string) => u.trim().toLowerCase();

// ── Who's asking ─────────────────────────────────────────────────────────────

/**
 * The address to count failures against. Caddy sets X-Forwarded-For to the client it saw, so the
 * last entry is the one a client can't forge; anything that isn't an IP address counts as one
 * shared "unknown", and the global backoff covers spoofing either way.
 */
export function clientIp(req: Pick<IncomingMessage, "headers" | "socket">): string {
  const h = req.headers;
  const fwd = [h["x-forwarded-for"]].flat().filter((v): v is string => !!v).flatMap((v) => v.split(",")).map((v) => v.trim());
  const ip = (fwd.at(-1) ?? [h["x-real-ip"]].flat()[0] ?? req.socket?.remoteAddress ?? "").trim().replace(/^::ffff:/i, "");
  return isIP(ip) ? ip.toLowerCase() : "unknown";
}

export type LoginResult = { ok: true } | { ok: false; limited: boolean };

export interface PasswordDeps {
  db: DB;
  baseUrl: string;
  /** Off in config: no sign-in, no links, the login page shows no password form. */
  enabled: boolean;
  alert: (a: AlertInput) => unknown;
  /** Ends every password session (AppAuth's); called when the password changes or is turned off. */
  endSessions: () => number;
  now?: () => number;
  /** The owner's zone, for the sign-in alert's time. */
  tz?: string;
}

export class AppPassword {
  private now: () => number;

  constructor(private d: PasswordDeps) {
    this.now = d.now ?? Date.now;
    d.db.exec(PASSWORD_SCHEMA);
  }

  get enabled(): boolean {
    return this.d.enabled;
  }

  /** Password sign-in can be used: on in config and a password is set. */
  available(): boolean {
    return this.d.enabled && !!this.row();
  }

  private row(): { username: string; hash: string; set_at: number } | undefined {
    return this.d.db.prepare("SELECT username, hash, set_at FROM app_password WHERE user = ?").get(OWNER) as never;
  }

  private raise(a: Omit<AlertInput, "source">): void {
    try {
      void Promise.resolve(this.d.alert({ source: "app", ...a })).catch((e) => log.warn("app: password alert failed", { error: String(e) }));
    } catch (e) {
      log.warn("app: password alert failed", { error: String(e) });
    }
  }

  /** A one-time link to set the owner's password (15 minutes). Any older unused link stops working. */
  link(): string {
    if (!this.d.enabled) throw new Error("password sign-in is turned off in the config (app.password_login)");
    const now = this.now();
    const token = randomBytes(32).toString("base64url");
    tx(this.d.db, () => {
      this.d.db.prepare("DELETE FROM app_password_links WHERE expires_at < ?").run(now - 86400_000);
      this.d.db.prepare("UPDATE app_password_links SET used_at = ? WHERE used_at IS NULL").run(now);
      this.d.db.prepare("INSERT INTO app_password_links(token_hash, user, created_at, expires_at) VALUES(?, ?, ?, ?)").run(sha(token).toString("hex"), OWNER, now, now + PASSWORD_LINK_TTL);
    });
    return `${this.d.baseUrl.replace(/\/$/, "")}${PASSWORD_PATH}${token}`;
  }

  private live(token: string): string | undefined {
    const r = this.d.db.prepare("SELECT token_hash FROM app_password_links WHERE token_hash = ? AND user = ? AND used_at IS NULL AND expires_at > ?").get(sha(token).toString("hex"), OWNER, this.now()) as
      | { token_hash: string }
      | undefined;
    return r?.token_hash;
  }

  /** Store a new password hash for the owner, replacing any old one. */
  private store(username: string, hash: string): void {
    this.d.db
      .prepare("INSERT INTO app_password(user, username, hash, set_at) VALUES(?, ?, ?, ?) ON CONFLICT(user) DO UPDATE SET username = excluded.username, hash = excluded.hash, set_at = excluded.set_at")
      .run(OWNER, username, hash, this.now());
  }

  /** Turn password sign-in off: the hash, unused links and every password session go. True if one was set. */
  off(): boolean {
    const had = tx(this.d.db, () => {
      this.d.db.prepare("UPDATE app_password_links SET used_at = ? WHERE used_at IS NULL").run(this.now());
      return this.d.db.prepare("DELETE FROM app_password WHERE user = ?").run(OWNER).changes === 1;
    });
    const ended = this.d.endSessions();
    log.info("app: password sign-in turned off", { target: OWNER, sessions: ended });
    return had;
  }

  // ── Rate limits ────────────────────────────────────────────────────────────

  /** Whether an attempt from this address must wait now. */
  private limited(ip: string, now: number): boolean {
    const since = now - FAIL_WINDOW;
    const mine = (this.d.db.prepare("SELECT COUNT(*) AS n FROM app_password_failures WHERE ip = ? AND at > ?").get(ip, since) as { n: number }).n;
    if (mine >= IP_FAIL_LIMIT) return true;
    const all = this.d.db.prepare("SELECT COUNT(*) AS n, MAX(at) AS last FROM app_password_failures WHERE at > ?").get(since) as { n: number; last: number | null };
    if (all.n < GLOBAL_FAIL_LIMIT || all.last === null) return false;
    // 1 s at the limit, doubling with each failure after it, at most the whole window.
    const wait = Math.min(FAIL_WINDOW, 1000 * 2 ** (all.n - GLOBAL_FAIL_LIMIT));
    return now < all.last + wait;
  }

  /**
   * Count an attempt as a failure before checking it, so attempts sent in parallel count against
   * the limits while scrypt runs; a correct one takes it back.
   */
  private attempt(ip: string, now: number): void {
    this.d.db.prepare("DELETE FROM app_password_failures WHERE at <= ?").run(now - FAIL_WINDOW);
    this.d.db.prepare("INSERT INTO app_password_failures(ip, at) VALUES(?, ?)").run(ip, now);
  }

  private failed(ip: string): void {
    const since = this.now() - FAIL_WINDOW;
    const mine = (this.d.db.prepare("SELECT COUNT(*) AS n FROM app_password_failures WHERE ip = ? AND at > ?").get(ip, since) as { n: number }).n;
    const all = (this.d.db.prepare("SELECT COUNT(*) AS n FROM app_password_failures WHERE at > ?").get(since) as { n: number }).n;
    log.warn("app: password sign-in failed", { ip, failures: mine });
    if (mine >= IP_FAIL_LIMIT || all >= GLOBAL_FAIL_LIMIT) {
      // One alert per run: the same key within the alert dedup window updates it.
      this.raise({
        key: "app-password:failures",
        severity: "urgent",
        title: "Failed password sign-ins to your Mormo app",
        detail: `${all} failed password attempt${all === 1 ? "" : "s"} in the last 15 minutes, ${mine} from ${ip}. Further attempts are being slowed. If this isn't you, ask Mormo to turn password sign-in off.`, action: `Further attempts are being slowed. If this isn't you, ask Mormo to turn password sign-in off.`,
      });
    }
  }

  /**
   * Check a sign-in attempt. A limited address isn't checked at all; every check runs scrypt
   * once, whether or not the username matches or a password is set, and says only yes or no.
   */
  async login(username: string, password: string, ip: string): Promise<LoginResult> {
    if (!this.d.enabled) return { ok: false, limited: false };
    if (this.limited(ip, this.now())) {
      log.warn("app: password sign-in refused, rate limited", { ip });
      return { ok: false, limited: true };
    }
    this.attempt(ip, this.now());
    const row = this.row();
    const pw = password.slice(0, MAX_PASSWORD);
    const match = await verifyPassword(pw, row?.hash ?? (await DUMMY));
    const userOk = sameText(normUser(username.slice(0, MAX_USERNAME)), row?.username ?? "\0");
    // Re-read after the await: a password changed or turned off meanwhile doesn't let the old one in.
    const still = this.row();
    const ok = !!row && match && userOk && password.length <= MAX_PASSWORD && still?.hash === row.hash;
    if (!ok) {
      this.failed(ip);
      return { ok: false, limited: false };
    }
    const now = this.now();
    this.d.db.prepare("DELETE FROM app_password_failures WHERE ip = ?").run(ip);
    log.info("app: signed in with password", { target: OWNER, ip });
    this.raise({
      // Its own key each time: every password sign-in is its own alert.
      key: `app-password:login:${now}:${randomBytes(4).toString("hex")}`,
      severity: "notify",
      title: "Password sign-in to your Mormo app",
      detail: `Signed in with your app password from ${ip} at ${formatTime(now, this.d.tz ?? "UTC")}. If this wasn't you, ask Mormo to turn password sign-in off.`, action: `If this wasn't you, ask Mormo to turn password sign-in off.`,
    });
    return { ok: true };
  }

  // ── The set-password form ──────────────────────────────────────────────────

  /**
   * Serve /app/password/<token>. GET only shows the form, so link previews can't burn the link;
   * the POST sets the password. A rejected entry doesn't burn it either. The caller has already
   * checked the private host.
   */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const m = new RegExp(`^${PASSWORD_PATH}([A-Za-z0-9_-]{43})$`).exec(url.pathname);
    const hash = m && this.d.enabled ? this.live(m[1]!) : undefined;
    if (!hash || (req.method !== "GET" && req.method !== "POST")) {
      req.resume();
      return void res.writeHead(m ? 410 : 404, SECRET_HEADERS).end(GONE);
    }
    if (req.method === "GET") return void res.writeHead(200, SECRET_HEADERS).end(setPage(this.row()?.username ?? DEFAULT_USERNAME));
    const raw = await readForm(req, 8 * 1024);
    const f = new URLSearchParams(raw ?? "");
    const username = normUser(f.get("username") ?? "");
    const password = f.get("password") ?? "";
    const problem =
      raw === undefined
        ? "The form was too large."
        : !/^[a-z0-9._@+-]{1,64}$/.test(username)
          ? "The username is 1-64 letters, digits, dots, dashes, underscores, @ or +."
          : password.length < MIN_PASSWORD || password.length > MAX_PASSWORD
            ? `The password must be ${MIN_PASSWORD} to ${MAX_PASSWORD} characters.`
            : password !== f.get("confirm")
              ? "The two passwords don't match."
              : undefined;
    if (problem) return void res.writeHead(400, SECRET_HEADERS).end(page("Not set", `<p>${problem} Go back and try again; the link still works.</p>`));
    const hashed = await hashPassword(password);
    const done = tx(this.d.db, () => {
      if (this.d.db.prepare("UPDATE app_password_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?").run(this.now(), hash, this.now()).changes !== 1) return false;
      const replaced = !!this.row();
      this.store(username, hashed);
      return { replaced };
    });
    if (!done) return void res.writeHead(410, SECRET_HEADERS).end(GONE);
    const ended = this.d.endSessions();
    log.info("app: password set", { target: OWNER, replaced: done.replaced, sessions: ended });
    res.writeHead(200, SECRET_HEADERS).end(page("Password set", `<p>Your app password is set${done.replaced ? " and the old one no longer works" : ""}. <a href="/app/login">Sign in</a>.</p>`));
    this.raise({
      key: `app-password:set:${this.now()}`,
      severity: "notify",
      title: "App password set",
      detail: `A password for signing in to your Mormo app was set through the one-time link${done.replaced ? ", replacing the old one" : ""}${ended ? `; ${ended} password session${ended === 1 ? "" : "s"} ended` : ""}.`,
    });
  }
}

function page(title: string, body: string): string {
  return ui.page({ title: `${title} · Mormo`, h1: title, kicker: "password", body });
}

const GONE = page("Link not available", "<p>This link has expired or was already used. Ask Mormo for a new one.</p>");

// Labelled fields with autocomplete hints, so the iOS password manager offers a strong password
// and saves it under the username. A plain form: no script on this page.
const FIELD = `style="display:block;width:100%;box-sizing:border-box;font-size:16px;padding:8px;margin:4px 0 12px"`;

function setPage(username: string): string {
  const u = username.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return page(
    "Set app password",
    `<p>Choose a username and password for signing in to your Mormo app when a passkey won't work. Only a hash is stored; Mormo's model never sees it.</p>
<form method="post" action="" autocomplete="on">
<label>Username<input name="username" value="${u}" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required maxlength="${MAX_USERNAME}" ${FIELD}></label>
<label>New password<input type="password" name="password" autocomplete="new-password" required minlength="${MIN_PASSWORD}" maxlength="${MAX_PASSWORD}" ${FIELD}></label>
<label>Again<input type="password" name="confirm" autocomplete="new-password" required minlength="${MIN_PASSWORD}" maxlength="${MAX_PASSWORD}" ${FIELD}></label>
<button type="submit">Set password</button></form>
<p class="meta">At least ${MIN_PASSWORD} characters. Setting it replaces any old password and signs out every password session. One use; expires 15 minutes after it was sent.</p>`,
  );
}

function readForm(req: IncomingMessage, max: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) {
        req.destroy();
        resolve(undefined);
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(undefined));
  });
}
