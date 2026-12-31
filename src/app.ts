import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DB } from "./db.js";
import { log } from "./log.js";
import { escapeHtml as esc } from "./pages.js";
import * as ui from "./ui/index.js";
import { privateRequest } from "./ops.js";
import { countActivity } from "./activity.js";
import { listBriefs } from "./briefs.js";
import { listReports } from "./reports.js";
import { timedOut } from "./changes.js";
import { dayStart } from "./usage.js";
import { formatTime, partsIn } from "./time.js";
import type { SelfEdit, ShipStatus } from "./selfedit.js";
import { OWNER, type Assertion, type Passkeys, type Registration } from "./bot/passkey.js";
import { clientIp, PASSWORD_PATH, type AppPassword } from "./app-password.js";
import { CHAT_PATH, PWA_HEAD, panelCss, pwaFile, type AppChat } from "./app-chat.js";
import type { ApodSite } from "./apod.js";
import { fontFaceCss } from "./brief-font.js";
import { withPdfExport } from "./pdf-export.js";

// The owner's private app on the tailnet pages server: one login and one layout for the pages
// that so far each had their own signed link. The owner signs in once with a passkey (WebAuthn,
// the same credentials and checks as the bot dashboard's, src/bot/passkey.ts) and gets an
// HttpOnly session cookie, checked against the database on every request. Every session row
// carries a user id from the start; today only the owner can sign in.
//
// Nothing here depends on the trading bot or the Ethereum node. The old per-page signed links
// (?k=) are separate routes and keep working exactly as before; the app's sections link to
// them, or show the page itself where a section has only one.
//
// requireSession() is the one auth middleware: every app page goes through it. On top of the
// pages server's tailnet-peer check it needs the private host (privateRequest, as the ops page),
// and a portal user (src/portal.ts) never gets here: the portal guard answers 403 for any path
// outside PORTAL_PATHS.
//
// The owner can also sign in with a username and password (src/app-password.ts) when a passkey
// won't work. Those sessions are the same cookie, marked as password sessions so a new password
// can end them without signing out the passkey ones.

export const APP_COOKIE = "mormo_session";
/** Long, so the phone signs in about once a month. */
export const APP_SESSION_TTL = 30 * 86400_000;
/** The challenge purpose for signing in; never a bot action, so a bot challenge can't sign in. */
export const LOGIN_PURPOSE = "app_login";
export const LOGIN_PATH = "/app/login";
const MAX_BODY = 16 * 1024;

export const APP_SCHEMA = `
-- Only a hash of each session token is kept, like the portal's.
CREATE TABLE IF NOT EXISTS app_sessions (
  hash TEXT PRIMARY KEY,
  user TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  method TEXT NOT NULL DEFAULT 'passkey'
);
`;

export type SignInMethod = "passkey" | "password";

const hashOf = (t: string) => createHash("sha256").update(t).digest("hex");

export function sessionToken(req: Pick<IncomingMessage, "headers">): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === APP_COOKIE) return v.join("=");
  }
  return undefined;
}

export type AppRoute = (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>, user: string) => Promise<void> | void;

export class AppAuth {
  constructor(
    private db: DB,
    private passkeys: Passkeys,
    private baseUrl: string,
    private now: () => number = Date.now,
    /** Password sign-in, when main sets it up; without it the login page is passkey-only. */
    readonly password?: AppPassword,
  ) {
    db.exec(APP_SCHEMA);
    // Databases from before password sign-in: every session there was a passkey's.
    const cols = db.prepare("PRAGMA table_info(app_sessions)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "method")) db.exec("ALTER TABLE app_sessions ADD COLUMN method TEXT NOT NULL DEFAULT 'passkey'");
  }

  /** A new session for a user who just proved their passkey or password; returns the Set-Cookie value. */
  signIn(user: string, method: SignInMethod = "passkey"): string {
    const now = this.now();
    this.db.prepare("DELETE FROM app_sessions WHERE expires_at < ?").run(now);
    const token = randomBytes(32).toString("base64url");
    this.db.prepare("INSERT INTO app_sessions(hash, user, created_at, expires_at, method) VALUES(?, ?, ?, ?, ?)").run(hashOf(token), user, now, now + APP_SESSION_TTL, method);
    // Lax, not Strict: opening the app from a link in the chat is a cross-site navigation, and
    // the app's pages are read-only GETs. Sign-in itself never relies on the cookie.
    return `${APP_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${APP_SESSION_TTL / 1000}`;
  }

  /** Whose live session a request carries. Only the owner's, for now. */
  session(req: Pick<IncomingMessage, "headers">): string | undefined {
    const t = sessionToken(req);
    if (!t) return undefined;
    const r = this.db.prepare("SELECT user FROM app_sessions WHERE hash = ? AND expires_at > ?").get(hashOf(t), this.now()) as { user: string } | undefined;
    return r?.user === OWNER ? r.user : undefined;
  }

  /** Whether a request came over the tailnet to the private host (privateRequest, as every app page). */
  privateHost(req: IncomingMessage): boolean {
    return privateRequest(req, this.baseUrl);
  }

  /** End every session (all devices) for a user. */
  signOutAll(user: string): number {
    return Number(this.db.prepare("DELETE FROM app_sessions WHERE user = ?").run(user).changes);
  }

  /** End every password session for a user; passkey sessions stay. */
  signOutPasswords(user: string): number {
    return Number(this.db.prepare("DELETE FROM app_sessions WHERE user = ? AND method = 'password'").run(user).changes);
  }

  /** A one-time link to register the owner's passkey for the app (15 minutes). */
  enrollLink(): string {
    return `${this.baseUrl.replace(/\/$/, "")}/app/enroll/${this.passkeys.enrollToken(OWNER)}`;
  }

  /**
   * The auth middleware. Off the private host: 404, as if the app weren't there. Without a live
   * session: GETs go to the sign-in page, anything else gets 401.
   */
  requireSession(handler: AppRoute) {
    return async (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<void> => {
      if (!privateRequest(req, this.baseUrl)) {
        req.resume();
        return void res.writeHead(404, headers).end();
      }
      const user = this.session(req);
      if (!user) {
        req.resume();
        if (req.method === "GET" || req.method === "HEAD") return void res.writeHead(303, { ...headers, Location: LOGIN_PATH }).end();
        return void res.writeHead(401, headers).end();
      }
      await handler(req, res, url, headers, user);
    };
  }

  /** Sign-in, passkey enrollment and the set-password link, the only app paths open without a session. */
  async handleLogin(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!privateRequest(req, this.baseUrl)) {
      req.resume();
      return void res.writeHead(404, scriptHeaders()).end();
    }
    try {
      if (url.pathname === LOGIN_PATH) {
        if (req.method === "GET") return sendScriptPage(res, loginPage(this.passkeys.enrolled > 0, !!this.password?.available()));
        const b = (await readBody(req)) as { step?: string; challenge?: string; assertion?: Assertion; username?: unknown; password?: unknown };
        if (b.step === "password") {
          if (!this.password || typeof b.username !== "string" || typeof b.password !== "string") return json(res, 400, { error: "bad request" });
          const r = await this.password.login(b.username, b.password, clientIp(req));
          // The same answer for a wrong username, a wrong password, no password set or turned off.
          if (!r.ok) return json(res, r.limited ? 429 : 401, { error: r.limited ? "too many attempts; try again later" : "wrong username or password" });
          res.writeHead(200, { ...scriptHeaders(), "Content-Type": "application/json", "Set-Cookie": this.signIn(OWNER, "password") }).end(JSON.stringify({ ok: true }));
          return;
        }
        if (b.step === "begin") return json(res, 200, { challenge: this.passkeys.challenge(LOGIN_PURPOSE), rpId: this.passkeys.rpId, ids: this.passkeys.credentialIds(OWNER) });
        if (b.step === "finish" && b.challenge && b.assertion) {
          // verify() refuses anyone's passkey but the owner's; the purpose must be a sign-in.
          if (this.passkeys.verify(b.challenge, b.assertion, OWNER) !== LOGIN_PURPOSE) return json(res, 403, { error: "not a sign-in" });
          log.info("app: signed in", { target: OWNER });
          res.writeHead(200, { ...scriptHeaders(), "Content-Type": "application/json", "Set-Cookie": this.signIn(OWNER) }).end(JSON.stringify({ ok: true }));
          return;
        }
        return json(res, 400, { error: "bad request" });
      }
      const enroll = /^\/app\/enroll\/([A-Za-z0-9_-]{43})$/.exec(url.pathname);
      if (enroll) {
        const token = enroll[1]!;
        // Only the owner's enrollment links work here; a portal user's goes through /bot/enroll.
        if (req.method === "GET") {
          if (this.passkeys.enrollUser(token) !== OWNER) return void res.writeHead(410, { ...scriptHeaders(), "Content-Type": "text/plain" }).end("This link has expired or was used. Ask Mormo for a new one.");
          return sendScriptPage(res, enrollPage(token));
        }
        const b = (await readBody(req)) as { step?: string; challenge?: string; registration?: Registration };
        if (b.step === "begin") {
          if (this.passkeys.enrollUser(token) !== OWNER) return json(res, 410, { error: "link expired or used" });
          const challenge = this.passkeys.registrationChallenge(token);
          if (!challenge) return json(res, 410, { error: "link expired or used" });
          return json(res, 200, { challenge, rpId: this.passkeys.rpId });
        }
        if (b.step === "finish" && b.challenge && b.registration) {
          this.passkeys.register(b.challenge, b.registration);
          log.info("app: passkey registered", { target: OWNER });
          return json(res, 200, { ok: true });
        }
        return json(res, 400, { error: "bad request" });
      }
      if (url.pathname.startsWith(PASSWORD_PATH) && this.password) return await this.password.handle(req, res, url);
      req.resume();
      res.writeHead(404, scriptHeaders()).end();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.warn("app: sign-in request failed", { path: url.pathname, error: msg.slice(0, 200) });
      if (!res.headersSent) json(res, 400, { error: msg.slice(0, 200) });
    }
  }
}

// ── Sign-in pages: with home's chat panel, the only app pages with a script, allowed by nonce ──

function scriptHeaders(nonce?: string): Record<string, string> {
  return {
    "Content-Security-Policy": `default-src 'none'; ${nonce ? `script-src 'nonce-${nonce}'; ` : ""}style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow",
  };
}

function json(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { ...scriptHeaders(), "Content-Type": "application/json" }).end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_BODY) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function sendScriptPage(res: ServerResponse, p: { nonce: string; html: string }): void {
  res.writeHead(200, { ...scriptHeaders(p.nonce), "Content-Type": "text/html; charset=utf-8" }).end(p.html);
}

const CLIENT = `
const b64u=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const unb=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
async function post(u,b){const r=await fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});const j=await r.json();if(!r.ok)throw new Error(j.error||r.status);return j;}
function say(t){document.getElementById('out').textContent=t;}`;

function scriptPage(title: string, body: string, script: string): { nonce: string; html: string } {
  const nonce = randomBytes(16).toString("base64");
  const html = layout(title, "", `${body}<p id="out" class="meta"></p><script nonce="${nonce}">${CLIENT}${script}</script>`, { nav: false });
  return { nonce, html };
}

// Labelled fields with autocomplete hints, so the iOS password manager fills them. Submitted by
// the script (the page's CSP allows no form posts); 16px text keeps Safari from zooming in.
const FIELD = `style="display:block;width:100%;box-sizing:border-box;font-size:16px;padding:8px;margin:4px 0 12px"`;
const PASSWORD_FORM = `<details><summary>Use password instead</summary><form id="pwf" autocomplete="on">
<label>Username<input name="username" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required ${FIELD}></label>
<label>Password<input type="password" name="password" autocomplete="current-password" required ${FIELD}></label>
<button type="submit">Sign in with password</button></form></details>`;

function loginPage(enrolled: boolean, password: boolean): { nonce: string; html: string } {
  const body =
    (enrolled
      ? `<p>Sign in with your passkey.</p><button id="go">Sign in</button>`
      : `<p>No passkey is registered yet. Ask Mormo for an app passkey link, open it on this phone, then come back here.</p><button id="go">Sign in</button>`) + (password ? PASSWORD_FORM : "");
  return scriptPage(
    "Sign in",
    body,
    `
const f=document.getElementById('pwf');
if(f)f.onsubmit=async(e)=>{e.preventDefault();try{
 await post(${JSON.stringify(LOGIN_PATH)},{step:'password',username:f.elements.username.value,password:f.elements.password.value});
 location.href='/';}catch(e){say('Failed: '+e.message);}};
document.getElementById('go').onclick=async()=>{try{
 const c=await post(${JSON.stringify(LOGIN_PATH)},{step:'begin'});
 const cr=await navigator.credentials.get({publicKey:{challenge:unb(c.challenge),rpId:c.rpId,allowCredentials:c.ids.map(i=>({type:'public-key',id:unb(i)})),userVerification:'required',timeout:60000}});
 await post(${JSON.stringify(LOGIN_PATH)},{step:'finish',challenge:c.challenge,assertion:{id:cr.id,clientDataJSON:b64u(cr.response.clientDataJSON),authenticatorData:b64u(cr.response.authenticatorData),signature:b64u(cr.response.signature)}});
 location.href='/';}catch(e){say('Failed: '+e.message);}};`,
  );
}

function enrollPage(token: string): { nonce: string; html: string } {
  const path = `/app/enroll/${token}`;
  return scriptPage(
    "Register passkey",
    `<p>Register a passkey (Face ID, Touch ID or a security key) to sign in to Mormo. This link works once.</p><button id="go">Register passkey</button>`,
    `
document.getElementById('go').onclick=async()=>{try{
 const c=await post(${JSON.stringify(path)},{step:'begin'});
 const cr=await navigator.credentials.create({publicKey:{challenge:unb(c.challenge),rp:{id:c.rpId,name:'Mormo'},user:{id:crypto.getRandomValues(new Uint8Array(16)),name:'owner',displayName:'owner'},pubKeyCredParams:[{type:'public-key',alg:-7},{type:'public-key',alg:-8},{type:'public-key',alg:-257}],authenticatorSelection:{userVerification:'required',residentKey:'preferred'},attestation:'none',timeout:120000}});
 const pk=cr.response.getPublicKey();if(!pk)throw new Error('this browser does not expose the public key');
 await post(${JSON.stringify(path)},{step:'finish',challenge:c.challenge,registration:{id:cr.id,clientDataJSON:b64u(cr.response.clientDataJSON),authenticatorData:b64u(cr.response.getAuthenticatorData()),publicKey:b64u(pk),alg:cr.response.getPublicKeyAlgorithm()}});
 say('Passkey registered.');location.href=${JSON.stringify(LOGIN_PATH)};}catch(e){say('Failed: '+e.message);}};`,
  );
}

// ── The shared layout ─────────────────────────────────────────────────────────

export const SECTIONS = [
  { key: "home", label: "home", path: "/" },
  { key: "work", label: "work", path: "/app/work" },
  { key: "ops", label: "ops", path: "/app/work/ops" },
  { key: "library", label: "library", path: "/app/library" },
  { key: "money", label: "money", path: "/app/money" },
] as const;
export type SectionKey = (typeof SECTIONS)[number]["key"];

/**
 * The top-level areas, in nav order. "calendar" holds its place for the Calendar tab a later
 * build adds: it shows once SECTIONS has it. Ops sits under work (PARENT); the owner took money
 * out of the nav, and it still opens by its URL. Chat is the panel on home (src/app-chat.ts).
 */
export const NAV_ORDER = ["home", "calendar", "work", "library"] as const;
export const NAV: readonly ui.NavItem[] = NAV_ORDER.flatMap((k) => SECTIONS.filter((s) => s.key === k));

/** The nav item a page under another area marks as current. */
export const PARENT: Partial<Record<SectionKey, SectionKey>> = { ops: "work" };

/**
 * App paths that moved, and where they went: an old bookmark or home-screen link still lands.
 * /app/ops became /app/work/ops when ops went under work; /app/chat is the chat on home.
 */
export const MOVED: Record<string, string> = { "/app/ops": "/app/work/ops", "/app/chat": "/" };

/** Every app page, in one frame (src/ui): the nav on top (except on sign-in), then the page. */
export function layout(title: string, current: SectionKey | "", body: string, opts: { nav?: boolean; items?: readonly ui.NavItem[]; head?: string; css?: string } = {}): string {
  return ui.page({ title: `${title} · Mormo`, h1: title, kicker: current || title.toLowerCase(), nav: opts.nav === false ? undefined : { items: opts.items ?? NAV, current: (current && PARENT[current]) || current }, body, head: opts.head, css: fontFaceCss() + (opts.css ?? "") });
}

// ── Sections: the page itself when there's one, a short index when there are several ──

export interface AppLink {
  label: string;
  url: string;
  /** One line of live information after the link ("1 building, last shipped #70 at …"). */
  note?: string;
  /**
   * The page rendered in place at /app/<section>, behind the session and with the app's nav, for
   * a section where it's the only page. Without it, such a section redirects to the url.
   */
  render?: (sp: URLSearchParams, nav: NonNullable<ui.PageOpts["nav"]>) => string;
}

/** Links each section shows; undefined when the thing behind it isn't set up (no bot without the node). */
export type SectionLinks = Record<SectionKey, () => (AppLink | undefined)[]>;

// Links within the pages server go out as paths: the page is already on the right host.
const rel = (url: string) => url.replace(/^https?:\/\/[^/]+/, "");

/**
 * What a section shows. A page whose only content is one link is a click wasted, so a section
 * with a single page renders it in place or redirects to it, and only a section with several
 * pages (or none set up) gets an index. Home is always the overview.
 */
export type SectionView = { kind: "index"; links: AppLink[] } | { kind: "render"; link: AppLink } | { kind: "redirect"; url: string };

export function sectionView(key: SectionKey, links: (AppLink | undefined)[]): SectionView {
  const items = links.filter((l): l is AppLink => !!l);
  if (key === "home" || items.length !== 1) return { kind: "index", links: items };
  const only = items[0]!;
  return only.render ? { kind: "render", link: only } : { kind: "redirect", url: rel(only.url) };
}

export function sectionPage(key: SectionKey, links: (AppLink | undefined)[], nav: readonly ui.NavItem[] = NAV, extra: { before?: string; head?: string; css?: string } = {}): string {
  const title = SECTIONS.find((s) => s.key === key)!.label;
  const items = links.filter((l): l is AppLink => !!l);
  // A plain list of links, each with its live line after it.
  const body = ui.rows(items.map((l) => ({ title: esc(l.label), meta: l.note ? esc(l.note) : undefined, href: rel(l.url) })), "nothing here yet");
  return layout(title[0]!.toUpperCase() + title.slice(1), key, (extra.before ?? "") + body, { items: nav, head: extra.head, css: extra.css });
}

/**
 * The app's routes on the pages server: "/" (home) and everything under /app. Register it for
 * both prefixes. Sign-in and enrollment are open; every other page goes through requireSession.
 * With `chat`, home opens with the chat panel (src/app-chat.ts), its API is under /app/chat/
 * (behind the session too), and the PWA's manifest and service worker are served.
 */
export function appRoute(auth: AppAuth, links: SectionLinks, chat?: AppChat) {
  const nav = NAV;
  const sections = auth.requireSession((req, res, url, headers) => {
    const path = url.pathname.replace(/(.)\/$/, "$1");
    req.resume();
    if (MOVED[path] && req.method === "GET") return void res.writeHead(301, { ...headers, Location: MOVED[path]! + url.search }).end();
    const key = SECTIONS.find((s) => s.path === path)?.key;
    if (!key || req.method !== "GET") return void res.writeHead(404, headers).end("not found\n");
    const list = links[key]();
    const v = sectionView(key, list);
    const html = { ...headers, "Content-Type": "text/html; charset=utf-8" };
    if (v.kind === "redirect") return void res.writeHead(303, { ...headers, Location: v.url }).end();
    if (v.kind === "render") return void res.writeHead(200, html).end(v.link.render!(url.searchParams, { items: nav, current: PARENT[key] ?? key }));
    if (key === "home" && chat) {
      // The one section page with a script: the chat panel's, by nonce.
      const p = chat.panel(CLIENT);
      return void res.writeHead(200, { ...html, ...chat.pageHeaders(p.nonce) }).end(sectionPage(key, list, nav, { before: `${p.html}<h2>Links</h2>`, head: PWA_HEAD, css: panelCss() }));
    }
    res.writeHead(200, html).end(sectionPage(key, list, nav));
  });
  const chatApi = chat ? auth.requireSession(chat.handle) : undefined;
  return async (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> => {
    const pwa = chat ? pwaFile(url.pathname) : undefined;
    if (pwa) {
      req.resume();
      if (!auth.privateHost(req) || req.method !== "GET") res.writeHead(404, headers).end();
      else res.writeHead(200, { ...headers, ...pwa.headers, "Content-Type": pwa.type }).end(pwa.body);
    } else if (chatApi && url.pathname.startsWith(CHAT_PATH)) await chatApi(req, res, url, headers);
    else if (url.pathname === LOGIN_PATH || url.pathname.startsWith("/app/enroll/") || url.pathname.startsWith(PASSWORD_PATH)) await auth.handleLogin(req, res, url);
    else await sections(req, res, url, headers);
    return true;
  };
}

/**
 * The APOD page (src/apod.ts) at /apod on the private app, so the owner can see it over the
 * tailnet before the public host serves it. The same ApodSite as the public listener, so the
 * same render and NASA cache. Its paths have the same shape on both hosts, so prev/next and the
 * image proxy stay on this one. Only this copy gets the Export PDF button. Behind the session like
 * every app page. Register it for "/apod".
 */
export function apodRoute(auth: AppAuth, site: ApodSite) {
  const page = auth.requireSession(async (req, res, url, headers) => {
    req.resume();
    if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { ...headers, Allow: "GET, HEAD" }).end();
    const r = await site.handle(url.pathname);
    // The page's own stricter CSP stands; its public max-age doesn't: this copy sits behind a session.
    const p = r.data && withPdfExport(String(r.body), r.headers["Content-Security-Policy"]!, { kind: "apod", title: r.data.title, date: r.data.date });
    const h = { ...r.headers, ...(p ? { "Content-Security-Policy": p.csp } : {}), "Cache-Control": headers["Cache-Control"] ?? "no-store" };
    res.writeHead(r.status, h).end(req.method === "HEAD" ? undefined : (p?.html ?? r.body));
  });
  return async (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> => {
    await page(req, res, url, headers);
    return true;
  };
}

// ── Live lines for the section indexes ────────────────────────────────────────
// Read on every load from the same tables the pages behind them use, and cheap. Each holds
// counts, numbers and times; a title in one is escaped by sectionPage like any note. One that
// fails is left out, so the rest of the index still loads.

function live(name: string, fn: () => string | undefined): string | undefined {
  try {
    return fn();
  } catch (e) {
    log.warn("app: live line unavailable", { section: name, error: String(e) });
    return undefined;
  }
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Sat Nov 28". */
const shortDay = (at: number, tz: string) => {
  const p = partsIn(at, tz);
  return `${DAYS[p.weekday]} ${MONTHS[p.month - 1]} ${p.day}`;
};

/** "1 building, last shipped #70 at 2026-11-28 15:43 UTC (07:43 San Diego, local)". */
export function selfEditsNote(se: Pick<SelfEdit, "available" | "jobs" | "shipped">, db: DB, tz: string): string | undefined {
  return live("self-edits", () => {
    if (!se.available) return "not set up on this server";
    const jobs = se.jobs();
    // A build the watcher timed out isn't building any more, as on the ops page.
    const building = jobs.filter((j) => j.status === "building" && !timedOut(db, j.id)).length;
    const last = jobs
      .map((j) => se.shipped(j.id))
      .filter((s): s is ShipStatus => s?.status === "shipped")
      .sort((a, b) => b.at - a.at)[0];
    // Ship times are written in seconds or milliseconds.
    const shipped = last ? `last shipped #${last.id} at ${formatTime(last.at < 1e12 ? last.at * 1000 : last.at, tz)}` : "nothing shipped yet";
    return `${building ? `${building} building` : "none building"}, ${shipped}`;
  });
}

/** "12 approvals today". */
export function activityNote(db: DB, now: number, tz: string): string | undefined {
  return live("activity", () => {
    const n = countActivity(db, { since: dayStart(now, tz) });
    return `${n} approval${n === 1 ? "" : "s"} today`;
  });
}

/** "latest Sat Nov 28 morning". */
export function briefsNote(db: DB, tz: string): string | undefined {
  return live("briefs", () => {
    const b = listBriefs(db, { max: 1 })[0];
    if (!b) return "none yet";
    return `latest ${shortDay(b.created_at, tz)} ${b.kind === "other" ? b.title : b.kind}`;
  });
}

/** "latest Sat Nov 28: Weather for Saturday". */
export function reportsNote(db: DB, tz: string): string | undefined {
  return live("reports", () => {
    const r = listReports(db, { max: 1 })[0];
    return r ? `latest ${shortDay(r.created_at, tz)}: ${r.title}` : "none yet";
  });
}
