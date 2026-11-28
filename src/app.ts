import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DB } from "./db.js";
import { log } from "./log.js";
import { escapeHtml as esc } from "./pages.js";
import * as ui from "./ui/index.js";
import { privateRequest } from "./ops.js";
import { OWNER, type Assertion, type Passkeys, type Registration } from "./bot/passkey.js";

// The owner's private app on the tailnet pages server: one login and one layout for the pages
// that so far each had their own signed link. The owner signs in once with a passkey (WebAuthn,
// the same credentials and checks as the bot dashboard's, src/bot/passkey.ts) and gets an
// HttpOnly session cookie, checked against the database on every request. Every session row
// carries a user id from the start; today only the owner can sign in.
//
// Nothing here depends on the trading bot or the Ethereum node. The old per-page signed links
// (?k=) are separate routes and keep working exactly as before; the app's pages link to them.
//
// requireSession() is the one auth middleware: every app page goes through it. On top of the
// pages server's tailnet-peer check it needs the private host (privateRequest, as the ops page),
// and a portal user (src/portal.ts) never gets here: the portal guard answers 403 for any path
// outside PORTAL_PATHS.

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
  expires_at INTEGER NOT NULL
);
`;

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
  ) {
    db.exec(APP_SCHEMA);
  }

  /** A new session for a user who just proved their passkey; returns the Set-Cookie value. */
  signIn(user: string): string {
    const now = this.now();
    this.db.prepare("DELETE FROM app_sessions WHERE expires_at < ?").run(now);
    const token = randomBytes(32).toString("base64url");
    this.db.prepare("INSERT INTO app_sessions(hash, user, created_at, expires_at) VALUES(?, ?, ?, ?)").run(hashOf(token), user, now, now + APP_SESSION_TTL);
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

  /** End every session (all devices) for a user. */
  signOutAll(user: string): number {
    return Number(this.db.prepare("DELETE FROM app_sessions WHERE user = ?").run(user).changes);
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

  /** Sign-in and passkey enrollment, the only app paths open without a session. */
  async handleLogin(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!privateRequest(req, this.baseUrl)) {
      req.resume();
      return void res.writeHead(404, scriptHeaders()).end();
    }
    try {
      if (url.pathname === LOGIN_PATH) {
        if (req.method === "GET") return sendScriptPage(res, loginPage(this.passkeys.enrolled > 0));
        const b = (await readBody(req)) as { step?: string; challenge?: string; assertion?: Assertion };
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
      req.resume();
      res.writeHead(404, scriptHeaders()).end();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.warn("app: sign-in request failed", { path: url.pathname, error: msg.slice(0, 200) });
      if (!res.headersSent) json(res, 400, { error: msg.slice(0, 200) });
    }
  }
}

// ── Sign-in pages: the only app pages with a script, allowed by nonce ─────────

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

function loginPage(enrolled: boolean): { nonce: string; html: string } {
  const body = enrolled
    ? `<p>Sign in with your passkey.</p><button id="go">Sign in</button>`
    : `<p>No passkey is registered yet. Ask Mormo for an app passkey link, open it on this phone, then come back here.</p><button id="go">Sign in</button>`;
  return scriptPage(
    "Sign in",
    body,
    `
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
  { key: "ops", label: "ops", path: "/app/ops" },
  { key: "work", label: "work", path: "/app/work" },
  { key: "library", label: "library", path: "/app/library" },
  { key: "money", label: "money", path: "/app/money" },
] as const;
export type SectionKey = (typeof SECTIONS)[number]["key"];

/** Every app page, in one frame (src/ui): the nav on top (except on sign-in), then the page. */
export function layout(title: string, current: SectionKey | "", body: string, opts: { nav?: boolean } = {}): string {
  return ui.page({ title: `${title} · Mormo`, h1: title, kicker: current || title.toLowerCase(), nav: opts.nav === false ? undefined : { items: SECTIONS, current }, body });
}

// ── Section stubs: links to the existing pages until each section gets its own content ──

export interface AppLink {
  label: string;
  url: string;
  note?: string;
}

/** Links each section shows; undefined when the thing behind it isn't set up (no bot without the node). */
export type SectionLinks = Record<SectionKey, () => (AppLink | undefined)[]>;

// Links within the pages server go out as paths: the page is already on the right host.
const rel = (url: string) => url.replace(/^https?:\/\/[^/]+/, "");

export function sectionPage(key: SectionKey, links: (AppLink | undefined)[]): string {
  const title = SECTIONS.find((s) => s.key === key)!.label;
  const items = links.filter((l): l is AppLink => !!l);
  // One row per link: the label left, its note as mono meta on the right, the whole row one tap target.
  const body = ui.rows(items.map((l) => ({ title: esc(l.label), meta: l.note ? esc(l.note) : undefined, href: rel(l.url) })), "nothing here yet");
  return layout(title[0]!.toUpperCase() + title.slice(1), key, body);
}

/**
 * The app's routes on the pages server: "/" (home) and everything under /app. Register it for
 * both prefixes. Sign-in and enrollment are open; every other page goes through requireSession.
 */
export function appRoute(auth: AppAuth, links: SectionLinks) {
  const sections = auth.requireSession((req, res, url, headers) => {
    const key = url.pathname === "/" ? "home" : SECTIONS.find((s) => s.path === url.pathname.replace(/\/$/, ""))?.key;
    req.resume();
    if (!key || req.method !== "GET") return void res.writeHead(404, headers).end("not found\n");
    res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" }).end(sectionPage(key, links[key]()));
  });
  return async (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> => {
    if (url.pathname === LOGIN_PATH || url.pathname.startsWith("/app/enroll/")) await auth.handleLogin(req, res, url);
    else await sections(req, res, url, headers);
    return true;
  };
}
