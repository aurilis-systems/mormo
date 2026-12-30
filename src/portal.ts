import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AlertInput } from "./alerts/alerts.js";
import type { DB } from "./db.js";
import { log } from "./log.js";
import { OWNER, type Passkeys } from "./bot/passkey.js";
import { archivePage, BRIEF_CSP, briefPage, briefTheme, getBrief } from "./briefs.js";
import { getReport, reportPage, reportsArchivePage } from "./reports.js";
import * as ui from "./ui/index.js";
import { formatTime } from "./time.js";

// Second users of the tailnet pages server, each with a scoped portal. Who they are and what
// they may see is data (the portal_users table), not code: the owner adds someone with
// portal_user_add, after approving the exact areas. No user's id or name is in the source (the
// repo is public): the table holds each id and display name.
//
// A portal user signs in with their own passkey, registered through a one-time link the owner
// asks Mormo for (portal_user_add or portal_invite; 24 hours, works once). Sign-in gives an
// HttpOnly session cookie checked against the database on every request, together with the
// user's row, so portal_revoke (row marked revoked; sessions, passkeys and unused links deleted)
// takes effect on the next request.
//
// What a user may reach is their areas, each a fixed set of paths (AREA_INFO), plus BASE_PATHS
// (sign-in, enrollment, the portal's home, shares addressed to them). It's checked twice on the
// server: by the pages server's guard (allowed(), which answers 403 to anything else from a
// request carrying the cookie or from a guest device), and again by each route, which asks
// session(req, area) for its own area. The nav only lists the user's areas; hiding the rest is
// cosmetic. Portal users never get a signed link: their briefs and reports are served here at
// plain paths that need the session, so nothing they see opens a page once they're revoked.
//
// Owner-only, and not an area, so no row can grant it: money and the portfolio, chat with Mormo,
// approvals, secrets, vault share admin, self-edits and shipping, settings, the bot's withdrawal
// address and key export, and managing users (the tools, which only the owner's channel can
// reach). Every portal action is stored with who did it and texted to the owner as a notify alert.

/** What can be granted. Anything else is the owner's alone. */
export const AREAS = ["bot", "ops_limited", "briefs", "library", "status"] as const;
export type Area = (typeof AREAS)[number];

export interface AreaInfo {
  label: string;
  /** Where the nav links. */
  href: string;
  /** Every path the area opens. Anchored, so nothing past them comes along. */
  paths: RegExp[];
  /** What the approval says it grants. */
  grants: string;
}

export const AREA_INFO: Record<Area, AreaInfo> = {
  bot: {
    label: "Trading bot",
    href: "/bot/",
    paths: [/^\/bot\/(challenge|act)?$/],
    grants: "start, pause, kill and withdraw on the trading bot's dashboard, withdrawals only to your fixed address",
  },
  ops_limited: { label: "Ops", href: "/ops", paths: [/^\/ops\/?$/], grants: "a limited ops page with the bot, host health and build status" },
  briefs: { label: "Briefs", href: "/portal/briefs", paths: [/^\/portal\/briefs(\/\d{1,15})?\/?$/, /^\/briefs\/font\/[a-z0-9-]+\.(?:woff2|woff|otf|ttf)$/ /* the theme font their brief pages load (src/brief-font.ts) */], grants: "read your morning, evening and other briefs and their archive" },
  library: { label: "Library", href: "/portal/library", paths: [/^\/portal\/library(\/\d{1,15})?\/?$/], grants: "read your weather, flights, news and chart reports and their archive" },
  status: { label: "Status", href: "/portal/status", paths: [/^\/portal\/status\/?$/], grants: "the status page with build states, environment uptime and Mormo's mode" },
};

/** Open to every portal user whatever their areas: sign-in, enrollment, the portal's home, shares addressed to them. */
export const BASE_PATHS = [/^\/bot\/login$/, /^\/bot\/enroll\/[A-Za-z0-9_-]{43}$/, /^\/portal\/?$/, /^\/portal\/vault\//];
/** Everything any portal user could reach: the outer bound for a request with the cookie or from a guest device. */
export const PORTAL_PATHS = [...BASE_PATHS, ...AREAS.flatMap((a) => AREA_INFO[a].paths)];
export const HOME = "/portal/";

/** A portal user's id: also their passkeys' owner in bot_passkeys and part of challenge purposes, so no ":". */
export const USER_ID = /^[a-z][a-z0-9_-]{0,31}$/;

export interface PortalUser {
  name: string;
  display_name: string;
  areas: Area[];
  created_at: number;
  revoked_at: number | null;
}

export const SESSION_COOKIE = "mormo_portal";
export const SESSION_TTL = 12 * 3600_000;
export const INVITE_TTL = 24 * 3600_000;

export const PORTAL_SCHEMA = `
-- areas is a JSON array of AREAS; anything else in it is ignored when read.
CREATE TABLE IF NOT EXISTS portal_users (
  name TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  areas TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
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

/** The one portal user's access when users were code, before the portal_users table. */
export const LEGACY_AREAS: readonly Area[] = ["bot", "ops_limited"];

const hashOf = (t: string) => createHash("sha256").update(t).digest("hex");

/** Known areas only, in AREAS order, once each. */
export function cleanAreas(v: readonly string[]): Area[] {
  return AREAS.filter((a) => v.includes(a));
}

function parseAreas(raw: string): Area[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? cleanAreas(v.filter((x): x is string => typeof x === "string")) : [];
  } catch {
    return [];
  }
}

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
  /** Areas this install doesn't have (the bot's, without a bot): not granted, shown or opened. */
  off?: readonly Area[];
  /** The status area's page: the public status page's allowlisted HTML (src/status-page.ts). */
  status?: () => string;
  now?: () => number;
}

export interface PortalUserView extends PortalUser {
  last_sign_in: number | null;
  passkeys: number;
}

function cookieToken(req: Pick<IncomingMessage, "headers">): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === SESSION_COOKIE) return v.join("=");
  }
  return undefined;
}

/**
 * The briefs and reports pages build their links with a signer; a portal user's get plain
 * portal paths instead, which only open with their session. The trailing "?" is there because
 * the reports archive appends "&kind=" to its base link.
 */
const PORTAL_LINKS = {
  signedLink(path: string): string {
    const m = /^\/(briefs|reports)(\/\d+)?$/.exec(path);
    if (!m) return HOME;
    return `/portal/${m[1] === "briefs" ? "briefs" : "library"}${m[2] ?? ""}?`;
  },
};

export class Portal {
  constructor(private d: PortalDeps) {
    d.db.exec(PORTAL_SCHEMA);
    this.migrateLegacy();
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /**
   * Before the portal_users table there was one portal user, in code. If the table is empty and
   * exactly one id other than the owner's has a trace (a passkey, a session, an audit line or an
   * enrollment link), that id becomes a row with the old access. The id comes from the data so
   * no name is in the source; the display name is the id. Once there's any row, revoked or not,
   * this does nothing, so an install that already migrated is left exactly as it is.
   */
  private migrateLegacy(): void {
    const db = this.d.db;
    if (db.prepare("SELECT 1 FROM portal_users LIMIT 1").get()) return;
    const ids = new Set<string>();
    const collect = (sql: string, pick: (v: string) => string | undefined = (v) => v) => {
      try {
        for (const { v } of db.prepare(sql).all() as { v: string }[]) {
          const id = pick(v);
          if (id !== undefined) ids.add(id);
        }
      } catch {
        // the passkey tables may not exist yet
      }
    };
    collect("SELECT DISTINCT user AS v FROM portal_audit");
    collect("SELECT DISTINCT user AS v FROM portal_sessions");
    collect("SELECT DISTINCT user AS v FROM bot_passkeys");
    collect("SELECT DISTINCT purpose AS v FROM bot_challenges WHERE purpose LIKE 'enroll:%' OR purpose LIKE 'reg:%'", (v) => {
      const m = /^(?:enroll:(.+)|reg:([^:]+):)/.exec(v);
      return m ? (m[1] ?? m[2]) : undefined;
    });
    ids.delete(OWNER);
    const [id] = ids;
    if (ids.size !== 1 || id === undefined || !USER_ID.test(id)) return;
    db.prepare("INSERT INTO portal_users(name, display_name, areas, created_at, revoked_at) VALUES(?, ?, ?, ?, NULL)").run(id, id, JSON.stringify(LEGACY_AREAS), this.now());
    log.info("portal: migrated the legacy user into portal_users", { target: id });
  }

  /** A user's row, revoked or not. */
  user(name: string): PortalUser | undefined {
    if (name === OWNER) return undefined;
    const r = this.d.db.prepare("SELECT * FROM portal_users WHERE name = ?").get(name) as (Omit<PortalUser, "areas"> & { areas: string }) | undefined;
    return r && { ...r, areas: parseAreas(r.areas).filter((a) => !this.d.off?.includes(a)) };
  }

  /** A user who exists and isn't revoked; throws otherwise. */
  private active(name: string): PortalUser {
    const u = this.user(name);
    if (!u) throw new Error(`no portal user "${name}"`);
    if (u.revoked_at !== null) throw new Error(`${name} is revoked`);
    return u;
  }

  isActive(name: string): boolean {
    const u = this.user(name);
    return !!u && u.revoked_at === null;
  }

  /** Add a user with exactly these areas. They have no access until they enroll a passkey. */
  add(name: string, displayName: string, areas: readonly string[]): PortalUser {
    if (!USER_ID.test(name) || name === OWNER) throw new Error(`"${name}" can't be a portal user id`);
    const clean = cleanAreas(areas);
    if (!clean.length || clean.length !== new Set(areas).size) throw new Error(`areas must be some of: ${AREAS.join(", ")}`);
    const off = clean.filter((a) => this.d.off?.includes(a));
    if (off.length) throw new Error(`not set up on this install: ${off.join(", ")}`);
    if (this.user(name)) throw new Error(`${name} is already a portal user; use portal_invite to send a new link`);
    this.d.db.prepare("INSERT INTO portal_users(name, display_name, areas, created_at, revoked_at) VALUES(?, ?, ?, ?, NULL)").run(name, displayName, JSON.stringify(clean), this.now());
    log.info("portal: user added", { target: name, areas: clean.join(",") });
    return this.user(name)!;
  }

  /** Everyone, with their areas, last sign-in and passkey count. */
  list(): PortalUserView[] {
    const rows = this.d.db.prepare("SELECT name FROM portal_users ORDER BY created_at, name").all() as { name: string }[];
    return rows.map(({ name }) => {
      const u = this.user(name)!;
      const last = this.d.db.prepare("SELECT MAX(at) AS at FROM portal_audit WHERE user = ? AND action = 'signed in'").get(name) as { at: number | null };
      return { ...u, last_sign_in: last.at, passkeys: this.d.passkeys.enrolledFor(name) };
    });
  }

  /** The enrollment link for a portal user: 24 hours, works once. */
  inviteLink(user: string): string {
    this.active(user);
    return `${this.d.baseUrl.replace(/\/$/, "")}/bot/enroll/${this.d.passkeys.enrollToken(user, INVITE_TTL)}`;
  }

  /**
   * Text the owner a fresh enrollment link to forward (never returned to the model). A revoked
   * user is let back in with the areas they had: the owner approved exactly that.
   */
  async invite(user: string): Promise<void> {
    const u = this.user(user);
    if (!u) throw new Error(`no portal user "${user}"`);
    if (u.revoked_at !== null) this.d.db.prepare("UPDATE portal_users SET revoked_at = NULL WHERE name = ?").run(user);
    const link = this.inviteLink(user);
    await this.d.text(
      `🔑 Enrollment link for ${user} (${u.display_name}). Forward it to them; it works once, within 24 hours, from a device on the tailnet. They then sign in at ${this.signInUrl}\n${link}`,
    );
    log.info("portal: invite made", { target: user });
  }

  get signInUrl(): string {
    return `${this.d.baseUrl.replace(/\/$/, "")}/bot/login`;
  }

  /** Cut a portal user off now: the row is marked revoked; sessions, passkeys and unused enrollment links go. */
  revoke(user: string): { sessions: number; passkeys: number } {
    if (!this.user(user)) throw new Error(`no portal user "${user}"`);
    this.d.db.prepare("UPDATE portal_users SET revoked_at = COALESCE(revoked_at, ?) WHERE name = ?").run(this.now(), user);
    const sessions = Number(this.d.db.prepare("DELETE FROM portal_sessions WHERE user = ?").run(user).changes);
    const passkeys = this.d.passkeys.revoke(user);
    log.info("portal: revoked", { target: user, sessions, passkeys });
    return { sessions, passkeys };
  }

  /** A new session for a user who just proved their passkey; returns the Set-Cookie value. */
  signIn(user: string): string {
    this.active(user);
    const now = this.now();
    this.d.db.prepare("DELETE FROM portal_sessions WHERE expires_at < ?").run(now);
    const token = randomBytes(32).toString("base64url");
    this.d.db.prepare("INSERT INTO portal_sessions(hash, user, created_at, expires_at) VALUES(?, ?, ?, ?)").run(hashOf(token), user, now, now + SESSION_TTL);
    return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL / 1000}`;
  }

  /**
   * The portal user a request's session belongs to, if it's live and they aren't revoked; with
   * an area, only if they have it. Never the owner. Every route asks this for its own area.
   */
  session(req: Pick<IncomingMessage, "headers">, area?: Area): string | undefined {
    const live = this.live(req);
    return live && (!area || live.areas.includes(area)) ? live.name : undefined;
  }

  private live(req: Pick<IncomingMessage, "headers">): PortalUser | undefined {
    const t = cookieToken(req);
    if (!t) return undefined;
    const r = this.d.db.prepare("SELECT user FROM portal_sessions WHERE hash = ? AND expires_at > ?").get(hashOf(t), this.now()) as { user: string } | undefined;
    const u = r && this.user(r.user);
    return u && u.revoked_at === null ? u : undefined;
  }

  /** The user's areas for the nav, in AREAS order. */
  nav(user: string): ui.NavItem[] {
    const u = this.user(user);
    return [{ key: "home", label: "Home", path: HOME }, ...(u?.areas ?? []).map((a) => ({ key: a, label: AREA_INFO[a].label, path: AREA_INFO[a].href }))];
  }

  /**
   * The pages server's guard. A request with a live session reaches BASE_PATHS and its user's
   * areas; one with a portal cookie that isn't live (revoked, expired), only BASE_PATHS. One from
   * or forwarded for a guest device's tailnet address reaches BASE_PATHS and the area paths,
   * each of which still needs a session (or the owner's signed link). Caddy sets X-Forwarded-For
   * itself; a client adding its own can only restrict itself further.
   */
  allowed(req: Pick<IncomingMessage, "headers" | "socket">, url: URL): boolean {
    const path = url.pathname;
    if (BASE_PATHS.some((p) => p.test(path))) return true;
    const inArea = (areas: readonly Area[]) => areas.some((a) => AREA_INFO[a].paths.some((p) => p.test(path)));
    if (cookieToken(req) !== undefined) {
      // The bot and ops routes open the owner's view for a signed key before looking at a
      // session, so a portal request never carries one.
      if (url.searchParams.get("k")) return false;
      const u = this.live(req);
      return !!u && inArea(u.areas);
    }
    const guests = new Set((this.d.guestIps ?? []).map((ip) => ip.toLowerCase()));
    if (!guests.size) return true;
    const h = req.headers;
    const ips = [req.socket?.remoteAddress ?? "", h["x-forwarded-for"], h["x-real-ip"]]
      .flat()
      .filter((v): v is string => !!v)
      .flatMap((v) => v.split(","))
      .map((ip) => ip.trim().replace(/^::ffff:/, "").toLowerCase());
    return !ips.some((ip) => guests.has(ip)) || PORTAL_PATHS.some((p) => p.test(path));
  }

  /**
   * The portal's own pages under /portal/: its home (the user's areas), and the briefs, library
   * and status areas. Each needs a live session with that area; anything else is a 404, as if
   * it weren't there. Read-only: only GET and HEAD.
   */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> {
    const path = url.pathname;
    const notFound = () => (req.resume(), void res.writeHead(404, headers).end("not found\n"), true);
    if (req.method !== "GET" && req.method !== "HEAD") return notFound();
    // Portal users see times in UTC only (formatTime's UTC-only mode): the owner's local city,
    // which the owner's own pages show, isn't theirs to see. Days group by UTC date here too.
    const tz = "UTC";
    // The briefs are model-written HTML: the same no-script CSP as the owner's brief pages.
    const doc = { ...headers, "Content-Security-Policy": BRIEF_CSP, "X-DNS-Prefetch-Control": "off", "Content-Type": "text/html; charset=utf-8" };
    if (/^\/portal\/?$/.test(path)) {
      const user = this.session(req);
      if (!user) return req.resume(), void res.writeHead(303, { ...headers, Location: "/bot/login" }).end(), true;
      return void res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" }).end(this.homePage(user)), true;
    }
    const brief = /^\/portal\/briefs(?:\/(\d{1,15}))?\/?$/.exec(path);
    if (brief) {
      const user = this.session(req, "briefs");
      if (!user) return notFound();
      if (!brief[1]) return void res.writeHead(200, doc).end(archivePage(this.d.db, PORTAL_LINKS, tz, url.searchParams, { items: this.nav(user), current: "briefs" })), true;
      const b = getBrief(this.d.db, Number(brief[1]));
      return b ? (void res.writeHead(200, doc).end(briefPage(b.title, b.html, AREA_INFO.briefs.href, formatTime(b.created_at, tz), briefTheme(this.d.db))), true) : notFound();
    }
    const report = /^\/portal\/library(?:\/(\d{1,15}))?\/?$/.exec(path);
    if (report) {
      if (!this.session(req, "library")) return notFound();
      if (!report[1]) return void res.writeHead(200, doc).end(reportsArchivePage(this.d.db, PORTAL_LINKS, tz, url.searchParams, this.now())), true;
      const r = getReport(this.d.db, Number(report[1]));
      return r ? (void res.writeHead(200, doc).end(reportPage(PORTAL_LINKS, r.report, r.created_at, tz)), true) : notFound();
    }
    if (/^\/portal\/status\/?$/.test(path)) {
      if (!this.session(req, "status") || !this.d.status) return notFound();
      return void res.writeHead(200, doc).end(withBackLink(this.d.status())), true;
    }
    return notFound();
  }

  private homePage(user: string): string {
    const u = this.user(user)!;
    const items = u.areas.map((a) => ({ title: ui.esc(AREA_INFO[a].label), href: AREA_INFO[a].href }));
    return ui.page({
      title: "Mormo portal",
      h1: "Portal",
      nav: { items: this.nav(user), current: "home" },
      lede: `signed in as ${ui.esc(user)} · every action is logged and sent to the owner`,
      body: ui.rows(items, "nothing here yet"),
    });
  }

  /**
   * Store what a portal user did and text it to the owner (notify). `action` and `outcome` are
   * always Mormo's own words, never text from the request or a third party.
   */
  audit(user: string, action: string, outcome: string): void {
    const at = this.now();
    const id = Number(this.d.db.prepare("INSERT INTO portal_audit(at, user, action, outcome) VALUES(?, ?, ?, ?)").run(at, user, action, outcome).lastInsertRowid);
    log.info("portal: action", { target: user, kind: action, status: outcome });
    const name = this.user(user)?.display_name ?? "unknown user";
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

/** The status page is a whole document of its own; a link home goes first in its body. */
function withBackLink(html: string): string {
  const back = ui.backLink(HOME, "← portal");
  const body = /<body\b[^>]*>/i.exec(html);
  return body ? html.slice(0, body.index + body[0].length) + back + html.slice(body.index + body[0].length) : back + html;
}
