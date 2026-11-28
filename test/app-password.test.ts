import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { openDb } from "../src/db.js";
import { Pages } from "../src/pages.js";
import { Passkeys } from "../src/bot/passkey.js";
import { Portal } from "../src/portal.js";
import { APP_COOKIE, APP_SESSION_TTL, AppAuth, appRoute, type SectionLinks } from "../src/app.js";
import { AppPassword, FAIL_WINDOW, GLOBAL_FAIL_LIMIT, IP_FAIL_LIMIT, PASSWORD_LINK_TTL, clientIp, hashPassword, verifyPassword } from "../src/app-password.js";
import { toolByName } from "../src/tools/index.js";
import type { AlertInput } from "../src/alerts/alerts.js";
import type { Config } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";

const BASE = "https://mormo.example";
const PW = "correct horse battery staple";

async function freePort(): Promise<number> {
  return new Promise((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
}

async function setup(opts: { enabled?: boolean } = {}) {
  const port = await freePort();
  const home = mkdtempSync(join(tmpdir(), "mormo-apppw-"));
  const db = openDb(home);
  let now = Date.UTC(2026, 10, 28, 12);
  const clock = () => now;
  const cfg = { home, timezone: "UTC", pages: { listen_host: "127.0.0.1", listen_port: port, base_url: BASE } } as unknown as Config;
  const pages = new Pages(cfg, () => ({}), undefined, new Map());
  const passkeys = new Passkeys(db, BASE, clock);
  const alerts: AlertInput[] = [];
  const password = new AppPassword({ db, baseUrl: BASE, enabled: opts.enabled ?? true, alert: (a) => void alerts.push(a), endSessions: () => auth.signOutPasswords("owner"), now: clock });
  const auth = new AppAuth(db, passkeys, BASE, clock, password);
  const portal = new Portal({ db, passkeys, baseUrl: BASE, alert: async () => {}, text: async () => {}, now: clock, guestIps: ["100.64.0.99"] });
  pages.restrict((req, url) => portal.allowed(req, url));
  const links: SectionLinks = { home: () => [], ops: () => [], work: () => [], library: () => [], money: () => [] };
  const app = appRoute(auth, links);
  pages.route("/", app);
  pages.route("/app/", app);
  pages.start();
  await new Promise((r) => setTimeout(r, 50));
  const base = `http://127.0.0.1:${port}`;
  const get = (path: string, headers: Record<string, string> = {}) => fetch(base + path, { redirect: "manual", headers });
  const form = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(base + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString() });
  /** A password sign-in attempt, from a tailnet address (as Caddy forwards it). */
  const login = async (username: string, pw: string, ip = "100.64.0.1", headers: Record<string, string> = {}) => {
    const r = await fetch(base + "/app/login", {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/json", "x-forwarded-for": ip, ...headers },
      body: JSON.stringify({ step: "password", username, password: pw }),
    });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, unknown>, cookie: r.headers.get("set-cookie") ?? undefined };
  };
  /** Set the password through a fresh one-time link. */
  const setPassword = async (pw = PW, username = "owner") => {
    const path = new URL(password.link()).pathname;
    const r = await form(path, { username, password: pw, confirm: pw });
    assert.equal(r.status, 200, await r.text());
  };
  return { db, auth, password, alerts, get, form, login, setPassword, advance: (ms: number) => (now += ms), stop: () => pages.stop() };
}

const cookieOf = (setCookie: string) => setCookie.split(";")[0]!;

test("app password: scrypt hashes are salted, carry their parameters and verify only the right password", async () => {
  const a = await hashPassword(PW);
  const b = await hashPassword(PW);
  assert.match(a, /^scrypt\$15\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, b, "a fresh salt each time");
  assert.ok(!a.includes(PW) && !a.includes(Buffer.from(PW).toString("base64url")), "never the password");
  assert.equal(await verifyPassword(PW, a), true);
  assert.equal(await verifyPassword(PW, b), true);
  assert.equal(await verifyPassword(`${PW} `, a), false);
  assert.equal(await verifyPassword("", a), false);
  assert.equal(await verifyPassword(PW, "plain$text"), false, "a malformed hash never matches");
});

test("app password: the client address is the last forwarded hop, or a shared 'unknown'", () => {
  const req = (h: Record<string, string>, remote = "127.0.0.1") => ({ headers: h, socket: { remoteAddress: remote } }) as never;
  assert.equal(clientIp(req({ "x-forwarded-for": "1.2.3.4, 100.64.0.7" })), "100.64.0.7", "a client can't pick its own address by adding entries");
  assert.equal(clientIp(req({})), "127.0.0.1");
  assert.equal(clientIp(req({}, "::ffff:100.64.0.3")), "100.64.0.3");
  assert.equal(clientIp(req({ "x-forwarded-for": "<script>" })), "unknown", "nothing but an IP address reaches a log or an alert");
});

test("app password: the set link is one-time, 15 minutes, stores only a hash and replaces the old password", async () => {
  const s = await setup();
  try {
    const link = s.password.link();
    assert.match(link, /^https:\/\/mormo\.example\/app\/password\/[A-Za-z0-9_-]{43}$/);
    const path = new URL(link).pathname;
    const page = await s.get(path);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("cache-control") ?? "", /no-store/);
    assert.doesNotMatch(page.headers.get("content-security-policy") ?? "", /script-src/, "no script on the form");
    const html = await page.text();
    assert.match(html, /name="username"[^>]*autocomplete="username"/);
    assert.match(html, /type="password" name="password" autocomplete="new-password"/, "iOS offers a strong password and saves it");
    assert.equal((await s.get(path)).status, 200, "opening the link (a link preview) doesn't burn it");
    // A rejected entry leaves the link working.
    assert.equal((await s.form(path, { username: "owner", password: PW, confirm: "different" })).status, 400);
    assert.equal((await s.form(path, { username: "owner", password: "short", confirm: "short" })).status, 400);
    assert.equal(s.password.available(), false);
    const ok = await s.form(path, { username: "Owner", password: PW, confirm: PW });
    assert.equal(ok.status, 200);
    assert.equal(s.password.available(), true);
    // Only a hash with its salt, nothing that contains the password.
    const rows = s.db.prepare("SELECT * FROM app_password").all() as { user: string; username: string; hash: string }[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.user, "owner");
    assert.equal(rows[0]!.username, "owner", "usernames are lowercased so autocapitalize doesn't matter");
    assert.match(rows[0]!.hash, /^scrypt\$/);
    assert.ok(!JSON.stringify(s.db.prepare("SELECT * FROM app_password_links").all()).includes(path.split("/").pop()!), "only a hash of the link token");
    // Single use.
    assert.equal((await s.form(path, { username: "owner", password: "another long password", confirm: "another long password" })).status, 410);
    assert.equal((await s.get(path)).status, 410);
    // Expiry, and a new link retiring an older unused one.
    const late = new URL(s.password.link()).pathname;
    s.advance(PASSWORD_LINK_TTL + 1);
    assert.equal((await s.get(late)).status, 410, "expired after 15 minutes");
    const older = new URL(s.password.link()).pathname;
    const newer = new URL(s.password.link()).pathname;
    assert.equal((await s.get(older)).status, 410, "only the newest link works");
    assert.equal((await s.get(newer)).status, 200);
    assert.equal((await s.get("/app/password/nottoken")).status, 404);
    // A notify alert when it's set.
    assert.ok(s.alerts.some((a) => a.severity === "notify" && /password set/i.test(a.title)));
    assert.ok(!JSON.stringify(s.alerts).includes(PW), "alerts never carry the password");
  } finally {
    s.stop();
  }
});

test("app password: sign-in gives the same session cookie as a passkey, alerts, and fails generically", async () => {
  const s = await setup();
  try {
    // Before a password is set, the sign-in page shows only the passkey.
    assert.doesNotMatch(await (await s.get("/app/login")).text(), /Use password instead/);
    assert.equal((await s.login("owner", PW)).status, 401, "no password set: the same answer as a wrong one");
    await s.setPassword();
    const page = await (await s.get("/app/login")).text();
    assert.match(page, /navigator\.credentials\.get/, "the passkey button stays");
    assert.match(page, /<details><summary>Use password instead<\/summary>/);
    assert.match(page, /name="username" autocomplete="username"/);
    assert.match(page, /type="password" name="password" autocomplete="current-password"/);

    const wrongPw = await s.login("owner", "wrong password here", "100.64.0.2");
    const wrongUser = await s.login("bort", PW, "100.64.0.3");
    assert.equal(wrongPw.status, 401);
    assert.deepEqual(wrongPw.json, wrongUser.json, "a wrong username and a wrong password look the same");
    assert.equal(wrongPw.cookie, undefined);

    const before = s.alerts.length;
    const r = await s.login("OWNER ", PW);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.match(r.cookie!, new RegExp(`^${APP_COOKIE}=[A-Za-z0-9_-]{43}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${APP_SESSION_TTL / 1000}$`));
    const cookie = cookieOf(r.cookie!);
    assert.equal((await s.get("/", { cookie })).status, 200, "the session opens the app");
    assert.deepEqual(s.db.prepare("SELECT user, method FROM app_sessions").all().map((x) => ({ ...(x as object) })), [{ user: "owner", method: "password" }]);
    // Every successful password sign-in is its own notify alert.
    const login = s.alerts.slice(before).filter((a) => a.severity === "notify");
    assert.equal(login.length, 1);
    assert.match(login[0]!.detail, /100\.64\.0\.1/);
    await s.login("owner", PW);
    assert.equal(s.alerts.filter((a) => /Password sign-in/.test(a.title)).length, 2);
    assert.notEqual(s.alerts.at(-1)!.key, login[0]!.key, "not merged into the earlier one");
    // The session lapses like a passkey's.
    s.advance(APP_SESSION_TTL + 1);
    assert.equal((await s.get("/", { cookie })).status, 303);
  } finally {
    s.stop();
  }
});

test("app password: a new password ends every password session, not the passkey ones", async () => {
  const s = await setup();
  try {
    await s.setPassword();
    const pwCookie = cookieOf((await s.login("owner", PW)).cookie!);
    const passkeyCookie = cookieOf(s.auth.signIn("owner"));
    await s.setPassword("a brand new password");
    assert.equal((await s.get("/", { cookie: pwCookie })).status, 303, "password session ended");
    assert.equal((await s.get("/", { cookie: passkeyCookie })).status, 200, "passkey session kept");
    assert.equal((await s.login("owner", PW)).status, 401, "the old password no longer works");
    assert.equal((await s.login("owner", "a brand new password")).status, 200);
  } finally {
    s.stop();
  }
});

test("app password: 5 failures per address per 15 minutes, then refused even with the right password; urgent alert", async () => {
  const s = await setup();
  try {
    await s.setPassword();
    const ip = "100.64.0.5";
    for (let i = 0; i < IP_FAIL_LIMIT; i++) assert.equal((await s.login("owner", `wrong ${i} xxxxxxxx`, ip)).status, 401);
    const urgent = s.alerts.filter((a) => a.severity === "urgent");
    assert.equal(urgent.length, 1, "an urgent alert when the run reaches the limit");
    assert.match(urgent[0]!.detail, /100\.64\.0\.5/);
    const limited = await s.login("owner", PW, ip);
    assert.equal(limited.status, 429);
    assert.equal(limited.cookie, undefined, "not even the right password while limited");
    assert.equal((await s.login("owner", PW, "100.64.0.6")).status, 200, "another address isn't limited by it");
    s.advance(FAIL_WINDOW + 1);
    assert.equal((await s.login("owner", PW, ip)).status, 200, "the window passes");
  } finally {
    s.stop();
  }
});

test("app password: failures from many addresses trigger a global backoff", async () => {
  const s = await setup();
  try {
    await s.setPassword();
    for (let i = 0; i < GLOBAL_FAIL_LIMIT; i++) assert.equal((await s.login("owner", "wrong password xxx", `100.64.1.${i}`)).status, 401);
    assert.ok(s.alerts.some((a) => a.severity === "urgent"), "a spread-out run alerts too");
    assert.equal((await s.login("owner", PW, "100.64.2.1")).status, 429, "a fresh address waits too");
    s.advance(1001);
    assert.equal((await s.login("owner", PW, "100.64.2.1")).status, 200, "after the backoff");
  } finally {
    s.stop();
  }
});

test("app password: owner only; bort and his devices never reach it", async () => {
  const s = await setup();
  try {
    await s.setPassword();
    // There's no username that signs in anyone but the owner.
    assert.equal((await s.login("bort", PW)).status, 401);
    // A portal session or one of bort's devices gets 403 on every password path.
    const link = new URL(s.password.link()).pathname;
    for (const h of [{ cookie: "mormo_portal=anything" }, { "x-forwarded-for": "100.64.0.99" }]) {
      assert.equal((await s.get("/app/login", h)).status, 403);
      assert.equal((await s.get(link, h)).status, 403);
      assert.equal((await s.login("owner", PW, h["x-forwarded-for"] ?? "100.64.0.1", h.cookie ? { cookie: h.cookie } : {})).status, 403);
    }
    // The link still works for the owner afterwards: 403s don't burn it.
    assert.equal((await s.get(link)).status, 200);
    // Even a stray non-owner password session row would not open the app.
    const cookie = cookieOf(s.auth.signIn("bort", "password"));
    assert.equal((await s.get("/", { cookie })).status, 303);
  } finally {
    s.stop();
  }
});

test("app password: off by the owner's word, or by config", async () => {
  const s = await setup();
  try {
    await s.setPassword();
    const cookie = cookieOf((await s.login("owner", PW)).cookie!);
    const passkeyCookie = cookieOf(s.auth.signIn("owner"));
    const unused = new URL(s.password.link()).pathname;
    const off = toolByName.get("app_password_off")!;
    assert.ok(off.ownerOnly);
    assert.ok(!off.confirm, "only takes access away");
    await off.run({}, { app: s.auth } as unknown as ToolCtx);
    assert.equal(s.password.available(), false);
    assert.equal((await s.get("/", { cookie })).status, 303, "password sessions end");
    assert.equal((await s.get("/", { cookie: passkeyCookie })).status, 200, "passkeys keep working");
    assert.equal((await s.login("owner", PW)).status, 401);
    assert.equal((await s.get(unused)).status, 410, "an unused link dies with it");
    assert.doesNotMatch(await (await s.get("/app/login")).text(), /Use password instead/);
  } finally {
    s.stop();
  }
  const c = await setup({ enabled: false });
  try {
    assert.throws(() => c.password.link(), /turned off in the config/);
    assert.equal((await c.login("owner", PW)).status, 401);
    assert.doesNotMatch(await (await c.get("/app/login")).text(), /Use password instead/);
  } finally {
    c.stop();
  }
});

test("app_password_link: waits for approval and texts the link only to the owner", async () => {
  const tool = toolByName.get("app_password_link")!;
  assert.ok(tool.ownerOnly);
  assert.ok(tool.confirm && tool.needsApproval && (await tool.needsApproval({} as never, {} as never)));
  const s = await setup();
  try {
    const sent: string[] = [];
    const out = await tool.run({}, { app: s.auth, sendToOwner: async (t: string) => void sent.push(t) } as unknown as ToolCtx);
    assert.match(sent[0]!, /https:\/\/mormo\.example\/app\/password\/[A-Za-z0-9_-]{43}/);
    assert.doesNotMatch(JSON.stringify(out), /app\/password/, "the model never sees the link");
    // A failed send doesn't leak the link into the error.
    await assert.rejects(tool.run({}, { app: s.auth, sendToOwner: async (t: string) => Promise.reject(new Error(t)) } as unknown as ToolCtx), (e: Error) => !/app\/password/.test(e.message));
  } finally {
    s.stop();
  }
});
