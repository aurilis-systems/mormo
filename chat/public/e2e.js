// End-to-end encryption for 1:1 messages, interim (docs/chat-app-run.md, "Encryption in this
// build"). The plan's protocol is MLS through OpenMLS in WASM; that integration is a build of its
// own, so this first slice uses the simplest construction built only from vetted primitives, all
// from the browser's WebCrypto (no crypto code of ours, no library from anywhere else):
//
//   - each device has a P-256 ECDH key (to receive) and a P-256 ECDSA key (to sign), made
//     non-extractable in the browser; only the public halves go to the server;
//   - each message gets a fresh ephemeral ECDH key; ECDH with the recipient's key, then
//     HKDF-SHA-256 (salt: the ephemeral public key; info: protocol label, sender, recipient)
//     gives a one-message AES-256-GCM key; sender and recipient are bound in as associated data;
//   - the sender signs everything (label, names, ephemeral key, nonce, ciphertext) with ECDSA, so
//     the recipient knows which device wrote it and nobody, the server included, can forge one.
//
// What it lacks compared with MLS: no forward secrecy if a recipient's device key is stolen
// later, and no post-compromise healing. The server still never has a key that opens a message.
//
// The same file runs in the browser (app.js) and in Node's tests (globalThis.crypto).

const PROTO = "chat-e2e-v1"; // Not the app's name, so renaming the app never breaks old messages.
const VERSION = 1;
const EPH = 65; // uncompressed P-256 point
const IV = 12;
const SIG = 64; // WebCrypto ECDSA P-256: r || s
const PAD = 128; // plaintext is padded to a multiple of this, so lengths say less

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();
const DH = { name: "ECDH", namedCurve: "P-256" };
const DSA = { name: "ECDSA", namedCurve: "P-256" };

export function b64u(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function unb64u(s) {
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Each name length-prefixed, so "ab"+"c" and "a"+"bc" sign differently. */
function names(from, to) {
  const f = enc.encode(from);
  const t = enc.encode(to);
  return concat(new Uint8Array([f.length, t.length]), f, t);
}

/** A device's keys. The private halves can't be exported, even by our own code. */
export async function generateIdentity() {
  return {
    dh: await subtle.generateKey(DH, false, ["deriveBits"]),
    sig: await subtle.generateKey(DSA, false, ["sign", "verify"]),
  };
}

/** The public halves, as SPKI base64url, for the server's directory. */
export async function publicKeys(identity) {
  return {
    dh: b64u(await subtle.exportKey("spki", identity.dh.publicKey)),
    sig: b64u(await subtle.exportKey("spki", identity.sig.publicKey)),
  };
}

async function messageKey(shared, ephRaw, from, to, usage) {
  const ikm = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const info = concat(enc.encode(PROTO), names(from, to));
  return subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: ephRaw, info }, ikm, { name: "AES-GCM", length: 256 }, false, [usage]);
}

function signed(from, to, ephRaw, iv, ct) {
  return concat(enc.encode(PROTO), names(from, to), ephRaw, iv, ct);
}

/**
 * Encrypt a message from `from` to `to`. `theirKeys` are the recipient's public keys from the
 * server (pinned by the caller). Returns base64url bytes the server relays without reading.
 */
export async function seal({ from, to, text, at }, mine, theirKeys) {
  const theirDh = await subtle.importKey("spki", unb64u(theirKeys.dh), DH, false, []);
  const eph = await subtle.generateKey(DH, true, ["deriveBits"]);
  const ephRaw = new Uint8Array(await subtle.exportKey("raw", eph.publicKey));
  const shared = await subtle.deriveBits({ name: "ECDH", public: theirDh }, eph.privateKey, 256);
  const key = await messageKey(shared, ephRaw, from, to, "encrypt");
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV));
  const body = enc.encode(JSON.stringify({ t: text, at }));
  const padded = new Uint8Array(Math.ceil((body.length + 1) / PAD) * PAD).fill(0x20);
  padded.set(body);
  const aad = concat(enc.encode(PROTO), names(from, to), ephRaw);
  const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, padded));
  const sig = new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, mine.sig.privateKey, signed(from, to, ephRaw, iv, ct)));
  return b64u(concat(new Uint8Array([VERSION]), ephRaw, iv, sig, ct));
}

/**
 * Check and decrypt a message the server says came from `from`. Throws if the signature isn't
 * the sender's (pinned) key, or anything was changed.
 */
export async function open(envelope, { from, to }, mine, senderKeys) {
  const b = unb64u(envelope);
  if (b.length < 1 + EPH + IV + SIG + 16 || b[0] !== VERSION) throw new Error("not a message this version can read");
  const ephRaw = b.subarray(1, 1 + EPH);
  const iv = b.subarray(1 + EPH, 1 + EPH + IV);
  const sig = b.subarray(1 + EPH + IV, 1 + EPH + IV + SIG);
  const ct = b.subarray(1 + EPH + IV + SIG);
  const theirSig = await subtle.importKey("spki", unb64u(senderKeys.sig), DSA, false, ["verify"]);
  const ok = await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, theirSig, sig, signed(from, to, ephRaw, iv, ct));
  if (!ok) throw new Error("signature doesn't match the sender's key");
  const ephPub = await subtle.importKey("raw", ephRaw, DH, false, []);
  const shared = await subtle.deriveBits({ name: "ECDH", public: ephPub }, mine.dh.privateKey, 256);
  const key = await messageKey(shared, ephRaw, from, to, "decrypt");
  const aad = concat(enc.encode(PROTO), names(from, to), ephRaw);
  const pt = await subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad }, key, ct);
  const m = JSON.parse(dec.decode(pt).trimEnd());
  return { text: String(m.t), at: Number(m.at) };
}

/**
 * A number two people compare in person to know no one, the server included, swapped keys: 60
 * digits from SHA-256 over both accounts' signing keys, the same on both sides.
 */
export async function safetyNumber(a, b) {
  const [x, y] = [a, b].map((k) => `${k.username}:${k.sig}`).sort();
  const h = new Uint8Array(await subtle.digest("SHA-256", enc.encode(`${PROTO}|${x}|${y}`)));
  const groups = [];
  for (let i = 0; i < 12; i++) {
    const n = ((h[i * 2] << 16) | (h[i * 2 + 1] << 8) | h[(i * 2 + 24) % 32]) % 100000;
    groups.push(String(n).padStart(5, "0"));
  }
  return groups.join(" ");
}
