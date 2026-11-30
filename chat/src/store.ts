import { DatabaseSync } from "node:sqlite";
import { createHash, createPublicKey, randomBytes } from "node:crypto";
import { checkUsername } from "./usernames.ts";
import { verifyAssertion, verifyRegistration, type Assertion, type Expect, type Registration } from "./webauthn.ts";

// accounts.db: usernames, passkey public keys, each account's two public message keys, and
// short-lived invites, challenges and sessions. Never a message, a private key or an address.
// Invites, challenges and sessions are stored as SHA-256 of their token, so the file alone can't
// open a link or a session. secure_delete zeroes freed pages; the sweep truncates the WAL.

export const INVITE_TTL = 48 * 3600_000;
export const CHALLENGE_TTL = 2 * 60_000;
/** Registration takes longer than login: the invitee is also picking a name. */
export const ENROLL_CHALLENGE_TTL = 10 * 60_000;
export const SESSION_TTL = 30 * 86400_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  -- NOCASE as a second guard: names are lowercased before they get here.
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_day TEXT NOT NULL,
  last_seen_day TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'banned'))
);
CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  spki BLOB NOT NULL,
  alg INTEGER NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0
);
-- The public halves of the browser's message keys (public/e2e.js); the private halves never leave it.
CREATE TABLE IF NOT EXISTS message_keys (
  account_id INTEGER PRIMARY KEY REFERENCES accounts(id),
  dh BLOB NOT NULL,
  sig BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS invites (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS challenges (hash TEXT PRIMARY KEY, purpose TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL, expires_at INTEGER NOT NULL);
`;

const hashOf = (t: string) => createHash("sha256").update(t).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const day = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Why an enrollment failed; the page shows a matching sentence. */
export type EnrollFailure = "invite" | "challenge" | "format" | "reserved" | "taken" | "passkey" | "keys";

export class EnrollError extends Error {
  readonly reason: EnrollFailure;
  constructor(reason: EnrollFailure) {
    super(reason);
    this.reason = reason;
  }
}

export interface EnrollInput {
  token: string;
  challenge: string;
  username: unknown;
  registration: Registration;
  keys: { dh: string; sig: string };
}

export interface Account {
  id: number;
  username: string;
}

/** A P-256 public key in SPKI form, as WebCrypto exports it; anything else is refused. */
function p256(b64: unknown): Buffer {
  if (typeof b64 !== "string" || b64.length > 200 || !/^[A-Za-z0-9_-]+$/.test(b64)) throw new EnrollError("keys");
  const der = Buffer.from(b64, "base64url");
  try {
    const k = createPublicKey({ key: der, format: "der", type: "spki" });
    if (k.asymmetricKeyType !== "ec" || k.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("curve");
  } catch {
    throw new EnrollError("keys");
  }
  return der;
}

export class Store {
  readonly db: DatabaseSync;
  private readonly site: { origin: string; rpId: string };
  private readonly now: () => number;

  constructor(path: string, site: { origin: string; rpId: string }, now: () => number = Date.now) {
    this.site = site;
    this.now = now;
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA secure_delete = ON; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  /** Run f in one write transaction; anything it throws undoes all of it. */
  private tx<T>(f: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = f();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  // ── Invites (minted only through the admin socket) ─────────────────────────

  /** A new single-use invite. Only its hash is stored; the token goes back to Mormo once. */
  mintInvite(): { token: string; id: string; expiresAt: number } {
    const t = token();
    const expiresAt = this.now() + INVITE_TTL;
    const hash = hashOf(t);
    this.db.prepare("INSERT INTO invites(hash, expires_at) VALUES(?, ?)").run(hash, expiresAt);
    return { token: t, id: hash.slice(0, 12), expiresAt };
  }

  inviteLive(t: unknown): boolean {
    if (typeof t !== "string" || t.length > 100) return false;
    return !!this.db.prepare("SELECT 1 FROM invites WHERE hash = ? AND expires_at > ?").get(hashOf(t), this.now());
  }

  /** Unused, unexpired invites, by short id (the first 12 hex digits of the hash). */
  invites(): { id: string; expires_at: number }[] {
    return (this.db.prepare("SELECT hash, expires_at FROM invites WHERE expires_at > ? ORDER BY expires_at").all(this.now()) as { hash: string; expires_at: number }[]).map(
      (r) => ({ id: r.hash.slice(0, 12), expires_at: r.expires_at }),
    );
  }

  revokeInvite(id: string): boolean {
    if (!/^[0-9a-f]{12}$/.test(id)) return false;
    return Number(this.db.prepare("DELETE FROM invites WHERE substr(hash, 1, 12) = ?").run(id).changes) > 0;
  }

  // ── Challenges ─────────────────────────────────────────────────────────────

  private issue(purpose: string, ttl: number): string {
    const t = token();
    this.db.prepare("INSERT INTO challenges(hash, purpose, expires_at) VALUES(?, ?, ?)").run(hashOf(t), purpose, this.now() + ttl);
    return t;
  }

  /** Use a challenge up; true if it was live and issued for exactly this purpose. */
  private claim(challenge: unknown, purpose: string): boolean {
    if (typeof challenge !== "string" || challenge.length > 100) return false;
    const r = this.db.prepare("DELETE FROM challenges WHERE hash = ? AND purpose = ? AND expires_at > ?").run(hashOf(challenge), purpose, this.now());
    return Number(r.changes) === 1;
  }

  /** A registration challenge bound to a live invite; the invite isn't used up yet. */
  enrollChallenge(invite: unknown): string | undefined {
    if (!this.inviteLive(invite)) return undefined;
    return this.issue(`enroll:${hashOf(invite as string)}`, ENROLL_CHALLENGE_TTL);
  }

  loginChallenge(): string {
    return this.issue("login", CHALLENGE_TTL);
  }

  private expect(challenge: string): Expect {
    return { challenge, origin: this.site.origin, rpId: this.site.rpId };
  }

  // ── Accounts ───────────────────────────────────────────────────────────────

  usernameAvailable(raw: unknown): { available: boolean; reason?: "format" | "reserved" | "taken" } {
    const c = checkUsername(raw);
    if (!c.ok) return { available: false, reason: c.reason };
    if (this.db.prepare("SELECT 1 FROM accounts WHERE username = ?").get(c.name)) return { available: false, reason: "taken" };
    return { available: true };
  }

  /**
   * Redeem an invite: in one transaction, use up the challenge and the invite, claim the
   * username, store the passkey and the public message keys. If anything fails (the name was
   * taken a moment ago, say), nothing is stored and the invite stays live, so they can pick again.
   */
  enroll(i: EnrollInput): Account {
    const name = checkUsername(i.username);
    if (!name.ok) throw new EnrollError(name.reason);
    let cred: ReturnType<typeof verifyRegistration>;
    try {
      cred = verifyRegistration(i.registration, this.expect(i.challenge));
    } catch {
      throw new EnrollError("passkey");
    }
    const dh = p256(i.keys?.dh);
    const sig = p256(i.keys?.sig);
    if (typeof i.token !== "string" || i.token.length > 100) throw new EnrollError("invite");
    const inviteHash = hashOf(i.token);
    return this.tx(() => {
      if (!this.claim(i.challenge, `enroll:${inviteHash}`)) throw new EnrollError("challenge");
      const used = this.db.prepare("DELETE FROM invites WHERE hash = ? AND expires_at > ?").run(inviteHash, this.now());
      if (Number(used.changes) !== 1) throw new EnrollError("invite");
      let id: number;
      try {
        // The unique constraint decides "first come", even across processes.
        id = Number(this.db.prepare("INSERT INTO accounts(username, created_day) VALUES(?, ?)").run(name.name, day(this.now())).lastInsertRowid);
      } catch (e) {
        if (/UNIQUE/.test(String((e as Error).message))) throw new EnrollError("taken");
        throw e;
      }
      try {
        this.db.prepare("INSERT INTO passkeys(id, account_id, spki, alg) VALUES(?, ?, ?, ?)").run(cred.id, id, cred.spki, cred.alg);
      } catch {
        throw new EnrollError("passkey");
      }
      this.db.prepare("INSERT INTO message_keys(account_id, dh, sig) VALUES(?, ?, ?)").run(id, dh, sig);
      return { id, username: name.name };
    });
  }

  /** Check a passkey sign-in; the account, or undefined for any failure (the reason isn't shown). */
  login(challenge: unknown, a: Assertion): Account | undefined {
    if (typeof challenge !== "string" || typeof a?.id !== "string") return undefined;
    return this.tx(() => {
      if (!this.claim(challenge, "login")) return undefined;
      const cred = this.db
        .prepare("SELECT p.spki, p.alg, p.sign_count, a.id AS account_id, a.username FROM passkeys p JOIN accounts a ON a.id = p.account_id WHERE p.id = ? AND a.status = 'active'")
        .get(a.id) as { spki: Uint8Array; alg: number; sign_count: number; account_id: number; username: string } | undefined;
      if (!cred) return undefined;
      let count: number;
      try {
        count = verifyAssertion(a, this.expect(challenge), { spki: cred.spki, alg: cred.alg, signCount: cred.sign_count });
      } catch {
        return undefined;
      }
      this.db.prepare("UPDATE passkeys SET sign_count = ? WHERE id = ?").run(count, a.id);
      return { id: cred.account_id, username: cred.username };
    });
  }

  /** The public message keys of an active account, by exact username. */
  keysOf(raw: unknown): { username: string; dh: string; sig: string; id: number } | undefined {
    const c = checkUsername(raw);
    if (!c.ok) return undefined;
    const r = this.db
      .prepare("SELECT a.id, a.username, k.dh, k.sig FROM accounts a JOIN message_keys k ON k.account_id = a.id WHERE a.username = ? AND a.status = 'active'")
      .get(c.name) as { id: number; username: string; dh: Uint8Array; sig: Uint8Array } | undefined;
    if (!r) return undefined;
    return { id: r.id, username: r.username, dh: Buffer.from(r.dh).toString("base64url"), sig: Buffer.from(r.sig).toString("base64url") };
  }

  /** For the owner, through Mormo: names, status and days, nothing else. */
  accounts(): { username: string; status: string; created_day: string; last_seen_day: string | null }[] {
    return this.db.prepare("SELECT username, status, created_day, last_seen_day FROM accounts ORDER BY id").all() as never;
  }

  /**
   * Ban by username: sessions end, passkeys and message keys go, and the name stays taken so
   * nobody else can pick it up. The caller drops the account's queued messages.
   */
  ban(raw: unknown): { id: number; sessions: number } | undefined {
    const c = checkUsername(raw);
    const name = c.ok ? c.name : typeof raw === "string" ? raw.toLowerCase() : "";
    return this.tx(() => {
      const r = this.db.prepare("SELECT id FROM accounts WHERE username = ?").get(name) as { id: number } | undefined;
      if (!r) return undefined;
      this.db.prepare("UPDATE accounts SET status = 'banned' WHERE id = ?").run(r.id);
      const sessions = Number(this.db.prepare("DELETE FROM sessions WHERE account_id = ?").run(r.id).changes);
      this.db.prepare("DELETE FROM passkeys WHERE account_id = ?").run(r.id);
      this.db.prepare("DELETE FROM message_keys WHERE account_id = ?").run(r.id);
      return { id: r.id, sessions };
    });
  }

  // ── Sessions ───────────────────────────────────────────────────────────────

  createSession(accountId: number): string {
    const t = token();
    this.db.prepare("INSERT INTO sessions(hash, account_id, expires_at) VALUES(?, ?, ?)").run(hashOf(t), accountId, this.now() + SESSION_TTL);
    return t;
  }

  /** The signed-in account for a session token; marks today as its last-seen day. */
  session(t: string | undefined): Account | undefined {
    if (!t || t.length > 100) return undefined;
    const r = this.db
      .prepare("SELECT a.id, a.username, a.last_seen_day FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.hash = ? AND s.expires_at > ? AND a.status = 'active'")
      .get(hashOf(t), this.now()) as { id: number; username: string; last_seen_day: string | null } | undefined;
    if (!r) return undefined;
    const today = day(this.now());
    if (r.last_seen_day !== today) this.db.prepare("UPDATE accounts SET last_seen_day = ? WHERE id = ?").run(today, r.id);
    return { id: r.id, username: r.username };
  }

  endSession(t: string | undefined): void {
    if (t) this.db.prepare("DELETE FROM sessions WHERE hash = ?").run(hashOf(t));
  }

  /** Drop what has expired and truncate the WAL so deleted rows don't linger in it. */
  sweep(): number {
    const now = this.now();
    let n = 0;
    for (const table of ["invites", "challenges", "sessions"]) n += Number(this.db.prepare(`DELETE FROM ${table} WHERE expires_at <= ?`).run(now).changes);
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return n;
  }
}
