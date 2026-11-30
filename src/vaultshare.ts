import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AlertInput } from "./alerts/alerts.js";
import { log } from "./log.js";
import { escapeHtml as esc, type Pages } from "./pages.js";
import { formatTime } from "./time.js";

// Vault share: the owner hands a portal user a small piece of key material (a test wallet's
// private key) without Mormo, the server or a log ever holding it in the clear.
//
// The owner's page (/vault-share/, a signed tailnet link like the other private pages) encrypts
// in the browser with WebCrypto: AES-256-GCM under a random key, or under a key derived from a
// passphrase (PBKDF2-SHA256, PBKDF2_ITERATIONS). Only ciphertext, IV, salt, label, expiry and a
// hash of the ciphertext are uploaded. The random key rides in the link's fragment (after #),
// which browsers never send, so it reaches neither this server nor Caddy's logs; a passphrase
// goes to the recipient some other way.
//
// The recipient opens the link in their portal (/portal/vault/, passkey session required, and
// only shares addressed to them), fetches the ciphertext and decrypts it in their browser.
// Default is view-once: the ciphertext is deleted as it's served. The owner can revoke early,
// sees a log of every event, and gets a notify alert when a share is opened or expires unopened.
// A sweep deletes whatever has expired.
//
// The store is its own SQLite file under home/vaultshare, outside mormo.db and the folders the
// nightly backup takes, so no backup ever holds a ciphertext; secure_delete overwrites the pages
// a deleted ciphertext used. No tool returns anything from here but the owner page's link.
export const OWNER_PATH = "/vault-share/";
export const PORTAL_PATH = "/portal/vault/";
/** Plaintext limit, checked in the browser (the server only ever sees ciphertext). */
export const MAX_PLAINTEXT = 64 * 1024;
/** The plaintext is wrapped as JSON with a file's bytes in base64 (4/3), plus the name and the GCM tag. */
export const MAX_CIPHERTEXT = Math.ceil(MAX_PLAINTEXT / 3) * 4 + 2048;
const MAX_BODY = Math.ceil(MAX_CIPHERTEXT / 3) * 4 + 4096;
export const DEFAULT_TTL_HOURS = 24;
export const MAX_TTL_HOURS = 7 * 24;
/** OWASP's 2023 figure for PBKDF2-HMAC-SHA256. */
export const PBKDF2_ITERATIONS = 600_000;
const MIN_PASSPHRASE = 12;
/** How long ended shares' rows (no ciphertext left) and their log stay for the owner's page. */
const KEEP_ENDED = 90 * 24 * 3600_000;

export const VAULT_SHARE_SCHEMA = `
-- ciphertext is NULL once a share has been opened (view-once), expired or revoked.
CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  recipient TEXT NOT NULL,
  label TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('link','passphrase')),
  view_once INTEGER NOT NULL,
  ciphertext BLOB,
  iv BLOB NOT NULL,
  salt BLOB,
  iterations INTEGER,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live','opened','expired','revoked')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  opened_at INTEGER,
  ended_at INTEGER
);
CREATE TABLE IF NOT EXISTS share_log (
  id INTEGER PRIMARY KEY,
  share_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('created','opened','expired','revoked')),
  who TEXT NOT NULL
);
`;

/**
 * The browser side, in one place: the owner's page encrypts with it and the recipient's page
 * decrypts with it, and the tests run this same text under Node's WebCrypto.
 */
export const CLIENT_CRYPTO = `
const VS_ITER=${PBKDF2_ITERATIONS};
function b64u(b){b=new Uint8Array(b);let s='';for(let i=0;i<b.length;i+=8192)s+=String.fromCharCode.apply(null,b.subarray(i,i+8192));return btoa(s).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');}
function unb(s){return Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));}
async function vsDerive(pass,salt,iter){const base=await crypto.subtle.importKey('raw',new TextEncoder().encode(pass),'PBKDF2',false,['deriveKey']);return crypto.subtle.deriveKey({name:'PBKDF2',salt,iterations:iter,hash:'SHA-256'},base,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);}
function vsPack(o){return new TextEncoder().encode(JSON.stringify(o));}
function vsUnpack(b){return JSON.parse(new TextDecoder().decode(b));}
async function vsEncrypt(bytes,passphrase){
 const iv=crypto.getRandomValues(new Uint8Array(12));let key,raw=null,salt=null;
 if(passphrase){salt=crypto.getRandomValues(new Uint8Array(16));key=await vsDerive(passphrase,salt,VS_ITER);}
 else{raw=crypto.getRandomValues(new Uint8Array(32));key=await crypto.subtle.importKey('raw',raw,'AES-GCM',false,['encrypt']);}
 const ct=await crypto.subtle.encrypt({name:'AES-GCM',iv},key,bytes);
 return {ciphertext:b64u(ct),iv:b64u(iv),salt:salt&&b64u(salt),iterations:salt?VS_ITER:null,key:raw&&b64u(raw)};}
async function vsDecrypt(s,secret){
 const key=s.salt?await vsDerive(secret,unb(s.salt),s.iterations):await crypto.subtle.importKey('raw',unb(secret),'AES-GCM',false,['decrypt']);
 return new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:unb(s.iv)},key,unb(s.ciphertext)));}
async function post(u,b){const r=await fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||String(r.status));return j;}
function say(t){document.getElementById('out').textContent=t;}`;

export interface VaultShareDeps {
  home: string;
  pages: Pick<Pages, "checkSigned" | "signedLink">;
  /** The portal user a request's passkey session belongs to (Portal.session). */
  session: (req: IncomingMessage) => string | undefined;
  /** Who a share may be addressed to: the active portal users, read from portal_users (data, not code). */
  recipients: () => string[];
  /** Whether a portal user is active (not revoked) with a passkey enrolled; shares go only to them. */
  enrolled: (user: string) => boolean;
  alert: (a: AlertInput) => Promise<unknown>;
  now?: () => number;
  /** The owner's zone, for the owner's page only. Recipients' pages show UTC, so they never see the owner's city. */
  tz?: string;
}

export interface ShareRow {
  id: string;
  recipient: string;
  label: string;
  mode: "link" | "passphrase";
  view_once: number;
  sha256: string;
  bytes: number;
  status: "live" | "opened" | "expired" | "revoked";
  created_at: number;
  expires_at: number;
  opened_at: number | null;
  ended_at: number | null;
}

export interface CreateInput {
  recipient?: unknown;
  label?: unknown;
  hours?: unknown;
  mode?: unknown;
  view_once?: unknown;
  ciphertext?: unknown;
  iv?: unknown;
  salt?: unknown;
  iterations?: unknown;
}

class Refused extends Error {
  constructor(public code: number, message: string) {
    super(message);
  }
}

/** Base64url of exactly `len` bytes (or at most `max`), else a refusal naming the field. */
function bytesOf(v: unknown, field: string, o: { len?: number; max?: number }): Buffer {
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]*$/.test(v)) throw new Refused(400, `${field} must be base64url`);
  const b = Buffer.from(v, "base64url");
  if (o.len !== undefined && b.length !== o.len) throw new Refused(400, `${field} must be ${o.len} bytes`);
  if (o.max !== undefined && (b.length === 0 || b.length > o.max)) throw new Refused(413, `${field} must be 1-${o.max} bytes`);
  return b;
}

/** Labels appear in pages and alerts: short, one line, printable. */
export function normalizeShareLabel(v: unknown): string {
  const l = typeof v === "string" ? v.trim().replace(/\s+/g, " ") : "";
  if (!l || l.length > 60 || /[\p{Cc}\p{Cf}]/u.test(l)) throw new Refused(400, "a label is 1-60 printable characters");
  return l;
}

/** Fixed-window counters, in memory: enough to stop a loop or a guesser, not a quota system. */
class RateLimit {
  private hits = new Map<string, { start: number; n: number }>();
  constructor(private now: () => number) {}
  ok(key: string, max: number, windowMs: number): boolean {
    const t = this.now();
    const h = this.hits.get(key);
    if (!h || t - h.start >= windowMs) {
      if (this.hits.size > 1000) this.hits.clear();
      this.hits.set(key, { start: t, n: 1 });
      return true;
    }
    return ++h.n <= max;
  }
}

export class VaultShares {
  readonly db: DatabaseSync;
  private limits: RateLimit;

  constructor(private d: VaultShareDeps) {
    const dir = join(d.home, "vaultshare");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, "shares.db"));
    // Deleted ciphertexts are overwritten in the file, not just unlinked from the b-tree.
    this.db.exec("PRAGMA secure_delete = ON;");
    this.db.exec(VAULT_SHARE_SCHEMA);
    this.limits = new RateLimit(() => this.now());
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** The owner page's signed link (all a tool ever gets from here). */
  ownerLink(): string {
    return this.d.pages.signedLink(OWNER_PATH);
  }

  private logEvent(id: string, event: "created" | "opened" | "expired" | "revoked", who: string): void {
    this.db.prepare("INSERT INTO share_log(share_id, at, event, who) VALUES(?, ?, ?, ?)").run(id, this.now(), event, who);
    log.info("vaultshare: event", { id, kind: event, target: who });
  }

  private notify(row: Pick<ShareRow, "id" | "label" | "recipient">, what: string): void {
    void this.d
      .alert({ source: "vaultshare", key: `vaultshare:${row.id}:${what}`, severity: "notify", title: `Vault share "${row.label}" ${what}`, detail: `Share ${row.id.slice(0, 8)} for ${row.recipient}. See the vault share page for its log.` })
      .catch((e) => log.error("vaultshare: alert failed", { error: String(e) }));
  }

  /** Store an encrypted share from the owner's page. Never sees a key, passphrase or plaintext. */
  create(i: CreateInput): { id: string; expires_at: number } {
    // With no recipient named, the one portal user if there's exactly one, as before.
    const allowed = this.d.recipients();
    const recipient = i.recipient ?? (allowed.length === 1 ? allowed[0] : undefined);
    if (typeof recipient !== "string" || !allowed.includes(recipient)) throw new Refused(400, "shares go only to a portal user");
    if (!this.d.enrolled(recipient)) throw new Refused(409, `${recipient} has no passkey enrolled yet`);
    const label = normalizeShareLabel(i.label);
    const hours = i.hours === undefined ? DEFAULT_TTL_HOURS : Number(i.hours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_TTL_HOURS) throw new Refused(400, `expiry must be up to ${MAX_TTL_HOURS} hours`);
    const mode = i.mode === "passphrase" ? "passphrase" : i.mode === undefined || i.mode === "link" ? "link" : undefined;
    if (!mode) throw new Refused(400, "mode is link or passphrase");
    const ciphertext = bytesOf(i.ciphertext, "ciphertext", { max: MAX_CIPHERTEXT });
    // A GCM ciphertext carries a 16-byte tag; anything shorter wasn't encrypted by our page.
    if (ciphertext.length < 17) throw new Refused(400, "ciphertext is too short");
    const iv = bytesOf(i.iv, "iv", { len: 12 });
    let salt: Buffer | null = null;
    if (mode === "passphrase") {
      salt = bytesOf(i.salt, "salt", { len: 16 });
      if (i.iterations !== PBKDF2_ITERATIONS) throw new Refused(400, `iterations must be ${PBKDF2_ITERATIONS}`);
    } else if (i.salt != null) throw new Refused(400, "a link-key share has no salt");
    const now = this.now();
    const id = randomBytes(16).toString("base64url");
    const expires = now + Math.round(hours * 3600_000);
    this.db
      .prepare("INSERT INTO shares(id, recipient, label, mode, view_once, ciphertext, iv, salt, iterations, sha256, bytes, created_at, expires_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, recipient, label, mode, i.view_once === false ? 0 : 1, ciphertext, iv, salt, salt ? PBKDF2_ITERATIONS : null, createHash("sha256").update(ciphertext).digest("hex"), ciphertext.length, now, expires);
    this.logEvent(id, "created", "owner");
    return { id, expires_at: expires };
  }

  private row(id: string): (ShareRow & { ciphertext: Uint8Array | null; iv: Uint8Array; salt: Uint8Array | null; iterations: number | null }) | undefined {
    return this.db.prepare("SELECT * FROM shares WHERE id = ?").get(id) as never;
  }

  /** Metadata only, newest first, for the owner's page. */
  list(max = 100): ShareRow[] {
    return this.db.prepare("SELECT id, recipient, label, mode, view_once, sha256, bytes, status, created_at, expires_at, opened_at, ended_at FROM shares ORDER BY created_at DESC LIMIT ?").all(max) as never;
  }

  history(max = 200): { share_id: string; at: number; event: string; who: string }[] {
    return this.db.prepare("SELECT share_id, at, event, who FROM share_log ORDER BY id DESC LIMIT ?").all(max) as never;
  }

  /** Live shares addressed to a portal user, metadata only. */
  forRecipient(user: string): ShareRow[] {
    return this.list(500).filter((r) => r.recipient === user && r.status === "live" && r.expires_at > this.now());
  }

  /**
   * Hand the recipient the ciphertext. A view-once share's ciphertext is deleted in the same
   * statement that marks it opened, so two racing fetches can't both get it.
   */
  open(user: string, id: string): { ciphertext: string; iv: string; salt: string | null; iterations: number | null } {
    const r = this.row(id);
    if (!r || r.recipient !== user) throw new Refused(404, "no such share");
    if (r.status !== "live" || r.ciphertext === null || r.expires_at <= this.now()) throw new Refused(410, "this share was already opened, has expired or was revoked");
    const now = this.now();
    if (r.view_once) {
      const done = this.db.prepare("UPDATE shares SET ciphertext = NULL, status = 'opened', opened_at = ?, ended_at = ? WHERE id = ? AND status = 'live'").run(now, now, id);
      if (Number(done.changes) !== 1) throw new Refused(410, "this share was already opened");
    } else this.db.prepare("UPDATE shares SET opened_at = COALESCE(opened_at, ?) WHERE id = ?").run(now, id);
    this.logEvent(id, "opened", user);
    this.notify(r, `opened by ${user}${r.view_once ? " (view-once, now deleted)" : ""}`);
    return {
      ciphertext: Buffer.from(r.ciphertext).toString("base64url"),
      iv: Buffer.from(r.iv).toString("base64url"),
      salt: r.salt ? Buffer.from(r.salt).toString("base64url") : null,
      iterations: r.iterations,
    };
  }

  /** End a live share now and delete its ciphertext. */
  revoke(id: string, who = "owner"): boolean {
    const now = this.now();
    const done = this.db.prepare("UPDATE shares SET ciphertext = NULL, status = 'revoked', ended_at = ? WHERE id = ? AND status = 'live'").run(now, id);
    if (Number(done.changes) !== 1) return false;
    this.logEvent(id, "revoked", who);
    return true;
  }

  /** Delete expired ciphertexts (alerting for ones never opened), and any left on an ended share. */
  sweep(): { expired: number } {
    const now = this.now();
    const due = this.db.prepare("SELECT id, label, recipient, opened_at FROM shares WHERE status = 'live' AND expires_at <= ?").all(now) as { id: string; label: string; recipient: string; opened_at: number | null }[];
    for (const r of due) {
      this.db.prepare("UPDATE shares SET ciphertext = NULL, status = 'expired', ended_at = ? WHERE id = ? AND status = 'live'").run(now, r.id);
      this.logEvent(r.id, "expired", "sweep");
      if (r.opened_at === null) this.notify(r, "expired unopened");
    }
    this.db.prepare("UPDATE shares SET ciphertext = NULL WHERE status <> 'live' AND ciphertext IS NOT NULL").run();
    const old = now - KEEP_ENDED;
    this.db.prepare("DELETE FROM share_log WHERE share_id IN (SELECT id FROM shares WHERE status <> 'live' AND ended_at < ?)").run(old);
    this.db.prepare("DELETE FROM shares WHERE status <> 'live' AND ended_at < ?").run(old);
    return { expired: due.length };
  }

  // ── HTTP ───────────────────────────────────────────────────────────────────

  /** Both pages' routes: register under OWNER_PATH and PORTAL_PATH. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    try {
      if (url.pathname.startsWith(OWNER_PATH)) return await this.owner(req, res, url);
      if (url.pathname.startsWith(PORTAL_PATH)) return await this.portal(req, res, url);
      return false;
    } catch (e) {
      if (e instanceof Refused) return json(res, e.code, { error: e.message }), true;
      // Never the error text: a parse error could quote the body.
      log.error("vaultshare: request failed", { error: e instanceof Error ? e.name : "unknown" });
      return json(res, 500, { error: "failed" }), true;
    }
  }

  private async owner(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    req.on("error", () => undefined);
    if (!this.d.pages.checkSigned(OWNER_PATH, url.searchParams.get("k"))) {
      req.resume();
      return res.writeHead(404, headers()).end("not found\n"), true;
    }
    const sub = url.pathname.slice(OWNER_PATH.length);
    if (req.method === "GET" && sub === "") {
      if (!this.limits.ok("owner:get", 120, 600_000)) return json(res, 429, { error: "too many requests" }), true;
      const nonce = randomBytes(16).toString("base64");
      return res.writeHead(200, { ...headers(nonce), "Content-Type": "text/html; charset=utf-8" }).end(this.ownerPage(nonce)), true;
    }
    if (req.method !== "POST" || !isJson(req)) return req.resume(), json(res, 405, { error: "POST JSON only" }), true;
    if (sub === "create") {
      if (!this.limits.ok("owner:create", 30, 3600_000)) return req.resume(), json(res, 429, { error: "too many shares this hour" }), true;
      const r = this.create((await readBody(req)) as CreateInput);
      return json(res, 200, { id: r.id, path: `${PORTAL_PATH}${r.id}`, expires_at: r.expires_at }), true;
    }
    if (sub === "revoke") {
      if (!this.limits.ok("owner:revoke", 120, 3600_000)) return req.resume(), json(res, 429, { error: "too many requests" }), true;
      const b = (await readBody(req)) as { id?: unknown };
      if (typeof b.id !== "string" || !this.revoke(b.id)) throw new Refused(404, "no live share with that id");
      return json(res, 200, { ok: true }), true;
    }
    return json(res, 404, { error: "not found" }), true;
  }

  private async portal(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    req.on("error", () => undefined);
    const user = this.d.session(req);
    if (!user) {
      req.resume();
      // Keyed by address, so guessing at links without a session is slow as well as useless.
      const ip = req.socket.remoteAddress ?? "?";
      if (!this.limits.ok(`anon:${ip}`, 30, 600_000)) return res.writeHead(429, headers()).end(), true;
      return res.writeHead(403, { ...headers(), "Content-Type": "text/html; charset=utf-8" }).end(signInPage()), true;
    }
    if (!this.limits.ok(`portal:${user}`, 60, 600_000)) return req.resume(), json(res, 429, { error: "too many requests" }), true;
    const sub = url.pathname.slice(PORTAL_PATH.length);
    if (req.method === "GET" && sub === "") {
      return res.writeHead(200, { ...headers(), "Content-Type": "text/html; charset=utf-8" }).end(listPage(this.forRecipient(user))), true;
    }
    const m = /^([A-Za-z0-9_-]{22})(\/fetch)?$/.exec(sub);
    const r = m ? this.row(m[1]!) : undefined;
    if (!m || !r || r.recipient !== user) return req.resume(), json(res, 404, { error: "no such share" }), true;
    if (req.method === "GET" && !m[2]) {
      const nonce = randomBytes(16).toString("base64");
      return res.writeHead(200, { ...headers(nonce), "Content-Type": "text/html; charset=utf-8" }).end(openPage(r, nonce, this.now())), true;
    }
    // A POST, never a GET, so a link preview or prefetch can't spend a view-once share.
    if (req.method === "POST" && m[2] && isJson(req)) {
      req.resume();
      if (!this.limits.ok(`fetch:${user}`, 10, 600_000)) return json(res, 429, { error: "too many opens; wait a few minutes" }), true;
      return json(res, 200, this.open(user, m[1]!)), true;
    }
    return req.resume(), json(res, 405, { error: "method not allowed" }), true;
  }

  private ownerPage(nonce: string): string {
    const recipients = this.d.recipients().filter((u) => this.d.enrolled(u));
    const tz = this.d.tz ?? "UTC";
    const t = (ms: number | null) => (ms === null ? "–" : formatTime(ms, tz));
    const rows = this.list()
      .map(
        (s) =>
          `<tr><td><code>${esc(s.id.slice(0, 8))}</code></td><td>${esc(s.label)}</td><td>${esc(s.recipient)}</td><td>${s.mode === "passphrase" ? "passphrase" : "link key"}${s.view_once ? ", view-once" : ""}</td><td>${esc(s.status)}</td><td>${t(s.created_at)}</td><td>${t(s.expires_at)}</td><td>${t(s.opened_at)}</td><td>${s.status === "live" ? `<button data-revoke="${esc(s.id)}">Revoke</button>` : ""}</td></tr>`,
      )
      .join("");
    const events = this.history()
      .map((e) => `<tr><td>${t(e.at)}</td><td><code>${esc(e.share_id.slice(0, 8))}</code></td><td>${esc(e.event)}</td><td>${esc(e.who)}</td></tr>`)
      .join("");
    const form = recipients.length
      ? `<p><label>To <select id="to">${recipients.map((u) => `<option>${esc(u)}</option>`).join("")}</select></label> <label>Label <input id="label" maxlength="60" required></label></p>
<p><textarea id="text" rows="6" style="width:100%" placeholder="Paste text here, or choose a file below" autocomplete="off" spellcheck="false"></textarea></p>
<p><input type="file" id="file"> (max ${MAX_PLAINTEXT / 1024} KB)</p>
<p><label>Expires in <select id="hours"><option value="1">1 hour</option><option value="6">6 hours</option><option value="24" selected>24 hours</option><option value="72">3 days</option><option value="168">7 days</option></select></label>
 <label><input type="checkbox" id="once" checked> View once</label></p>
<p><label><input type="radio" name="mode" value="link" checked> Key in the link</label> <label><input type="radio" name="mode" value="passphrase"> Passphrase</label> <input type="password" id="pass" placeholder="passphrase (${MIN_PASSPHRASE}+ characters)" autocomplete="new-password" hidden></p>
<p><button id="create">Encrypt and create link</button></p>
<div id="made" hidden><p>Send this link to the recipient. It is shown only now; the server doesn't have the key.</p><p><code id="link"></code></p><p><button id="copy">Copy link</button></p></div>`
      : `<p class="warn">No portal user has a passkey enrolled yet. Ask Mormo for a portal invite first.</p>`;
    const script = `
const q=id=>document.getElementById(id);
for(const r of document.querySelectorAll('input[name=mode]'))r.onchange=()=>{q('pass').hidden=document.querySelector('input[name=mode]:checked').value!=='passphrase';};
for(const b of document.querySelectorAll('[data-revoke]'))b.onclick=async()=>{if(!confirm('Revoke this share now?'))return;try{await post('revoke'+location.search,{id:b.dataset.revoke});location.reload();}catch(e){say('Failed: '+e.message);}};
if(q('create'))q('create').onclick=async()=>{
 try{
  const label=q('label').value.trim();if(!label)return say('Add a label.');
  const f=q('file').files[0];let payload;
  if(f){if(f.size>${MAX_PLAINTEXT})return say('That file is over ${MAX_PLAINTEXT / 1024} KB.');payload={t:'file',name:f.name,type:f.type,data:b64u(await f.arrayBuffer())};}
  else{const text=q('text').value;if(!text)return say('Paste something or choose a file.');if(new TextEncoder().encode(text).length>${MAX_PLAINTEXT})return say('That text is over ${MAX_PLAINTEXT / 1024} KB.');payload={t:'text',text};}
  const mode=document.querySelector('input[name=mode]:checked').value;const pass=q('pass').value;
  if(mode==='passphrase'&&pass.length<${MIN_PASSPHRASE})return say('Use a passphrase of at least ${MIN_PASSPHRASE} characters.');
  say('Encrypting…');
  const e=await vsEncrypt(vsPack(payload),mode==='passphrase'?pass:null);
  const r=await post('create'+location.search,{recipient:q('to').value,label,hours:Number(q('hours').value),mode,view_once:q('once').checked,ciphertext:e.ciphertext,iv:e.iv,salt:e.salt,iterations:e.iterations});
  q('text').value='';q('file').value='';q('pass').value='';
  q('link').textContent=location.origin+r.path+(e.key?'#'+e.key:'');q('made').hidden=false;
  say(mode==='passphrase'?'Created. Give the recipient the passphrase some other way than the link.':'Created.');
 }catch(err){say('Failed: '+err.message);}
};
if(q('copy'))q('copy').onclick=()=>navigator.clipboard.writeText(q('link').textContent).then(()=>say('Link copied.'));`;
    return page(
      "Vault share",
      nonce,
      `<p class="meta">Encrypted in this browser before upload; the server keeps only ciphertext. Expired, opened (view-once) and revoked ciphertext is deleted.</p>${form}
<h2>Shares</h2><table><tr><th>Id</th><th>Label</th><th>To</th><th>Mode</th><th>Status</th><th>Created</th><th>Expires</th><th>Opened</th><th></th></tr>${rows || `<tr><td colspan="9">None yet.</td></tr>`}</table>
<h2>Log</h2><table><tr><th>When</th><th>Share</th><th>Event</th><th>Who</th></tr>${events || `<tr><td colspan="4">Nothing yet.</td></tr>`}</table>`,
      script,
    );
  }
}

function headers(nonce?: string): Record<string, string> {
  return {
    // Only this page's own inline script; connect-src 'self' for the JSON calls; nothing external.
    "Content-Security-Policy": `default-src 'none'; ${nonce ? `script-src 'nonce-${nonce}'; ` : ""}style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    "Cache-Control": "no-store, no-cache, must-revalidate, private, max-age=0",
    Pragma: "no-cache",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow",
    "Cross-Origin-Opener-Policy": "same-origin",
  };
}

function json(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { ...headers(), "Content-Type": "application/json" }).end(JSON.stringify(body));
}

const isJson = (req: IncomingMessage) => (req.headers["content-type"] ?? "").startsWith("application/json");

async function readBody(req: IncomingMessage): Promise<unknown> {
  // Refuse a declared oversize body before reading it, draining it so the client gets the 413
  // rather than a reset connection.
  if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) {
    req.resume();
    throw new Refused(413, "too large");
  }
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_BODY) throw new Refused(413, "too large");
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new Refused(400, "bad JSON");
  }
}

// Recipients' pages: UTC only, so a recipient never learns the owner's city.
const time = (ms: number) => formatTime(ms, "UTC");

/** JSON for inside a <script>: no "</script>" or "<!--" can end it early. */
const scriptJson = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

function page(title: string, nonce: string, body: string, script: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>
body{font:15px/1.5 -apple-system,system-ui,sans-serif;max-width:52rem;margin:1.5rem auto;padding:0 1rem;color:#1d1d1f;background:#fff}
@media(prefers-color-scheme:dark){body{color:#e8e8ea;background:#121214}a{color:#8ab4ff}td,th{border-color:#333!important}}
table{border-collapse:collapse;width:100%;font-size:.9rem}td,th{border:1px solid #ddd;padding:.3rem .45rem;text-align:left}
code,pre{font:13px ui-monospace,monospace;word-break:break-all;white-space:pre-wrap}button{font:inherit;padding:.45rem .9rem;margin:.2rem}
.warn{color:#b3261e}.meta{color:#888;font-size:.85rem}#out{white-space:pre-wrap;font-weight:600}</style></head><body><h1>${esc(title)}</h1>${body}
<p id="out"></p>${nonce ? `<script nonce="${nonce}">${CLIENT_CRYPTO}${script}</script>` : ""}</body></html>`;
}

function signInPage(): string {
  return page("Sign in first", "", `<p>Vault shares need your passkey session. <a href="/bot/login">Sign in</a>, then open the link you were sent again.</p>`, "");
}

function listPage(rows: ShareRow[]): string {
  const body = rows.length
    ? `<table><tr><th>Label</th><th>Expires</th><th></th></tr>${rows
        .map((r) => `<tr><td>${esc(r.label)}</td><td>${time(r.expires_at)}${r.view_once ? ", view-once" : ""}</td><td><a href="${PORTAL_PATH}${esc(r.id)}">Open</a></td></tr>`)
        .join("")}</table><p class="meta">Opening from here asks for the key (from the link you were sent) or the passphrase.</p>`
    : `<p>Nothing shared with you right now.</p>`;
  return page("Shared with you", "", body, "");
}

function openPage(r: ShareRow, nonce: string, now: number): string {
  const live = r.status === "live" && r.expires_at > now;
  const meta = { id: r.id, mode: r.mode, once: !!r.view_once };
  const body = live
    ? `<p><b>${esc(r.label)}</b>, expires ${time(r.expires_at)}.${r.view_once ? ` <span class="warn">View-once: it is deleted from the server as soon as you reveal it.</span>` : ""}</p>
<p id="ask" hidden><input type="password" id="secret" style="width:100%" autocomplete="off"></p>
<p><button id="reveal">Reveal</button></p>
<div id="shown" hidden><pre id="plain"></pre><p><button id="copy">Copy</button> <a id="dl" hidden>Download file</a> <button id="hide">Hide</button></p></div>`
    : `<p>This share was already opened, has expired or was revoked.</p>`;
  const script = live
    ? `
const S=${scriptJson(meta)};const q=id=>document.getElementById(id);
// The key arrives in the fragment; take it out of the address bar and history at once.
let key=location.hash.slice(1);if(key)history.replaceState(null,'',location.pathname);
if(S.mode==='passphrase'){q('ask').hidden=false;q('secret').placeholder='Passphrase';}
else if(!key){q('ask').hidden=false;q('secret').placeholder='Paste the full link (or the key after #)';}
let got=null,text='';
q('reveal').onclick=async()=>{
 let secret=S.mode==='passphrase'?q('secret').value:(key||q('secret').value.split('#').pop().trim());
 if(!secret)return say(S.mode==='passphrase'?'Enter the passphrase.':'Paste the link you were sent.');
 if(S.mode==='link'&&unb(secret).length!==32)return say('That is not the key from the link.');
 try{
  // Kept in memory once fetched, so a mistyped passphrase can be retried after a view-once delete.
  if(!got){say('Fetching…');got=await post(${scriptJson(PORTAL_PATH)}+S.id+'/fetch',{});}
  say('Decrypting…');
  const p=vsUnpack(await vsDecrypt(got,secret));
  if(p.t==='file'){const bytes=unb(p.data);const a=q('dl');a.href=URL.createObjectURL(new Blob([bytes],{type:'application/octet-stream'}));a.download=p.name||'shared-file';a.hidden=false;a.textContent='Download '+(p.name||'file');try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{text='';}}
  else text=p.text;
  q('plain').textContent=text||'(binary file: use Download)';q('shown').hidden=false;q('copy').hidden=!text;q('reveal').hidden=true;q('ask').hidden=true;
  say(S.once?'Deleted from the server. Copy it now; reloading this page won\\'t bring it back.':'');
 }catch(e){say(got?'Could not decrypt: wrong key or passphrase. Try again.':'Failed: '+e.message);}
};
q('copy').onclick=()=>navigator.clipboard.writeText(text).then(()=>say('Copied.'));
q('hide').onclick=()=>{q('plain').textContent='';text='';q('shown').hidden=true;say('Hidden.');};`
    : "";
  return page("Vault share", live ? nonce : "", body, script);
}
