import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import type { DB } from "../db.js";

// Passkeys (WebAuthn) for the trading bot's dashboard controls. Every control is its own
// ceremony: the server issues a single-use challenge bound to the exact action (say "withdraw"
// or "set_withdraw:0xabc..."), and when the signed assertion comes back the server runs the
// action stored with the challenge, not anything the browser sends alongside it.
//
// Enrollment needs a one-time link that Mormo texts the owner. The public key comes from the
// browser's getPublicKey() (SPKI), so no CBOR parsing is needed; attestation isn't used, the
// link is what vouches for the device. User verification (Face ID, PIN) is required each time.
//
// Each passkey belongs to one user: "owner", or a portal user (src/portal.ts) enrolled through
// their own link. verify() checks the credential belongs to the user the caller expects, so a
// portal user's passkey never stands in for the owner's.

export const OWNER = "owner";

export const PASSKEY_SCHEMA = `
CREATE TABLE IF NOT EXISTS bot_passkeys (
  id TEXT PRIMARY KEY,
  user TEXT NOT NULL DEFAULT 'owner',
  spki BLOB NOT NULL,
  alg INTEGER NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
-- Only a hash of each token is kept, so the database alone can't open a live link or replay a challenge.
CREATE TABLE IF NOT EXISTS bot_challenges (
  hash TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
`;

export const CHALLENGE_TTL = 2 * 60_000;
export const ENROLL_TTL = 15 * 60_000;
const ALGS = new Set([-7, -8, -257]);
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();
const hashOf = (t: string) => sha256(t).toString("hex");
const b64u = (s: string) => Buffer.from(s, "base64url");

export interface Registration {
  id: string;
  clientDataJSON: string;
  authenticatorData: string;
  publicKey: string;
  alg: number;
}

export interface Assertion {
  id: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
}

export class Passkeys {
  constructor(
    private db: DB,
    private origin: string,
    private now: () => number = Date.now,
  ) {
    db.exec(PASSKEY_SCHEMA);
  }

  get rpId(): string {
    return new URL(this.origin).hostname;
  }

  /** The owner's passkeys. */
  get enrolled(): number {
    return this.enrolledFor(OWNER);
  }

  enrolledFor(user: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM bot_passkeys WHERE user = ?").get(user) as { n: number }).n;
  }

  credentialIds(user: string = OWNER): string[] {
    return (this.db.prepare("SELECT id FROM bot_passkeys WHERE user = ?").all(user) as { id: string }[]).map((r) => r.id);
  }

  /** Every credential that isn't the owner's (the portal's sign-in page offers these). */
  portalCredentialIds(): string[] {
    return (this.db.prepare("SELECT id FROM bot_passkeys WHERE user <> ?").all(OWNER) as { id: string }[]).map((r) => r.id);
  }

  /** Remove a portal user's passkeys and burn their unused enrollment links, at once. */
  revoke(user: string): number {
    if (user === OWNER) throw new Error("the owner's passkeys can't be revoked this way");
    this.db
      .prepare("UPDATE bot_challenges SET used_at = ? WHERE used_at IS NULL AND (purpose = ? OR purpose LIKE ?)")
      .run(this.now(), `enroll:${user}`, `reg:${user}:%`);
    return Number(this.db.prepare("DELETE FROM bot_passkeys WHERE user = ?").run(user).changes);
  }

  private issue(purpose: string, ttl: number): string {
    const now = this.now();
    this.db.prepare("DELETE FROM bot_challenges WHERE expires_at < ?").run(now - 86400_000);
    const t = randomBytes(32).toString("base64url");
    this.db.prepare("INSERT INTO bot_challenges(hash, purpose, expires_at) VALUES(?, ?, ?)").run(hashOf(t), purpose, now + ttl);
    return t;
  }

  /** The purpose a live token was issued for, without using it up. */
  peek(token: string): string | undefined {
    const r = this.db.prepare("SELECT purpose FROM bot_challenges WHERE hash = ? AND used_at IS NULL AND expires_at > ?").get(hashOf(token), this.now()) as
      | { purpose: string }
      | undefined;
    return r?.purpose;
  }

  /** Use a token up; its purpose if it was live. The one place a token burns. */
  private claim(token: string): string | undefined {
    const purpose = this.peek(token);
    if (!purpose) return undefined;
    const ok = this.db.prepare("UPDATE bot_challenges SET used_at = ? WHERE hash = ? AND used_at IS NULL").run(this.now(), hashOf(token)).changes === 1;
    return ok ? purpose : undefined;
  }

  /** The token in the enrollment link Mormo texts: the owner's (15 minutes) or a portal user's. */
  enrollToken(user: string = OWNER, ttl = ENROLL_TTL): string {
    return this.issue(user === OWNER ? "enroll" : `enroll:${user}`, ttl);
  }

  /** Whose live enrollment link this is, without using it up. */
  enrollUser(token: string): string | undefined {
    const p = this.peek(token);
    return p === "enroll" ? OWNER : p?.startsWith("enroll:") ? p.slice("enroll:".length) : undefined;
  }

  /** A challenge for one action, valid two minutes, usable once. */
  challenge(purpose: string): string {
    if (reserved(purpose)) throw new Error("reserved purpose");
    return this.issue(purpose, CHALLENGE_TTL);
  }

  /** Swap a live enrollment link for a registration challenge (the link itself is used up). */
  registrationChallenge(enrollToken: string): string | undefined {
    const p = this.claim(enrollToken);
    const user = p === "enroll" ? OWNER : p?.startsWith("enroll:") ? p.slice("enroll:".length) : undefined;
    if (!user) return undefined;
    return this.issue(`reg:${user}:${hashOf(enrollToken)}`, ENROLL_TTL);
  }

  private clientData(json: string, type: string, challenge: string): void {
    const c = JSON.parse(b64u(json).toString("utf8")) as { type?: string; challenge?: string; origin?: string; crossOrigin?: boolean };
    if (c.type !== type) throw new Error("wrong ceremony type");
    if (c.challenge !== challenge) throw new Error("challenge mismatch");
    if (c.origin !== this.origin) throw new Error("wrong origin");
    if (c.crossOrigin) throw new Error("cross-origin ceremony");
  }

  private authData(raw: Buffer): { flags: number; count: number } {
    if (raw.length < 37) throw new Error("authenticator data too short");
    if (!raw.subarray(0, 32).equals(sha256(this.rpId))) throw new Error("wrong relying party");
    const flags = raw[32]!;
    // User present and user verified, both required.
    if ((flags & 0x05) !== 0x05) throw new Error("user verification is required");
    return { flags, count: raw.readUInt32BE(33) };
  }

  /** Store a new passkey; returns whose it is (fixed by the enrollment link, not the browser). */
  register(challenge: string, r: Registration): string {
    const purpose = this.claim(challenge);
    if (!purpose?.startsWith("reg:")) throw new Error("registration challenge expired or used");
    const user = purpose.split(":")[1]!;
    this.clientData(r.clientDataJSON, "webauthn.create", challenge);
    const ad = b64u(r.authenticatorData);
    const { flags } = this.authData(ad);
    if (!(flags & 0x40)) throw new Error("no credential in the authenticator data");
    // rpIdHash(32) flags(1) count(4) aaguid(16) idLen(2) id
    const len = ad.readUInt16BE(53);
    if (!ad.subarray(55, 55 + len).equals(b64u(r.id))) throw new Error("credential id mismatch");
    if (!ALGS.has(r.alg)) throw new Error("unsupported key algorithm");
    const spki = b64u(r.publicKey);
    createPublicKey({ key: spki, format: "der", type: "spki" });
    this.db.prepare("INSERT INTO bot_passkeys(id, user, spki, alg, created_at) VALUES(?, ?, ?, ?, ?)").run(r.id, user, spki, r.alg, this.now());
    return user;
  }

  /**
   * Check an assertion for a challenge, made with one of `user`'s passkeys; returns the action
   * the challenge was issued for.
   */
  verify(challenge: string, a: Assertion, user: string = OWNER): string {
    const out = this.verifyAny(challenge, a);
    if (out.user !== user) throw new Error("unknown passkey");
    return out.purpose;
  }

  /** Check an assertion made with anyone's passkey; returns the purpose and whose passkey it was. */
  verifyAny(challenge: string, a: Assertion): { purpose: string; user: string } {
    const purpose = this.claim(challenge);
    if (!purpose || reserved(purpose)) throw new Error("challenge expired or used");
    const cred = this.db.prepare("SELECT user, spki, alg, sign_count FROM bot_passkeys WHERE id = ?").get(a.id) as
      | { user: string; spki: Uint8Array; alg: number; sign_count: number }
      | undefined;
    if (!cred) throw new Error("unknown passkey");
    this.clientData(a.clientDataJSON, "webauthn.get", challenge);
    const ad = b64u(a.authenticatorData);
    const { count } = this.authData(ad);
    const signed = Buffer.concat([ad, sha256(b64u(a.clientDataJSON))]);
    const key = createPublicKey({ key: Buffer.from(cred.spki), format: "der", type: "spki" });
    const ok = verify(cred.alg === -8 ? null : "sha256", signed, key, b64u(a.signature));
    if (!ok) throw new Error("bad passkey signature");
    // Synced passkeys report 0 forever; a counter that goes backwards means a cloned key.
    if (count !== 0 && count <= cred.sign_count) throw new Error("passkey counter went backwards");
    this.db.prepare("UPDATE bot_passkeys SET sign_count = ? WHERE id = ?").run(count, a.id);
    return { purpose, user: cred.user };
  }
}

/** Enrollment links and registration challenges are never action challenges. */
const reserved = (p: string) => p === "enroll" || p.startsWith("enroll:") || p.startsWith("reg:");
