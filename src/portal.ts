import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { AlertInput } from "./alerts/alerts.js";
import type { DB } from "./db.js";
import { log } from "./log.js";
import { OWNER, type Passkeys } from "./bot/passkey.js";

// Second users of the tailnet pages server, each with a scoped portal: today only bort, who
// gets the trading bot's dashboard (start, pause, kill, withdraw to the owner's fixed address)
// and a read-only slice of the ops page (bot, host health, build status).
//
// A portal user signs in with their own passkey, registered through a one-time link the owner
// asks Mormo for (portal_invite; 24 hours, works once). Sign-in gives an HttpOnly session
// cookie checked against the database on every request, so portal_revoke (sessions, passkeys
// and unused links deleted) takes effect on the next request. A request that carries the
// cookie, or comes from a guest device's tailnet address (config portal.guest_ips), may reach
// only PORTAL_PATHS; everything else on the pages server answers 403 to it, on top of every
// other page needing a signed link a portal user never gets.
//
// Owner-only, enforced in code rather than by hiding buttons: the withdrawal address, the key
// export, and managing users (the tools above, which only the owner's channel can reach).
// Every portal action is stored with who did it and texted to the owner as a notify alert.

export interface PortalUser {
  name: string;
  email: string;
}

/** Who may have a portal. Their id is also their passkeys' owner in bot_passkeys. */
export const PORTAL_USERS: Record<string, PortalUser> = {
  bort: { name: "Sam Example", email: "sam@example.com" },
};

export const SESSION_COOKIE = "mormo_portal";
export const SESSION_TTL = 12 * 3600_000;
export const INVITE_TTL = 24 * 3600_000;
/**
 * The only paths a request carrying a portal cookie may reach: the bot dashboard (and its sign-in
 * and enrollment), the ops page, and the vault shares addressed to them (src/vaultshare.ts).
 */
export const PORTAL_PATHS = [/^\/bot\//, /^\/ops\/?$/, /^\/portal\/vault\//];

export const PORTAL_SCHEMA = `
-- Only a hash of each session token is kept, like the passkey challenges.
CREATE TABLE IF NOT EXISTS portal_sessions (
  hash TEXT PRIMARY KEY,
  user TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS portal_audit (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  user TEXT NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL
);
`;

const hashOf = (t: string) => createHash("sha256").update(t).digest("hex");

export interface PortalDeps {
  db: DB;
  passkeys: Passkeys;
  /** The tailnet pages server's base URL. */
  baseUrl: string;
  /** Raise an alert (the owner hears notify-level ones over the channel). */
  alert: (a: AlertInput) => Promise<unknown>;
  /** Text the owner directly (code, not the model), e.g. an enrollment link to forward. */
  text: (msg: string) => Promise<void>;
  /** Tailnet addresses of the guests' devices (config portal.guest_ips). */
  guestIps?: string[];
  now?: () => number;
}

export function portalUser(id: string): PortalUser {
  const u = Object.hasOwn(PORTAL_USERS, id) ? PORTAL_USERS[id] : undefined;
  if (!u || id === OWNER) throw new Error(`no portal user "${id}" (known: ${Object.keys(PORTAL_USERS).join(", ")})`);
  return u;
}

function cookieToken(req: Pick<IncomingMessage, "headers">): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === SESSION_COOKIE) return v.join("=");
  }
  return undefined;
}

export class Portal {
  constructor(private d: PortalDeps) {
    d.db.exec(PORTAL_SCHEMA);
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** The enrollment link for a portal user: 24 hours, works once. */
  inviteLink(user: string): string {
    portalUser(user);
    return `${this.d.baseUrl.replace(/\/$/, "")}/bot/enroll/${this.d.passkeys.enrollToken(user, INVITE_TTL)}`;
  }

  /** Text the owner a fresh enrollment link to forward (never returned to the model). */
  async invite(user: string): Promise<void> {
    const u = portalUser(user);
    const link = this.inviteLink(user);
    await this.d.text(
      `🔑 Enrollment link for ${user} (${u.name}). Forward it to them; it works once, within 24 hours, from a device on the tailnet. They then sign in at ${this.signInUrl}\n${link}`,
    );
    log.info("portal: invite made", { target: user });
  }

  get signInUrl(): string {
    return `${this.d.baseUrl.replace(/\/$/, "")}/bot/login`;
  }

  /** Cut a portal user off now: sessions, passkeys and unused enrollment links. */
  revoke(user: string): { sessions: number; passkeys: number } {
    portalUser(user);
    const sessions = Number(this.d.db.prepare("DELETE FROM portal_sessions WHERE user = ?").run(user).changes);
    const passkeys = this.d.passkeys.revoke(user);
    log.info("portal: revoked", { target: user, sessions, passkeys });
    return { sessions, passkeys };
  }

  /** A new session for a user who just proved their passkey; returns the Set-Cookie value. */
  signIn(user: string): string {
    portalUser(user);
    const now = this.now();
    this.d.db.prepare("DELETE FROM portal_sessions WHERE expires_at < ?").run(now);
    const token = randomBytes(32).toString("base64url");
    this.d.db.prepare("INSERT INTO portal_sessions(hash, user, created_at, expires_at) VALUES(?, ?, ?, ?)").run(hashOf(token), user, now, now + SESSION_TTL);
    return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL / 1000}`;
  }

  /** The portal user a request's session belongs to, if it's live. Never the owner. */
  session(req: Pick<IncomingMessage, "headers">): string | undefined {
    const t = cookieToken(req);
    if (!t) return undefined;
    const r = this.d.db.prepare("SELECT user FROM portal_sessions WHERE hash = ? AND expires_at > ?").get(hashOf(t), this.now()) as { user: string } | undefined;
    return r && r.user !== OWNER && Object.hasOwn(PORTAL_USERS, r.user) ? r.user : undefined;
  }

  /**
   * The pages server's guard: a request with a portal cookie (live or not), or from or forwarded
   * for one of the guest devices' tailnet addresses, reaches only PORTAL_PATHS. Caddy sets
   * X-Forwarded-For itself; a client adding its own can only restrict itself further.
   */
  allowed(req: Pick<IncomingMessage, "headers" | "socket">, url: URL): boolean {
    if (PORTAL_PATHS.some((p) => p.test(url.pathname))) return true;
    if (cookieToken(req) !== undefined) return false;
    const guests = new Set((this.d.guestIps ?? []).map((ip) => ip.toLowerCase()));
    if (!guests.size) return true;
    const h = req.headers;
    const ips = [req.socket?.remoteAddress ?? "", h["x-forwarded-for"], h["x-real-ip"]]
      .flat()
      .filter((v): v is string => !!v)
      .flatMap((v) => v.split(","))
      .map((ip) => ip.trim().replace(/^::ffff:/, "").toLowerCase());
    return !ips.some((ip) => guests.has(ip));
  }

  /**
   * Store what a portal user did and text it to the owner (notify). `action` and `outcome` are
   * always Mormo's own words, never text from the request or a third party.
   */
  audit(user: string, action: string, outcome: string): void {
    const at = this.now();
    const id = Number(this.d.db.prepare("INSERT INTO portal_audit(at, user, action, outcome) VALUES(?, ?, ?, ?)").run(at, user, action, outcome).lastInsertRowid);
    log.info("portal: action", { target: user, kind: action, status: outcome });
    const name = Object.hasOwn(PORTAL_USERS, user) ? PORTAL_USERS[user]!.name : "unknown user";
    void this.d
      .alert({ source: "portal", key: `portal:${id}`, severity: "notify", title: `${user} (${name}): ${action}`, detail: `Outcome: ${outcome}. Portal action #${id}.` })
      .catch((e) => log.error("portal: audit alert failed", { error: String(e) }));
  }

  history(user?: string, max = 50): { id: number; at: number; user: string; action: string; outcome: string }[] {
    return (user
      ? this.d.db.prepare("SELECT * FROM portal_audit WHERE user = ? ORDER BY id DESC LIMIT ?").all(user, max)
      : this.d.db.prepare("SELECT * FROM portal_audit ORDER BY id DESC LIMIT ?").all(max)) as never;
  }
}
