import { createHash, createPublicKey, verify } from "node:crypto";

// Passkey checks, copied in approach from Mormo's src/bot/passkey.ts (no code is shared at
// runtime). The browser hands over the public key as SPKI (getPublicKey()), so no CBOR parsing
// is needed. Attestation isn't used: the invite link is what vouches for a new account. User
// presence and user verification (Face ID, PIN) are required every time.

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

export interface Expect {
  challenge: string;
  origin: string;
  rpId: string;
}

/** ES256, Ed25519, RS256: what browsers' platform authenticators make. */
const ALGS = new Set([-7, -8, -257]);
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();
const b64u = (s: unknown) => {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("not base64url");
  return Buffer.from(s, "base64url");
};

function clientData(json: string, type: string, e: Expect): void {
  const c = JSON.parse(b64u(json).toString("utf8")) as { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  if (c.type !== type) throw new Error("wrong ceremony type");
  if (c.challenge !== e.challenge) throw new Error("challenge mismatch");
  if (c.origin !== e.origin) throw new Error("wrong origin");
  if (c.crossOrigin) throw new Error("cross-origin ceremony");
}

function authData(raw: Buffer, e: Expect): { flags: number; count: number } {
  if (raw.length < 37) throw new Error("authenticator data too short");
  if (!raw.subarray(0, 32).equals(sha256(e.rpId))) throw new Error("wrong relying party");
  const flags = raw[32]!;
  if ((flags & 0x05) !== 0x05) throw new Error("user verification is required");
  return { flags, count: raw.readUInt32BE(33) };
}

/** Check a new passkey; returns what to store. */
export function verifyRegistration(r: Registration, e: Expect): { id: string; spki: Buffer; alg: number } {
  clientData(r.clientDataJSON, "webauthn.create", e);
  const ad = b64u(r.authenticatorData);
  const { flags } = authData(ad, e);
  if (!(flags & 0x40)) throw new Error("no credential in the authenticator data");
  // rpIdHash(32) flags(1) count(4) aaguid(16) idLen(2) id
  if (ad.length < 55) throw new Error("authenticator data too short");
  const len = ad.readUInt16BE(53);
  const id = b64u(r.id);
  if (id.length === 0 || id.length > 1023 || !ad.subarray(55, 55 + len).equals(id)) throw new Error("credential id mismatch");
  if (!ALGS.has(r.alg)) throw new Error("unsupported key algorithm");
  const spki = b64u(r.publicKey);
  createPublicKey({ key: spki, format: "der", type: "spki" });
  return { id: r.id, spki, alg: r.alg };
}

/** Check an assertion against a stored passkey; returns the new signature counter. */
export function verifyAssertion(a: Assertion, e: Expect, cred: { spki: Uint8Array; alg: number; signCount: number }): number {
  clientData(a.clientDataJSON, "webauthn.get", e);
  const ad = b64u(a.authenticatorData);
  const { count } = authData(ad, e);
  const signed = Buffer.concat([ad, sha256(b64u(a.clientDataJSON))]);
  const key = createPublicKey({ key: Buffer.from(cred.spki), format: "der", type: "spki" });
  if (!verify(cred.alg === -8 ? null : "sha256", signed, key, b64u(a.signature))) throw new Error("bad passkey signature");
  // Synced passkeys report 0 forever; a counter that goes backwards means a cloned key.
  if (count !== 0 && count <= cred.signCount) throw new Error("passkey counter went backwards");
  return count;
}
