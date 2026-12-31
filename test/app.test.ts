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
import { APP_COOKIE, APP_SESSION_TTL, AppAuth, apodRoute, appRoute, layout, NAV, NAV_ORDER, sectionPage, sectionView, SECTIONS, activityNote, briefsNote, reportsNote, selfEditsNote, type AppLink, type SectionLinks } from "../src/app.js";
import { Ops, opsLink } from "../src/ops.js";
import { Jobs, TurnTracker } from "../src/live.js";
import { kvSet } from "../src/db.js";
import { logApproval } from "../src/activity.js";
import { saveBrief } from "../src/briefs.js";
import { saveReport } from "../src/reports.js";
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
  // Sections shaped like main.ts's; the bot can be switched on to give money its one page.
  const state = { bot: false };
  const links: SectionLinks = {
    home: () => [{ label: "Ops", url: `${BASE}/ops?k=abc`, note: "what Mormo is doing now" }],
    ops: () => [{ label: "Ops", url: opsLink(pages), render: (sp, nav) => ops.page(sp, nav) }],
    work: () => [
      { label: "Self-edits", url: `${BASE}/changes?k=def`, note: "1 building, last shipped #70 at 07:43" },
      { label: "Activity", url: `${BASE}/activity?k=jkl`, note: "12 approvals today" },
    ],
    library: () => [
      { label: "Briefs", url: `${BASE}/briefs?k=ghi`, note: "latest Sat Nov 28 morning" },
      { label: "Reports", url: `${BASE}/reports?k=mno` },
    ],
    money: () => [state.bot ? { label: "Trading bot", url: `${BASE}/bot/` } : undefined],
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
  /** Enroll a passkey and sign in; the session cookie. */
  const signedIn = async () => {
    const d = device();
    await enroll(d);
    return cookieOf((await login(d)).cookie!);
  };
  return { db, pages, passkeys, auth, portal, state, get, post, enroll, login, signedIn, advance: (ms: number) => (now += ms), stop: () => pages.stop() };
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
    for (const sec of NAV.filter((x) => x.key !== "home")) assert.ok(html.includes(`<a href="${sec.path}">${sec.label}</a>`), `nav links ${sec.label}`);
    assert.match(html, /<nav aria-label="sections"><b aria-current="page">home<\/b> · <a href="\/app\/work">work<\/a> · /, "the current page in plain bold");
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

test("app: old ?k= links work exactly as before, with or without a session", async () => {
  const s = await setup();
  try {
    const link = new URL(reportsArchiveLink(s.pages));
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
  assert.match(html, /<div class="wrap"><nav aria-label="sections"><b aria-current="page">home<\/b> · <a href="\/app\/work">work<\/a> · <a href="\/app\/library">library<\/a><\/nav>\n<h1>Home<\/h1>/, "signed in: the nav, then the title");
  const signIn = layout("Sign in", "", "", { nav: false });
  assert.doesNotMatch(signIn, /<nav/);
  assert.match(signIn, /<p class="meta"><a href="\/">mormo<\/a> · sign in<\/p>\n<h1>Sign in<\/h1>/);
});

test("app: a section index is a plain list of links, each live line after it", () => {
  const html = sectionPage("work", [{ label: "Self-edits", url: "https://mormo.example/changes?k=abc", note: "1 building" }, undefined, { label: "Activity", url: "https://mormo.example/activity?k=d", note: "<b>" }]);
  assert.match(html, /<ul><li><a href="\/changes\?k=abc">Self-edits<\/a> <span class="meta">— 1 building<\/span><\/li><li><a href="\/activity\?k=d">Activity<\/a> <span class="meta">— &#60;b&#62;<\/span><\/li><\/ul>/);
  assert.match(sectionPage("money", []), /<p class="meta">nothing here yet<\/p>/);
});

test("app: /app/work/ops is the live ops page itself, under work in the nav; old app paths redirect; the signed /ops link still works", async () => {
  const s = await setup();
  try {
    const cookie = await s.signedIn();
    const r = await s.get("/app/work/ops", cookie);
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.match(html, /<nav aria-label="sections"><a href="\/">home<\/a> · <b aria-current="page">work<\/b> · /, "the app's nav, work current");
    // Where ops used to be, and the chat's bare path, still land: query kept, behind the session.
    for (const [from, to] of [["/app/ops", "/app/work/ops"], ["/app/ops/", "/app/work/ops"], ["/app/ops?refresh=0", "/app/work/ops?refresh=0"], ["/app/chat", "/"]]) {
      const m = await s.get(from, cookie);
      assert.deepEqual([m.status, m.headers.get("location")], [301, to], from);
    }
    assert.equal((await s.get("/app/ops")).headers.get("location"), "/app/login", "no session: sign in first");
    for (const h of ["Agent", "Loops", "Approvals", "Spend", "Host", "Log"]) assert.ok(html.includes(`<h2>${h}</h2>`), `ops section ${h}`);
    assert.match(html, /<meta http-equiv="refresh" content="5">/);
    assert.doesNotMatch(html, /k=/, "the session is the auth: no key on the page's own links");
    assert.match(html, /<a href="\?level=info&#38;refresh=0">pause<\/a>/);
    assert.match(await (await s.get("/app/work/ops?refresh=0", cookie)).text(), /paused/);
    assert.doesNotMatch(r.headers.get("content-security-policy") ?? "", /script-src/);
    // The old signed link is untouched: no nav, its key on its links, unsigned still refused.
    const signed = new URL(opsLink(s.pages));
    const old = await s.get(signed.pathname + signed.search);
    assert.equal(old.status, 200);
    const oldHtml = await old.text();
    assert.doesNotMatch(oldHtml, /<nav/);
    assert.ok(oldHtml.includes(`k=${signed.searchParams.get("k")}`));
    assert.equal((await s.get("/ops", cookie)).status, 404, "a session doesn't stand in for the signature on /ops");
  } finally {
    s.stop();
  }
});

test("app: the nav is home · work · library on every section, with or without the bot; calendar has its slot; money opens by URL; no chat link out", async () => {
  const want = `<nav aria-label="sections">${[
    ["home", "/"],
    ["work", "/app/work"],
    ["library", "/app/library"],
  ]
    .map(([label, path]) => `<a href="${path}">${label}</a>`)
    .join(" · ")}</nav>`;
  // The current section is bold, not a link; put it back as one to compare the whole line.
  const navOf = (html: string) => /<nav aria-label="sections">.*?<\/nav>/.exec(html)?.[0].replace(/<b aria-current="page">(\w+)<\/b>/, (_, l: string) => `<a href="${l === "home" ? "/" : `/app/${l}`}">${l}</a>`);
  assert.deepEqual(
    NAV.map((s) => [s.label, s.path]),
    [
      ["home", "/"],
      ["work", "/app/work"],
      ["library", "/app/library"],
    ],
  );
  assert.deepEqual([...NAV_ORDER], ["home", "calendar", "work", "library"], "a Calendar tab goes after home once its section exists");
  // The old e2e chat demo is gone from the nav; chat is the panel on home.
  assert.ok(NAV.every((s) => s.path.startsWith("/")), "nothing in the nav leaves the app");
  const s = await setup();
  try {
    const cookie = await s.signedIn();
    for (const bot of [false, true]) {
      s.state.bot = bot;
      for (const sec of SECTIONS) {
        const r = await s.get(sec.path, cookie);
        if (r.status === 303) continue; // money with the bot goes straight to the dashboard: checked below
        assert.equal(r.status, 200, `${sec.path} bot=${bot}`);
        const html = await r.text();
        assert.equal(navOf(html), want, `${sec.path} bot=${bot}`);
        assert.doesNotMatch(html, /butterbooties|>chat<\/a>/, `${sec.path}: no link out to the old chat demo`);
        assert.doesNotMatch(html.match(/<nav[\s\S]*?<\/nav>/)![0], /money/, `${sec.path} bot=${bot}: no money in the nav`);
      }
    }
    // Money still opens by its URL: a page without the bot, the dashboard with it.
    s.state.bot = false;
    const without = await s.get("/app/money", cookie);
    assert.equal(without.status, 200);
    assert.match(await without.text(), /<h1>Money<\/h1>/);
    s.state.bot = true;
    const withBot = await s.get("/app/money", cookie);
    assert.equal(withBot.status, 303);
    assert.equal(withBot.headers.get("location"), "/bot/");
    assert.equal((await s.get("/app/money")).status, 303, "and still only with a session");
    assert.equal((await s.get("/app/money")).headers.get("location"), "/app/login");
  } finally {
    s.stop();
  }
});

/** Links on a page outside its nav: a stub is a page with exactly one. */
const linksOutsideNav = (html: string) => (html.replace(/<nav[\s\S]*?<\/nav>/, "").match(/<a href=/g) ?? []).length;

test("app: no section renders a single-link stub", async () => {
  // Over every section and any number of pages: one page is shown or gone to, never listed alone.
  const page = (n: number): AppLink => ({ label: `p${n}`, url: `https://mormo.example/p${n}?k=x` });
  for (const sec of SECTIONS.filter((x) => x.key !== "home"))
    for (let n = 0; n <= 3; n++) {
      const v = sectionView(sec.key, Array.from({ length: n }, (_, i) => page(i)));
      if (v.kind === "index") assert.notEqual(v.links.length, 1, `${sec.key} with ${n}`);
      if (n === 1) assert.deepEqual(v, { kind: "redirect", url: "/p0?k=x" }, `${sec.key} with one page goes to it`);
    }
  const s = await setup();
  try {
    const cookie = await s.signedIn();
    for (const bot of [false, true]) {
      s.state.bot = bot;
      for (const sec of SECTIONS.filter((x) => x.key !== "home")) {
        const r = await s.get(sec.path, cookie);
        if (r.status === 303) {
          assert.doesNotMatch(r.headers.get("location") ?? "", /^\/app\//, `${sec.path} redirects to the page, not another stub`);
          continue;
        }
        assert.equal(r.status, 200, sec.path);
        assert.notEqual(linksOutsideNav(await r.text()), 1, `${sec.path} is a single-link stub`);
      }
    }
    // With the bot, money is its one page: straight there.
    const money = await s.get("/app/money", cookie);
    assert.equal(money.status, 303);
    assert.equal(money.headers.get("location"), "/bot/");
    const work = await (await s.get("/app/work", cookie)).text();
    assert.match(work, /Self-edits<\/a> <span class="meta">— 1 building, last shipped #70 at 07:43<\/span>/);
  } finally {
    s.stop();
  }
});

test("app: section live lines read counts and times from the data", () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "mormo-app-lines-")));
  const now = Date.UTC(2026, 10, 28, 12);
  assert.equal(briefsNote(db, "UTC"), "none yet");
  assert.equal(reportsNote(db, "UTC"), "none yet");
  assert.equal(activityNote(db, now, "UTC"), "0 approvals today");
  saveBrief(db, { kind: "morning", title: "Saturday", html: "<p>x</p>" }, Date.UTC(2026, 10, 28, 7));
  assert.equal(briefsNote(db, "UTC"), "latest Sat Nov 28 morning");
  saveReport(db, { kind: "wx", title: "Weather for Saturday", headline: "Dry", sections: [{ text: "x" }] } as never, Date.UTC(2026, 10, 27, 20));
  assert.equal(reportsNote(db, "UTC"), "latest Fri Nov 27: Weather for Saturday");
  for (const at of [Date.UTC(2026, 10, 27, 23), Date.UTC(2026, 10, 28, 8), Date.UTC(2026, 10, 28, 9)]) logApproval(db, { tool: "note_save", input: {}, summary: "Save a note" }, "completed", at);
  assert.equal(activityNote(db, now, "UTC"), "2 approvals today");

  const jobs = [
    { id: "71", title: "", status: "building" },
    { id: "70", title: "", status: "ready", ship: "shipped" },
    { id: "69", title: "", status: "building" },
  ];
  const shipped: Record<string, { id: string; status: "shipped"; detail: string; at: number }> = { "70": { id: "70", status: "shipped", detail: "", at: Date.UTC(2026, 10, 28, 7, 43) / 1000 } };
  kvSet(db, "selfedit.timed_out.69", "1");
  const se = { available: true, jobs: () => jobs, shipped: (id: string) => shipped[id] };
  assert.equal(selfEditsNote(se, db, "UTC"), "1 building, last shipped #70 at 2026-11-28 07:43 UTC");
  assert.equal(selfEditsNote(se, db, "America/Los_Angeles"), "1 building, last shipped #70 at 2026-11-28 07:43 UTC (23:43[-1] Los Angeles, local)");
  assert.equal(selfEditsNote({ available: false, jobs: () => [], shipped: () => undefined }, db, "UTC"), "not set up on this server");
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
