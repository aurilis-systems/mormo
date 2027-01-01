import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { createServer } from "node:net";
import { openDb } from "../src/db.js";
import { Pages } from "../src/pages.js";
import { Jobs, TurnTracker } from "../src/live.js";
import { Ops } from "../src/ops.js";
import { Passkeys } from "../src/bot/passkey.js";
import { allowedFor, handleBot, type BotWeb } from "../src/bot/web.js";
import { AREA_INFO, AREAS, INVITE_TTL, LEGACY_AREAS, Portal, SESSION_TTL, type Area } from "../src/portal.js";
import { briefsRoute, saveBrief } from "../src/briefs.js";
import { saveReport } from "../src/reports.js";
import { render as renderStatus } from "../src/status-page.js";
import { PORTAL_TOOLS } from "../src/tools/portal.js";
import type { AlertInput } from "../src/alerts/alerts.js";
import type { Config } from "../src/config.js";
import type { ToolCtx } from "../src/tools/types.js";

const BASE = "https://mormo.example";
/** A placeholder display name: real ones live only in the database. */
const NAME = "Alex Example";
const HOST = "mormo.example";
const WITHDRAW = "0x1111111111111111111111111111111111111111";
const BOT_ADDR = "0x5555555555555555555555555555555555555555";
const rpHash = createHash("sha256").update(HOST).digest();
const cd = (type: string, challenge: string) => Buffer.from(JSON.stringify({ type, challenge, origin: BASE })).toString("base64url");

/** A simulated authenticator: one P-256 passkey. */
function device() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const credId = randomBytes(16);
  let counter = 0;
  return {
    id: credId.toString("base64url"),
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

type Reply = { status: number; body: string; cookie?: string };

/**
 * A pages server with the bot, ops, owner briefs and portal routes. bort is a row with the legacy
 * areas and a placeholder display name, and an unused enrollment link.
 * guard: false leaves out the pages server's guard, so the routes' own area checks are tested alone.
 */
async function setup(guestIps: string[] = [], o: { guard?: boolean } = {}) {
  const port = await freePort();
  const home = mkdtempSync(join(tmpdir(), "mormo-portal-"));
  const db = openDb(home);
  let now = Date.UTC(2026, 10, 24, 12);
  const clock = () => now;
  const cfg = { home, timezone: "UTC", pages: { listen_host: "127.0.0.1", listen_port: port, base_url: BASE } } as unknown as Config;
  const pages = new Pages(cfg, () => ({ mail: ["personal"], calendars: ["family"] }), undefined, new Map());
  const passkeys = new Passkeys(db, BASE, clock);
  const alerts: AlertInput[] = [];
  const texts: string[] = [];
  const briefId = saveBrief(db, { kind: "morning", title: "Morning brief", html: "<html><body><p>BRIEF-BODY dentist at 9</p></body></html>" }, now - 3600_000);
  const reportId = saveReport(db, { kind: "news", title: "News digest", headline: "REPORT-HEADLINE", sections: [{ title: "Top", text: "Something happened." }] } as never, now - 3600_000);
  const portal = new Portal({
    db,
    passkeys,
    baseUrl: BASE,
    alert: async (a) => void alerts.push(a),
    text: async (m) => void texts.push(m),
    guestIps,
    status: () => renderStatus({ at: now, builds: [{ id: 7, state: "shipped", elapsed_ms: 60_000 }], envs: [{ name: "prod", status: "up", uptime_pct: 100 }], mode: "standard" }),
    now: clock,
  });
  portal.add("bort", NAME, LEGACY_AREAS);
  passkeys.enrollToken("bort", INVITE_TTL);
  const calls: string[] = [];
  const bot = {
    snapshot: async () => ({ status: "ready", closing_out: false }),
    trades: () => [],
    limitsInUse: { gasReserveEth: 0.01 },
    start: async () => (calls.push("start"), "started"),
    pause: async () => (calls.push("pause"), "paused"),
    kill: async () => (calls.push("kill"), "killed"),
    withdraw: async () => (calls.push("withdraw"), `withdrawn to ${WITHDRAW}`),
  };
  const signer = {
    address: BOT_ADDR,
    withdrawAddress: WITHDRAW,
    exported: false,
    exportOnce: () => (calls.push("export"), "PRIVATE-KEY"),
    checkWithdrawTarget: (a: string) => a,
  };
  const recorded: string[] = [];
  const web: BotWeb = {
    db,
    bot: bot as never,
    signer: signer as never,
    passkeys,
    pages,
    portal,
    record: (t) => void recorded.push(t),
    requestWithdrawChange: () => void calls.push("set_withdraw"),
    now: clock,
  };
  const ops = new Ops(
    {
      db,
      // The owner's own zone: the guest's ops page must still show UTC only (no city).
      tz: "America/Los_Angeles",
      baseUrl: BASE,
      started: now - 3600_000,
      version: () => "version 0.1.0",
      mode: () => ({ mode: "standard", model: "claude-sonnet-5-5", speed: "standard", until: null }),
      live: new TurnTracker(),
      pending: () => [{ tool: "mail_send", summary: "Email Ann about the lawyer", code: "ACDE" } as never],
      jobs: new Jobs(),
      selfEdit: { available: true, jobs: () => [{ id: "25", title: "Secret plan for Ann", status: "built" }], result: () => undefined, log: () => "" } as never,
      trading: () => ({ state: "paused", equity_usd: 1000, position: "flat", pnl_usd: 12.5 }),
      logs: () => [{ t: "2026-11-24T12:00:00.000Z", level: "info", msg: "mail: triaged owner@example.com", fields: {} }],
      guest: (req) => portal.session(req, "ops_limited"),
      guestNav: (user) => portal.nav(user),
    },
    clock,
  );
  pages.route("/bot/", (req, res, url) => handleBot(web, req, res, url));
  pages.route("/ops", ops.route(pages));
  pages.route("/briefs", briefsRoute(db, pages, "UTC"));
  pages.route("/portal/", (req, res, url, headers) => portal.handle(req, res, url, headers));
  if (o.guard !== false) pages.restrict((req, url) => portal.allowed(req, url));
  pages.start();
  await new Promise((r) => setTimeout(r, 50));

  const call = (method: string, path: string, o: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    new Promise<Reply>((resolve, reject) => {
      const body = o.body === undefined ? undefined : JSON.stringify(o.body);
      const headers: Record<string, string> = { host: HOST, ...(o.cookie ? { cookie: o.cookie } : {}), ...(body ? { "content-type": "application/json" } : {}), ...o.headers };
      request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
        let b = "";
        res.on("data", (c) => (b += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b, cookie: (res.headers["set-cookie"] ?? [])[0]?.split(";")[0] }));
      })
        .on("error", reject)
        .end(body);
    });

  /** Enroll a device for a user (bort by default) through the invite link, as the browser would. */
  const enroll = async (d = device(), user = "bort") => {
    const token = new URL(portal.inviteLink(user)).pathname.split("/").pop()!;
    const begin = JSON.parse((await call("POST", `/bot/enroll/${token}`, { body: { step: "begin" } })).body) as { challenge: string };
    const fin = await call("POST", `/bot/enroll/${token}`, { body: { step: "finish", challenge: begin.challenge, registration: d.registration(begin.challenge) } });
    assert.equal(fin.status, 200, fin.body);
    return d;
  };
  /** Sign in at /bot/login; returns the session cookie. */
  const signIn = async (d: ReturnType<typeof device>) => {
    const begin = JSON.parse((await call("POST", "/bot/login", { body: { step: "begin" } })).body) as { challenge: string };
    return call("POST", "/bot/login", { body: { step: "finish", challenge: begin.challenge, assertion: d.assertion(begin.challenge) } });
  };
  /** One dashboard action, passkey and all. */
  const act = async (d: ReturnType<typeof device>, action: string, o: { cookie?: string; query?: string; arg?: string } = {}) => {
    const c = await call("POST", `/bot/challenge${o.query ?? ""}`, { cookie: o.cookie, body: { action, arg: o.arg } });
    if (c.status !== 200) return c;
    const { challenge } = JSON.parse(c.body) as { challenge: string };
    return call("POST", `/bot/act${o.query ?? ""}`, { cookie: o.cookie, body: { challenge, assertion: d.assertion(challenge) } });
  };
  const owner = async () => {
    const d = device();
    const reg = passkeys.registrationChallenge(passkeys.enrollToken())!;
    passkeys.register(reg, d.registration(reg));
    return d;
  };
  /** Add a user with these areas, enroll a passkey and sign in; returns the session cookie. */
  const member = async (user: string, areas: Area[]) => {
    portal.add(user, user.toUpperCase(), areas);
    const d = await enroll(device(), user);
    const r = await signIn(d);
    assert.equal(r.status, 200, r.body);
    return { d, cookie: r.cookie! };
  };
  return {
    db,
    pages,
    passkeys,
    portal,
    alerts,
    texts,
    calls,
    recorded,
    call,
    enroll,
    signIn,
    act,
    owner,
    member,
    briefId,
    reportId,
    signedBot: new URL(pages.signedLink("/bot/")).search,
    advance: (ms: number) => (now += ms),
  };
}

test("portal enrollment: bort's link works once and expires after 24 hours", async () => {
  const s = await setup();
  try {
    // The tool texts the owner the link to forward; it names bort and the sign-in page.
    await s.portal.invite("bort");
    assert.match(s.texts[0]!, /bort \(Alex Example\)/);
    assert.match(s.texts[0]!, /https:\/\/mormo\.example\/bot\/enroll\/[A-Za-z0-9_-]{43}/);
    assert.match(s.texts[0]!, /https:\/\/mormo\.example\/bot\/login/);
    assert.throws(() => s.portal.inviteLink("owner"), /no portal user/);
    assert.throws(() => s.portal.inviteLink("mallory"), /no portal user/);

    const token = new URL(s.portal.inviteLink("bort")).pathname.split("/").pop()!;
    assert.equal(s.passkeys.enrollUser(token), "bort");
    assert.equal((await s.call("GET", `/bot/enroll/${token}`)).status, 200);
    const d = device();
    const begin = JSON.parse((await s.call("POST", `/bot/enroll/${token}`, { body: { step: "begin" } })).body) as { challenge: string };
    assert.equal((await s.call("POST", `/bot/enroll/${token}`, { body: { step: "begin" } })).status, 410, "works once");
    assert.equal((await s.call("GET", `/bot/enroll/${token}`)).status, 410);
    assert.equal((await s.call("POST", `/bot/enroll/${token}`, { body: { step: "finish", challenge: begin.challenge, registration: d.registration(begin.challenge) } })).status, 200);
    assert.equal(s.passkeys.enrolledFor("bort"), 1);
    assert.equal(s.passkeys.enrolled, 0, "bort's passkey isn't the owner's");
    assert.ok(s.alerts.some((a) => a.severity === "notify" && /^bort .*registered a passkey/.test(a.title)));

    // A link still works just before 24 hours and not after.
    const early = new URL(s.portal.inviteLink("bort")).pathname.split("/").pop()!;
    const late = new URL(s.portal.inviteLink("bort")).pathname.split("/").pop()!;
    s.advance(INVITE_TTL - 60_000);
    assert.equal((await s.call("GET", `/bot/enroll/${early}`)).status, 200);
    s.advance(2 * 60_000);
    assert.equal((await s.call("GET", `/bot/enroll/${late}`)).status, 410);
    assert.equal((await s.call("POST", `/bot/enroll/${late}`, { body: { step: "begin" } })).status, 410);
  } finally {
    s.pages.stop();
  }
});

test("portal session: bort gets start/pause/kill/withdraw, never the owner-only actions or other pages", async () => {
  const s = await setup();
  try {
    const ownerKey = await s.owner();
    const d = await s.enroll();
    // The owner's passkey can't sign in to the portal; bort's can.
    assert.equal((await s.signIn(ownerKey)).status, 403);
    const login = await s.signIn(d);
    assert.equal(login.status, 200, login.body);
    const cookie = login.cookie!;
    assert.match(cookie, /^mormo_portal=/);

    // The dashboard: no withdrawal address, no owner wallets, no address change or key export.
    const page = await s.call("GET", "/bot/", { cookie });
    assert.equal(page.status, 200);
    assert.match(page.body, /Signed in as bort/);
    assert.match(page.body, /data-a="withdraw"/);
    assert.doesNotMatch(page.body, new RegExp(WITHDRAW, "i"));
    assert.doesNotMatch(page.body, /mysafe|mywallet\.eth|data-a="set_withdraw"|data-a="export"|id="wa"/);
    assert.equal((await s.call("GET", "/bot/")).status, 404, "no session, no signed link");

    // The four controls work, each with bort's own passkey, and each is audited to the owner.
    for (const a of ["start", "pause", "kill", "withdraw"]) assert.equal((await s.act(d, a, { cookie })).status, 200, a);
    assert.deepEqual(s.calls, ["start", "pause", "kill", "withdraw"]);
    for (const a of ["start", "pause", "kill", "withdraw"])
      assert.ok(s.alerts.some((x) => x.source === "portal" && x.severity === "notify" && x.title === `bort (Alex Example): ${a}` && /done/.test(x.detail)), a);
    assert.ok(s.alerts.some((x) => x.title === "bort (Alex Example): signed in"));
    assert.deepEqual(
      s.portal.history("bort").map((h) => h.action).reverse(),
      ["registered a passkey", "signed in", "start", "pause", "kill", "withdraw"],
    );

    // Owner-only, refused on the server: no challenge is even issued.
    for (const [action, arg] of [["export"], ["set_withdraw", "0x4444444444444444444444444444444444444444"], ["nonsense"]] as const) {
      const r = await s.act(d, action, { cookie, arg });
      assert.equal(r.status, 403, action);
    }
    assert.ok(s.alerts.some((x) => x.title === "bort (Alex Example): tried an owner-only action (export)" && /refused/.test(x.detail)));
    assert.ok(s.alerts.some((x) => /owner-only action \(unknown\)/.test(x.title)), "request text never reaches the audit");
    // And at redemption: a challenge issued for export (say one meant for the owner) signed by bort.
    const c = s.passkeys.challenge("export");
    const r = await s.call("POST", "/bot/act", { cookie, body: { challenge: c, assertion: d.assertion(c) } });
    assert.equal(r.status, 403);
    const c2 = s.passkeys.challenge("set_withdraw:0x4444444444444444444444444444444444444444");
    assert.equal((await s.call("POST", "/bot/act", { cookie, body: { challenge: c2, assertion: d.assertion(c2) } })).status, 403);
    assert.ok(!s.calls.includes("export") && !s.calls.includes("set_withdraw"));
    // bort's passkey doesn't work on the owner's signed link either.
    assert.equal((await s.act(d, "export", { query: s.signedBot })).status, 400);
    assert.ok(!s.calls.includes("export"));
    assert.ok(allowedFor("owner", "export") && !allowedFor("bort", "export") && !allowedFor("bort", "set_withdraw:0x1") && allowedFor("bort", "withdraw"));
    // The owner's own flow is unchanged.
    assert.equal((await s.act(ownerKey, "export", { query: s.signedBot })).status, 200);

    // Every other page on the server answers 403 to his session.
    for (const path of ["/status", "/healthz", "/status/detail", "/activity", "/briefs", "/changes", "/changes/25", "/changes/25?k=abc", "/changes/25/diff", "/changes/25/log/test", "/app/work", "/app/work/ops", "/v/notes/x.md", "/p/abc", "/s/abc", "/dash/", "/opsx", "/bot/../status", "/bot/x", "/portal/briefs", "/portal/library", "/portal/status"])
      assert.equal((await s.call("GET", path, { cookie })).status, 403, path);
    assert.equal((await s.call("POST", "/changes/25/diagnose", { cookie, body: {} })).status, 403, "the owner's Diagnose button");
    // After migration bort has exactly the access he had, and his nav lists only that.
    assert.deepEqual(s.portal.user("bort")?.areas, ["bot", "ops_limited"]);
    const home = await s.call("GET", "/portal/", { cookie });
    assert.equal(home.status, 200);
    assert.deepEqual([...home.body.matchAll(/href="([^"]+)"/g)].map((m) => m[1]).filter((h) => h !== "/portal/"), ["/bot/", "/ops", "/bot/", "/ops"]);
    {
      const r = await s.call("GET", "/status");
      assert.equal(r.status, 200);
      assert.doesNotMatch(r.body, /personal|family/, "unsigned: no account names");
    }

    // The ops page: bot, host and builds only.
    const ops = await s.call("GET", "/ops", { cookie });
    assert.equal(ops.status, 200);
    assert.match(ops.body, /Trading bot/);
    assert.match(ops.body, /<h2>Host<\/h2>/);
    assert.match(ops.body, /<h2>Builds<\/h2>/);
    assert.doesNotMatch(ops.body, /href="\/"/, "the owner's app isn't a portal user's way home");
    assert.match(ops.body, /\d{4}-\d\d-\d\d \d\d:\d\d UTC/);
    assert.doesNotMatch(ops.body, /Los Angeles|, local\)/, "portal users see UTC only, never the owner's city");
    assert.match(ops.body, /href="\/portal\/"/);
    assert.match(ops.body, /href="\/bot\/"/);
    assert.doesNotMatch(ops.body, /\/portal\/(briefs|library|status)/, "only his areas in the nav");
    assert.match(ops.body, /\$1000\.00/);
    for (const hidden of [/Approvals/, /Email Ann/, /Secret plan/, /owner@example/, /<h2>Log/, /Standing tasks/, /reminders/i, /Spend/, /Agent/, /mail_send/, /\?k=/])
      assert.doesNotMatch(ops.body, hidden);
    assert.doesNotMatch(ops.body, /<script/i);
    assert.equal((await s.call("GET", "/ops")).status, 404, "no session, no signed link");

    // Sessions end on their own.
    s.advance(SESSION_TTL + 1);
    assert.equal((await s.call("GET", "/bot/", { cookie })).status, 403);
    assert.equal((await s.call("GET", "/bot/login", { cookie })).status, 200, "but he can sign in again");
  } finally {
    s.pages.stop();
  }
});

test("portal guest devices: limited to the portal pages even without a cookie", async () => {
  const s = await setup(["100.88.1.2"]);
  try {
    const fromBort = { headers: { "x-forwarded-for": "100.88.1.2" } };
    assert.equal((await s.call("GET", "/status", fromBort)).status, 403);
    assert.equal((await s.call("GET", "/status", { headers: { "x-forwarded-for": "100.64.0.9" } })).status, 200);
    assert.equal((await s.call("GET", "/bot/login", fromBort)).status, 200);
  } finally {
    s.pages.stop();
  }
});

test("portal revoke: ends bort's sessions, passkeys and unused links at once", async () => {
  const s = await setup();
  try {
    const d = await s.enroll();
    const cookie = (await s.signIn(d)).cookie!;
    const spare = new URL(s.portal.inviteLink("bort")).pathname.split("/").pop()!;
    assert.equal((await s.call("GET", "/bot/", { cookie })).status, 200);

    const revoke = PORTAL_TOOLS.find((t) => t.name === "portal_revoke")!;
    const out = (await revoke.run({ user: "bort" }, { portal: s.portal } as unknown as ToolCtx)) as { message: string };
    assert.match(out.message, /1 session\(s\) ended, 1 passkey\(s\) deleted/);

    // The very next request: the cookie is dead, so the guard lets it reach only sign-in.
    assert.equal((await s.call("GET", "/bot/", { cookie })).status, 403);
    assert.equal((await s.call("GET", "/ops", { cookie })).status, 403);
    assert.equal((await s.call("POST", "/bot/challenge", { cookie, body: { action: "kill" } })).status, 403);
    assert.equal(s.portal.isActive("bort"), false);
    assert.equal(s.passkeys.enrolledFor("bort"), 0);
    assert.equal((await s.signIn(d)).status, 400, "his passkey is gone");
    assert.equal((await s.call("GET", `/bot/enroll/${spare}`)).status, 410, "an unused link is burned too");
    assert.throws(() => s.portal.inviteLink("bort"), /revoked/, "no link while revoked");
    assert.throws(() => s.portal.signIn("bort"), /revoked/);
    // A fresh invite (approved by the owner) lets him back in with the areas he had.
    await s.portal.invite("bort");
    const d2 = await s.enroll();
    assert.equal((await s.signIn(d2)).status, 200);
    assert.deepEqual(s.portal.user("bort")?.areas, ["bot", "ops_limited"]);
  } finally {
    s.pages.stop();
  }
});

test("portal revoke: a briefs-only user is cut off on the very next request, even with the guard left out", async () => {
  for (const guard of [true, false]) {
    const s = await setup([], { guard });
    try {
      const sam = await s.member("sam", ["briefs"]);
      assert.equal((await s.call("GET", "/portal/briefs", { cookie: sam.cookie })).status, 200);
      s.portal.revoke("sam");
      for (const path of ["/portal/briefs", `/portal/briefs/${s.briefId}`]) assert.equal((await s.call("GET", path, { cookie: sam.cookie })).status, guard ? 403 : 404, `${path} guard=${guard}`);
      assert.equal(s.portal.session({ headers: { cookie: sam.cookie } }), undefined);
    } finally {
      s.pages.stop();
    }
  }
});

/** Each area's pages: what a user with it gets (200) and nobody else does. */
const AREA_PAGES: Record<Area, [method: string, path: (s: Awaited<ReturnType<typeof setup>>) => string, body?: RegExp][]> = {
  bot: [["GET", () => "/bot/", /data-a="withdraw"/], ["POST", () => "/bot/challenge"]],
  ops_limited: [["GET", () => "/ops", /<h2>Builds<\/h2>/]],
  briefs: [["GET", () => "/portal/briefs", /Morning brief/], ["GET", (s) => `/portal/briefs/${s.briefId}`, /BRIEF-BODY/]],
  library: [["GET", () => "/portal/library", /News digest/], ["GET", (s) => `/portal/library/${s.reportId}`, /REPORT-HEADLINE/]],
  status: [["GET", () => "/portal/status", /Mormo status/]],
};

test("portal areas: every route checks the user's areas on the server, in the guard and again in the route", async () => {
  for (const guard of [true, false]) {
    const s = await setup([], { guard });
    try {
      for (const area of AREAS) {
        const u = await s.member(`only-${area.replace("_", "-")}`, [area]);
        for (const other of AREAS)
          for (const [method, path, body] of AREA_PAGES[other]) {
            const r = await s.call(method, path(s), { cookie: u.cookie, body: method === "POST" ? { action: "start" } : undefined });
            const label = `${area} user, ${method} ${path(s)}, guard=${guard}`;
            if (other === area) {
              assert.equal(r.status, 200, label);
              if (body) assert.match(r.body, body, label);
            } else assert.equal(r.status, guard ? 403 : 404, label);
          }
        // Their nav and home list their one area and nothing else.
        const home = await s.call("GET", "/portal/", { cookie: u.cookie });
        assert.equal(home.status, 200);
        for (const a of AREAS) assert.equal(home.body.includes(`href="${AREA_INFO[a].href}"`), a === area, `${area} user's home, ${a}`);
      }
    } finally {
      s.pages.stop();
    }
  }
});

test("portal areas: the owner-only pages and actions are refused to every non-owner, whatever their areas", async () => {
  const s = await setup();
  try {
    const all = await s.member("all", [...AREAS]);
    const bortKey = await s.enroll();
    const bort = (await s.signIn(bortKey)).cookie!;
    const signedBriefs = new URL(s.pages.signedLink("/briefs")).search;
    const signedOps = new URL(s.pages.signedLink("/ops")).search;
    // Money and portfolio, chat, approvals, secrets, vault share admin, self-edits and shipping,
    // settings, the owner's own pages and signed links: none is an area, so none opens.
    const owner = ["/", "/app/", "/app/ops", "/app/chat", "/app/money", "/app/settings", "/app/approvals", "/status", "/status/detail", "/activity", "/changes/25", "/s/abc", "/vault-share/", "/dash/", "/home", "/reports", "/briefs", `/briefs${signedBriefs}`, `/ops${signedOps}`, `/bot/${s.signedBot}`, "/v/notes/x.md", "/p/abc", "/m/abc"];
    for (const cookie of [all.cookie, bort])
      for (const path of owner) assert.equal((await s.call("GET", path, { cookie })).status, 403, path);
    // The withdrawal address and the key export, from both users with the bot area.
    for (const [d, cookie] of [[all.d, all.cookie], [bortKey, bort]] as const)
      for (const [action, arg] of [["export"], ["set_withdraw", "0x4444444444444444444444444444444444444444"]] as const)
        assert.equal((await s.act(d, action, { cookie, arg })).status, 403, action);
    assert.ok(!s.calls.includes("export") && !s.calls.includes("set_withdraw"));
    // And no row can grant more: unknown areas in the database are ignored when read.
    s.db.prepare("UPDATE portal_users SET areas = ? WHERE name = 'all'").run(JSON.stringify(["money", "chat", "approvals", "secrets", "settings", "briefs"]));
    assert.deepEqual(s.portal.user("all")?.areas, ["briefs"]);
    assert.throws(() => s.portal.add("eve", "Eve", ["briefs", "money"]), /areas must be/);
    assert.throws(() => s.portal.add("owner", "Owner", ["briefs"]), /can't be a portal user/);
  } finally {
    s.pages.stop();
  }
});

test("portal migration: the one legacy user becomes a row with the old access, once, and only where they had a trace", () => {
  const fresh = () => {
    const db = openDb(mkdtempSync(join(tmpdir(), "mormo-portal-")));
    const passkeys = new Passkeys(db, BASE);
    return { db, passkeys, make: () => new Portal({ db, passkeys, baseUrl: BASE, alert: async () => undefined, text: async () => undefined }) };
  };
  const { db, make } = fresh();
  assert.deepEqual(make().list(), [], "a fresh install has no portal users");
  db.prepare("INSERT INTO portal_audit(at, user, action, outcome) VALUES(1, 'bort', 'signed in', 'done')").run();
  const p = make();
  // The id is whatever the data says; the display name is the id until the owner changes it.
  assert.deepEqual({ ...p.user("bort"), created_at: 0 }, { name: "bort", display_name: "bort", areas: LEGACY_AREAS, created_at: 0, revoked_at: null });
  assert.equal(p.list()[0]?.last_sign_in, 1);
  // A revoke sticks across restarts.
  p.revoke("bort");
  assert.notEqual(make().user("bort")?.revoked_at, null);

  // An enrollment link alone is a trace; the owner's own passkey challenges aren't.
  const b = fresh();
  b.passkeys.enrollToken("owner");
  b.passkeys.registrationChallenge(b.passkeys.enrollToken("pat", INVITE_TTL));
  assert.deepEqual(b.make().list().map((u) => [u.name, u.areas]), [["pat", LEGACY_AREAS]]);

  // Two candidate ids: there was only ever one legacy user, so this is not that, and nothing is guessed.
  const c = fresh();
  c.make();
  c.db.prepare("INSERT INTO portal_audit(at, user, action, outcome) VALUES(1, 'pat', 'signed in', 'done'), (2, 'kim', 'signed in', 'done')").run();
  assert.deepEqual(c.make().list(), []);

  // Any existing row means the table is in use: a trace without a row stays without one.
  const d = fresh();
  d.make().add("sam", "Sam Lee", ["briefs"]);
  d.db.prepare("INSERT INTO portal_audit(at, user, action, outcome) VALUES(1, 'pat', 'signed in', 'done')").run();
  assert.deepEqual(d.make().list().map((u) => u.name), ["sam"]);
});

test("portal tools: adding and inviting need the owner's approval and name the exact areas; revoking and listing don't", async () => {
  const s = await setup();
  try {
    const tool = (n: string) => PORTAL_TOOLS.find((t) => t.name === n)!;
    const ctx = { portal: s.portal } as unknown as ToolCtx;
    const [add, invite, revoke, list] = ["portal_user_add", "portal_invite", "portal_revoke", "portal_users"].map(tool);
    assert.equal(await add!.needsApproval!({} as never, ctx), true);
    assert.equal(add!.ownerOnly, true);
    assert.equal(await invite!.needsApproval!({ user: "bort" } as never, ctx), true);
    assert.equal(revoke!.needsApproval, undefined);
    assert.equal(list!.needsApproval, undefined);

    const addText = add!.confirm!({ user: "sam", display_name: "Sam Lee", areas: ["status", "briefs"] } as never, ctx);
    assert.match(addText, /^Add sam \(Sam Lee\) to the portal with exactly: briefs: read your [^;]*briefs and their archive; status: the status page [^;.]*\. Then text you/);
    assert.doesNotMatch(addText, /trading bot's dashboard|limited ops|reports/);
    assert.match(invite!.confirm!({ user: "bort" } as never, ctx), /bort \(Alex Example\).*exactly: bot: start, pause, kill and withdraw .*withdrawals only to your fixed address; ops_limited: /s);
    assert.throws(() => invite!.confirm!({ user: "nobody" } as never, ctx), /no portal user/);

    for (const bad of [{ user: "owner", areas: ["briefs"] }, { user: "Sam!", areas: ["briefs"] }, { user: "sam", areas: [] }, { user: "sam", areas: ["money"] }, { user: "sam", areas: ["chat"] }, { user: "sam", areas: ["briefs"], display_name: "<b>x</b>" }])
      assert.ok(!add!.input.safeParse(bad).success, JSON.stringify(bad));
    assert.ok(!invite!.input.safeParse({ user: "owner" }).success, "the owner isn't a portal user");
    await assert.rejects(invite!.run({ user: "bort" } as never, {} as ToolCtx), /isn't running/);
    await assert.rejects(add!.run({ user: "bort", areas: ["briefs"] } as never, ctx), /already a portal user/);
  } finally {
    s.pages.stop();
  }
});

test("portal: the owner adds sam with briefs and status, forwards the link, and sam sees only those", async () => {
  const s = await setup();
  try {
    const ctx = { portal: s.portal, cfg: { timezone: "America/Los_Angeles" } } as unknown as ToolCtx;
    const add = PORTAL_TOOLS.find((t) => t.name === "portal_user_add")!;
    // (The approval code itself is the agent's, tested elsewhere; here the approved call runs.)
    const out = (await add.run({ user: "sam", display_name: "Sam Lee", areas: ["briefs", "status"] }, ctx)) as { message: string };
    assert.match(out.message, /sam added with briefs, status/);
    assert.doesNotMatch(out.message, /enroll\//, "the link never reaches the model");
    const text = s.texts.at(-1)!;
    assert.match(text, /sam \(Sam Lee\)/);
    const token = /\/bot\/enroll\/([A-Za-z0-9_-]{43})/.exec(text)![1]!;

    // sam opens the forwarded link and registers a passkey, then signs in.
    const d = device();
    assert.equal((await s.call("GET", `/bot/enroll/${token}`)).status, 200);
    const begin = JSON.parse((await s.call("POST", `/bot/enroll/${token}`, { body: { step: "begin" } })).body) as { challenge: string };
    assert.equal((await s.call("POST", `/bot/enroll/${token}`, { body: { step: "finish", challenge: begin.challenge, registration: d.registration(begin.challenge) } })).status, 200);
    const login = await s.signIn(d);
    assert.equal(login.status, 200, login.body);
    const cookie = login.cookie!;

    // Home: Briefs and Status, nothing else.
    const home = await s.call("GET", "/portal/", { cookie });
    assert.equal(home.status, 200);
    assert.match(home.body, /signed in as sam/);
    const hrefs = new Set([...home.body.matchAll(/href="([^"]+)"/g)].map((m) => m[1]));
    assert.deepEqual([...hrefs].sort(), ["/portal/", "/portal/briefs", "/portal/status"]);

    // The briefs archive: plain portal links, never a signed one, and a nav with only sam's areas.
    const archive = await s.call("GET", "/portal/briefs", { cookie });
    assert.equal(archive.status, 200);
    assert.match(archive.body, new RegExp(`href="/portal/briefs/${s.briefId}\\?"`));
    assert.doesNotMatch(archive.body, /k=[A-Za-z0-9_-]{22}|href="\/"|\/bot\/|\/ops|\/portal\/library/);
    const one = (await s.call("GET", `/portal/briefs/${s.briefId}`, { cookie })).body;
    assert.match(one, /BRIEF-BODY/);
    assert.match(one, /\d{4}-\d\d-\d\d \d\d:\d\d UTC</, "the brief's time beside the back link, UTC only");
    assert.equal((await s.call("GET", "/portal/briefs/999", { cookie })).status, 404);
    const status = await s.call("GET", "/portal/status", { cookie });
    assert.equal(status.status, 200);
    assert.match(status.body, /prod/);
    assert.doesNotMatch(status.body, /<script/i);

    for (const path of ["/bot/", "/ops", "/portal/library", `/portal/library/${s.reportId}`, "/status", "/briefs"]) assert.equal((await s.call("GET", path, { cookie })).status, 403, path);
    assert.equal((await s.call("POST", "/portal/briefs", { cookie, body: {} })).status, 404, "read-only");

    // Their actions reach the owner as notify alerts, named.
    assert.ok(s.alerts.some((a) => a.severity === "notify" && a.title === "sam (Sam Lee): registered a passkey"));
    assert.ok(s.alerts.some((a) => a.severity === "notify" && a.title === "sam (Sam Lee): signed in"));

    // The owner's list.
    const list = PORTAL_TOOLS.find((t) => t.name === "portal_users")!;
    const { users } = (await list.run({}, ctx)) as { users: { user: string; areas: string[]; passkeys: number; last_sign_in: string | null; revoked: string | null }[] };
    const sam = users.find((u) => u.user === "sam")!;
    assert.deepEqual(sam.areas, ["briefs", "status"]);
    assert.equal(sam.passkeys, 1);
    assert.equal(sam.last_sign_in, "2026-11-24 12:00 UTC (04:00 Los Angeles, local)");
    assert.equal(sam.revoked, null);
    assert.deepEqual(users.find((u) => u.user === "bort")!.areas, ["bot", "ops_limited"]);
  } finally {
    s.pages.stop();
  }
});
