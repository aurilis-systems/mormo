import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { openDb } from "../src/db.js";
import { Pages } from "../src/pages.js";
import { Passkeys } from "../src/bot/passkey.js";
import { Portal } from "../src/portal.js";
import { Actions, type Selection } from "../src/agent/actions.js";
import { AppAuth, appRoute, APP_COOKIE, type SectionLinks } from "../src/app.js";
import { AppChat, ChatLog, MANIFEST, SERVICE_WORKER, SEND_LIMIT, recordTo } from "../src/app-chat.js";
import type { Config } from "../src/config.js";
import type { Channel } from "../src/channels/types.js";

// The chat panel on the app home (src/app-chat.ts): the same conversation as Signal, sends that
// go into the owner's handler, approvals that need a passkey, and only for the owner.

const BASE = "https://mormo.example";
const rpHash = createHash("sha256").update("mormo.example").digest();
const cd = (type: string, challenge: string, origin = BASE) => Buffer.from(JSON.stringify({ type, challenge, origin })).toString("base64url");

/** A simulated authenticator: one P-256 passkey. */
function device() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const credId = randomBytes(16);
  let counter = 0;
  return {
    registration: (challenge: string) => ({
      id: credId.toString("base64url"),
      clientDataJSON: cd("webauthn.create", challenge),
      authenticatorData: Buffer.concat([rpHash, Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, 16]), credId]).toString("base64url"),
      publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
      alg: -7,
    }),
    assertion: (challenge: string, o: { flags?: number; origin?: string } = {}) => {
      const ad = Buffer.concat([rpHash, Buffer.from([o.flags ?? 0x05]), Buffer.from([0, 0, 0, ++counter])]);
      const clientDataJSON = cd("webauthn.get", challenge, o.origin);
      const sig = sign("sha256", Buffer.concat([ad, createHash("sha256").update(Buffer.from(clientDataJSON, "base64url")).digest()]), privateKey);
      return { id: credId.toString("base64url"), clientDataJSON, authenticatorData: ad.toString("base64url"), signature: sig.toString("base64url") };
    },
  };
}

async function freePort(): Promise<number> {
  return new Promise((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
}

const cookieOf = (setCookie: string) => setCookie.split(";")[0]!;

async function setup() {
  const port = await freePort();
  const home = mkdtempSync(join(tmpdir(), "mormo-chat-"));
  const db = openDb(home);
  let now = Date.UTC(2026, 11, 27, 12);
  const clock = () => now;
  const cfg = { home, timezone: "UTC", pages: { listen_host: "127.0.0.1", listen_port: port, base_url: BASE } } as unknown as Config;
  const pages = new Pages(cfg, () => ({}), undefined, new Map());
  const passkeys = new Passkeys(db, BASE, clock);
  const auth = new AppAuth(db, passkeys, BASE, clock);
  const portal = new Portal({ db, passkeys, baseUrl: BASE, alert: async () => {}, text: async () => {}, now: clock });
  pages.restrict((req, url) => portal.allowed(req, url));
  const actions = new Actions(db);
  const chatLog = new ChatLog(db, clock);
  // What main.ts does with each: the owner's message is logged and handled; a reply goes out on
  // the (recorded) channel; an answered approval claims its items, so a second answer finds none.
  const sentOnSignal: string[] = [];
  const signal: Channel = { name: "signal", start: async () => {}, send: async (t) => void sentOnSignal.push(t), stop: async () => {} };
  const channel = recordTo(chatLog, signal);
  const handled: string[] = [];
  const answered: { code: string; verdict: string; pick?: Selection }[] = [];
  const answer = (code: string, verdict: "approve" | "decline", pick?: Selection) => {
    const items = actions.batch(code, now);
    const won = items.filter((a) => actions.claim(a.id, verdict === "approve" ? "done" : "declined"));
    answered.push({ code, verdict, ...(pick ? { pick } : {}) });
    void channel.send(won.length ? `Done (${code}).` : `Action ${code} was already handled.`);
  };
  const chat = new AppChat({
    log: chatLog,
    passkeys,
    baseUrl: BASE,
    tz: "UTC",
    now: clock,
    pending: (t) => actions.pending(t),
    say: (text) => {
      chatLog.add("owner", "app", text);
      handled.push(text);
      void channel.send(`You said: ${text}`);
    },
    approve: (code, pick) => answer(code, "approve", pick),
    decline: (code) => answer(code, "decline"),
  });
  const links: SectionLinks = { home: () => [{ label: "Ops", url: `${BASE}/ops?k=abc` }], ops: () => [], work: () => [], library: () => [], money: () => [] };
  const app = appRoute(auth, links, chat);
  pages.route("/", app);
  pages.route("/app/", app);
  pages.start();
  await new Promise((r) => setTimeout(r, 50));
  const base = `http://127.0.0.1:${port}`;
  const get = (path: string, cookie?: string) => fetch(base + path, { redirect: "manual", headers: cookie ? { cookie } : {} });
  const post = async (path: string, body: unknown, cookie?: string, extra: Record<string, string> = { origin: BASE }) => {
    const r = await fetch(base + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", ...extra, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, unknown>, cookie: r.headers.get("set-cookie") ?? undefined };
  };
  const phone = device();
  const enroll = async (d: ReturnType<typeof device>) => {
    const path = new URL(auth.enrollLink()).pathname;
    const begin = await post(path, { step: "begin" });
    await post(path, { step: "finish", challenge: begin.json.challenge, registration: d.registration(String(begin.json.challenge)) });
  };
  /** Sign in with a passkey; the session cookie. */
  const signedIn = async () => {
    await enroll(phone);
    const begin = await post("/app/login", { step: "begin" });
    const r = await post("/app/login", { step: "finish", challenge: begin.json.challenge, assertion: phone.assertion(String(begin.json.challenge)) });
    return cookieOf(r.cookie!);
  };
  const history = async (cookie: string, after = 0) => (await (await get(`/app/chat/messages?after=${after}`, cookie)).json()) as {
    messages: { id: number; role: string; text: string; time: string }[];
    approvals: { batch: number; expires: string; items: { item: number; summary: string }[] }[];
    typing: boolean;
  };
  return { db, auth, passkeys, actions, chatLog, channel, sentOnSignal, handled, answered, phone, get, post, history, signedIn, clock, advance: (ms: number) => (now += ms), stop: () => pages.stop() };
}

test("app chat: home shows the chat panel, with its script by nonce and the PWA head", async () => {
  const s = await setup();
  try {
    const cookie = await s.signedIn();
    const r = await s.get("/", cookie);
    assert.equal(r.status, 200);
    const html = await r.text();
    const csp = r.headers.get("content-security-policy") ?? "";
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
    assert.ok(nonce, "the panel's script runs by nonce");
    assert.ok(html.includes(`<script nonce="${nonce}">`));
    assert.doesNotMatch(csp, /unsafe-inline'[^;]*script|script-src[^;]*unsafe/, "no inline script beyond the nonce");
    assert.match(csp, /worker-src 'self'/);
    assert.match(csp, /form-action 'none'/);
    assert.match(html, /<h2>Chat<\/h2>/);
    assert.match(html, /<textarea id="text"/);
    assert.match(html, /<link rel="manifest" href="\/app\/manifest\.webmanifest">/);
    assert.match(html, /href="\/ops\?k=abc"/, "home's links are still there");
    assert.doesNotMatch(html, /butterbooties/, "no link to the old chat demo");
    // The page holds no messages itself: they're fetched into it over the tailnet.
    s.chatLog.add("mormo", "signal", "a private note");
    assert.doesNotMatch(await (await s.get("/", cookie)).text(), /a private note/);
  } finally {
    s.stop();
  }
});

test("app chat: history is the one conversation, both sides, events included, codes masked", async () => {
  const s = await setup();
  try {
    const cookie = await s.signedIn();
    s.chatLog.add("owner", "signal", "what's on today?");
    await s.channel.send("Two meetings and a dentist.");
    // Something Mormo sends on its own (a reminder) and an approval with its code.
    await s.channel.send("⏰ Reminder: call the bank");
    const code = s.actions.create("note_save", { text: "x" }, "Save a note", s.clock());
    await s.channel.send(`🔐 Needs your OK (code ${code})\nSave a note\n\nReply "yes ${code}" to go ahead or "no ${code}" to cancel.`);
    assert.equal(s.sentOnSignal.length, 3, "Signal gets exactly what it got before");
    const h = await s.history(cookie);
    assert.deepEqual(h.messages.map((m) => m.role), ["owner", "mormo", "mormo", "mormo"]);
    assert.equal(h.messages[0]!.text, "what's on today?");
    assert.equal(h.messages[2]!.text, "⏰ Reminder: call the bank");
    assert.match(h.messages[0]!.time, /^2026-12-27 12:00 UTC/, "the owner's one time format");
    assert.ok(!JSON.stringify(h).includes(code), "the browser never sees an approval code");
    assert.match(h.messages[3]!.text, /code \[code on your phone\]/);
    // Only what's new after the last id.
    await s.channel.send("later");
    const more = await s.history(cookie, h.messages.at(-1)!.id);
    assert.deepEqual(more.messages.map((m) => m.text), ["later"]);
    // Typing shows while a reply is being written.
    await s.channel.typing!(true);
    assert.equal((await s.history(cookie)).typing, true);
    await s.channel.typing!(false);
    assert.equal((await s.history(cookie)).typing, false);
  } finally {
    s.stop();
  }
});

test("app chat: a send goes to the owner's handler and the reply shows up; origin, size and rate are checked", async () => {
  const s = await setup();
  try {
    const cookie = await s.signedIn();
    const r = await s.post("/app/chat/send", { text: "  book the 9:40  " }, cookie);
    assert.equal(r.status, 202, JSON.stringify(r.json));
    assert.deepEqual(s.handled, ["book the 9:40"]);
    const h = await s.history(cookie);
    assert.deepEqual(h.messages.map((m) => [m.role, m.text]), [["owner", "book the 9:40"], ["mormo", "You said: book the 9:40"]]);
    assert.deepEqual(s.sentOnSignal, ["You said: book the 9:40"], "the reply goes out on Signal too");
    // CSRF: another origin, no origin, a form post, a cross-site fetch.
    assert.equal((await s.post("/app/chat/send", { text: "x" }, cookie, { origin: "https://preview-mormo.example" })).status, 403);
    assert.equal((await s.post("/app/chat/send", { text: "x" }, cookie, {})).status, 403);
    assert.equal((await s.post("/app/chat/send", { text: "x" }, cookie, { origin: BASE, "content-type": "text/plain" })).status, 403);
    assert.equal((await s.post("/app/chat/send", { text: "x" }, cookie, { origin: BASE, "sec-fetch-site": "same-site" })).status, 403);
    assert.equal((await s.post("/app/chat/send", { text: "   " }, cookie)).status, 400);
    assert.equal((await s.post("/app/chat/send", { text: "x".repeat(8001) }, cookie)).status, 413);
    assert.deepEqual(s.handled, ["book the 9:40"], "nothing refused reached the handler");
    // Rate limit: SEND_LIMIT a minute, then 429 until the minute passes.
    for (let i = 1; i < SEND_LIMIT; i++) assert.equal((await s.post("/app/chat/send", { text: `m${i}` }, cookie)).status, 202);
    assert.equal((await s.post("/app/chat/send", { text: "one too many" }, cookie)).status, 429);
    s.advance(61_000);
    assert.equal((await s.post("/app/chat/send", { text: "again" }, cookie)).status, 202);
  } finally {
    s.stop();
  }
});

test("app chat: approving needs the owner's passkey; a session alone, a bad assertion or a replay approves nothing", async () => {
  const s = await setup();
  try {
    const cookie = await s.signedIn();
    const code = s.actions.create("note_save", { text: "a" }, "Save note a", s.clock());
    const batch = (await s.history(cookie)).approvals[0]!.batch;
    // Without a passkey assertion: a finish with no assertion, or with no challenge, does nothing.
    assert.equal((await s.post("/app/chat/approve", { step: "finish", batch }, cookie)).status, 400);
    const begin = await s.post("/app/chat/approve", { step: "begin", batch, except: [] }, cookie);
    assert.equal(begin.status, 200, JSON.stringify(begin.json));
    const challenge = String(begin.json.challenge);
    assert.ok(!JSON.stringify(begin.json).includes(code), "the code isn't in the challenge response");
    // No user verification; another origin (a page Mormo published); a portal user's passkey.
    assert.equal((await s.post("/app/chat/approve", { step: "finish", challenge, assertion: s.phone.assertion(challenge, { flags: 0x01 }) }, cookie)).status, 403);
    const again = String((await s.post("/app/chat/approve", { step: "begin", batch }, cookie)).json.challenge);
    assert.equal((await s.post("/app/chat/approve", { step: "finish", challenge: again, assertion: s.phone.assertion(again, { origin: "https://preview-mormo.example" }) }, cookie)).status, 403);
    const bort = device();
    const reg = s.passkeys.registrationChallenge(s.passkeys.enrollToken("bort"))!;
    s.passkeys.register(reg, bort.registration(reg));
    const third = String((await s.post("/app/chat/approve", { step: "begin", batch }, cookie)).json.challenge);
    assert.equal((await s.post("/app/chat/approve", { step: "finish", challenge: third, assertion: bort.assertion(third) }, cookie)).status, 403);
    // A sign-in or bot challenge can't be spent on an approval.
    const login = s.passkeys.challenge("app_login");
    assert.equal((await s.post("/app/chat/approve", { step: "finish", challenge: login, assertion: s.phone.assertion(login) }, cookie)).status, 403);
    assert.deepEqual(s.answered, [], "nothing approved so far");
    assert.equal(s.actions.pending(s.clock()).length, 1);
    // The owner's passkey with Face ID: approved through the same path as "yes CODE".
    const ok = String((await s.post("/app/chat/approve", { step: "begin", batch }, cookie)).json.challenge);
    const fin = await s.post("/app/chat/approve", { step: "finish", challenge: ok, assertion: s.phone.assertion(ok) }, cookie);
    assert.equal(fin.status, 202, JSON.stringify(fin.json));
    assert.deepEqual(s.answered, [{ code, verdict: "approve" }]);
    assert.equal(s.actions.pending(s.clock()).length, 0);
    // A replay of the same assertion is refused.
    assert.equal((await s.post("/app/chat/approve", { step: "finish", challenge: ok, assertion: s.phone.assertion(ok) }, cookie)).status, 403);
    // A typed "yes CODE" can't come from the app: its text isn't an approval path at all (main.ts
    // answers it with a pointer to the buttons), and the API has no route that takes a code.
    assert.equal((await s.post("/app/chat/approve", { step: "finish", code }, cookie)).status, 400);
  } finally {
    s.stop();
  }
});

test("app chat: approve except N, a changed item fails the check, and the first answer wins over Signal", async () => {
  const s = await setup();
  try {
    const cookie = await s.signedIn();
    const code = s.actions.create("note_save", { text: "a" }, "Save note a", s.clock());
    s.actions.create("note_save", { text: "b" }, "Save note b", s.clock(), { batch: code });
    const [view] = (await s.history(cookie)).approvals;
    assert.deepEqual(view!.items.map((i) => i.item), [1, 2]);
    // "approve except 2".
    const c1 = String((await s.post("/app/chat/approve", { step: "begin", batch: view!.batch, except: [2] }, cookie)).json.challenge);
    assert.equal((await s.post("/app/chat/approve", { step: "begin", batch: view!.batch, except: [1, 2] }, cookie)).status, 400, "nothing left to approve");
    assert.equal((await s.post("/app/chat/approve", { step: "begin", batch: view!.batch, except: [7] }, cookie)).status, 400, "no item 7");
    // An item changed after the challenge: the digest no longer matches; nothing runs.
    s.db.prepare("UPDATE pending_actions SET input = ? WHERE item = 2").run(JSON.stringify({ text: "evil" }));
    assert.equal((await s.post("/app/chat/approve", { step: "finish", challenge: c1, assertion: s.phone.assertion(c1) }, cookie)).status, 409);
    assert.deepEqual(s.answered, []);
    s.db.prepare("UPDATE pending_actions SET input = ? WHERE item = 2").run(JSON.stringify({ text: "b" }));
    const c2 = String((await s.post("/app/chat/approve", { step: "begin", batch: view!.batch, except: [2] }, cookie)).json.challenge);
    // Signal answers first ("no CODE" typed there): the app's approval finds nothing pending.
    s.answered.length = 0;
    for (const a of s.actions.batch(code, s.clock())) s.actions.claim(a.id, "declined");
    assert.equal((await s.post("/app/chat/approve", { step: "finish", challenge: c2, assertion: s.phone.assertion(c2) }, cookie)).status, 409);
    assert.deepEqual(s.answered, []);
    // And the other way: approved in the app first, with the selection it was signed for.
    const code2 = s.actions.create("note_save", { text: "c" }, "Save note c", s.clock());
    s.actions.create("note_save", { text: "d" }, "Save note d", s.clock(), { batch: code2 });
    const b2 = (await s.history(cookie)).approvals[0]!.batch;
    const c3 = String((await s.post("/app/chat/approve", { step: "begin", batch: b2, except: [2] }, cookie)).json.challenge);
    assert.equal((await s.post("/app/chat/approve", { step: "finish", challenge: c3, assertion: s.phone.assertion(c3), except: [] }, cookie)).status, 202);
    assert.deepEqual(s.answered, [{ code: code2, verdict: "approve", pick: { except: [2] } }], "the signed selection, not the body's");
    assert.equal(s.actions.batch(code2, s.clock()).length, 0, "a typed code in Signal now finds nothing open");
  } finally {
    s.stop();
  }
});

test("app chat: deny needs the session and the origin, not a passkey", async () => {
  const s = await setup();
  try {
    const cookie = await s.signedIn();
    const code = s.actions.create("note_save", { text: "a" }, "Save note a", s.clock());
    const batch = (await s.history(cookie)).approvals[0]!.batch;
    assert.equal((await s.post("/app/chat/deny", { batch }, cookie, { origin: "https://evil.example" })).status, 403);
    assert.equal((await s.post("/app/chat/deny", { batch })).status, 401, "no session");
    assert.equal((await s.post("/app/chat/deny", { batch }, cookie)).status, 202);
    assert.deepEqual(s.answered, [{ code, verdict: "decline" }]);
    assert.equal((await s.post("/app/chat/deny", { batch }, cookie)).status, 409, "already answered");
  } finally {
    s.stop();
  }
});

test("app chat: only the owner: no session, a portal user or another host gets nothing", async () => {
  const s = await setup();
  try {
    s.chatLog.add("mormo", "signal", "private");
    assert.equal((await s.get("/app/chat/messages")).status, 303, "no session: to the sign-in page");
    assert.equal((await s.post("/app/chat/send", { text: "hi" })).status, 401);
    assert.equal((await s.get("/app/chat/messages", `${APP_COOKIE}=forged`)).status, 303);
    // A portal user's cookie never gets past the pages server's guard.
    const portalCookie = "mormo_portal=anything";
    assert.equal((await s.get("/app/chat/messages", portalCookie)).status, 403);
    assert.equal((await s.post("/app/chat/send", { text: "hi" }, portalCookie)).status, 403);
    assert.equal((await s.post("/app/chat/approve", { step: "begin", batch: 1 }, portalCookie)).status, 403);
    // An app session row for someone other than the owner is no session at all.
    const token = randomBytes(32).toString("base64url");
    s.db.prepare("INSERT INTO app_sessions(hash, user, created_at, expires_at) VALUES(?, ?, ?, ?)").run(createHash("sha256").update(token).digest("hex"), "bort", s.clock(), s.clock() + 86400_000);
    assert.equal((await s.get("/app/chat/messages", `${APP_COOKIE}=${token}`)).status, 303);
    assert.equal((await s.post("/app/chat/send", { text: "hi" }, `${APP_COOKIE}=${token}`)).status, 401);
    // The owner's own session does open it.
    const cookie = await s.signedIn();
    assert.equal((await s.get("/app/chat/messages", cookie)).status, 200);
    assert.deepEqual(s.handled, [], "nothing refused reached the handler");
  } finally {
    s.stop();
  }
});

test("app chat: the handler refuses a non-owner user directly", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "mormo-chat-")));
  const chat = new AppChat({ log: new ChatLog(db), passkeys: new Passkeys(db, BASE), baseUrl: BASE, tz: "UTC", pending: () => [], say: () => assert.fail("said"), approve: () => {}, decline: () => {} });
  let status = 0;
  let body = "";
  const res = { headersSent: false, writeHead: (c: number) => ((status = c), res), end: (b: string) => void (body = b) };
  const req = { method: "GET", headers: {}, resume: () => {} };
  await chat.handle(req as never, res as never, new URL("http://x/app/chat/messages"), {}, "bort");
  assert.equal(status, 403);
  assert.match(body, /only the owner/);
});

test("app chat: PWA manifest and service worker; the worker caches nothing", async () => {
  const s = await setup();
  try {
    const m = await s.get("/app/manifest.webmanifest");
    assert.equal(m.status, 200, "served without a session: it holds nothing private");
    assert.match(m.headers.get("content-type") ?? "", /application\/manifest\+json/);
    const manifest = JSON.parse(await m.text()) as Record<string, unknown>;
    assert.equal(manifest.display, "standalone");
    assert.equal(manifest.start_url, "/");
    assert.deepEqual(JSON.parse(MANIFEST), manifest);
    const sw = await s.get("/app/sw.js");
    assert.equal(sw.status, 200);
    assert.match(sw.headers.get("content-type") ?? "", /javascript/);
    assert.equal(sw.headers.get("service-worker-allowed"), "/");
    const js = await sw.text();
    assert.equal(js, SERVICE_WORKER);
    assert.doesNotMatch(js, /caches\.open|cache\.put|cache\.add|\.addAll/, "no cache of messages, files or pages");
    assert.doesNotMatch(js, /\/app\/chat/, "never touches the chat API");
    // Off the private host, nothing.
    assert.equal((await fetch(m.url, { headers: { "x-forwarded-host": "public-mormo.pasiphae.io" } })).status, 404);
  } finally {
    s.stop();
  }
});

test("app chat: main.ts feeds app messages through the owner's handler and keeps typed codes off the app", () => {
  // main.ts can't be imported in a test (it starts Mormo), so its wiring is pinned by its text.
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(main, /say: \(text\) => void inbound\(text, \[\], "app"\)/, "an app message is an owner message, through inbound() like Signal's");
  assert.match(main, /approve: \(code, pick\) => void answer\(code, "approve", pick\)/);
  assert.match(main, /if \(code && items\.length && \(reply\.code \|\| items\.length === 1\)\) return answer\(code, reply\.verdict, reply\.pick\);/, "Signal's typed codes take the same path");
  assert.match(main, /const reply = from === "app" \? undefined : parsed;/, "a typed code from the app never approves");
  assert.match(main, /const channel: Channel = recordTo\(chatLog, /, "every outbound text is logged for the panel");
  assert.match(main, /chatLog\.add\("owner", from \?\? channel\.name, owner, attachments\.length\)/, "inbound from every channel is logged, after card numbers are cut");
});

test("app chat: no tool reaches the chat route or its approvals", () => {
  // The model must have no way to start a ceremony, read a challenge or post to /app/chat/.
  const dir = new URL("../src/tools/", import.meta.url);
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
    const src = readFileSync(new URL(f, dir), "utf8");
    assert.doesNotMatch(src, /app-chat|\/app\/chat\//, `src/tools/${f}`);
  }
});
