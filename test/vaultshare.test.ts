import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { createServer } from "node:net";
import { openDb } from "../src/db.js";
import { Pages } from "../src/pages.js";
import { Passkeys } from "../src/bot/passkey.js";
import { LEGACY_AREAS, Portal, SESSION_TTL } from "../src/portal.js";
import { CLIENT_CRYPTO, OWNER_PATH, PBKDF2_ITERATIONS, PORTAL_PATH, VaultShares } from "../src/vaultshare.js";
import { PORTAL_TOOLS } from "../src/tools/portal.js";
import type { AlertInput } from "../src/alerts/alerts.js";
import type { Config } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";

const BASE = "https://mormo.example";

/** The exact script the pages ship, run under Node's WebCrypto. */
type Sealed = { ciphertext: string; iv: string; salt: string | null; iterations: number | null; key: string | null };
const client = new Function(`${CLIENT_CRYPTO}\nreturn { vsEncrypt, vsDecrypt, vsPack, vsUnpack, b64u, unb };`)() as {
  vsEncrypt: (bytes: Uint8Array, passphrase: string | null) => Promise<Sealed>;
  vsDecrypt: (s: Omit<Sealed, "key">, secret: string) => Promise<Uint8Array>;
  vsPack: (o: unknown) => Uint8Array;
  vsUnpack: (b: Uint8Array) => { t: string; text?: string; name?: string; data?: string };
  b64u: (b: ArrayBuffer | Uint8Array) => string;
  unb: (s: string) => Uint8Array;
};

async function freePort(): Promise<number> {
  return new Promise((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
}

type Reply = { status: number; body: string; headers: Record<string, string | string[] | undefined> };

async function setup(o: { enrolled?: boolean } = {}) {
  const port = await freePort();
  const home = mkdtempSync(join(tmpdir(), "mormo-vaultshare-"));
  const db = openDb(home);
  let now = Date.UTC(2026, 10, 27, 12);
  const clock = () => now;
  const cfg = { home, timezone: "UTC", pages: { listen_host: "127.0.0.1", listen_port: port, base_url: BASE } } as unknown as Config;
  const pages = new Pages(cfg, () => ({}), undefined, new Map());
  const passkeys = new Passkeys(db, BASE, clock);
  const alerts: AlertInput[] = [];
  const portal = new Portal({ db, passkeys, baseUrl: BASE, alert: async () => undefined, text: async () => undefined, now: clock });
  portal.add("bort", "Alex Example", LEGACY_AREAS);
  const recipients = () => portal.list().filter((u) => u.revoked_at === null).map((u) => u.name);
  const shares = new VaultShares({ home, pages, session: (req) => portal.session(req), recipients, enrolled: () => o.enrolled ?? true, alert: async (a) => void alerts.push(a), now: clock });
  pages.route(OWNER_PATH, (req, res, url) => shares.handle(req, res, url));
  pages.route(PORTAL_PATH, (req, res, url) => shares.handle(req, res, url));
  pages.restrict((req, url) => portal.allowed(req, url));
  pages.start();
  await new Promise((r) => setTimeout(r, 50));

  const call = (method: string, path: string, x: { cookie?: string; body?: unknown } = {}) =>
    new Promise<Reply>((resolve, reject) => {
      const body = x.body === undefined ? undefined : JSON.stringify(x.body);
      const headers: Record<string, string> = { ...(x.cookie ? { cookie: x.cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) };
      request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
        let b = "";
        res.on("data", (c) => (b += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b, headers: res.headers }));
      })
        .on("error", reject)
        .end(body);
    });
  const ownerUrl = new URL(shares.ownerLink());
  const owner = (sub: string, body?: unknown) => call(body === undefined ? "GET" : "POST", `${OWNER_PATH}${sub}${ownerUrl.search}`, { body });
  const bort = () => portal.signIn("bort").split(";")[0]!;

  /** What the owner's page does: encrypt locally, upload only the sealed parts. */
  const share = async (payload: unknown, extra: Record<string, unknown> = {}, passphrase: string | null = null) => {
    const e = await client.vsEncrypt(client.vsPack(payload), passphrase);
    const r = await owner("create", { recipient: "bort", label: "test wallet", mode: passphrase ? "passphrase" : "link", ciphertext: e.ciphertext, iv: e.iv, salt: e.salt, iterations: e.iterations, ...extra });
    assert.equal(r.status, 200, r.body);
    const j = JSON.parse(r.body) as { id: string; path: string };
    return { id: j.id, path: j.path, key: e.key, sealed: e };
  };
  const fetchShare = (id: string, cookie?: string) => call("POST", `${PORTAL_PATH}${id}/fetch`, { cookie, body: {} });

  return { home, db, shares, pages, portal, alerts, call, owner, bort, share, fetchShare, advance: (ms: number) => (now += ms), stop: () => pages.stop() };
}

const PLAIN = "0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";

test("client crypto round-trips text and files, with a link key and with a passphrase", async () => {
  const e = await client.vsEncrypt(client.vsPack({ t: "text", text: PLAIN }), null);
  assert.equal(client.unb(e.key!).length, 32);
  assert.equal(client.unb(e.iv).length, 12);
  assert.equal(e.salt, null);
  assert.equal(client.vsUnpack(await client.vsDecrypt(e, e.key!)).text, PLAIN);

  const file = new Uint8Array(64 * 1024).map((_, i) => i % 251);
  const f = await client.vsEncrypt(client.vsPack({ t: "file", name: "k.bin", data: client.b64u(file) }), null);
  const back = client.vsUnpack(await client.vsDecrypt(f, f.key!));
  assert.deepEqual(client.unb(back.data!), file);

  const p = await client.vsEncrypt(client.vsPack({ t: "text", text: PLAIN }), "correct horse battery");
  assert.equal(p.key, null);
  assert.equal(p.iterations, PBKDF2_ITERATIONS);
  assert.equal(client.vsUnpack(await client.vsDecrypt(p, "correct horse battery")).text, PLAIN);
  await assert.rejects(client.vsDecrypt(p, "wrong horse battery"));
  const other = await client.vsEncrypt(client.vsPack({ t: "text", text: "x" }), null);
  await assert.rejects(client.vsDecrypt(e, other.key!));
});

test("view-once: the recipient decrypts it once, then the ciphertext is gone", async () => {
  const t = await setup();
  try {
    const s = await t.share({ t: "text", text: PLAIN });
    assert.match(s.path, new RegExp(`^${PORTAL_PATH}[A-Za-z0-9_-]{22}$`));
    const cookie = t.bort();
    // Opening the page doesn't spend it (a link preview can't); only the POST does.
    const pageRes = await t.call("GET", s.path, { cookie });
    assert.equal(pageRes.status, 200);
    assert.ok(!pageRes.body.includes(s.sealed.ciphertext));
    const r = await t.fetchShare(s.id, cookie);
    assert.equal(r.status, 200, r.body);
    const got = JSON.parse(r.body);
    assert.equal(client.vsUnpack(await client.vsDecrypt(got, s.key!)).text, PLAIN);
    assert.equal((await t.fetchShare(s.id, cookie)).status, 410);
    const row = t.shares.db.prepare("SELECT status, ciphertext FROM shares WHERE id = ?").get(s.id) as { status: string; ciphertext: unknown };
    assert.equal(row.status, "opened");
    assert.equal(row.ciphertext, null);
    assert.deepEqual(t.shares.history().map((e) => [e.event, e.who]), [["opened", "bort"], ["created", "owner"]]);
    assert.equal(t.alerts.length, 1);
    assert.equal(t.alerts[0]!.severity, "notify");
    assert.match(t.alerts[0]!.title, /opened by bort/);
  } finally {
    t.stop();
  }
});

test("a passphrase share decrypts with the passphrase; not view-once can be reopened until expiry", async () => {
  const t = await setup();
  try {
    const s = await t.share({ t: "text", text: PLAIN }, { view_once: false }, "a long shared passphrase");
    const cookie = t.bort();
    for (let i = 0; i < 2; i++) {
      const r = await t.fetchShare(s.id, cookie);
      assert.equal(r.status, 200, r.body);
      assert.equal(client.vsUnpack(await client.vsDecrypt(JSON.parse(r.body), "a long shared passphrase")).text, PLAIN);
    }
    t.advance(25 * 3600_000);
    assert.equal((await t.fetchShare(s.id, t.bort())).status, 410);
  } finally {
    t.stop();
  }
});

test("the server never stores or logs the key or the plaintext", async () => {
  const t = await setup();
  const out: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const capture = (c: string | Uint8Array, ...rest: unknown[]): boolean => {
    out.push(String(c));
    return write(c as never, ...(rest as []));
  };
  process.stdout.write = capture as typeof process.stdout.write;
  try {
    const s = await t.share({ t: "text", text: PLAIN }, { view_once: false });
    const p = await t.share({ t: "text", text: PLAIN }, {}, "a long shared passphrase");
    await t.fetchShare(s.id, t.bort());
    // Each form a key or plaintext could take on disk or in a log line.
    const needles = [PLAIN, PLAIN.slice(2), s.key!, Buffer.from(client.unb(s.key!)).toString("hex"), Buffer.from(client.unb(s.key!)).toString("base64"), "a long shared passphrase"];
    const files: string[] = [];
    const walk = (d: string) => readdirSync(d).forEach((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : files.push(join(d, n))));
    walk(t.home);
    assert.ok(files.some((f) => f.endsWith(join("vaultshare", "shares.db"))));
    for (const f of files) {
      const raw = readFileSync(f);
      for (const n of needles) assert.ok(!raw.includes(n), `${n.slice(0, 8)}… found in ${f}`);
    }
    for (const n of needles) assert.ok(!out.join("").includes(n), "found in the log");
    for (const a of t.alerts) for (const n of needles) assert.ok(!JSON.stringify(a).includes(n));
    // Only the sealed parts are kept, and the ciphertext isn't in mormo.db (or so its backups).
    const cols = (t.shares.db.prepare("PRAGMA table_info(shares)").all() as { name: string }[]).map((c) => c.name);
    assert.ok(!cols.some((c) => /key|plain|pass/.test(c)), cols.join());
    assert.ok(!readFileSync(join(t.home, "mormo.db")).includes(Buffer.from(client.unb(p.sealed.ciphertext))));
  } finally {
    process.stdout.write = write;
    t.stop();
  }
});

test("the sweep deletes expired ciphertext and alerts the owner when it was never opened", async () => {
  const t = await setup();
  try {
    const s = await t.share({ t: "text", text: PLAIN }, { hours: 1 });
    const keep = await t.share({ t: "text", text: PLAIN }, { hours: 48 });
    t.advance(3600_000 + 1);
    assert.deepEqual(t.shares.sweep(), { expired: 1 });
    const row = t.shares.db.prepare("SELECT status, ciphertext FROM shares WHERE id = ?").get(s.id) as { status: string; ciphertext: unknown };
    assert.equal(row.status, "expired");
    assert.equal(row.ciphertext, null);
    assert.equal((t.shares.db.prepare("SELECT status FROM shares WHERE id = ?").get(keep.id) as { status: string }).status, "live");
    assert.equal(t.alerts.length, 1);
    assert.match(t.alerts[0]!.title, /expired unopened/);
    assert.equal((await t.fetchShare(s.id, t.bort())).status, 410);
    assert.equal(t.shares.history()[0]!.event, "expired");
  } finally {
    t.stop();
  }
});

test("the owner can revoke a share early", async () => {
  const t = await setup();
  try {
    const s = await t.share({ t: "text", text: PLAIN });
    const r = await t.owner("revoke", { id: s.id });
    assert.equal(r.status, 200, r.body);
    assert.equal((await t.owner("revoke", { id: s.id })).status, 404);
    assert.equal((await t.fetchShare(s.id, t.bort())).status, 410);
    assert.equal((t.shares.db.prepare("SELECT ciphertext FROM shares WHERE id = ?").get(s.id) as { ciphertext: unknown }).ciphertext, null);
    const page = await t.owner("");
    assert.equal(page.status, 200);
    assert.match(page.body, /revoked/);
    assert.match(page.body, /test wallet/);
  } finally {
    t.stop();
  }
});

test("portal access without a live passkey session is refused", async () => {
  const t = await setup();
  try {
    const s = await t.share({ t: "text", text: PLAIN });
    for (const cookie of [undefined, "mormo_portal=forged"]) {
      assert.equal((await t.call("GET", PORTAL_PATH, { cookie })).status, 403);
      assert.equal((await t.call("GET", s.path, { cookie })).status, 403);
      assert.equal((await t.fetchShare(s.id, cookie)).status, 403);
    }
    const cookie = t.bort();
    t.advance(SESSION_TTL + 1);
    assert.equal((await t.fetchShare(s.id, cookie)).status, 403);
    // Still there for when bort signs in again.
    assert.equal((t.shares.db.prepare("SELECT status FROM shares WHERE id = ?").get(s.id) as { status: string }).status, "live");
    const fresh = t.bort();
    const list = await t.call("GET", PORTAL_PATH, { cookie: fresh });
    assert.equal(list.status, 200);
    assert.match(list.body, /test wallet/);
    // A portal session can't reach the owner's page, signed link or not.
    assert.equal((await t.call("GET", `${OWNER_PATH}${new URL(t.shares.ownerLink()).search}`, { cookie: fresh })).status, 403);
  } finally {
    t.stop();
  }
});

test("the owner page needs its signed link, and shares go only to an enrolled portal user", async () => {
  const t = await setup();
  try {
    assert.equal((await t.call("GET", OWNER_PATH)).status, 404);
    assert.equal((await t.call("GET", `${OWNER_PATH}?k=AAAAAAAAAAAAAAAAAAAAAA`)).status, 404);
    const e = await client.vsEncrypt(client.vsPack({ t: "text", text: "x" }), null);
    const body = { label: "x", ciphertext: e.ciphertext, iv: e.iv };
    assert.equal((await t.call("POST", `${OWNER_PATH}create`, { body })).status, 404);
    for (const recipient of ["owner", "alice", "__proto__"]) assert.equal((await t.owner("create", { ...body, recipient })).status, 400);
    assert.equal((await t.owner("create", { ...body, hours: 7 * 24 + 1 })).status, 400);
    assert.equal((await t.owner("create", { ...body, ciphertext: "A".repeat(200_000) })).status, 413);
    assert.equal((await t.owner("create", { ...body, mode: "passphrase", salt: e.iv, iterations: 1000 })).status, 400);
    assert.equal((await t.owner("create", body)).status, 200);
    // Recipients are the portal_users rows: a new user can receive, a revoked one can't, and with
    // two to choose from the owner has to name one.
    t.portal.add("sam", "Sam Lee", ["briefs"]);
    assert.equal((await t.owner("create", body)).status, 400);
    assert.equal((await t.owner("create", { ...body, recipient: "sam" })).status, 200);
    t.portal.revoke("sam");
    assert.equal((await t.owner("create", { ...body, recipient: "sam" })).status, 400);
    assert.equal((await t.owner("create", body)).status, 200);
  } finally {
    t.stop();
  }
  const u = await setup({ enrolled: false });
  try {
    const e = await client.vsEncrypt(client.vsPack({ t: "text", text: "x" }), null);
    assert.equal((await u.owner("create", { label: "x", ciphertext: e.ciphertext, iv: e.iv })).status, 409);
  } finally {
    u.stop();
  }
});

test("pages are no-store with a strict CSP; opens are rate limited", async () => {
  const t = await setup();
  try {
    const s = await t.share({ t: "text", text: PLAIN }, { view_once: false });
    const cookie = t.bort();
    for (const r of [await t.owner(""), await t.call("GET", s.path, { cookie })]) {
      assert.equal(r.status, 200);
      assert.match(String(r.headers["cache-control"]), /no-store/);
      const csp = String(r.headers["content-security-policy"]);
      assert.match(csp, /default-src 'none'/);
      assert.match(csp, /script-src 'nonce-[^']+'/);
      assert.doesNotMatch(csp, /https?:|\*/);
      assert.doesNotMatch(r.body, /<script src|<link|https?:\/\//);
      // The inline script at least compiles (it's a template string the typechecker can't see).
      const js = /<script nonce="[^"]+">([\s\S]*)<\/script>/.exec(r.body)![1]!;
      assert.doesNotThrow(() => new Function(js));
    }
    for (let i = 0; i < 10; i++) assert.equal((await t.fetchShare(s.id, cookie)).status, 200);
    assert.equal((await t.fetchShare(s.id, cookie)).status, 429);
  } finally {
    t.stop();
  }
});

test("vault_share_link gives the model only the owner page's signed link", async () => {
  const t = await setup();
  try {
    await t.share({ t: "text", text: PLAIN });
    const tool = PORTAL_TOOLS.find((x) => x.name === "vault_share_link")!;
    const out = await tool.run({}, { vaultShares: t.shares } as unknown as ToolCtx);
    assert.deepEqual(Object.keys(out as object), ["url"]);
    assert.match((out as { url: string }).url, new RegExp(`^${BASE}${OWNER_PATH}\\?k=`));
    await assert.rejects(tool.run({}, {} as ToolCtx));
  } finally {
    t.stop();
  }
});
