import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type DB, tx } from "./db.js";
import { privatePeer } from "./pages.js";
import { hostName } from "./host.js";

// The owner's sensitive values (card numbers, passport and Known Traveler numbers, door
// codes, account numbers). Same principle as the traveller profile: the model sees labels,
// never values. A value goes in through a single-use tailnet form and comes out through a
// single-use tailnet page, both made and checked here in code; it never passes through a
// tool result, the conversation, a log line, an error message or a Signal message.
//
// Values are encrypted at rest with AES-256-GCM (node:crypto; libsodium isn't a dependency
// and GCM is the same kind of authenticated encryption). The label is bound in as associated
// data, so a ciphertext can't be moved to another label. The key lives outside the repo and
// outside mormo.db: a systemd credential when one is passed, else secrets/secret-store-key (0600).

export const SECRET_SCHEMA = `
CREATE TABLE IF NOT EXISTS secrets (
  label TEXT PRIMARY KEY,
  ciphertext BLOB NOT NULL,
  last4 TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- Labels and events only, never values. Kept after a delete.
CREATE TABLE IF NOT EXISTS secret_audit (
  id INTEGER PRIMARY KEY,
  label TEXT NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('set','overwrite','reveal_link','reveal','delete','use')),
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS secret_audit_label ON secret_audit(label, id);
-- Only a hash of each link's token is kept, so the database alone can't open a live link.
CREATE TABLE IF NOT EXISTS secret_links (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('set','reveal')),
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
`;

export const SET_LINK_TTL = 15 * 60_000;
export const REVEAL_LINK_TTL = 5 * 60_000;
const MAX_VALUE = 1000;
const KEY_FILE = "secrets/secret-store-key";
const CREDENTIAL = "secret-store-key";

/** Labels are short names the model and the owner both use; they appear in messages and pages. */
export const LABEL = /^[a-z0-9][a-z0-9 ._-]{0,47}$/;

export function normalizeLabel(label: string): string {
  const l = label.trim().toLowerCase().replace(/\s+/g, " ");
  if (!LABEL.test(l)) throw new Error("a label is 1-48 letters, digits, spaces, dots, dashes or underscores");
  return l;
}

/**
 * The ending the model may know. Only for values long enough that four characters leave most
 * of it hidden: a 6-digit door code's "last 4" would be most of the code.
 */
export function lastFour(value: string): string | null {
  const v = value.replace(/[\s-]/g, "");
  return v.length >= 8 ? v.slice(-4) : null;
}

function loadKey(home: string): Buffer {
  const parse = (raw: string) => {
    const k = Buffer.from(raw.trim(), "hex");
    if (k.length !== 32) throw new Error("the secret store key must be 32 bytes, hex");
    return k;
  };
  const credDir = process.env.CREDENTIALS_DIRECTORY;
  if (credDir && existsSync(join(credDir, CREDENTIAL))) return parse(readFileSync(join(credDir, CREDENTIAL), "utf8"));
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  const file = join(home, KEY_FILE);
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  const mode = statSync(file).mode & 0o777;
  if (mode & 0o077) throw new Error(`${file} is readable by others (mode ${mode.toString(8)}); chmod 600 it`);
  return parse(readFileSync(file, "utf8"));
}

const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
const aad = (label: string) => Buffer.from(`mormo-secret:v1:${label}`);
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Headers for the form and reveal pages: never cached anywhere, may post only to themselves. */
export const SECRET_HEADERS = {
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "Cache-Control": "no-store, no-cache, must-revalidate, private, max-age=0",
  Pragma: "no-cache",
  Expires: "0",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
  "Content-Type": "text/html; charset=utf-8",
};

function page(title: string, body: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>
body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:30rem;margin:2rem auto;padding:0 1rem;color:#1d1d1f;background:#fff}
@media(prefers-color-scheme:dark){body{color:#e8e8ea;background:#121214}}
input,button{font:inherit;padding:.5rem;width:100%;box-sizing:border-box;margin:.4rem 0}
code{font:20px ui-monospace,monospace;word-break:break-all;user-select:all;display:block;padding:.75rem;background:rgba(127,127,127,.12);border-radius:6px}
.meta{color:#888;font-size:.85rem}</style></head><body><h1>${esc(title)}</h1>${body}</body></html>`;
}

const GONE = page("Link not available", "<p>This link has expired or was already used. Ask Mormo for a new one.</p>");

export interface SecretSummary {
  label: string;
  last4: string | null;
  created_at: number;
  updated_at: number;
  last_reveal: number | null;
}

export class Secrets {
  private key: Buffer;
  /** Told when the owner stores a value through the form: label and ending only. Set by main. */
  onStored?: (label: string, last4: string | null, replaced: boolean) => void;

  constructor(private db: DB, home: string, private baseUrl: string, private now: () => number = Date.now) {
    db.exec(SECRET_SCHEMA);
    this.key = loadKey(home);
  }

  private log(label: string, event: string): void {
    this.db.prepare("INSERT INTO secret_audit(label, event, at) VALUES(?, ?, ?)").run(label, event, this.now());
  }

  private encrypt(label: string, value: string): Buffer {
    const nonce = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, nonce);
    c.setAAD(aad(label));
    const ct = Buffer.concat([c.update(value, "utf8"), c.final()]);
    return Buffer.concat([nonce, c.getAuthTag(), ct]);
  }

  private decrypt(label: string, blob: Uint8Array): string {
    const b = Buffer.from(blob);
    const d = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12));
    d.setAAD(aad(label));
    d.setAuthTag(b.subarray(12, 28));
    try {
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
    } catch {
      // Node's message carries no plaintext, but say plainly what failed and nothing else.
      throw new Error(`the stored value for ${label} couldn't be decrypted (wrong key or damaged record)`);
    }
  }

  /** Store a value; the same label replaces the old one (logged as an overwrite). */
  set(label: string, value: string): { label: string; last4: string | null; replaced: boolean } {
    const l = normalizeLabel(label);
    const v = value.trim();
    if (!v) throw new Error("the value is empty");
    if (v.length > MAX_VALUE) throw new Error(`the value is longer than ${MAX_VALUE} characters`);
    const now = this.now();
    const last4 = lastFour(v);
    const replaced = !!this.db.prepare("SELECT 1 FROM secrets WHERE label = ?").get(l);
    this.db
      .prepare(
        "INSERT INTO secrets(label, ciphertext, last4, created_at, updated_at) VALUES(?, ?, ?, ?, ?) ON CONFLICT(label) DO UPDATE SET ciphertext = excluded.ciphertext, last4 = excluded.last4, updated_at = excluded.updated_at",
      )
      .run(l, this.encrypt(l, v), last4, now, now);
    this.log(l, replaced ? "overwrite" : "set");
    return { label: l, last4, replaced };
  }

  /**
   * The value, for Mormo's own code (e.g. filling a booking form). Not a tool: nothing the
   * model can call reaches this. Each read is logged.
   */
  get(label: string): string | undefined {
    const l = normalizeLabel(label);
    const row = this.db.prepare("SELECT ciphertext FROM secrets WHERE label = ?").get(l) as { ciphertext: Uint8Array } | undefined;
    if (!row) return undefined;
    this.log(l, "use");
    return this.decrypt(l, row.ciphertext);
  }

  has(label: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM secrets WHERE label = ?").get(normalizeLabel(label));
  }

  list(): SecretSummary[] {
    return this.db
      .prepare(
        "SELECT s.label, s.last4, s.created_at, s.updated_at, (SELECT MAX(at) FROM secret_audit a WHERE a.label = s.label AND a.event = 'reveal') AS last_reveal FROM secrets s ORDER BY s.label",
      )
      .all() as never;
  }

  delete(label: string): boolean {
    const l = normalizeLabel(label);
    const gone = this.db.prepare("DELETE FROM secrets WHERE label = ?").run(l).changes === 1;
    if (gone) {
      this.log(l, "delete");
      // A reveal link handed out before the delete must not outlive it.
      this.db.prepare("UPDATE secret_links SET used_at = ? WHERE label = ? AND used_at IS NULL").run(this.now(), l);
    }
    return gone;
  }

  private link(kind: "set" | "reveal", label: string, ttl: number): string {
    const now = this.now();
    this.db.prepare("DELETE FROM secret_links WHERE expires_at < ?").run(now - 86400_000);
    const token = randomBytes(32).toString("base64url");
    this.db.prepare("INSERT INTO secret_links(token_hash, kind, label, created_at, expires_at) VALUES(?, ?, ?, ?, ?)").run(hashToken(token), kind, label, now, now + ttl);
    return `${this.baseUrl.replace(/\/$/, "")}/s/${token}`;
  }

  /** A single-use form for entering a value, valid 15 minutes. */
  requestLink(label: string): string {
    return this.link("set", normalizeLabel(label), SET_LINK_TTL);
  }

  /** A single-use page that shows the value once, valid 5 minutes. Only after the owner's approval. */
  revealLink(label: string): string {
    const l = normalizeLabel(label);
    if (!this.has(l)) throw new Error(`nothing is stored under ${l}`);
    const url = this.link("reveal", l, REVEAL_LINK_TTL);
    this.log(l, "reveal_link");
    return url;
  }

  private live(token: string): { token_hash: string; kind: "set" | "reveal"; label: string } | undefined {
    return this.db
      .prepare("SELECT token_hash, kind, label FROM secret_links WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?")
      .get(hashToken(token), this.now()) as never;
  }

  /** Mark a link used; false if it already was (or expired meanwhile). The one place a link burns. */
  private claim(hash: string): boolean {
    return this.db.prepare("UPDATE secret_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?").run(this.now(), hash, this.now()).changes === 1;
  }

  /**
   * Serve /s/<token>. Opening a link (GET) only shows a form or a button; the value is taken
   * or shown on the POST. Link previews and prefetchers make GETs, so they can't burn a link.
   */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const m = /^\/s\/([A-Za-z0-9_-]{43})$/.exec(url.pathname);
    if (!url.pathname.startsWith("/s/")) return false;
    // Pages already refuses off-tailnet peers; checked again because this serves the values themselves.
    if (!privatePeer(req.socket.remoteAddress ?? "")) {
      res.writeHead(403, SECRET_HEADERS).end();
      return true;
    }
    const link = m ? this.live(m[1]!) : undefined;
    if (!link || (req.method !== "GET" && req.method !== "POST")) {
      req.resume();
      res.writeHead(m ? 410 : 404, SECRET_HEADERS).end(GONE);
      return true;
    }
    const label = esc(link.label);
    if (req.method === "GET") {
      const body =
        link.kind === "set"
          ? `<p>Enter the value for <b>${label}</b>. It's encrypted on ${esc(hostName())}; Mormo's model never sees it.</p><form method="post" autocomplete="off"><input type="password" name="value" autocomplete="off" autocapitalize="off" spellcheck="false" required maxlength="${MAX_VALUE}" autofocus><button type="submit">Store</button></form><p class="meta">One use. Expires 15 minutes after it was sent.</p>`
          : `<p>Show the value of <b>${label}</b>? It's shown once; this link stops working as soon as you tap.</p><form method="post"><button type="submit">Show it</button></form><p class="meta">Expires 5 minutes after it was sent.</p>`;
      res.writeHead(200, SECRET_HEADERS).end(page(link.kind === "set" ? `Store ${link.label}` : `Reveal ${link.label}`, body));
      return true;
    }
    if (link.kind === "reveal") {
      req.resume();
      let value: string | undefined;
      const claimed = tx(this.db, () => {
        if (!this.claim(link.token_hash)) return false;
        const row = this.db.prepare("SELECT ciphertext FROM secrets WHERE label = ?").get(link.label) as { ciphertext: Uint8Array } | undefined;
        if (row) {
          value = this.decrypt(link.label, row.ciphertext);
          this.log(link.label, "reveal");
        }
        return true;
      });
      if (!claimed || value === undefined) {
        res.writeHead(410, SECRET_HEADERS).end(GONE);
        return true;
      }
      res.writeHead(200, SECRET_HEADERS).end(page(link.label, `<code>${esc(value)}</code><p class="meta">This link is now used up. Close the tab when done.</p>`));
      return true;
    }
    const raw = await readBody(req, 8 * 1024);
    const value = raw === undefined ? undefined : new URLSearchParams(raw).get("value")?.trim();
    if (!value || value.length > MAX_VALUE) {
      // Not claimed: the owner can go back and try again while the link lasts.
      res.writeHead(400, SECRET_HEADERS).end(page("Not stored", `<p>The value was empty or longer than ${MAX_VALUE} characters. Go back and try again.</p>`));
      return true;
    }
    const stored = tx(this.db, () => (this.claim(link.token_hash) ? this.set(link.label, value) : undefined));
    if (!stored) {
      res.writeHead(410, SECRET_HEADERS).end(GONE);
      return true;
    }
    res.writeHead(200, SECRET_HEADERS).end(page("Stored", `<p>Stored <b>${label}</b>${stored.last4 ? `, ending in ${esc(stored.last4)}` : ""}. You can close this tab.</p>`));
    try {
      this.onStored?.(stored.label, stored.last4, stored.replaced);
    } catch {
      /* telling the conversation is best-effort; the value is stored */
    }
    return true;
  }
}

function readBody(req: IncomingMessage, max: number): Promise<string | undefined> {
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

// ── Card numbers typed into chat ─────────────────────────────────────────────

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/**
 * Replace each Luhn-valid 13-19 digit number (spaces or dashes allowed between digits) with
 * its last 4, before the message is stored or reaches the model. Returns the endings found.
 *
 * A run of digit groups is searched for a card inside it, not only tested whole: "4111 1111
 * 1111 1111 12 27" (card, then expiry) fails Luhn as one number but still holds the card.
 * Candidates start and end on group boundaries, the longest valid one wins.
 */
export function redactCardNumbers(text: string): { text: string; endings: string[] } {
  const endings: string[] = [];
  const out = text.replace(/(?<!\d)\d+(?:[ -]\d+)*(?!\d)/g, (run) => {
    const groups = run.split(/[ -]/);
    if (groups.join("").length < 13) return run;
    const seps = run.match(/[ -]/g) ?? [];
    const parts: string[] = [];
    for (let i = 0; i < groups.length; ) {
      let hit = -1;
      for (let j = groups.length - 1; j >= i; j--) {
        const d = groups.slice(i, j + 1).join("");
        if (d.length >= 13 && d.length <= 19 && luhn(d)) {
          hit = j;
          break;
        }
      }
      if (hit < 0) {
        parts.push(groups[i]!, seps[i] ?? "");
        i++;
        continue;
      }
      const ending = groups.slice(i, hit + 1).join("").slice(-4);
      endings.push(ending);
      parts.push(`[card number ending ${ending}, redacted]`, seps[hit] ?? "");
      i = hit + 1;
    }
    return parts.join("");
  });
  return { text: out, endings };
}

/** The note the model gets alongside a redacted message. */
export function redactionNote(endings: string[]): string {
  return `[Mormo removed ${endings.length === 1 ? "a card number" : `${endings.length} card numbers`} (ending ${endings.join(", ")}) from this message before storing it or showing it to you. Offer to save it securely with secret_request_link; never ask the owner to type it in chat again.]`;
}
