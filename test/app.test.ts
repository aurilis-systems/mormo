import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { openDb } from "../src/db.js";
import { Pages } from "../src/pages.js";
import { Passkeys } from "../src/bot/passkey.js";
import { Portal } from "../src/portal.js";
import { reportsRoute, homeLink } from "../src/reports.js";
import { APP_COOKIE, APP_SESSION_TTL, AppAuth, appRoute, layout, sectionPage, SECTIONS, type SectionLinks } from "../src/app.js";
import { UI_CSS } from "../src/ui/index.js";
import { toolByName } from "../src/tools/index.js";
import type { Config } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";

const BASE = "https://mormo.example";
const rpHash = createHash("sha256").update("mormo.example").digest();
const cd = (type: string, challenge: string) => Buffer.from(JSON.stringify({ type, challenge, origin: BASE })).toString("base64url");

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
    assertion: (challenge: string) => {
      const ad = Buffer.concat([rpHash, Buffer.from([0x05]), Buffer.from([0, 0, 0, ++counter])]);
      const clientDataJSON = cd("webauthn.get", challenge);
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

async function setup() {
  const port = await freePort();
  const home = mkdtempSync(join(tmpdir(), "mormo-app-"));
  const db = openDb(home);
  let now = Date.UTC(2026, 10, 28, 12);
  const clock = () => now;
  const cfg = { home, timezone: "UTC", pages: { listen_host: "127.0.0.1", listen_port: port, base_url: BASE } } as unknown as Config;
  const pages = new Pages(cfg, () => ({}), undefined, new Map());
  const passkeys = new Passkeys(db, BASE, clock);
  const auth = new AppAuth(db, passkeys, BASE, clock);
  const portal = new Portal({ db, passkeys, baseUrl: BASE, alert: async () => {}, text: async () => {}, now: clock });
  pages.restrict((req, url) => portal.allowed(req, url));
  // An old signed page, registered the way main.ts does.
  const reports = reportsRoute(db, pages, "UTC", clock);
  pages.route("/reports", reports);
  pages.route("/home", reports);
  const links: SectionLinks = {
    home: () => [{ label: "Ops", url: `${BASE}/ops?k=abc`, note: "what Mormo is doing now" }],
    ops: () => [{ label: "Ops page", url: `${BASE}/ops?k=abc` }],
    work: () => [{ label: "Self-edits", url: `${BASE}/changes?k=def` }],
    library: () => [{ label: "Briefs", url: `${BASE}/briefs?k=ghi` }],
    money: () => [undefined],
  };
  const app = appRoute(auth, links);
  pages.route("/", app);
  pages.route("/app/", app);
  pages.start();
  await new Promise((r) => setTimeout(r, 50));
  const base = `http://127.0.0.1:${port}`;
  const get = (path: string, cookie?: string) => fetch(base + path, { redirect: "manual", headers: cookie ? { cookie } : {} });
  const post = async (path: string, body: unknown, cookie?: string) => {
    const r = await fetch(base + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, unknown>, cookie: r.headers.get("set-cookie") ?? undefined };
  };
  const enroll = async (d: ReturnType<typeof device>) => {
    const path = new URL(auth.enrollLink()).pathname;
    const begin = await post(path, { step: "begin" });
    assert.equal(begin.status, 200);
    const fin = await post(path, { step: "finish", challenge: begin.json.challenge, registration: d.registration(String(begin.json.challenge)) });
    assert.equal(fin.status, 200, JSON.stringify(fin.json));
  };
  const login = async (d: ReturnType<typeof device>) => {
    const begin = await post("/app/login", { step: "begin" });
    return post("/app/login", { step: "finish", challenge: begin.json.challenge, assertion: d.assertion(String(begin.json.challenge)) });
  };
  return { db, pages, passkeys, auth, portal, get, post, enroll, login, advance: (ms: number) => (now += ms), stop: () => pages.stop() };
}

const cookieOf = (setCookie: string) => setCookie.split(";")[0]!;

test("app: logged out, every app page sends you to the sign-in page", async () => {
  const s = await setup();
  try {
    for (const sec of SECTIONS) {
      const r = await s.get(sec.path);
      assert.equal(r.status, 303, sec.path);
      assert.equal(r.headers.get("location"), "/app/login");
    }
    assert.equal((await s.get("/", `${APP_COOKIE}=forged`)).status, 303, "an unknown token is no session");
    assert.equal((await s.post("/app/ops", {})).status, 401, "non-GETs get 401, not a redirect");
    const page = await s.get("/app/login");
    assert.equal(page.status, 200);
    const csp = page.headers.get("content-security-policy") ?? "";
    assert.match(csp, /script-src 'nonce-[^']+'/, "the sign-in script runs by nonce only");
    assert.match(await page.text(), /navigator\.credentials\.get/);
  } finally {
    s.stop();
  }
});

test("app: a passkey sign-in gives a session that opens every section, with the nav", async () => {
  const s = await setup();
  try {
    const phone = device();
    await s.enroll(phone);
    const r = await s.login(phone);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.match(r.cookie!, new RegExp(`^${APP_COOKIE}=[A-Za-z0-9_-]{43}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${APP_SESSION_TTL / 1000}$`));
    const cookie = cookieOf(r.cookie!);
    // Every session row records whose it is.
    assert.deepEqual(s.db.prepare("SELECT user FROM app_sessions").all().map((x) => (x as { user: string }).user), ["owner"]);
    const home = await s.get("/", cookie);
    assert.equal(home.status, 200);
    const html = await home.text();
    for (const sec of SECTIONS.filter((x) => x.key !== "home")) assert.ok(html.includes(`<a href="${sec.path}">${sec.label}</a>`), `nav links ${sec.label}`);
    assert.match(html, /<nav aria-label="sections"><b aria-current="page">home<\/b> · <a href="\/app\/ops">ops<\/a> · /, "the current page in plain bold");
    assert.match(html, /href="\/ops\?k=abc"/, "links to the old page, as a path on this host");
    assert.doesNotMatch(home.headers.get("content-security-policy") ?? "", /script-src/, "section pages run no scripts");
    const work = await (await s.get("/app/work", cookie)).text();
    assert.match(work, /<b aria-current="page">work<\/b>/);
    assert.match(work, /<a href="\/">home<\/a>/);
    assert.match(work, /Self-edits/);
    assert.match(await (await s.get("/app/money", cookie)).text(), /nothing here yet/, "no bot without the node: still a page");
    assert.equal((await s.get("/app/nope", cookie)).status, 404);
    // The session lapses.
    s.advance(APP_SESSION_TTL + 1);
    assert.equal((await s.get("/", cookie)).status, 303);
  } finally {
    s.stop();
  }
});

test("app: only the owner's passkey, over a sign-in challenge, signs in", async () => {
  const s = await setup();
  try {
    const owner = device();
    await s.enroll(owner);
    // A bot action's challenge can't be spent on a sign-in.
    const c = s.passkeys.challenge("start");
    const r = await s.post("/app/login", { step: "finish", challenge: c, assertion: owner.assertion(c) });
    assert.equal(r.status, 403);
    assert.equal(r.cookie, undefined);
    // A portal user's passkey never stands in for the owner's.
    const bort = device();
    const reg = s.passkeys.registrationChallenge(s.passkeys.enrollToken("bort"))!;
    s.passkeys.register(reg, bort.registration(reg));
    const b = await s.login(bort);
    assert.equal(b.status, 400);
    assert.equal(b.cookie, undefined);
    // A portal user's enrollment link doesn't open the owner's enrollment page.
    assert.equal((await s.get(`/app/enroll/${s.passkeys.enrollToken("bort")}`)).status, 410);
    // An owner link works once.
    const path = new URL(s.auth.enrollLink()).pathname;
    assert.equal((await s.get(path)).status, 200);
    await s.post(path, { step: "begin" });
    assert.equal((await s.post(path, { step: "begin" })).status, 410);
  } finally {
    s.stop();
  }
});

test("app: old ?k= links work exactly as before, with or without a session", async () => {
  const s = await setup();
  try {
    const link = new URL(homeLink(s.pages));
    const plain = await s.get(link.pathname + link.search);
    assert.equal(plain.status, 200, "a signed link needs no sign-in");
    const owner = device();
    await s.enroll(owner);
    const cookie = cookieOf((await s.login(owner)).cookie!);
    assert.equal((await s.get(link.pathname + link.search, cookie)).status, 200);
    assert.equal((await s.get(link.pathname)).status, 404, "unsigned is still refused");
    assert.equal((await s.get(link.pathname, cookie)).status, 404, "a session doesn't stand in for the signature on old pages");
  } finally {
    s.stop();
  }
});

test("app: portal users and other hosts never reach it", async () => {
  const s = await setup();
  try {
    assert.equal((await s.get("/", "mormo_portal=anything")).status, 403, "a portal cookie gets only the portal's paths");
    assert.equal((await s.get("/app/login", "mormo_portal=anything")).status, 403);
    const r = await fetch(`http://127.0.0.1:${(s.pages as unknown as { cfg: Config }).cfg.pages.listen_port}/`, { redirect: "manual", headers: { "x-forwarded-host": "public-mormo.pasiphae.io" } });
    assert.equal(r.status, 404, "not on a public host name");
  } finally {
    s.stop();
  }
});

test("app: the layout is a plain document: a line of links, then the title", () => {
  const html = layout("Home", "home", "<p>x</p>");
  assert.match(html, /name="viewport" content="width=device-width/);
  assert.ok(html.includes(UI_CSS), "the shared design system's stylesheet");
  assert.match(html, /<title>Home · Mormo<\/title>/);
  assert.match(html, /<div class="wrap"><nav aria-label="sections"><b aria-current="page">home<\/b> · <a href="\/app\/ops">ops<\/a> · <a href="\/app\/work">work<\/a> · <a href="\/app\/library">library<\/a> · <a href="\/app\/money">money<\/a><\/nav>\n<h1>Home<\/h1>/, "signed in: the nav, then the title");
  const signIn = layout("Sign in", "", "", { nav: false });
  assert.doesNotMatch(signIn, /<nav/);
  assert.match(signIn, /<p class="meta"><a href="\/">mormo<\/a> · sign in<\/p>\n<h1>Sign in<\/h1>/);
});

test("app: a section is a plain list of links, each note after it", () => {
  const html = sectionPage("ops", [{ label: "Ops page", url: "https://mormo.example/ops?k=abc", note: "live" }, undefined]);
  assert.match(html, /<ul><li><a href="\/ops\?k=abc">Ops page<\/a> <span class="meta">— live<\/span><\/li><\/ul>/);
  assert.match(sectionPage("money", []), /<p class="meta">nothing here yet<\/p>/);
});

test("app_passkey_link: waits for approval and texts the link only to the owner", async () => {
  const tool = toolByName.get("app_passkey_link")!;
  assert.ok(tool.needsApproval && (await tool.needsApproval({} as never, {} as never)));
  const sent: string[] = [];
  const s = await setup();
  try {
    const ctx = { app: s.auth, sendToOwner: async (t: string) => void sent.push(t) } as unknown as ToolCtx;
    const out = (await tool.run({}, ctx)) as { message: string };
    assert.match(sent[0]!, /https:\/\/mormo\.example\/app\/enroll\/[A-Za-z0-9_-]{43}/);
    assert.doesNotMatch(JSON.stringify(out), /enroll/, "the model never sees the link");
  } finally {
    s.stop();
  }
});
