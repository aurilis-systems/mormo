import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DB } from "./db.js";
import { log } from "./log.js";
import { escapeHtml as esc } from "./pages.js";
import * as ui from "./ui/index.js";
import { privateRequest } from "./ops.js";
import { listBriefs } from "./briefs.js";
import { listReports } from "./reports.js";
import { OWNER, type Assertion, type Passkeys, type Registration } from "./bot/passkey.js";
import { clientIp, PASSWORD_PATH, type AppPassword } from "./app-password.js";
import type { AppChat } from "./app-chat.js";
import { chatPage } from "./app-chat-page.js";
import { alertsPage, approvalsPage, inboxPage } from "./app-inbox.js";
import { FILES_PATH, type FilesPage } from "./app-files.js";
import { settingsPage, type SettingsView } from "./app-settings.js";
import { APP_LINKS, MOVED, type AppFrame, type Nav } from "./app-nav.js";
import { appPage, CHAT_PATH, pageHeaders, pwaFile, sameOrigin, type AppPageOut } from "./app-page.js";
import { web } from "./web.js";
import type { ApodSite } from "./apod.js";
import { fontFaceCss } from "./brief-font.js";
import { withPdfExport } from "./pdf-export.js";

// The owner's private app on the tailnet pages server: one login and one layout for the pages
// that so far each had their own signed link. The owner signs in once with a passkey (WebAuthn,
// the same credentials and checks as the bot dashboard's, src/bot/passkey.ts) and gets an
// HttpOnly session cookie, checked against the database on every request. Every session row
// carries a user id from the start; today only the owner can sign in.
//
// Nothing here depends on the trading bot or the Ethereum node. The sections and their tabs are in
// src/app-nav.ts. A page with its own module and signed link (?k=) is a tab too: the session opens
// it with the nav, and the signed link still opens it alone.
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

  /** Live sessions for a user, the one in `req` counted. */
  sessions(user: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM app_sessions WHERE user = ? AND expires_at > ?").get(user, this.now()) as { n: number }).n;
  }

  /** End every session for a user but the one in `req`: a lost phone, a browser left signed in. */
  signOutOthers(user: string, req: Pick<IncomingMessage, "headers">): number {
    return Number(this.db.prepare("DELETE FROM app_sessions WHERE user = ? AND hash != ?").run(user, hashOf(sessionToken(req) ?? "")).changes);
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

function scriptPage(title: string, body: string, script: string): { nonce: string; html: string } {
  const nonce = randomBytes(16).toString("base64");
  // Before signing in there is no nav.
  const page = (body: string) => ui.page({ title: `${title} · Mormo`, h1: title, kicker: title.toLowerCase(), body, css: fontFaceCss() });
  const html = page(`${body}<p id="out" class="meta"></p><script nonce="${nonce}">${web("client.js")}${script}</script>`);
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

// ── The app's pages ───────────────────────────────────────────────────────────

export interface AppLink {
  label: string;
  url: string;
  /** One line after the link. */
  note?: string;
}

/** What the app shows, each piece made by its own module; one that isn't set up is left out, and its pages say so or answer 404. */
export interface AppDeps {
  db: DB;
  tz: string;
  frame: AppFrame;
  chat?: AppChat;
  files?: FilesPage;
  ops?: { appPage: (tab: "now" | "schedule" | "system" | "log", sp: URLSearchParams, nav: Nav) => AppPageOut };
  settings?: (req: IncomingMessage) => SettingsView;
  /** Pages that open by URL only. */
  money?: () => (AppLink | undefined)[];
  baseUrl: string;
  now?: () => number;
}

/** The library's front page: the newest of each kind. */
function libraryPage(d: AppDeps, nav: Nav, now: number): AppPageOut {
  const part = (title: string, path: string, rows: () => ui.RowItem[]) => {
    let body: string;
    try {
      body = ui.rows(rows(), "none yet");
    } catch (e) {
      log.warn("app: library part unavailable", { section: title, error: String(e) });
      body = ui.empty("unknown");
    }
    return ui.heading(title, `<a href="${path}">all →</a>`) + body;
  };
  return appPage({
    title: "Library",
    nav,
    body: [
      part("Briefs", "/briefs", () => listBriefs(d.db, { max: 5 }).map((b) => ({ title: ui.esc(b.title), href: APP_LINKS.signedLink(`/briefs/${b.id}`), meta: ui.ago(b.created_at, now) }))),
      part("Reports", "/reports", () => listReports(d.db, { max: 5 }).map((r) => ({ title: ui.esc(r.title), href: APP_LINKS.signedLink(`/reports/${r.id}`), meta: `${ui.esc(r.kind)} · ${ui.ago(r.created_at, now)}` }))),
      ...(d.files ? [part("Files", FILES_PATH, () => d.files!.latest(5))] : []),
    ].join("\n"),
  });
}

function moneyPage(d: AppDeps, nav: Nav): AppPageOut {
  const items = (d.money?.() ?? []).filter((l): l is AppLink => !!l);
  return appPage({ title: "Money", nav, body: ui.rows(items.map((l) => ({ title: ui.esc(l.label), meta: l.note ? ui.esc(l.note) : undefined, href: l.url.replace(/^https?:\/\/[^/]+/, "") })), "nothing here yet") });
}

/** The page at a path, or nothing there. */
function pageAt(d: AppDeps, path: string, req: IncomingMessage, sp: URLSearchParams): AppPageOut | undefined {
  const { frame, chat } = d;
  const now = (d.now ?? Date.now)();
  const prefs = d.settings?.(req).prefs;
  switch (path) {
    case "/":
      return chatPage(frame.nav("chat"), prefs);
    case "/app/inbox":
      return inboxPage(frame.nav("inbox"), prefs);
    case "/app/inbox/approvals":
      return chat && approvalsPage(chat, sp, frame.nav("inbox", "approvals"));
    case "/app/inbox/alerts":
      return alertsPage(d.db, d.tz, sp, frame.nav("inbox", "alerts"), now);
    case "/app/ops":
      return d.ops?.appPage("now", sp, frame.nav("ops"));
    case "/app/ops/schedule":
    case "/app/ops/system":
    case "/app/ops/log": {
      const tab = path.slice("/app/ops/".length) as "schedule" | "system" | "log";
      return d.ops?.appPage(tab, sp, frame.nav("ops", tab));
    }
    case "/app/library":
      return libraryPage(d, frame.nav("library"), now);
    case FILES_PATH:
      return d.files?.page(sp, frame.nav("library", "files"));
    case "/app/settings":
      return d.settings && settingsPage(d.settings(req), frame.nav("settings"));
    case "/app/money":
      return moneyPage(d, frame.nav("money"));
    default:
      return undefined;
  }
}

/**
 * The app's routes on the pages server: "/" (the chat) and everything under /app. Register it for
 * both prefixes. Sign-in and enrollment are open, and so are the PWA's manifest and service
 * worker, which hold nothing; every other path goes through requireSession, the chat's API too.
 */
export function appRoute(auth: AppAuth, d: AppDeps) {
  const origin = new URL(d.baseUrl).origin;
  const pages = auth.requireSession(async (req, res, url, headers) => {
    const path = url.pathname.replace(/(.)\/$/, "$1");
    if (path === FILES_PATH && req.method === "POST" && d.files) {
      if (!sameOrigin(req, origin)) {
        req.resume();
        log.warn("app: refused a request from another origin", { path });
        return json(res, 403, { error: "wrong origin" });
      }
      const b = await readBody(req).catch(() => undefined);
      if (!b || typeof b !== "object") return json(res, 400, { error: "bad request" });
      const r = d.files.act(b as Record<string, unknown>);
      return json(res, r.status, r.body);
    }
    req.resume();
    if (req.method !== "GET") return void res.writeHead(404, headers).end("not found\n");
    if (MOVED[path]) return void res.writeHead(301, { ...headers, Location: MOVED[path]! + url.search }).end();
    if (path.startsWith(`${FILES_PATH}/`) && d.files) return d.files.serve(req, res, url, headers);
    const p = pageAt(d, path, req, url.searchParams);
    if (!p) return void res.writeHead(404, headers).end("not found\n");
    res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...(p.nonce ? pageHeaders(p.nonce) : {}) }).end(p.html);
  });
  const chatApi = d.chat ? auth.requireSession(d.chat.handle) : undefined;
  return async (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> => {
    const pwa = pwaFile(url.pathname);
    if (pwa) {
      req.resume();
      if (!auth.privateHost(req) || req.method !== "GET") res.writeHead(404, headers).end();
      else res.writeHead(200, { ...headers, ...pwa.headers, "Content-Type": pwa.type }).end(pwa.body);
    } else if (chatApi && url.pathname.startsWith(CHAT_PATH)) await chatApi(req, res, url, headers);
    else if (url.pathname === LOGIN_PATH || url.pathname.startsWith("/app/enroll/") || url.pathname.startsWith(PASSWORD_PATH)) await auth.handleLogin(req, res, url);
    else await pages(req, res, url, headers);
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
