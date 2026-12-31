import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { connect as netConnect, type AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import type { Server } from "node:http";
import { checkUsername } from "../chat/src/usernames.ts";
import { Store, INVITE_TTL } from "../chat/src/store.ts";
import { Queue, MESSAGE_TTL } from "../chat/src/queue.ts";
import { RateLimiter } from "../chat/src/ratelimit.ts";
import { createChatServer, COOKIE } from "../chat/src/server.ts";
import { setLogSink } from "../chat/src/log.ts";
import { APP_NAME } from "../chat/src/config.ts";
// The browser's own encryption code, run here on Node's WebCrypto.
import { generateIdentity, open, publicKeys, seal, safetyNumber } from "../chat/public/e2e.js";

// The chat app's first build (chat/, docs/plans/chat-app-plan.md): invites that work once and expire,
// first-come usernames that hold under a race, a relay that only ever carries ciphertext,
// messages that are gone after delivery or 24 hours, rate limits, and logs that never contain a
// message, a username, a token or an address.

const root = fileURLToPath(new URL("../", import.meta.url));
const ORIGIN = "https://chat.test";
const SITE = { origin: ORIGIN, rpId: "chat.test" };
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "chat-test-"));
  dirs.push(d);
  return d;
};
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A software passkey: what a phone's authenticator does, for tests. */
function authenticator(rpId = "chat.test", origin = ORIGIN) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const credId = randomBytes(16);
  const id = credId.toString("base64url");
  let count = 0;
  const cd = (type: string, challenge: string) => Buffer.from(JSON.stringify({ type, challenge, origin }));
  return {
    id,
    register(challenge: string) {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(credId.length);
      const ad = Buffer.concat([sha256(rpId), Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), len, credId]);
      return {
        id,
        clientDataJSON: cd("webauthn.create", challenge).toString("base64url"),
        authenticatorData: ad.toString("base64url"),
        publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
        alg: -7,
      };
    },
    assert(challenge: string) {
      const c = Buffer.alloc(4);
      c.writeUInt32BE(++count);
      const ad = Buffer.concat([sha256(rpId), Buffer.from([0x05]), c]);
      const data = cd("webauthn.get", challenge);
      return {
        id,
        clientDataJSON: data.toString("base64url"),
        authenticatorData: ad.toString("base64url"),
        signature: sign("sha256", Buffer.concat([ad, sha256(data)]), privateKey).toString("base64url"),
      };
    },
  };
}

async function messageKeys() {
  return publicKeys(await generateIdentity());
}

/** Enroll straight through the store (the HTTP tests below go through the server). */
async function enrollDirect(store: Store, token: string, username: string) {
  const challenge = store.enrollChallenge(token)!;
  return store.enroll({ token, challenge, username, registration: authenticator().register(challenge), keys: await messageKeys() });
}

// ── Usernames ───────────────────────────────────────────────────────────────

test("usernames: 3 to 20 of a-z 0-9 _, any case in and lowercase out, reserved words refused", () => {
  assert.deepEqual(checkUsername("Alice_99"), { ok: true, name: "alice_99" });
  for (const bad of ["ab", "a".repeat(21), "al ice", "al-ice", "alice!", "", 42, null, "ålice"]) assert.deepEqual(checkUsername(bad), { ok: false, reason: "format" }, String(bad));
  // The Kelvin sign lowercases to an ASCII k: refused before lowercasing, so no look-alikes.
  assert.equal("Kate".toLowerCase(), "kate");
  assert.deepEqual(checkUsername("Kate"), { ok: false, reason: "format" }, "the Kelvin sign, spelled as an escape");
  assert.deepEqual(checkUsername("Kate"), { ok: false, reason: "format" });
  for (const r of ["admin", "Admin", "ROOT", "mormo", "support", "everyone"]) assert.deepEqual(checkUsername(r), { ok: false, reason: "reserved" });
});

// ── Invites ─────────────────────────────────────────────────────────────────

test("an invite works once, expires after 48 hours, can be revoked, and only its hash is stored", async () => {
  let now = 1_800_000_000_000;
  const path = join(tmp(), "accounts.db");
  const store = new Store(path, SITE, () => now);

  const a = store.mintInvite();
  assert.match(a.id, /^[0-9a-f]{12}$/);
  assert.equal(a.expiresAt, now + INVITE_TTL);
  await enrollDirect(store, a.token, "first");
  // Used: no new challenge, and a second redemption with an old challenge fails too.
  assert.equal(store.enrollChallenge(a.token), undefined);
  assert.equal(store.inviteLive(a.token), false);

  const b = store.mintInvite();
  const staleChallenge = store.enrollChallenge(b.token)!;
  await enrollDirect(store, b.token, "second");
  await assert.rejects(
    async () => store.enroll({ token: b.token, challenge: staleChallenge, username: "third", registration: authenticator().register(staleChallenge), keys: await messageKeys() }),
    (e: Error & { reason?: string }) => e.reason === "invite",
  );

  // Expiry: a live challenge doesn't save an invite that has run out.
  const c = store.mintInvite();
  const ch = store.enrollChallenge(c.token)!;
  now += INVITE_TTL;
  assert.equal(store.inviteLive(c.token), false);
  assert.equal(store.enrollChallenge(c.token), undefined);
  await assert.rejects(
    async () => store.enroll({ token: c.token, challenge: ch, username: "late", registration: authenticator().register(ch), keys: await messageKeys() }),
    (e: Error & { reason?: string }) => e.reason === "challenge" || e.reason === "invite",
  );
  assert.equal(store.usernameAvailable("late").available, true, "nothing was stored");

  // Revoke by short id.
  const d = store.mintInvite();
  assert.deepEqual(store.invites().map((i) => i.id), [d.id]);
  assert.equal(store.revokeInvite("zz"), false);
  assert.equal(store.revokeInvite(d.id), true);
  assert.equal(store.inviteLive(d.token), false);

  // The sweep drops expired rows; the file never holds a token, only hashes.
  store.sweep();
  store.close();
  const raw = readFileSync(path).toString("latin1");
  for (const t of [a.token, b.token, c.token, d.token]) assert.ok(!raw.includes(t), "a token is in accounts.db");
});

// ── Usernames, first come ───────────────────────────────────────────────────

test("two people racing for one username: exactly one gets it, the other's invite still works", async () => {
  const path = join(tmp(), "accounts.db");
  // Two connections to one file, as two processes would have.
  const s1 = new Store(path, SITE);
  const s2 = new Store(path, SITE);
  const i1 = s1.mintInvite();
  const i2 = s2.mintInvite();
  const c1 = s1.enrollChallenge(i1.token)!;
  const c2 = s2.enrollChallenge(i2.token)!;
  const [k1, k2] = [await messageKeys(), await messageKeys()];
  const results = await Promise.allSettled([
    Promise.resolve().then(() => s1.enroll({ token: i1.token, challenge: c1, username: "Sam", registration: authenticator().register(c1), keys: k1 })),
    Promise.resolve().then(() => s2.enroll({ token: i2.token, challenge: c2, username: "sam", registration: authenticator().register(c2), keys: k2 })),
  ]);
  const won = results.filter((r) => r.status === "fulfilled");
  const lost = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  assert.equal(lost[0]!.reason.reason, "taken");
  assert.equal((s1.db.prepare("SELECT COUNT(*) AS n FROM accounts").get() as { n: number }).n, 1);
  // The loser's invite is untouched; they pick another name with it.
  const loser = results[0]!.status === "rejected" ? { s: s1, i: i1 } : { s: s2, i: i2 };
  assert.equal(loser.s.inviteLive(loser.i.token), true);
  const again = await enrollDirect(loser.s, loser.i.token, "sam_two");
  assert.equal(again.username, "sam_two");
  // Case-insensitive: SAM is sam.
  assert.equal(s1.usernameAvailable("SAM").reason, "taken");
  s1.close();
  s2.close();
});

// ── The relay, end to end over HTTP ─────────────────────────────────────────

let server: Server;
let base: string;
let store: Store;
let queue: Queue;
let clock = 1_800_000_000_000;
const logLines: string[] = [];
const consoleLines: string[] = [];
const restore: (() => void)[] = [];

before(async () => {
  setLogSink((l) => logLines.push(l));
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    const orig = console[m];
    console[m] = (...a: unknown[]) => void consoleLines.push(a.map(String).join(" "));
    restore.push(() => (console[m] = orig));
  }
  store = new Store(join(tmp(), "accounts.db"), SITE, () => clock);
  queue = new Queue(() => clock);
  server = createChatServer({ store, queue, limiter: new RateLimiter(() => clock), origin: ORIGIN, publicDir: join(root, "chat/public") });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server?.close();
  store?.close();
  restore.forEach((f) => f());
});

async function api(path: string, body?: unknown, cookie?: string, origin = ORIGIN) {
  const headers: Record<string, string> = { origin };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(base + path, { method: body === undefined ? "GET" : "POST", headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const setCookie = r.headers.getSetCookie()[0];
  return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, any>, cookie: setCookie?.split(";")[0], headers: r.headers };
}

/** A person with a browser: a passkey, message keys, and an account made from an invite. */
async function person(username: string) {
  const passkey = authenticator();
  const identity = await generateIdentity();
  const { token } = store.mintInvite();
  const opts = await api("/api/enroll/options", { token });
  assert.equal(opts.status, 200);
  assert.equal(opts.json.rp.name, APP_NAME);
  const r = await api("/api/enroll", { token, challenge: opts.json.challenge, username, registration: passkey.register(opts.json.challenge), keys: await publicKeys(identity) });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.match(r.cookie!, new RegExp(`^${COOKIE}=`));
  return { username: r.json.username as string, passkey, identity, cookie: r.cookie!, token };
}

test("two friends enroll, sign in, and exchange a message the server only ever holds as ciphertext", async () => {
  const alice = await person("Alice");
  const bob = await person("bob");
  assert.equal(alice.username, "alice");

  // Signing in again with the passkey gives a fresh session.
  const lo = await api("/api/login/options", {});
  const login = await api("/api/login", { challenge: lo.json.challenge, assertion: bob.passkey.assert(lo.json.challenge) });
  assert.equal(login.status, 200);
  assert.equal(login.json.username, "bob");
  bob.cookie = login.cookie!;
  // A replayed assertion doesn't work: the challenge was used up.
  assert.equal((await api("/api/login", { challenge: lo.json.challenge, assertion: bob.passkey.assert(lo.json.challenge) })).status, 401);

  // Alice looks up Bob's public keys and encrypts in "her browser".
  const bobKeys = await api("/api/users/BOB/keys", undefined, alice.cookie);
  assert.equal(bobKeys.status, 200);
  const plaintext = "meet at the usual place at 7, bring the blue folder";
  const ciphertext = await seal({ from: "alice", to: "bob", text: plaintext, at: clock }, alice.identity, bobKeys.json);
  // Bob is already waiting in a long poll when it's sent.
  const waiting = api("/api/inbox?wait=1", undefined, bob.cookie);
  await new Promise((r) => setTimeout(r, 50));
  const sent = await api("/api/messages", { to: "bob", ciphertext }, alice.cookie);
  assert.equal(sent.status, 200);

  // What the server holds is the exact opaque bytes, with no trace of the words.
  const held = (queue as unknown as { byRecipient: Map<number, Map<string, { ciphertext: Buffer }>> }).byRecipient;
  const stored = [...held.values()].flatMap((m) => [...m.values()]);
  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.ciphertext.toString("base64url"), ciphertext);
  for (const needle of [plaintext, "usual place", "blue folder"]) {
    assert.ok(!stored[0]!.ciphertext.includes(Buffer.from(needle)), "plaintext in the queue");
  }

  // Bob's long poll gets it; his browser checks the signature and decrypts.
  const inbox = await waiting;
  assert.equal(inbox.json.messages.length, 1);
  const d = inbox.json.messages[0];
  assert.deepEqual(Object.keys(d).sort(), ["ciphertext", "from", "id"]);
  const aliceKeys = (await api("/api/users/alice/keys", undefined, bob.cookie)).json;
  const m = await open(d.ciphertext, { from: d.from, to: "bob" }, bob.identity, aliceKeys);
  assert.equal(m.text, plaintext);

  // Tampering, or a claim it came from someone else, fails the signature check.
  const flipped = Buffer.from(d.ciphertext, "base64url");
  flipped[flipped.length - 1]! ^= 1;
  await assert.rejects(open(flipped.toString("base64url"), { from: "alice", to: "bob" }, bob.identity, aliceKeys));
  await assert.rejects(open(d.ciphertext, { from: "carol", to: "bob" }, bob.identity, aliceKeys));
  // The server can't open it: it has no private key, and Alice's own keys don't either.
  await assert.rejects(open(d.ciphertext, { from: "alice", to: "bob" }, alice.identity, aliceKeys));

  // The ack deletes it at once.
  assert.equal((await api("/api/ack", { ids: [d.id] }, bob.cookie)).json.deleted, 1);
  assert.equal(queue.count, 0);
  assert.equal(queue.bytes, 0);
  assert.deepEqual((await api("/api/inbox", undefined, bob.cookie)).json.messages, []);

  // Both sides compute the same safety number.
  const aPub = await publicKeys(alice.identity);
  const bPub = await publicKeys(bob.identity);
  assert.equal(await safetyNumber({ username: "alice", sig: aPub.sig }, { username: "bob", sig: bPub.sig }), await safetyNumber({ username: "bob", sig: bPub.sig }, { username: "alice", sig: aPub.sig }));
});

test("the relay takes {to, ciphertext} only, as base64url bytes, from a signed-in session on our origin", async () => {
  const carol = await person("carol");
  await person("dave");
  const ct = randomBytes(200).toString("base64url");
  assert.equal((await api("/api/messages", { to: "dave", ciphertext: ct })).status, 401, "no session");
  assert.equal((await api("/api/messages", { to: "dave", ciphertext: ct }, carol.cookie, "https://evil.test")).status, 403, "wrong origin");
  assert.equal((await api("/api/messages", { to: "dave", ciphertext: ct, text: "hello" }, carol.cookie)).status, 400, "a readable field alongside");
  assert.equal((await api("/api/messages", { to: "dave", ciphertext: "hello there, plain text!" }, carol.cookie)).status, 400, "not base64url");
  assert.equal((await api("/api/messages", { to: "dave", ciphertext: "AAAA" }, carol.cookie)).status, 400, "too short to be ciphertext");
  assert.equal((await api("/api/messages", { to: "dave", ciphertext: randomBytes(70_000).toString("base64url") }, carol.cookie)).status, 400, "too large");
  assert.equal((await api("/api/messages", { to: "nobody", ciphertext: ct }, carol.cookie)).status, 404);
  assert.equal(queue.count, 0);
});

test("security headers on pages and API, and the name placeholder filled from one constant", async () => {
  const page = await fetch(base + "/join");
  const html = await page.text();
  assert.match(html, new RegExp(`<title>${APP_NAME}</title>`));
  assert.doesNotMatch(html, /\{\{APP_NAME\}\}/);
  for (const r of [page, (await api("/api/me")).headers]) {
    const h = r instanceof Response ? r.headers : r;
    assert.match(h.get("content-security-policy")!, /default-src 'none'; script-src 'self'/);
    assert.match(h.get("strict-transport-security")!, /max-age=\d+/);
    assert.equal(h.get("referrer-policy"), "no-referrer");
  }
  // The client loads nothing from anywhere else.
  for (const f of readdirSync(join(root, "chat/public"))) assert.doesNotMatch(readFileSync(join(root, "chat/public", f), "utf8"), /https?:\/\/(?!www\.w3\.org\/2000\/svg)/, f);
  // APP_NAME is set in exactly one place.
  const src = readdirSync(join(root, "chat/src")).map((f) => readFileSync(join(root, "chat/src", f), "utf8"));
  assert.equal(src.filter((s) => /APP_NAME = /.test(s)).length, 1);
});

test("rate limits: username checks stop at 30 a minute from one address, and reset after", async () => {
  const limiter = new RateLimiter(() => clock);
  const ip = limiter.addressId("203.0.113.9");
  assert.doesNotMatch(ip, /203/, "the address is never kept as is");
  for (let i = 0; i < 30; i++) assert.equal(limiter.hit("username", ip), true);
  assert.equal(limiter.hit("username", ip), false);
  assert.equal(limiter.hit("username", limiter.addressId("203.0.113.10")), true, "per address");
  clock += 60_000;
  assert.equal(limiter.hit("username", ip), true);
  limiter.sweep();
  // Over HTTP: the 31st check in a minute gets 429.
  let last = 0;
  for (let i = 0; i < 31; i++) last = (await api("/api/username-available", { username: `name${i}` })).status;
  assert.equal(last, 429);
  clock += 60_000;
});

// ── Retention ───────────────────────────────────────────────────────────────

test("an undelivered message is gone after 24 hours; ack and ban delete at once", () => {
  let now = 0;
  const q = new Queue(() => now);
  const ct = randomBytes(100);
  q.put(1, "alice", 2, Buffer.from(ct));
  now += MESSAGE_TTL - 1;
  assert.equal(q.sweep(), 0);
  assert.equal(q.pending(2).length, 1);
  now += 1;
  assert.equal(q.pending(2).length, 0, "not handed out once expired, even before the sweep");
  assert.equal(q.sweep(), 1);
  assert.equal(q.count, 0);
  assert.equal(q.bytes, 0);

  const id = q.put(1, "alice", 2, Buffer.from(ct)) as string;
  q.put(2, "bob", 3, Buffer.from(ct));
  q.put(3, "carol", 1, Buffer.from(ct));
  assert.equal(q.ack(3, [id]), 0, "only the recipient can ack");
  assert.equal(q.dropAccount(1), 2, "to and from the banned account");
  assert.equal(q.count, 1);
});

// ── Admin socket and ban ────────────────────────────────────────────────────

test("ban: sessions end, keys go, the name stays taken, and the account can't sign in", async () => {
  const eve = await person("eve");
  const { handleAdmin } = await import("../chat/src/admin.ts");
  const r = handleAdmin(JSON.stringify({ cmd: "ban", username: "EVE" }), store, queue);
  assert.equal(r.banned, true);
  assert.equal((await api("/api/me", undefined, eve.cookie)).status, 401);
  assert.equal((await api("/api/users/eve/keys", undefined, (await person("frank")).cookie)).status, 404);
  assert.equal(store.usernameAvailable("eve").reason, "taken");
  const lo = await api("/api/login/options", {});
  assert.equal((await api("/api/login", { challenge: lo.json.challenge, assertion: eve.passkey.assert(lo.json.challenge) })).status, 401);
  // No admin command returns messages or keys.
  const list = handleAdmin(JSON.stringify({ cmd: "list" }), store, queue);
  assert.deepEqual(Object.keys(list).sort(), ["accounts", "invites"]);
  assert.doesNotMatch(JSON.stringify(list), /dh|sig|spki|ciphertext/);
  assert.equal(handleAdmin(JSON.stringify({ cmd: "messages" }), store, queue).error, "unknown command");
});

// ── Logging ─────────────────────────────────────────────────────────────────

test("nothing logs message bodies, usernames, tokens or addresses", async () => {
  // Everything above ran with the log captured. Send one more message and break a few things.
  const g = await person("grace");
  const h = await person("heidi");
  const keys = (await api("/api/users/heidi/keys", undefined, g.cookie)).json;
  const secret = "the vault code is 4417";
  const ct = await seal({ from: "grace", to: "heidi", text: secret, at: clock }, g.identity, keys);
  await api("/api/messages", { to: "heidi", ciphertext: ct }, g.cookie);
  await fetch(base + "/api/enroll", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: `{"username":"grace","oops` });
  const all = [...logLines, ...consoleLines].join("\n");
  assert.ok(logLines.some((l) => l.startsWith("admin ban")), "the log was captured");
  for (const needle of [secret, ct, g.token, h.token, "grace", "heidi", "alice", "bob", "127.0.0.1", "203.0.113", g.cookie.split("=")[1]!]) {
    assert.ok(!all.includes(needle), "a log line contains request data");
  }
  // Every line is an event code and numbers.
  for (const l of logLines) assert.match(l, /^(start|stop|sweep|admin|error)( [a-z_]+)?( [a-z_]+=-?[\d.]+)*$/);
});

test("plain node runs chat/src/main.ts as the unit does: serves pages, opens the admin socket, logs only codes", async () => {
  const state = tmp();
  const sock = join(state, "admin.sock");
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [join(root, "chat/src/main.ts")], {
    env: { PATH: process.env.PATH, NODE_NO_WARNINGS: "1", CHAT_ORIGIN: "http://localhost", CHAT_PORT: String(port), CHAT_STATE_DIR: state, CHAT_ADMIN_SOCKET: sock },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  try {
    // Generous waits: the suite runs test files in parallel, and on a loaded
    // box a fresh node process can take well over 5s to get going.
    for (let i = 0; i < 400 && !/^start$/m.test(out); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(out, /^start$/m);
    // "start" is logged right after listen() is called, not after the bind
    // completes, so retry briefly rather than race the listeners.
    const retry = async <T>(f: () => Promise<T>): Promise<T> => {
      for (let i = 0; ; i++) {
        try {
          return await f();
        } catch (e) {
          if (i >= 50) throw e;
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    };
    const r = await retry(() => fetch(`http://127.0.0.1:${port}/`));
    assert.equal(r.status, 200);
    const reply = await retry(
      () =>
        new Promise<string>((resolve, reject) => {
          const c = netConnect(sock, () => c.write('{"cmd":"list"}\n'));
          c.on("data", (d) => (resolve(String(d)), c.end()));
          c.on("error", reject);
        }),
    );
    assert.deepEqual(JSON.parse(reply), { accounts: [], invites: [] });
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
  }
  assert.match(out, /^stop$/m);
  for (const l of out.trim().split("\n")) assert.match(l, /^(start|stop|admin list)$/, "unexpected output from the server");
});

test("only chat/src/log.ts writes to the console or stdout", () => {
  const dir = join(root, "chat/src");
  for (const f of readdirSync(dir)) {
    if (f === "log.ts") continue;
    const s = readFileSync(join(dir, f), "utf8");
    assert.doesNotMatch(s, /\bconsole\.|process\.(stdout|stderr)/, `${f} writes output outside log.ts`);
  }
  // And log() takes codes from fixed lists and numbers only.
  assert.match(readFileSync(join(dir, "log.ts"), "utf8"), /export function log\(event: LogEvent, reason\?: LogReason, counts: Record<string, number>/);
});
