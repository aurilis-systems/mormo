import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { openDb } from "../src/db.js";
import { Pages } from "../src/pages.js";
import { Passkeys } from "../src/bot/passkey.js";
import { Portal } from "../src/portal.js";
import { reportsRoute, reportsArchiveLink } from "../src/reports.js";
import { ApodSite, ApodSource, renderApodPage } from "../src/apod.js";
import { APP_COOKIE, APP_SESSION_TTL, AppAuth, apodRoute, appRoute } from "../src/app.js";
import { AppFrame, MOVED, SECTIONS, TABS } from "../src/app-nav.js";
import { FilesPage } from "../src/app-files.js";
import { ChatUploads } from "../src/app-uploads.js";
import { KeptFiles } from "../src/kept.js";
import { activityLink, activityRoute } from "../src/activity.js";
import { briefLink, briefsRoute } from "../src/briefs.js";
import { detailsRoute } from "../src/details.js";
import { Ops, opsLink } from "../src/ops.js";
import { Jobs, TurnTracker } from "../src/live.js";
import { saveBrief } from "../src/briefs.js";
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
  const frame = new AppFrame({ session: (req) => auth.privateHost(req) && auth.session(req) !== undefined, waiting: () => 2 });
  // The pages with a module and a signed link of their own, registered the way main.ts does.
  const reports = reportsRoute(db, pages, "UTC", clock, frame);
  pages.route("/reports", reports);
  pages.route("/home", reports);
  pages.route("/briefs", briefsRoute(db, pages, "UTC", undefined, frame));
  pages.route("/activity", activityRoute(db, pages, "UTC", clock, frame));
  pages.route("/alerts/", detailsRoute({ db, pages, tz: "UTC", batch: () => undefined, app: frame }));
  const kept = new KeptFiles(db, join(home, "kept"));
  const files = new FilesPage({ db, kept, uploads: new ChatUploads(db, join(home, "uploads"), clock, kept), tz: "UTC", now: clock });
  // The real ops page, as main.ts wires it: at its signed link and in place at /app/ops.
  const ops = new Ops(
    {
      db,
      tz: "UTC",
      baseUrl: BASE,
      started: now - 3600_000,
      version: () => "version 0.1.0",
      mode: () => ({ mode: "standard", model: "claude-sonnet-5-5", speed: "standard", until: null }),
      live: new TurnTracker(),
      pending: () => [],
      jobs: new Jobs(),
      logs: () => [],
    },
    clock,
  );
  pages.route("/ops", ops.route(pages));
  const app = appRoute(auth, {
    db,
    tz: "UTC",
    baseUrl: BASE,
    frame,
    ops,
    files,
    settings: () => ({ sessions: auth.sessions("owner"), version: "0.1.0" }),
    money: () => [{ label: "Positions", url: `${BASE}/positions?k=x` }],
    now: clock,
  });
  pages.route("/", app);
  pages.route("/app/", app);
  pages.start();
  await new Promise((r) => setTimeout(r, 50));
  const base = `http://127.0.0.1:${port}`;
  const get = (path: string, cookie?: string) => fetch(base + path, { redirect: "manual", headers: cookie ? { cookie } : {} });
  const post = async (path: string, body: unknown, cookie?: string, extra: Record<string, string> = {}) => {
    const r = await fetch(base + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", ...extra, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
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
  /** Enroll a passkey and sign in; the session cookie. */
  const signedIn = async () => {
    const d = device();
    await enroll(d);
    return cookieOf((await login(d)).cookie!);
  };
  return { home, kept, db, pages, passkeys, auth, portal, get, post, enroll, login, signedIn, advance: (ms: number) => (now += ms), stop: () => pages.stop() };
}

const cookieOf = (setCookie: string) => setCookie.split(";")[0]!;

test("app: logged out, every app page sends you to the sign-in page", async () => {
  const s = await setup();
  try {
    for (const path of [...SECTIONS.map((x) => x.path), "/app/inbox/alerts", "/app/ops/log", "/app/library/files", "/app/library/files/kept/1"]) {
      const r = await s.get(path);
      assert.equal(r.status, 303, path);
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
    // Every section opens, says which it is, and links all the others.
    for (const sec of SECTIONS) {
      const html = await (await s.get(sec.path, cookie)).text();
      const nav = /<nav aria-label="sections">.*?<\/nav>/.exec(html)?.[0] ?? "";
      for (const other of SECTIONS) assert.equal(nav.includes(`href="${other.path}"`), !("hidden" in other), `${sec.key} links ${other.key}`);
      assert.equal(nav.includes('aria-current="page"'), !("hidden" in sec), sec.key);
    }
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

test("app: with no messaging app set up, a command on the server prints a working one-time passkey link", () => {
  const home = mkdtempSync(join(tmpdir(), "mormo-app-link-"));
  const run = (config: string) => {
    writeFileSync(join(home, "config.toml"), config);
    return spawnSync(process.execPath, ["--import", "tsx", "src/app-link.ts"], { encoding: "utf8", env: { ...process.env, MORMO_HOME: home, MORMO_CONFIG: join(home, "config.toml") } });
  };
  const r = run('[pages]\nbase_url = "https://mormo.example"\n');
  assert.equal(r.status, 0, r.stderr);
  const token = /^https:\/\/mormo\.example\/app\/enroll\/([A-Za-z0-9_-]{43})\n$/.exec(r.stdout)?.[1];
  assert.ok(token, r.stdout);
  const passkeys = new Passkeys(openDb(home), "https://mormo.example");
  assert.ok(passkeys.registrationChallenge(token), "it starts a registration");
  assert.equal(passkeys.registrationChallenge(token), undefined, "once");
  const plain = run('[pages]\nbase_url = "http://100.64.0.1:8787"\n');
  assert.equal(plain.status, 1, "passkeys don't work without HTTPS");
  assert.equal(plain.stdout, "");
});

test("app: a signed link opens its page alone; the session opens the same page in the app, with no key on its links", async () => {
  const s = await setup();
  try {
    const id = saveBrief(s.db, { kind: "morning", title: "Saturday", html: "<p>Dry</p>" }, Date.UTC(2026, 10, 28, 7));
    s.db.prepare("INSERT INTO alerts(id, source, key, severity, title, detail, created_at, updated_at) VALUES(5, 'x', 'x', 'info', 'A thing', 'It happened', 1, 1)").run();
    const cookie = await s.signedIn();
    for (const signed of [reportsArchiveLink(s.pages), briefLink(s.pages, id), activityLink(s.pages), s.pages.signedLink("/briefs"), s.pages.signedLink("/alerts/5")]) {
      const link = new URL(signed);
      const alone = await s.get(link.pathname + link.search);
      assert.equal(alone.status, 200, `${link.pathname} needs no sign-in with its key`);
      assert.doesNotMatch(await alone.text(), /<nav aria-label="sections">/);
      assert.equal((await s.get(link.pathname)).status, 404, `${link.pathname} is refused with neither`);
      const mine = await s.get(link.pathname, cookie);
      assert.equal(mine.status, 200, `${link.pathname} by session`);
      assert.doesNotMatch(await mine.text(), /[?&;]k=/, link.pathname);
    }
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

test("app: ops has its tabs in the app; paths that moved redirect; the signed /ops link still opens it all on one page", async () => {
  const s = await setup();
  try {
    const cookie = await s.signedIn();
    for (const [path, heading] of [["/app/ops", "Needs attention"], ["/app/ops/schedule", "Loops"], ["/app/ops/system", "Spend"], ["/app/ops/log", "level:"]] as const) {
      const r = await s.get(path, cookie);
      assert.equal(r.status, 200, path);
      const html = await r.text();
      assert.ok(html.includes(heading), `${path} has ${heading}`);
      assert.doesNotMatch(html, /[?&;]k=/, "the session is the auth: no key on the page's own links");
    }
    // Paused: no script to refresh it.
    assert.doesNotMatch(await (await s.get("/app/ops?refresh=0", cookie)).text(), /<script/);
    for (const [from, to] of Object.entries(MOVED)) {
      const m = await s.get(`${from}?refresh=0`, cookie);
      assert.deepEqual([m.status, m.headers.get("location")], [301, `${to}?refresh=0`], from);
    }
    const signed = new URL(opsLink(s.pages));
    const old = await s.get(signed.pathname + signed.search);
    assert.equal(old.status, 200);
    const html = await old.text();
    for (const h of ["Needs attention", "Loops", "Spend", "Log"]) assert.ok(html.includes(`<h2>${h}</h2>`), h);
    assert.ok(html.includes(`k=${signed.searchParams.get("k")}`));
    assert.equal((await s.get("/ops", cookie)).status, 404, "a session doesn't stand in for the signature on /ops");
  } finally {
    s.stop();
  }
});

test("app: every tab in the nav is a page this server answers", async () => {
  const s = await setup();
  try {
    const cookie = await s.signedIn();
    // Self-edits, research and the approvals record need modules this setup leaves out; their own tests open them.
    const elsewhere = new Set(["/changes", "/ops/research", "/app/inbox/approvals"]);
    for (const tab of Object.values(TABS).flat().filter((t) => !elsewhere.has(t.path))) assert.equal((await s.get(tab.path, cookie)).status, 200, tab.path);
  } finally {
    s.stop();
  }
});

test("app: a file deleted on the files page can be put back for a week, then its bytes are gone", async () => {
  const s = await setup();
  try {
    const cookie = await s.signedIn();
    const src = join(s.home, "a.png");
    writeFileSync(src, "not really a picture");
    const now = Date.UTC(2026, 10, 28, 12);
    const id = s.kept.keep(src, { type: "image/png", name: "<b>harbor</b>.png", at: now })!;
    const act = (action: string, origin = BASE) => s.post("/app/library/files", { action, id: `kept/${id}` }, cookie, { origin });
    const page = async (q = "") => (await s.get(`/app/library/files${q}`, cookie)).text();
    assert.match(await page(), /&#60;b&#62;harbor/, "a file's name is text on the page");
    const file = await s.get(`/app/library/files/kept/${id}?download=1`, cookie);
    assert.equal(await file.text(), "not really a picture");
    assert.match(file.headers.get("content-disposition") ?? "", /^attachment/);
    assert.equal((await act("trash", "https://evil.example")).status, 403, "another site can't delete one");
    assert.equal((await act("trash")).status, 200);
    assert.doesNotMatch(await page(), /harbor/);
    assert.match(await page("?show=deleted"), /harbor/);
    assert.equal((await s.get(`/app/library/files/kept/${id}`, cookie)).status, 404);
    assert.equal(s.kept.get(id), undefined, "nor can a tool open it");
    assert.equal((await act("restore")).status, 200);
    assert.match(await page(), /harbor/);
    await act("trash");
    assert.equal(s.kept.purge(now + 6 * 86400_000), 0);
    assert.equal(s.kept.purge(now + 8 * 86400_000), 1);
    assert.equal((await act("restore")).status, 409);
  } finally {
    s.stop();
  }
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

test("app: /apod is the public APOD page behind the session, today by default, links on the private path", async () => {
  const s = await setup();
  try {
    // Noon in New York on 2026-12-29, APOD's "today"; NASA faked for today and yesterday.
    const noon = () => Date.parse("2026-12-29T17:00:00Z");
    const calls: string[] = [];
    const nasa = async (url: string) => {
      calls.push(url);
      const u = new URL(url);
      if (u.hostname === "assets.science.nasa.gov") return new Response(Buffer.from("JPEGDATA"), { headers: { "content-type": "image/jpeg" } });
      const day = /\/apod-basic\/2612(28|29)$/.exec(u.pathname)?.[1];
      if (!day) return new Response("nope", { status: 404 });
      const date = `2026-12-${day}`;
      return Response.json({ date, title: `Title ${date}`, explanation: `About ${date}.`, media_type: "image", url: `https://science.nasa.gov/apod/${date}/`, hdurl: `https://assets.science.nasa.gov/apod/p${date}.jpg` });
    };
    const site = new ApodSite(new ApodSource(nasa, noon), renderApodPage, noon);
    s.pages.route("/apod", apodRoute(s.auth, site));

    const out = await s.get("/apod");
    assert.equal(out.status, 303, "no session: to sign-in, like other app pages");
    assert.equal(out.headers.get("location"), "/app/login");
    assert.equal((await s.get("/apod/img/2026-12-29.jpg")).status, 303, "the image proxy too");
    assert.equal(calls.length, 0, "nothing fetched for a visitor without a session");

    const cookie = await s.signedIn();
    for (const p of ["/apod", "/apod/", "/apod/0"]) {
      const r = await s.get(p, cookie);
      assert.equal(r.status, 200, p);
      const html = await r.text();
      const bare = html.replace(/<script type="module"[\s\S]*?<\/script>/, "").replace(/<p id="pdf-export".*?<\/p>/, "");
      assert.equal(bare, String((await site.handle("/apod")).body), `${p}: the public render, plus only the Export PDF button`);
      assert.match(html, /<h1>Title 2026-12-29<\/h1>/, `${p}: today`);
      assert.match(html, /href="\/apod\/1">← previous day/);
      assert.match(html, /<img src="\/apod\/img\/2026-12-29\.jpg"/);
      assert.match(r.headers.get("content-security-policy")!, /img-src 'self'/);
      assert.equal(r.headers.get("cache-control"), "no-store", "behind a session: never cached");
    }
    const y = await (await s.get("/apod/1", cookie)).text();
    assert.match(y, /<h1>Title 2026-12-28<\/h1>/);
    assert.match(y, /href="\/apod">next day →/);
    assert.match(y, /href="\/apod\/2">← previous day/);
    const img = await s.get("/apod/img/2026-12-29.jpg", cookie);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get("content-type"), "image/jpeg");

    const before = calls.length;
    for (const p of ["/apod/-1", "/apod/1.5", "/apod/366", "/apod/abc", "/apodx"]) {
      const r = await s.get(p, cookie);
      assert.equal(r.status, 404, p);
      assert.match(r.headers.get("content-type")!, /^text\/plain/, p);
    }
    assert.equal(calls.length, before, "bad days never reach NASA");
    assert.equal((await s.post("/apod", {}, cookie)).status, 405);
  } finally {
    s.stop();
  }
});
